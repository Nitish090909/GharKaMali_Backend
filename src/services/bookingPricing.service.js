// ─────────────────────────────────────────────────────────────────────────────
// One-time booking pricing — the DB side of services/oneTimePricing.js.
// Shared by POST /pricing/one-time/quote and POST /bookings so the quote the
// customer sees and the amount the server charges are built the same way.
//
//   resolveZone        pincode map → GPS polygon → client geofence_id
//   loadAddonLines     catalogue add-ons with quantity (server prices)
//   loadProductLines   store products (stock, zone availability, zone markup)
//   priceBooking       full quote incl. coupon (before GST)
//   commit/release     store-product stock on payment / cancellation
//   revisions          booking-specific surcharges the customer must accept
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const P = require('./oneTimePricing');
const hsn = require('./hsnMaster.service');
const types = require('../config/serviceTypes');

const NOT_SERVICEABLE = "We don't serve this address yet. Please choose a supported service area or contact support.";
const MAX_LINE_QTY = 50;

const httpError = (status, message, body = {}) => Object.assign(new Error(message), { httpStatus: status, body });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ── Zone resolution (Pricing Spec §10) ───────────────────────────────────────

const normPincode = (p) => {
  const s = String(p ?? '').replace(/\s+/g, '');
  return /^[1-9][0-9]{5}$/.test(s) ? s : null;
};
const normLocality = (l) => String(l ?? '').trim().toLowerCase();

// Zone(s) mapped to a pincode. With several zones, a matching locality picks one.
async function zoneForPincode(pincode, locality) {
  const pin = normPincode(pincode);
  if (!pin) return { zone: null, candidates: [], ambiguous: false };
  const { ZonePincode, Geofence } = require('../models');
  const rows = await ZonePincode.findAll({ where: { pincode: pin, is_active: true } });
  if (!rows.length) return { zone: null, candidates: [], ambiguous: false, mapped: false };
  let ids = [...new Set(rows.map((r) => r.geofence_id))];
  if (ids.length > 1 && locality) {
    const loc = normLocality(locality);
    const hit = rows.filter((r) => r.locality && (loc.includes(normLocality(r.locality)) || normLocality(r.locality).includes(loc)));
    const hitIds = [...new Set(hit.map((r) => r.geofence_id))];
    if (hitIds.length === 1) ids = hitIds;
  }
  const zones = await Geofence.findAll({ where: { id: ids } });
  const activeZones = zones.filter((z) => z.is_active);
  const candidates = activeZones.map((z) => ({
    id: z.id, name: z.name, city: z.city,
    localities: rows.filter((r) => r.geofence_id === z.id && r.locality).map((r) => r.locality),
  }));
  if (ids.length === 1) return { zone: activeZones[0] || null, candidates, ambiguous: false, mapped: true, inactive: !activeZones.length };
  return { zone: null, candidates, ambiguous: true, mapped: true };
}

// Pick the zone that prices a booking. The pincode (the address the gardener
// goes to) wins when it maps to exactly one zone; otherwise the map pin
// (polygon); otherwise the zone the client sent. Never borrows another zone.
async function resolveZone({ geofence_id, zone_id, pincode, locality, lat, lng } = {}) {
  const { Geofence } = require('../models');
  const pin = await zoneForPincode(pincode, locality);

  let gps = null;
  const la = parseFloat(lat), ln = parseFloat(lng);
  if (Number.isFinite(la) && Number.isFinite(ln) && (la !== 0 || ln !== 0)) {
    gps = await require('../utils/geo').resolveGeofence(la, ln);
  }
  const clientId = parseInt(geofence_id || zone_id, 10);
  const client = Number.isInteger(clientId) && clientId > 0 ? await Geofence.findByPk(clientId) : null;

  let zone = null, source = null;
  if (pin.zone) { zone = pin.zone; source = 'pincode'; }
  else if (gps) { zone = gps; source = 'gps'; }
  else if (client && client.is_active && !pin.ambiguous) { zone = client; source = 'client'; }

  const disagreement = (gps && pin.zone && gps.id !== pin.zone.id)
    || (client && zone && client.id !== zone.id);
  if (disagreement) {
    console.warn(`[zone] pincode=${pincode || '-'} → ${pin.zone?.id || '-'}, gps → ${gps?.id || '-'}, client → ${client?.id || '-'}; using ${zone?.id} (${source})`);
  }
  return {
    zone, source,
    pincode_zone_id: pin.zone?.id || null,
    gps_zone_id: gps?.id || null,
    client_zone_id: client?.id || null,
    ambiguous: !!pin.ambiguous && !zone,
    candidates: pin.candidates || [],
  };
}

// ── Catalogue lines ──────────────────────────────────────────────────────────

const qtyOf = (v, max = MAX_LINE_QTY) => {
  const q = v === undefined || v === null || v === '' ? 1 : Number(v);
  if (!Number.isInteger(q) || q < 1 || q > max) return null;
  return q;
};

// [{ addon_id, quantity }] → priced add-on lines. Unknown/inactive ids and bad
// quantities are refused (400) rather than silently dropped.
async function loadAddonLines(addons) {
  if (!Array.isArray(addons) || !addons.length) return [];
  const { AddOnService } = require('../models');
  // Merge duplicates (same add-on twice → one line, quantities added).
  const want = new Map();
  for (const a of addons) {
    const id = Number(typeof a === 'object' && a !== null ? a.addon_id ?? a.id : a);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Each add-on needs a valid addon_id');
    const q = qtyOf(typeof a === 'object' && a !== null ? a.quantity : 1);
    if (!q) throw httpError(400, `Add-on ${id}: quantity must be a whole number from 1 to ${MAX_LINE_QTY}`);
    want.set(id, (want.get(id) || 0) + q);
  }
  const rows = await AddOnService.findAll({ where: { id: [...want.keys()], is_active: true } });
  if (rows.length !== want.size) {
    const missing = [...want.keys()].filter((id) => !rows.some((r) => r.id === id));
    throw httpError(400, `Add-on ${missing.join(', ')} is not available any more. Please remove it and try again.`, { code: 'ADDON_UNAVAILABLE', addon_ids: missing });
  }
  const defSac = hsn.forKey('line:addon');
  return rows.map((r) => {
    const qty = want.get(r.id);
    const max = Number(r.max_quantity) > 0 ? Number(r.max_quantity) : 10;
    if (qty > max) throw httpError(400, `${r.name}: at most ${max} per booking`);
    return {
      addon_id: r.id, name: r.name, unit_price: r2(r.price), quantity: qty,
      unit: r.unit || 'Nos',
      gst_rate: r.gst_rate != null ? Number(r.gst_rate) : (defSac.gst_rate ?? 18),
      hsn: r.hsn_code || defSac.code,
      terms: r.terms || null,
    };
  });
}

const availableInZone = (p, zoneId) => {
  const ids = P.parseJson(p.available_geofence_ids);
  if (!Array.isArray(ids) || !ids.length) return true;
  return ids.map(Number).includes(Number(zoneId));
};

// [{ product_id, quantity }] → priced store-product lines (shop price + the
// zone's product markup, effective GST, HSN). Checks active, zone availability
// and stock (stock is decremented only once the booking is paid).
async function loadProductLines(products, zone) {
  if (!Array.isArray(products) || !products.length) return [];
  const { Product, ProductCategory } = require('../models');
  await hsn.ready();
  const want = new Map();
  for (const it of products) {
    const id = Number(it?.product_id);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Each store item needs a valid product_id');
    const q = qtyOf(it?.quantity, 100);
    if (!q) throw httpError(400, `Product ${id}: quantity must be a whole number from 1 to 100`);
    want.set(id, (want.get(id) || 0) + q);
  }
  const rows = await Product.findAll({
    where: { id: [...want.keys()] },
    include: [{ model: ProductCategory, as: 'category', attributes: ['name', 'gst_rate', 'hsn_code'] }],
  });
  const markup = parseFloat(zone?.product_markup) || 0;
  const out = [];
  for (const id of want.keys()) {
    const p = rows.find((r) => r.id === id);
    const qty = want.get(id);
    if (!p || !p.is_active) throw httpError(400, `Product ${id} is no longer available`, { code: 'PRODUCT_UNAVAILABLE', product_id: id });
    if (zone && !availableInZone(p, zone.id)) {
      throw httpError(400, `${p.name} is not available in your area`, { code: 'PRODUCT_NOT_IN_ZONE', product_id: id });
    }
    const stock = Number(p.stock_quantity) || 0;
    if (stock < qty) {
      throw httpError(409, stock > 0 ? `Only ${stock} × ${p.name} left in stock` : `${p.name} is out of stock`,
        { code: 'OUT_OF_STOCK', product_id: id, available: stock });
    }
    const code = hsn.productHsn(p);
    out.push({
      product_id: p.id, name: p.name, unit_price: r2(parseFloat(p.price) + markup), quantity: qty,
      gst_rate: hsn.productGst(p), hsn: code.hsn, unit: code.unit || 'Nos',
    });
  }
  return out;
}

// Standalone catalogue service (e.g. pest control) → { name, amount, addon }.
async function catalogueService(serviceType) {
  const def = types.SERVICE_TYPES[serviceType];
  if (!def || def.pricing !== 'catalogue') return null;
  const { AddOnService } = require('../models');
  const row = await AddOnService.findOne({ where: { service_key: def.service_key, is_active: true }, order: [['id', 'ASC']] });
  if (!row) throw httpError(400, `${def.name} can't be booked online right now. Please contact support.`, { code: 'SERVICE_UNAVAILABLE' });
  const amount = row.standalone_price != null && Number(row.standalone_price) > 0 ? Number(row.standalone_price) : Number(row.price);
  return { name: def.name, amount: r2(amount), addon_id: row.id, terms: row.terms || null };
}

// ── Full booking price ───────────────────────────────────────────────────────

/**
 * Price a one-time booking end to end. Throws { httpStatus, message, body }
 * for anything the customer must fix (unserviceable, custom quote, bad
 * add-on, out of stock, invalid coupon).
 */
async function priceBooking(input) {
  const {
    geofence_id, zone_id, pincode, locality, lat, lng,
    plant_count, vermicompost_kg, addons, products, service_type, customer_notes,
    date, coupon_code, requireCoupon = true,
  } = input;

  const where = await resolveZone({ geofence_id, zone_id, pincode, locality, lat, lng });
  if (!where.zone) {
    throw httpError(404, where.ambiguous
      ? 'This pincode is served by more than one area — please pick your locality or drop the map pin.'
      : NOT_SERVICEABLE,
    { code: where.ambiguous ? 'ZONE_AMBIGUOUS' : 'ZONE_NOT_SERVICEABLE', candidates: where.candidates });
  }
  const zone = where.zone;

  // Explicit service_type changes pricing (catalogue services); one inferred
  // from an older app's notes only labels the booking and picks the SAC.
  let serviceType = null;
  let explicit = false;
  if (service_type !== undefined && service_type !== null && service_type !== '') {
    if (!types.isServiceType(service_type)) {
      throw httpError(400, `Unknown service_type. Use one of: ${Object.keys(types.SERVICE_TYPES).join(', ')}`);
    }
    serviceType = service_type; explicit = true;
  } else {
    serviceType = types.serviceTypeFromNotes(customer_notes) || types.DEFAULT_SERVICE_TYPE;
  }

  await hsn.ready();
  const pricing = P.zonePricing(zone);
  const [addonLines, productLines, catalogue] = await Promise.all([
    loadAddonLines(addons),
    loadProductLines(products, zone),
    explicit ? catalogueService(serviceType) : Promise.resolve(null),
  ]);
  const surcharges = await P.getActiveSurcharges();
  const args = {
    pricing, plantCount: plant_count, vermicompostKg: vermicompost_kg, surcharges, date,
    addons: addonLines, products: productLines, serviceType, catalogueService: catalogue,
  };

  let quote = P.buildQuote(args);
  if (!quote.ok) {
    throw httpError(400, `For more than ${quote.max_plants} plants we prepare a custom quote — request one from the app or call/WhatsApp +91 96437 01701.`,
      { code: 'CUSTOM_QUOTE', custom_quote: true, max_plants: quote.max_plants, plants: quote.plants });
  }

  // Coupon (scope 'booking'): validated against the service-side subtotal,
  // taken off BEFORE GST. Store products are not discounted.
  let coupon = null;
  let couponError = null;
  if (coupon_code && String(coupon_code).trim()) {
    const { validateCoupon } = require('../utils/coupon');
    const result = await validateCoupon(coupon_code, quote.coupon_base, 'booking');
    if (!result.ok) {
      couponError = result.reason || 'Coupon could not be applied';
      if (requireCoupon) throw httpError(400, couponError, { code: 'COUPON_INVALID' });
    } else {
      coupon = result.coupon;
      quote = P.buildQuote({ ...args, discount: result.discount });
    }
  }
  return {
    zone, zoneSource: where.source, zoneInfo: where, pricing, quote, coupon, couponError,
    serviceType, serviceTypeExplicit: explicit,
  };
}

// Customer-facing view of a quote (drops the frozen inputs).
function publicQuote(priced) {
  const { inputs, ...q } = priced.quote;
  return {
    ...q,
    zone: { id: priced.zone.id, name: priced.zone.name, city: priced.zone.city, source: priced.zoneSource },
    coupon_code: priced.coupon ? priced.coupon.code : null,
    ...(priced.couponError ? { coupon_error: priced.couponError } : {}),
    custom_quote: false,
  };
}

// ── Store-product stock ──────────────────────────────────────────────────────

// Decrement stock for a booking's product lines (pending → committed).
// strict (wallet bookings, inside the creation transaction): throws 409 when
// a line can't be covered. Non-strict (payment already captured): a line that
// can't be covered is marked 'short' and ops are alerted — never refuses.
async function commitBookingProducts(bookingId, { transaction = null, strict = false } = {}) {
  const { BookingProduct, Product, sequelize } = require('../models');
  const lines = await BookingProduct.findAll({ where: { booking_id: bookingId, stock_state: 'pending' }, transaction });
  const short = [];
  for (const l of lines) {
    // Claim the line first so a verify + webhook race decrements once.
    const [claimed] = await BookingProduct.update({ stock_state: 'committed' }, { where: { id: l.id, stock_state: 'pending' }, transaction });
    if (!claimed) continue;
    const [ok] = await Product.update(
      { stock_quantity: sequelize.literal(`stock_quantity - ${Number(l.quantity) | 0}`) },
      { where: { id: l.product_id, stock_quantity: { [Op.gte]: Number(l.quantity) } }, transaction },
    );
    if (!ok) {
      if (strict) throw httpError(409, `${l.name} just went out of stock. Please remove it and try again.`, { code: 'OUT_OF_STOCK', product_id: l.product_id });
      await BookingProduct.update({ stock_state: 'short' }, { where: { id: l.id }, transaction });
      short.push(l);
    }
  }
  if (short.length) {
    require('./notification.service').notifyAdmins({
      title: '⚠️ Store item short for a paid booking',
      body: `Booking #${bookingId}: ${short.map((l) => `${l.quantity} × ${l.name}`).join(', ')} could not be taken from stock. Arrange the items or refund them.`,
      type: 'warning', data: { booking_id: bookingId },
    }).catch(() => {});
  }
  return { committed: lines.length - short.length, short: short.length };
}

// Hand stock back when a booking is cancelled. Committed lines are restocked;
// lines never committed (unpaid / abandoned) are just voided. Idempotent.
async function releaseBookingProducts(bookingId, { transaction = null } = {}) {
  const { BookingProduct, Product, sequelize } = require('../models');
  const lines = await BookingProduct.findAll({ where: { booking_id: bookingId, stock_state: ['pending', 'committed'] }, transaction });
  for (const l of lines) {
    const [claimed] = await BookingProduct.update(
      { stock_state: l.stock_state === 'committed' ? 'released' : 'void' },
      { where: { id: l.id, stock_state: l.stock_state }, transaction },
    );
    if (claimed && l.stock_state === 'committed') {
      await Product.update(
        { stock_quantity: sequelize.literal(`stock_quantity + ${Number(l.quantity) | 0}`) },
        { where: { id: l.product_id }, transaction },
      );
    }
  }
}

// ── Booking-specific surcharges (Pricing Spec §11) ───────────────────────────

const snapshotOf = (b) => P.parseJson(b.pricing_snapshot);
const revisionOf = (b) => P.parseJson(b.price_revision);

function editableReason(b) {
  const snap = snapshotOf(b);
  if (!b.coupon_pre_tax || !snap || snap.version !== 2 || !snap.inputs) return 'This booking was priced before December 2026 and cannot take a booking-specific surcharge.';
  if (b.booking_type !== 'ondemand') return 'Only one-time bookings take booking-specific surcharges.';
  if (b.payment_status !== 'pending') return 'This booking is already paid — surcharges can only change before checkout.';
  if (['cancelled', 'failed', 'completed'].includes(b.status)) return `This booking is ${b.status}.`;
  return null;
}

// Inputs the next change builds on: a pending revision stacks further edits.
function workingInputs(b) {
  const rev = revisionOf(b);
  if (rev && rev.status === 'pending' && rev.snapshot?.inputs) return JSON.parse(JSON.stringify(rev.snapshot.inputs));
  return JSON.parse(JSON.stringify(snapshotOf(b).inputs));
}

const SURCHARGE_TYPES = ['fixed', 'percentage'];
function readSurchargeFields(body, base = {}) {
  const pick = (k) => (body[k] !== undefined ? body[k] : base[k]);
  const name = String(pick('name') || '').trim();
  const reason = String(pick('reason') || '').trim() || null;
  const type = pick('type') || 'fixed';
  const value = Number(pick('value'));
  if (!name) return { error: 'Give the surcharge a name (e.g. Difficult access)' };
  if (name.length > 100) return { error: 'Name must be 100 characters or fewer' };
  if (reason && reason.length > 255) return { error: 'Reason must be 255 characters or fewer' };
  if (!SURCHARGE_TYPES.includes(type)) return { error: "Type must be 'fixed' (₹) or 'percentage' (%)" };
  if (!Number.isFinite(value) || value <= 0) return { error: 'Amount must be more than 0' };
  if (type === 'percentage' && value > 100) return { error: 'A percentage surcharge cannot be more than 100%' };
  return { data: { name, reason, type, value: r2(value) } };
}

// Apply one admin change ({ op:'add'|'override'|'remove', key?, fields? }) and
// store the result as a pending revision the customer must accept.
async function proposeSurchargeChange(booking, change, actor) {
  const why = editableReason(booking);
  if (why) throw httpError(409, why, { code: 'NOT_EDITABLE' });
  const inputs = workingInputs(booking);
  inputs.surcharge_overrides = inputs.surcharge_overrides || {};
  inputs.manual_surcharges = inputs.manual_surcharges || [];
  const rules = inputs.surcharge_rules || [];
  let note;

  if (change.op === 'add') {
    const { error, data } = readSurchargeFields(change.fields || {});
    if (error) throw httpError(400, error);
    const key = `booking:${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
    inputs.manual_surcharges.push({ key, ...data, added_by: actor?.id || null });
    note = `Added "${data.name}"`;
  } else {
    const key = String(change.key || '');
    const rule = rules.find((r) => (r.key || `rule:${r.id}`) === key);
    const manualIdx = inputs.manual_surcharges.findIndex((m) => m.key === key);
    if (!rule && manualIdx < 0) throw httpError(404, 'That surcharge is not on this booking');
    if (change.op === 'remove') {
      if (rule) inputs.surcharge_overrides[key] = { removed: true };
      else inputs.manual_surcharges.splice(manualIdx, 1);
      note = `Removed ${key}`;
    } else if (change.op === 'override') {
      const base = rule ? { ...rule, ...(inputs.surcharge_overrides[key] || {}) } : inputs.manual_surcharges[manualIdx];
      const { error, data } = readSurchargeFields(change.fields || {}, base);
      if (error) throw httpError(400, error);
      if (rule) inputs.surcharge_overrides[key] = data;
      else inputs.manual_surcharges[manualIdx] = { ...inputs.manual_surcharges[manualIdx], ...data };
      note = `Changed ${key} to ${data.type === 'percentage' ? `${data.value}%` : `₹${data.value}`}`;
    } else {
      throw httpError(400, 'Unknown change');
    }
  }

  const current = snapshotOf(booking);
  const q = P.quoteFromInputs(inputs);
  const snapshot = {
    ...current, inputs, lines: q.lines, subtotal: q.subtotal, discount: q.discount_amount,
    taxable_total: q.taxable_total, gst_amount: q.gst_amount, total: q.total, repriced_at: new Date().toISOString(),
  };
  const prev = revisionOf(booking);
  const revision = {
    status: 'pending',
    proposed_at: new Date().toISOString(),
    proposed_by: actor?.id || null,
    before_total: Number(booking.total_amount),
    after_total: q.total,
    surcharges_before: P.parseJson(booking.surcharge_details) || [],
    surcharges_after: q.surcharges,
    surcharge_amount: q.surcharge_total,
    changes: [...((prev && prev.status === 'pending' && prev.changes) || []), { at: new Date().toISOString(), by: actor?.id || null, op: change.op, note }],
    snapshot,
  };
  await booking.update({ price_revision: revision });
  await P.logPricingAudit({
    entity_type: 'booking_surcharge', entity_id: booking.id, zone_id: booking.geofence_id || null,
    action: change.op === 'add' ? 'create' : (change.op === 'remove' ? 'delete' : 'update'),
    before: { total: revision.before_total, surcharges: revision.surcharges_before },
    after: { total: revision.after_total, surcharges: revision.surcharges_after },
    actor_id: actor?.id || null, note: `${note} — awaiting customer acceptance`,
  });
  // Tell the customer to review the new total before paying.
  require('./notification.service').notifyUser(booking.customer_id, {
    title: 'Updated price for your booking',
    body: `The total for booking ${booking.booking_number} is now ₹${q.total.toFixed(0)}. Please review and accept it before paying.`,
    type: 'info', data: { booking_id: booking.id, price_revision: true },
  }).catch(() => {});
  return revision;
}

// Customer accepts: the revised price becomes the booking's price.
async function acceptRevision(booking, actor, expectedTotal) {
  const rev = revisionOf(booking);
  if (!rev || rev.status !== 'pending') throw httpError(409, 'There is no price change waiting for you on this booking', { code: 'NO_REVISION' });
  if (booking.payment_status !== 'pending') throw httpError(409, 'This booking is already paid', { code: 'NOT_EDITABLE' });
  if (expectedTotal !== undefined && expectedTotal !== null && expectedTotal !== '' && Math.abs(Number(expectedTotal) - rev.after_total) > 1) {
    throw httpError(409, `The revised total is ₹${rev.after_total.toFixed(0)}. Please review it and accept again.`, { code: 'PRICE_CHANGED', after_total: rev.after_total });
  }
  const q = rev.snapshot;
  const surchargeLines = rev.surcharges_after || [];
  await booking.update({
    pricing_snapshot: q,
    total_amount: rev.after_total,
    surcharge_amount: rev.surcharge_amount,
    surcharge_details: surchargeLines.length ? surchargeLines : null,
    price_revision: { ...rev, status: 'accepted', accepted_at: new Date().toISOString(), accepted_by: actor?.id || null, snapshot: undefined },
  });
  await P.logPricingAudit({
    entity_type: 'booking_surcharge', entity_id: booking.id, zone_id: booking.geofence_id || null, action: 'accept',
    before: { total: rev.before_total }, after: { total: rev.after_total }, actor_id: actor?.id || null,
    note: 'Customer accepted the revised total',
  });
  return { total: rev.after_total };
}

// Customer declines: the booking keeps its original price; ops are told.
async function declineRevision(booking, actor) {
  const rev = revisionOf(booking);
  if (!rev || rev.status !== 'pending') throw httpError(409, 'There is no price change waiting for you on this booking', { code: 'NO_REVISION' });
  await booking.update({ price_revision: { ...rev, status: 'declined', declined_at: new Date().toISOString(), snapshot: undefined } });
  await P.logPricingAudit({
    entity_type: 'booking_surcharge', entity_id: booking.id, zone_id: booking.geofence_id || null, action: 'decline',
    before: { total: rev.before_total }, after: { total: rev.after_total }, actor_id: actor?.id || null,
    note: 'Customer declined the revised total — original price kept',
  });
  require('./notification.service').notifyAdmins({
    title: 'Surcharge declined',
    body: `The customer declined the revised total (₹${Number(rev.after_total).toFixed(0)}) on booking ${booking.booking_number}. The original price stands.`,
    type: 'warning', data: { booking_id: booking.id },
  }).catch(() => {});
}

// Payments must not start while a revised total awaits the customer.
async function assertBookingPayable(bookingId) {
  const { Booking } = require('../models');
  const b = await Booking.findByPk(bookingId, { attributes: ['id', 'price_revision'] });
  const rev = b && revisionOf(b);
  if (rev && rev.status === 'pending') {
    throw httpError(409, `The price of this booking was updated to ₹${Number(rev.after_total).toFixed(0)}. Please review and accept it before paying.`, { code: 'PRICE_REVISION_PENDING' });
  }
}

module.exports = {
  NOT_SERVICEABLE, normPincode, zoneForPincode, resolveZone,
  loadAddonLines, loadProductLines, catalogueService, priceBooking, publicQuote,
  commitBookingProducts, releaseBookingProducts,
  editableReason, proposeSurchargeChange, acceptRevision, declineRevision, assertBookingPayable,
  snapshotOf, revisionOf,
};
