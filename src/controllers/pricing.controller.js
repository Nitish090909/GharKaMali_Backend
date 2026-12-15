// ─────────────────────────────────────────────────────────────────────────────
// One-time service pricing API — public config/quote for the website & app,
// admin per-zone pricing tables, vermicompost prices, surcharges and audit.
// All math lives in services/oneTimePricing.js (shared with createBooking and
// manual invoices) so every channel prices a visit identically.
// ─────────────────────────────────────────────────────────────────────────────
const P = require('../services/oneTimePricing');

const NOT_SERVICEABLE = "We don't serve this address yet. Please choose a supported service area or contact support.";
const isYmd = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

const fail = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err.httpStatus) return fail(res, err.httpStatus, err.message);
    console.error('[pricing]', err);
    fail(res, 500, err.message);
  }
};

async function loadZone(id, { activeOnly = true } = {}) {
  const { Geofence } = require('../models');
  const zid = parseInt(id, 10);
  if (!Number.isInteger(zid) || zid <= 0) return null;
  const zone = await Geofence.findByPk(zid);
  if (!zone || (activeOnly && !zone.is_active)) return null;
  return zone;
}

// Surcharge rows a customer may see for a zone (active, not already ended).
function publicSurcharges(all, zoneId) {
  const today = P.todayIST();
  return all
    .filter((s) => P.surchargeApplies(s, zoneId, null) && !(s.ends_on && String(s.ends_on).slice(0, 10) < today))
    .map((s) => ({
      id: s.id, name: s.name, reason: s.reason || null, type: s.type, value: Number(s.value),
      starts_on: s.starts_on || null, ends_on: s.ends_on || null,
    }));
}

function surchargeStatus(s) {
  if (!s.is_active) return 'disabled';
  const today = P.todayIST();
  if (s.ends_on && String(s.ends_on).slice(0, 10) < today) return 'expired';
  if (s.starts_on && String(s.starts_on).slice(0, 10) > today) return 'scheduled';
  return 'active';
}

// ── PUBLIC ───────────────────────────────────────────────────────────────────

const bookingPricing = () => require('../services/bookingPricing.service');

// Zone from ?geofence_id= | ?pincode=&locality= | ?lat=&lng= (same rules as checkout).
async function zoneFromRequest(src) {
  const where = await bookingPricing().resolveZone({
    geofence_id: src.geofence_id, zone_id: src.zone_id, pincode: src.pincode, locality: src.locality,
    lat: src.lat ?? src.latitude, lng: src.lng ?? src.longitude,
  });
  return where;
}

// Catalogue services bookable on their own (service_type with catalogue pricing).
async function standaloneServices() {
  const { AddOnService } = require('../models');
  const types = require('../config/serviceTypes');
  const out = [];
  for (const [slug, def] of Object.entries(types.SERVICE_TYPES)) {
    if (def.pricing !== 'catalogue') continue;
    const row = await AddOnService.findOne({ where: { service_key: def.service_key, is_active: true }, order: [['id', 'ASC']] });
    if (!row) continue;
    out.push({
      service_type: slug, name: def.name, addon_id: row.id,
      price: Number(row.standalone_price) > 0 ? Number(row.standalone_price) : Number(row.price),
      addon_price: Number(row.price), description: row.description || null, terms: row.terms || null,
    });
  }
  return out;
}

// GET /pricing/one-time?geofence_id= (or pincode / lat,lng) → the zone's
// price table, vermicompost packs, add-on rules and surcharges.
exports.getOneTimePricing = handle(async (req, res) => {
  const where = await zoneFromRequest(req.query);
  const zone = where.zone;
  if (!zone) return fail(res, 404, NOT_SERVICEABLE, { code: where.ambiguous ? 'ZONE_AMBIGUOUS' : 'ZONE_NOT_SERVICEABLE', candidates: where.candidates });
  await require('../services/hsnMaster.service').ready();
  const pricing = P.zonePricing(zone);
  const surcharges = publicSurcharges(await P.getActiveSurcharges(), zone.id);
  const vtax = P.vermicompostTax();
  res.json({
    success: true,
    data: {
      zone: { id: zone.id, name: zone.name, city: zone.city, source: where.source },
      pricing_model: 'slab',
      slabs: pricing.slabs,                 // exact price per plant-count range
      min_plants: pricing.min_plants,       // 1
      default_plants: pricing.base_plants,  // 10
      max_plants: pricing.max_plants,       // above this → custom quote
      // Older builds compute base_price + Σ intervals; these reproduce the slab prices exactly.
      base_price: pricing.base_price,
      base_plants: pricing.base_plants,
      intervals: P.legacyIntervals(pricing),
      vermicompost: pricing.vermicompost,
      vermicompost_gst_rate: vtax.gst_rate / 100,   // 0 — unbranded vermicompost is exempt
      vermicompost_hsn: vtax.hsn,
      surcharges,
      gst_rate: P.GST_RATE,
      coupon_pre_tax: true,                 // coupons come off before GST
      standalone_services: await standaloneServices(),
    },
  });
});

// POST /pricing/one-time/quote
// { geofence_id | pincode(+locality) | lat,lng, plant_count, vermicompost_kg,
//   scheduled_date, addons:[{addon_id,quantity}], products:[{product_id,quantity}],
//   service_type?, coupon_code? }
exports.quoteOneTime = handle(async (req, res) => {
  const b = req.body || {};
  try {
    const priced = await bookingPricing().priceBooking({
      geofence_id: b.geofence_id, zone_id: b.zone_id, pincode: b.pincode, locality: b.locality,
      lat: b.lat ?? b.service_latitude, lng: b.lng ?? b.service_longitude,
      plant_count: b.plant_count, vermicompost_kg: b.vermicompost_kg,
      addons: b.addons, products: b.products, service_type: b.service_type, customer_notes: b.customer_notes,
      date: isYmd(b.scheduled_date) ? b.scheduled_date : P.todayIST(),
      coupon_code: b.coupon_code, requireCoupon: false,
    });
    res.json({ success: true, data: bookingPricing().publicQuote(priced) });
  } catch (e) {
    if (e.body && e.body.code === 'CUSTOM_QUOTE') {
      return res.json({ success: true, data: { custom_quote: true, max_plants: e.body.max_plants, plants: e.body.plants, message: e.message } });
    }
    if (e.httpStatus) return fail(res, e.httpStatus, e.message, e.body || {});
    throw e;
  }
});

// GET /pricing/plant-slabs — legacy view for app builds that add
// zone.base_price + slab.extra. One row per price range.
exports.legacyPlantSlabs = handle(async (req, res) => {
  const zone = await loadZone(req.query.geofence_id || req.query.zone_id);
  const pricing = P.zonePricing(zone || {});
  res.json({
    success: true,
    data: { base_covers: pricing.base_plants, base_price: pricing.base_price, max_auto_plants: pricing.max_plants, slabs: P.legacySlabs(pricing) },
  });
});

// POST /pricing/one-time/custom-quote — "Request custom quote" (> 200 plants)
// from the app or website. Recorded as a sales lead (admin → Leads) and as a
// contact message. Logged-in customers need not repeat name/phone.
exports.requestCustomQuote = handle(async (req, res) => {
  const { Lead, ContactMessage, User } = require('../models');
  const b = req.body || {};
  let name = String(b.name || '').trim();
  let phone = String(b.phone || '').replace(/[\s-]/g, '').replace(/^(\+?91|0)/, '');
  if (req.user) {
    const u = await User.findByPk(req.user.id, { attributes: ['name', 'phone', 'email'] });
    if (!name) name = u?.name || '';
    if (!phone) phone = u?.phone || '';
  }
  if (!name || name.length > 100) return fail(res, 400, 'Please tell us your name');
  if (!/^[6-9]\d{9}$/.test(phone)) return fail(res, 400, 'Enter a valid 10-digit mobile number so we can call you back');
  const plants = parseInt(b.plant_count, 10);
  if (!Number.isInteger(plants) || plants < 1 || plants > 100000) return fail(res, 400, 'plant_count must be a whole number');
  const where = await zoneFromRequest(b).catch(() => ({ zone: null }));
  const zone = where.zone;
  const city = String(b.city || zone?.city || '').trim().slice(0, 120) || null;
  const source = ['app', 'website'].includes(b.source) ? b.source : (req.headers['x-client'] || 'app');
  const notes = String(b.notes || b.message || '').trim().slice(0, 1000);
  const service = `One-time plant care — custom quote (${plants} plants)`;
  const crypto = require('crypto');
  const lead = await Lead.create({
    sheet_key: `app:${crypto.randomBytes(9).toString('hex')}`,
    name: name.slice(0, 200), phone, email: b.email ? String(b.email).slice(0, 200) : null,
    city, service, source: `${String(source).slice(0, 40)} custom quote`,
    sheet_date: new Date(),
    raw: JSON.stringify({
      plant_count: plants, address: b.address || null, pincode: b.pincode || null,
      zone_id: zone?.id || null, zone_name: zone?.name || null, notes: notes || null,
      customer_id: req.user?.id || null, requested_via: source,
    }),
    status: 'new',
  });
  await ContactMessage.create({
    name: name.slice(0, 100), phone, email: b.email || null, geofence_id: zone?.id || null,
    message: `${service}.${b.address ? ` Address: ${String(b.address).slice(0, 300)}.` : ''}${notes ? ` ${notes}` : ''}`,
  }).catch(() => {});
  require('../services/notification.service').notifyAdmins({
    title: 'Custom quote requested',
    body: `${name} (${phone}) wants a quote for ${plants} plants${zone ? ` in ${zone.name}` : ''}.`,
    type: 'info', data: { lead_id: lead.id },
  }).catch(() => {});
  res.status(201).json({ success: true, message: 'Thanks! Our team will call you with a quote shortly.', data: { lead_id: lead.id } });
});

// GET /serviceability/pincode/:pincode?locality=
exports.checkPincode = handle(async (req, res) => {
  const pin = bookingPricing().normPincode(req.params.pincode || req.query.pincode);
  if (!pin) return fail(res, 400, 'Enter a valid 6-digit pincode');
  const r = await bookingPricing().zoneForPincode(pin, req.query.locality);
  const zone = r.zone;
  res.json({
    success: true,
    data: {
      pincode: pin,
      serviceable: !!zone,
      mapped: !!r.mapped,
      ambiguous: !!r.ambiguous,
      zone: zone ? { id: zone.id, name: zone.name, city: zone.city } : null,
      candidates: r.candidates || [],
      message: zone ? null : (r.ambiguous
        ? 'This pincode is served by more than one area — pick your locality.'
        : NOT_SERVICEABLE),
    },
  });
});

// ── ADMIN: per-zone pricing ──────────────────────────────────────────────────

const zoneView = (z) => {
  const p = P.zonePricing(z);
  return {
    id: z.id, name: z.name, city: z.city, state: z.state, is_active: z.is_active,
    slabs: p.slabs, min_plants: p.min_plants, max_plants: p.max_plants,
    vermicompost: p.vermicompost,
    uses_default_slabs: p.uses_default_slabs, uses_default_vermicompost: p.uses_default_vermicompost,
    base_price: p.base_price, // derived (price at 10 plants) — not editable here
  };
};

// GET /admin/pricing/one-time/zones
exports.listZonePricing = handle(async (req, res) => {
  const { Geofence } = require('../models');
  const zones = await Geofence.findAll({ order: [['city', 'ASC'], ['name', 'ASC']] });
  res.json({
    success: true,
    data: { zones: zones.map(zoneView), defaults: { slabs: P.DEFAULT_SLABS, vermicompost: P.DEFAULT_VERMICOMPOST } },
  });
});

// PUT /admin/pricing/one-time/zones/:id
//   { slabs?, vermicompost?, copied_from_zone_id?, reset_to_default? }
// copied_from_zone_id with no slabs/vermicompost copies the source zone's
// WHOLE table (slab prices + vermicompost). reset_to_default: back to the
// approved default slab table. Applies to new quotes and bookings only.
exports.updateZonePricing = handle(async (req, res) => {
  const { sequelize } = require('../models');
  const zone = await loadZone(req.params.id, { activeOnly: false });
  if (!zone) return fail(res, 404, 'Zone not found');
  const { slabs, vermicompost, copied_from_zone_id, reset_to_default } = req.body || {};
  const before = zoneView(zone);

  let src = null;
  if (copied_from_zone_id) {
    src = await loadZone(copied_from_zone_id, { activeOnly: false });
    if (!src) return fail(res, 404, 'The zone to copy from was not found');
    if (src.id === zone.id) return fail(res, 400, 'Pick a different zone to copy from');
  }
  const srcView = src ? P.zonePricing(src) : null;

  let newSlabs;            // undefined = keep, null = default table
  if (reset_to_default) newSlabs = null;
  else if (slabs !== undefined) newSlabs = P.normalizeSlabs(slabs);
  else if (srcView) newSlabs = srcView.uses_default_slabs ? null : srcView.slabs;

  let newVc;
  if (vermicompost !== undefined) newVc = P.normalizeVermicompost(vermicompost);
  else if (srcView) newVc = srcView.vermicompost;

  if (newSlabs === undefined && newVc === undefined) return fail(res, 400, 'Send slabs and/or vermicompost (or copied_from_zone_id)');
  const err = (newSlabs ? P.validateSlabs(newSlabs) : null) || (newVc ? P.validateVermicompost(newVc) : null);
  if (err) return fail(res, 400, err);

  const patch = {};
  if (newSlabs !== undefined) patch.plant_price_slabs = newSlabs;
  if (newVc !== undefined) patch.vermicompost_prices = newVc;
  const note = src
    ? `Whole price table copied from ${src.name} (#${src.id})`
    : (reset_to_default ? 'Reset to the default slab table' : null);
  await sequelize.transaction(async (t) => {
    await zone.update(patch, { transaction: t });
    await P.logPricingAudit({
      entity_type: 'zone_pricing', entity_id: zone.id, zone_id: zone.id,
      action: src ? 'copy' : 'update',
      before: { slabs: before.slabs, vermicompost: before.vermicompost, uses_default_slabs: before.uses_default_slabs },
      after: { slabs: P.zonePricing(zone).slabs, vermicompost: P.zonePricing(zone).vermicompost, uses_default_slabs: newSlabs === null },
      actor_id: req.user?.id, note,
    }, { transaction: t });
  });
  res.json({ success: true, message: `Pricing saved for ${zone.name}. It applies to new quotes and bookings only.`, data: zoneView(zone) });
});

// POST /admin/pricing/one-time/vermicompost/apply-all { vermicompost, zone_ids? }
// Keep compost prices uniform: copy one set of prices to all (or chosen) zones.
exports.applyVermicompostToZones = handle(async (req, res) => {
  const { Geofence, sequelize } = require('../models');
  const vc = P.normalizeVermicompost(req.body?.vermicompost);
  const err = P.validateVermicompost(vc);
  if (err) return fail(res, 400, err);
  const ids = Array.isArray(req.body?.zone_ids) ? req.body.zone_ids.map(Number).filter(Boolean) : null;
  const zones = await Geofence.findAll(ids ? { where: { id: ids } } : {});
  await sequelize.transaction(async (t) => {
    for (const z of zones) {
      const before = P.zonePricing(z).vermicompost;
      await z.update({ vermicompost_prices: vc }, { transaction: t });
      await P.logPricingAudit({
        entity_type: 'zone_pricing', entity_id: z.id, zone_id: z.id, action: 'update',
        before: { vermicompost: before }, after: { vermicompost: vc },
        actor_id: req.user?.id, note: 'Vermicompost prices applied across zones',
      }, { transaction: t });
    }
  });
  res.json({ success: true, message: `Vermicompost prices applied to ${zones.length} zone(s)` });
});

// GET /admin/pricing/audit?entity_type=&entity_id=&zone_id=&limit=
exports.getPricingAudit = handle(async (req, res) => {
  const { PricingAudit, User } = require('../models');
  const where = {};
  if (req.query.entity_type) where.entity_type = String(req.query.entity_type);
  if (req.query.entity_id) where.entity_id = parseInt(req.query.entity_id, 10);
  if (req.query.zone_id) where.zone_id = parseInt(req.query.zone_id, 10);
  const limit = Math.min(500, parseInt(req.query.limit, 10) || 100);
  const rows = await PricingAudit.findAll({
    where, limit, order: [['created_at', 'DESC'], ['id', 'DESC']],
    include: [{ model: User, as: 'actor', attributes: ['id', 'name', 'email'] }],
  });
  res.json({
    success: true,
    data: rows.map((r) => {
      const o = r.get({ plain: true });
      return { ...o, before_value: P.parseJson(o.before_value), after_value: P.parseJson(o.after_value) };
    }),
  });
});

// ── ADMIN: surcharges ────────────────────────────────────────────────────────

const surchargeView = (s) => {
  const o = s.get ? s.get({ plain: true }) : s;
  return { ...o, value: Number(o.value), zone_ids: P.parseJson(o.zone_ids) || [], status: surchargeStatus(o) };
};

async function readSurchargeBody(body, existing = null) {
  const { Geofence } = require('../models');
  const pick = (k) => (body[k] !== undefined ? body[k] : existing?.[k]);
  const name = String(pick('name') || '').trim();
  const reason = String(pick('reason') || '').trim() || null;
  const type = pick('type');
  const value = Number(pick('value'));
  const zone_scope = pick('zone_scope') || 'all';
  const zone_ids = zone_scope === 'selected'
    ? [...new Set((P.parseJson(pick('zone_ids')) || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    : null;
  const starts_on = pick('starts_on') || null;
  const ends_on = pick('ends_on') || null;
  const is_active = pick('is_active') === undefined ? true : !!pick('is_active');

  if (!name) return { error: 'Give the surcharge a name (e.g. Peak demand)' };
  if (name.length > 100) return { error: 'Name must be 100 characters or fewer' };
  if (reason && reason.length > 255) return { error: 'Reason must be 255 characters or fewer' };
  if (!['fixed', 'percentage'].includes(type)) return { error: "Type must be 'fixed' (₹) or 'percentage' (%)" };
  if (!Number.isFinite(value) || value <= 0) return { error: 'Amount must be more than 0' };
  if (type === 'percentage' && value > 100) return { error: 'A percentage surcharge cannot be more than 100%' };
  if (!['all', 'selected'].includes(zone_scope)) return { error: "Zones must be 'all' or 'selected'" };
  if (zone_scope === 'selected') {
    if (!zone_ids.length) return { error: 'Pick at least one zone, or apply to all zones' };
    const found = await Geofence.count({ where: { id: zone_ids } });
    if (found !== zone_ids.length) return { error: 'One or more selected zones no longer exist' };
  }
  if (starts_on && !isYmd(String(starts_on))) return { error: 'Start date must be YYYY-MM-DD' };
  if (ends_on && !isYmd(String(ends_on))) return { error: 'End date must be YYYY-MM-DD' };
  if (starts_on && ends_on && String(ends_on) < String(starts_on)) return { error: 'End date is before the start date' };
  return { data: { name, reason, type, value: P.round2(value), zone_scope, zone_ids, starts_on, ends_on, is_active } };
}

// GET /admin/surcharges
exports.listSurcharges = handle(async (req, res) => {
  const { Surcharge } = require('../models');
  const rows = await Surcharge.findAll({ order: [['is_active', 'DESC'], ['id', 'DESC']] });
  res.json({ success: true, data: rows.map(surchargeView) });
});

// POST /admin/surcharges
exports.createSurcharge = handle(async (req, res) => {
  const { Surcharge } = require('../models');
  const { error, data } = await readSurchargeBody(req.body || {});
  if (error) return fail(res, 400, error);
  const row = await Surcharge.create({ ...data, created_by: req.user?.id, updated_by: req.user?.id });
  P.invalidateSurchargeCache();
  await P.logPricingAudit({ entity_type: 'surcharge', entity_id: row.id, action: 'create', after: surchargeView(row), actor_id: req.user?.id });
  res.status(201).json({ success: true, message: 'Surcharge created', data: surchargeView(row) });
});

// PUT /admin/surcharges/:id  (also used to enable / disable)
exports.updateSurcharge = handle(async (req, res) => {
  const { Surcharge } = require('../models');
  const row = await Surcharge.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'Surcharge not found');
  const before = surchargeView(row);
  const { error, data } = await readSurchargeBody(req.body || {}, before);
  if (error) return fail(res, 400, error);
  await row.update({ ...data, updated_by: req.user?.id });
  P.invalidateSurchargeCache();
  const onlyToggle = Object.keys(req.body || {}).every((k) => k === 'is_active');
  const action = onlyToggle ? (data.is_active ? 'enable' : 'disable') : 'update';
  await P.logPricingAudit({ entity_type: 'surcharge', entity_id: row.id, action, before, after: surchargeView(row), actor_id: req.user?.id });
  res.json({ success: true, message: action === 'update' ? 'Surcharge updated' : `Surcharge ${action}d`, data: surchargeView(row) });
});

// DELETE /admin/surcharges/:id
exports.deleteSurcharge = handle(async (req, res) => {
  const { Surcharge } = require('../models');
  const row = await Surcharge.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'Surcharge not found');
  const before = surchargeView(row);
  await row.destroy();
  P.invalidateSurchargeCache();
  await P.logPricingAudit({ entity_type: 'surcharge', entity_id: before.id, action: 'delete', before, actor_id: req.user?.id });
  res.json({ success: true, message: 'Surcharge removed. Existing bookings keep the surcharge they were charged.' });
});

// ── ADMIN: pincode / locality → zone map (Pricing Spec §10) ─────────────────

const pinView = (r) => {
  const o = r.get ? r.get({ plain: true }) : r;
  return { ...o, zone: o.zone ? { id: o.zone.id, name: o.zone.name, city: o.zone.city } : undefined };
};

// GET /admin/zone-pincodes?geofence_id=&pincode=
exports.listZonePincodes = handle(async (req, res) => {
  const { ZonePincode, Geofence } = require('../models');
  const where = {};
  if (req.query.geofence_id) where.geofence_id = parseInt(req.query.geofence_id, 10);
  if (req.query.pincode) where.pincode = String(req.query.pincode).trim();
  const rows = await ZonePincode.findAll({
    where, order: [['pincode', 'ASC'], ['locality', 'ASC']], limit: 5000,
    include: [{ model: Geofence, as: 'zone', attributes: ['id', 'name', 'city'] }],
  });
  res.json({ success: true, data: rows.map(pinView) });
});

// POST /admin/zone-pincodes
//   { geofence_id, pincode, locality? }  or  { geofence_id, pincodes: ['201301', …] }
exports.createZonePincodes = handle(async (req, res) => {
  const { ZonePincode } = require('../models');
  const b = req.body || {};
  const zone = await loadZone(b.geofence_id, { activeOnly: false });
  if (!zone) return fail(res, 404, 'Zone not found');
  const list = Array.isArray(b.pincodes) ? b.pincodes : [b.pincode];
  const locality = b.locality ? String(b.locality).trim().slice(0, 120) : null;
  const pins = [...new Set(list.map((p) => bookingPricing().normPincode(p)))];
  if (!pins.length || pins.includes(null)) return fail(res, 400, 'Every pincode must be a valid 6-digit Indian pincode');
  const created = [];
  const skipped = [];
  for (const pincode of pins) {
    const dup = await ZonePincode.findOne({ where: { pincode, geofence_id: zone.id, locality } });
    if (dup) { skipped.push(pincode); continue; }
    created.push(await ZonePincode.create({ pincode, locality, geofence_id: zone.id, is_active: true, created_by: req.user?.id }));
  }
  if (created.length) {
    await P.logPricingAudit({
      entity_type: 'zone_pincode', entity_id: zone.id, zone_id: zone.id, action: 'create',
      after: { pincodes: created.map((c) => c.pincode), locality }, actor_id: req.user?.id,
      note: `${created.length} pincode(s) mapped to ${zone.name}`,
    });
  }
  res.status(201).json({ success: true, message: `${created.length} pincode(s) mapped to ${zone.name}${skipped.length ? `, ${skipped.length} already mapped` : ''}`, data: { created: created.map(pinView), skipped } });
});

// PUT /admin/zone-pincodes/:id { geofence_id?, locality?, is_active? }
exports.updateZonePincode = handle(async (req, res) => {
  const { ZonePincode } = require('../models');
  const row = await ZonePincode.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'Mapping not found');
  const before = pinView(row);
  const b = req.body || {};
  const patch = {};
  if (b.geofence_id !== undefined) {
    const zone = await loadZone(b.geofence_id, { activeOnly: false });
    if (!zone) return fail(res, 404, 'Zone not found');
    patch.geofence_id = zone.id;
  }
  if (b.locality !== undefined) patch.locality = b.locality ? String(b.locality).trim().slice(0, 120) : null;
  if (b.is_active !== undefined) patch.is_active = !!b.is_active;
  await row.update(patch);
  await P.logPricingAudit({ entity_type: 'zone_pincode', entity_id: row.id, zone_id: row.geofence_id, action: 'update', before, after: pinView(row), actor_id: req.user?.id });
  res.json({ success: true, data: pinView(row) });
});

// DELETE /admin/zone-pincodes/:id
exports.deleteZonePincode = handle(async (req, res) => {
  const { ZonePincode } = require('../models');
  const row = await ZonePincode.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'Mapping not found');
  const before = pinView(row);
  await row.destroy();
  await P.logPricingAudit({ entity_type: 'zone_pincode', entity_id: before.id, zone_id: before.geofence_id, action: 'delete', before, actor_id: req.user?.id });
  res.json({ success: true, message: 'Pincode mapping removed' });
});

// ── ADMIN: GST / HSN / SAC master ────────────────────────────────────────────

const HSN_RATES = [0, 5, 12, 18, 28, 40];
function readHsnBody(b, existing = {}) {
  const pick = (k) => (b[k] !== undefined ? b[k] : existing[k]);
  const code = String(pick('code') || '').trim();
  const description = String(pick('description') || '').trim();
  const kind = pick('kind') || 'goods';
  const rateRaw = pick('gst_rate');
  const gst_rate = rateRaw === null || rateRaw === undefined || rateRaw === '' ? null : Number(rateRaw);
  if (!/^\d{4,8}$/.test(code)) return { error: 'Code must be a 4–8 digit HSN/SAC number' };
  if (!description || description.length > 200) return { error: 'Description is required (max 200 characters)' };
  if (!['goods', 'service'].includes(kind)) return { error: "kind must be 'goods' or 'service'" };
  if (gst_rate !== null && !HSN_RATES.includes(gst_rate)) return { error: `gst_rate must be one of ${HSN_RATES.join(', ')} (or empty for no fixed rate)` };
  const list = (k) => {
    const v = pick(k);
    if (v === null || v === undefined) return null;
    return (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean).join(',') || null;
  };
  return {
    data: {
      code, description, kind, gst_rate,
      unit: pick('unit') ? String(pick('unit')).slice(0, 20) : null,
      keywords: list('keywords'), applies_to: list('applies_to'),
      sort_order: Number.isFinite(Number(pick('sort_order'))) ? Number(pick('sort_order')) : 100,
      is_active: pick('is_active') === undefined ? true : !!pick('is_active'),
    },
  };
}

// GET /admin/hsn-master
exports.listHsnMaster = handle(async (req, res) => {
  const hsn = require('../services/hsnMaster.service');
  await hsn.ready({ force: true });
  const { HsnMaster } = require('../models');
  const rows = await HsnMaster.findAll({ order: [['sort_order', 'ASC'], ['id', 'ASC']] });
  res.json({
    success: true,
    data: rows,
    meta: {
      applies_to_keys: ['service:default', 'service:<service_type slug>', 'goods:vermicompost', 'line:surcharge', 'line:addon', 'invoice:makeover'],
      service_types: Object.keys(require('../config/serviceTypes').SERVICE_TYPES),
    },
  });
});

// POST /admin/hsn-master
exports.createHsn = handle(async (req, res) => {
  const { HsnMaster } = require('../models');
  const { error, data } = readHsnBody(req.body || {});
  if (error) return fail(res, 400, error);
  if (await HsnMaster.findOne({ where: { code: data.code } })) return fail(res, 409, `HSN/SAC ${data.code} already exists — edit it instead`);
  const row = await HsnMaster.create({ ...data, updated_by: req.user?.id });
  await require('../services/hsnMaster.service').ready({ force: true });
  await P.logPricingAudit({ entity_type: 'hsn_master', entity_id: row.id, action: 'create', after: row.get({ plain: true }), actor_id: req.user?.id });
  res.status(201).json({ success: true, data: row });
});

// PUT /admin/hsn-master/:id
exports.updateHsn = handle(async (req, res) => {
  const { HsnMaster } = require('../models');
  const row = await HsnMaster.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'HSN/SAC row not found');
  const before = row.get({ plain: true });
  const { error, data } = readHsnBody(req.body || {}, before);
  if (error) return fail(res, 400, error);
  if (data.code !== before.code && await HsnMaster.findOne({ where: { code: data.code } })) return fail(res, 409, `HSN/SAC ${data.code} already exists`);
  await row.update({ ...data, updated_by: req.user?.id });
  await require('../services/hsnMaster.service').ready({ force: true });
  await P.logPricingAudit({ entity_type: 'hsn_master', entity_id: row.id, action: 'update', before, after: row.get({ plain: true }), actor_id: req.user?.id });
  res.json({ success: true, message: 'Saved. New invoices use it; already-charged GST rates on bookings/orders do not change.', data: row });
});

// DELETE /admin/hsn-master/:id → deactivate (codes stay on record)
exports.deactivateHsn = handle(async (req, res) => {
  const { HsnMaster } = require('../models');
  const row = await HsnMaster.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'HSN/SAC row not found');
  await row.update({ is_active: false, updated_by: req.user?.id });
  await require('../services/hsnMaster.service').ready({ force: true });
  await P.logPricingAudit({ entity_type: 'hsn_master', entity_id: row.id, action: 'disable', before: { is_active: true }, after: { is_active: false }, actor_id: req.user?.id });
  res.json({ success: true, message: `${row.code} deactivated` });
});

// GET /admin/hsn-master/unmapped-products — active products with no HSN of
// their own or from their category (invoice falls back to a name guess / none).
exports.unmappedProducts = handle(async (req, res) => {
  const { Product, ProductCategory } = require('../models');
  const hsn = require('../services/hsnMaster.service');
  await hsn.ready();
  const rows = await Product.findAll({
    where: { is_active: true },
    attributes: ['id', 'name', 'hsn_code', 'gst_rate', 'category_id'],
    include: [{ model: ProductCategory, as: 'category', attributes: ['id', 'name', 'hsn_code', 'gst_rate'] }],
    order: [['name', 'ASC']],
  });
  const data = rows
    .map((p) => ({ p, r: hsn.productHsn(p) }))
    .filter(({ r }) => r.source === 'keyword' || r.source === 'none')
    .map(({ p, r }) => ({
      id: p.id, name: p.name, category: p.category?.name || null,
      guessed_hsn: r.hsn || null, source: r.source, effective_gst_rate: hsn.productGst(p),
    }));
  res.json({ success: true, data, total: data.length });
});

// ── Booking-specific surcharges (Pricing Spec §11) ───────────────────────────

async function loadBooking(id) {
  const { Booking } = require('../models');
  const bid = parseInt(id, 10);
  return Number.isInteger(bid) && bid > 0 ? Booking.findByPk(bid) : null;
}

function surchargeState(b) {
  const bp = bookingPricing();
  const snap = bp.snapshotOf(b);
  const rev = bp.revisionOf(b);
  const { snapshot, ...revision } = rev || {};
  const pendingLines = rev && rev.status === 'pending' && snapshot ? snapshot.lines : null;
  return {
    booking_id: b.id,
    booking_number: b.booking_number,
    payment_status: b.payment_status,
    editable: !bp.editableReason(b),
    not_editable_reason: bp.editableReason(b),
    total: Number(b.total_amount),
    surcharges: P.parseJson(b.surcharge_details) || [],
    lines: snap?.lines || null,
    price_revision: rev ? { ...revision, lines: pendingLines } : null,
  };
}

// GET /admin/bookings/:id/surcharges
exports.getBookingSurcharges = handle(async (req, res) => {
  const b = await loadBooking(req.params.id);
  if (!b) return fail(res, 404, 'Booking not found');
  res.json({ success: true, data: surchargeState(b) });
});

const changeBookingSurcharge = (op) => handle(async (req, res) => {
  const b = await loadBooking(req.params.id);
  if (!b) return fail(res, 404, 'Booking not found');
  try {
    await bookingPricing().proposeSurchargeChange(b, { op, key: req.params.key, fields: req.body || {} }, req.user);
  } catch (e) {
    if (e.httpStatus) return fail(res, e.httpStatus, e.message, e.body || {});
    throw e;
  }
  await b.reload();
  res.status(op === 'add' ? 201 : 200).json({
    success: true,
    message: 'Saved. The customer must accept the revised total before paying.',
    data: surchargeState(b),
  });
});
// POST   /admin/bookings/:id/surcharges        { name, reason?, type, value }
// PUT    /admin/bookings/:id/surcharges/:key   { name?, reason?, type?, value? }  (override)
// DELETE /admin/bookings/:id/surcharges/:key
exports.addBookingSurcharge = changeBookingSurcharge('add');
exports.overrideBookingSurcharge = changeBookingSurcharge('override');
exports.removeBookingSurcharge = changeBookingSurcharge('remove');

// Customer view of the pending price change: GET /bookings/:id/price-revision
exports.getPriceRevision = handle(async (req, res) => {
  const b = await loadBooking(req.params.id);
  if (!b || b.customer_id !== req.user.id) return fail(res, 404, 'Booking not found');
  const rev = bookingPricing().revisionOf(b);
  if (!rev) return res.json({ success: true, data: { status: 'none' } });
  res.json({
    success: true,
    data: {
      status: rev.status,
      before_total: rev.before_total,
      after_total: rev.after_total,
      surcharges_before: rev.surcharges_before,
      surcharges_after: rev.surcharges_after,
      lines: rev.status === 'pending' ? rev.snapshot?.lines || null : null,
      proposed_at: rev.proposed_at,
    },
  });
});

// POST /bookings/:id/price-revision/accept { expected_total? }
exports.acceptPriceRevision = handle(async (req, res) => {
  const b = await loadBooking(req.params.id);
  if (!b || b.customer_id !== req.user.id) return fail(res, 404, 'Booking not found');
  try {
    const r = await bookingPricing().acceptRevision(b, req.user, req.body?.expected_total);
    res.json({ success: true, message: `New total ₹${r.total.toFixed(0)} accepted. You can pay now.`, data: { total_amount: r.total } });
  } catch (e) {
    if (e.httpStatus) return fail(res, e.httpStatus, e.message, e.body || {});
    throw e;
  }
});

// POST /bookings/:id/price-revision/decline
exports.declinePriceRevision = handle(async (req, res) => {
  const b = await loadBooking(req.params.id);
  if (!b || b.customer_id !== req.user.id) return fail(res, 404, 'Booking not found');
  try {
    await bookingPricing().declineRevision(b, req.user);
    res.json({ success: true, message: 'Declined. Your booking keeps its original price; our team will contact you.' });
  } catch (e) {
    if (e.httpStatus) return fail(res, e.httpStatus, e.message, e.body || {});
    throw e;
  }
});
