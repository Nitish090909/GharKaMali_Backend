// ─────────────────────────────────────────────────────────────────────────────
// Manual Invoice / Booking — admin-driven flow for offline customers.
//
// One form → three possible outcomes (chosen via `outcome`):
//   • invoice_only  : save a ManualInvoice + generate PDF. No booking. No user.
//   • booking       : find/create the customer, create a real Booking (normal
//                     flow — assigned or pending), link a ManualInvoice to it.
//   • subscription  : create a real Subscription (+ optionally schedule visits),
//                     link a ManualInvoice to it.
//
// GST for service invoices (ondemand / plan / makeover) is computed the SAME
// way as the invoice service (GST-inclusive total; the split is total/1.18),
// so the generated invoice matches every other channel. Product invoices
// ('products') follow the SHOP convention instead: unit prices are
// GST-EXCLUSIVE and each line's own gst_rate (0/5/12/18/28) is added on top.
// 'makeover' (Green Makeover) = quoted custom-priced services (balcony/terrace
// garden setup, lawn installation, landscape design…): admin-entered PRE-GST
// lines, with override_total as the "final quoted price incl. GST" mechanism.
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const {
  ManualInvoice, Booking, Subscription, ServicePlan, Geofence, GardenerZone,
  GardenerProfile, User, BookingLog, Product, ProductCategory, AddOnService, sequelize,
} = require('../models');
const hsnMaster = require('../services/hsnMaster.service');
const { nowIST, todayIST } = require('../utils/time');
const notificationService = require('../services/notification.service');
const { notify: pushNotify } = require('../services/push.service');

const GST_RATE = 0.18; // default service slab (18%) when the admin doesn't choose
const SERVICE_GST_RATES = [0, 5, 12, 18, 28]; // admin-choosable slabs (0 = No GST)

const genInvoiceNumber = () => `INV${Date.now().toString().slice(-8)}`;
const genBookingNumber = () => `GKM${Date.now().toString().slice(-8)}`;
const genVisitOTP = () => Math.floor(1000 + Math.random() * 9000).toString();

// Resolve service coordinates for an admin booking (no external geocoder wired):
//   explicit form coords → zone polygon centroid → customer's saved coords → null.
// A booking with null lat/long simply won't plot on maps, which is acceptable for
// offline/admin bookings and avoids storing bogus 0,0 (Gulf of Guinea) points.
const centroidOf = (zone) => {
  try {
    const pts = JSON.parse(zone.polygon_coords);
    if (!Array.isArray(pts) || !pts.length) return null;
    const sum = pts.reduce((a, [lat, lng]) => ({ lat: a.lat + Number(lat), lng: a.lng + Number(lng) }), { lat: 0, lng: 0 });
    return { lat: sum.lat / pts.length, lng: sum.lng / pts.length };
  } catch { return null; }
};
const resolveCoords = (formLat, formLng, zone, customer) => {
  if (formLat != null && formLng != null && (Number(formLat) || Number(formLng))) {
    return { lat: Number(formLat), lng: Number(formLng) };
  }
  const c = zone ? centroidOf(zone) : null;
  if (c) return c;
  if (customer?.latitude && customer?.longitude) return { lat: Number(customer.latitude), lng: Number(customer.longitude) };
  return { lat: null, lng: null };
};

// Same intra-state test as invoice.service.js / the website.
const isUPAddress = (...parts) => {
  const addr = parts.filter(Boolean).join(' ').toLowerCase();
  return addr.includes('uttar pradesh') || addr === 'up' || addr.includes('noida') ||
    addr.includes('greater noida') || addr.includes('ghaziabad');
};

// Find a customer by phone, or create a lightweight one (walk-in / offline).
async function findOrCreateCustomer({ phone, name, email, city, state, pincode, address }, t) {
  if (!phone) return null;
  let user = await User.findOne({ where: { phone }, transaction: t });
  if (!user) {
    user = await User.create({
      name: name || 'Customer', phone, email: email || null,
      role: 'customer', is_active: true, is_approved: true,
      city: city || null, state: state || null, pincode: pincode || null,
      address: address || null,
    }, { transaction: t });
  } else if (name && name.trim().toLowerCase() !== 'customer' &&
    (!user.name || user.name.trim().toLowerCase() === 'customer')) {
    // Upgrade a placeholder-named walk-in to the real name from the form.
    await user.update({ name: name.trim() }, { transaction: t });
  }
  return user;
}

// Build the priced line items + GST-inclusive total for the form.
// If `override_total` is provided (> 0), it becomes the GST-INCLUSIVE total and
// the base is back-computed at the admin slab; otherwise the total is derived
// from the items, where a line may carry its OWN gst_rate (vermicompost = 5%,
// HSN 3101 fertilizer) and every other line uses the admin-chosen slab
// (`gst_rate` in percent; default 18; 0 = No GST).
function priceInvoice({ items, override_total, gst_rate }) {
  const rate = (gst_rate != null ? Number(gst_rate) : GST_RATE * 100) / 100;
  const baseSum = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  if (override_total != null && Number(override_total) > 0) {
    const total = Math.round(Number(override_total) * 100) / 100;
    const subtotal = Math.round((total / (1 + rate)) * 100) / 100;
    return { total, subtotal, gst_amount: Math.round((total - subtotal) * 100) / 100 };
  }
  const total = Math.round(items.reduce((s, it) => {
    const r = it.gst_rate != null ? Number(it.gst_rate) / 100 : rate;
    return s + Math.round((Number(it.amount) || 0) * (1 + r) * 100) / 100;
  }, 0) * 100) / 100;
  const subtotal = Math.round(baseSum * 100) / 100;
  return { total, subtotal, gst_amount: Math.round((total - subtotal) * 100) / 100 };
}

// ── Product invoices ─────────────────────────────────────────────────────────
const PRODUCT_GST_RATES = [0, 5, 12, 18, 28]; // valid shop GST slabs
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const badRequest = (message) => Object.assign(new Error(message), { httpStatus: 400 });

// Validate + price a 'products' invoice. Lines arrive as
// [{ product_id?, name, amount (GST-EXCLUSIVE unit price), qty, gst_rate }].
// When a line references a real Product, the SERVER's price/gst_rate/name win
// over the client's (tamper-proofing, same spirit as the payment flow); ad-hoc
// lines without a product_id are allowed. HSN + unit are resolved and FROZEN
// onto the line at save time so later config changes never alter an issued
// invoice. GST is added ON TOP and rounded per line exactly like the PDF's
// buildLineRows, so the stored totals match the rendered invoice to the paisa.
async function priceProductInvoice(line_items) {
  if (!Array.isArray(line_items) || !line_items.length) {
    throw badRequest('At least one line item is required for a product invoice');
  }
  const items = [];
  await hsnMaster.ready();
  for (const l of line_items) {
    const qty = Number(l.qty);
    if (!Number.isInteger(qty) || qty < 1) {
      throw badRequest('Each line item needs an integer qty of at least 1');
    }
    let name = String(l.name || '').trim();
    let unitPrice = Number(l.amount);
    let gstRate = Number(l.gst_rate);
    let productId = null;
    let productRow = null;
    if (l.product_id) {
      const product = await Product.findByPk(l.product_id, {
        include: [{ model: ProductCategory, as: 'category', attributes: ['name', 'gst_rate', 'hsn_code'] }],
      });
      if (!product) {
        throw Object.assign(new Error(`Product ${l.product_id} not found`), { httpStatus: 404 });
      }
      productId = product.id;
      name = product.name;
      unitPrice = Number(product.price) || 0;
      // GST-master rate on the product's HSN wins, then the category rate
      // (Plants 0%, Pots 18%), else the product's own.
      gstRate = hsnMaster.productGst(product);
      productRow = product;
    }
    if (!name) throw badRequest('Each line item needs a name');
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw badRequest(`Line "${name}": amount must be a non-negative GST-exclusive unit price`);
    }
    if (!PRODUCT_GST_RATES.includes(gstRate)) {
      throw badRequest(`Line "${name}": gst_rate must be one of ${PRODUCT_GST_RATES.join(', ')}`);
    }
    // HSN from the GST master (product → category → logged name guess).
    const { hsn, unit } = hsnMaster.productHsn(productRow ? productRow.get({ plain: true }) : { name });
    items.push({ product_id: productId, name, amount: round2(unitPrice), qty, gst_rate: gstRate, hsn, unit });
  }
  const subtotal = round2(items.reduce((s, it) => s + round2(it.amount * it.qty), 0));
  const gst_amount = round2(items.reduce((s, it) => s + round2(it.amount * it.qty * (it.gst_rate / 100)), 0));
  const total = round2(subtotal + gst_amount);
  return { items, subtotal, gst_amount, total };
}

// ── CREATE ───────────────────────────────────────────────────────────────────
exports.createManualInvoice = async (req, res) => {
  const {
    outcome = 'invoice_only',           // invoice_only | booking | subscription
    payment_status = 'paid',            // paid | pending (what prints on the PDF)
    invoice_type = 'ondemand',          // ondemand | plan | products | makeover
    plan_id,
    // customer
    customer_name, customer_phone, customer_email,
    customer_gstin,                      // optional 15-char GSTIN for B2B input credit
    service_address, city, state, pincode,
    // service details
    scheduled_date, scheduled_time, plant_count, notes,
    invoice_date,                        // optional YYYY-MM-DD printed as the invoice date

    zone_id, geofence_id,
    service_latitude, service_longitude, // optional coords (else geocode/fallback)
    // pricing
    line_items,                          // optional [{name, amount}] custom lines
    override_total,                      // optional GST-inclusive override
    gst_rate,                            // optional service GST slab (0/5/12/18/28; default 18)
    tax_type = 'auto',                   // auto | cgst_sgst | igst — how to split the GST
    addon_ids,                           // on-demand only: AddOnService ids billed as extra lines
    vermicompost_kg,                     // on-demand only: optional 1 / 5 / 10 kg vermicompost add-on
    // gardener (booking outcome)
    assign_mode = 'none',                // none | pick | auto
    gardener_id: pickedGardenerId,
    // subscription outcome
    schedule_dates,                      // optional string[] of YYYY-MM-DD
  } = req.body;

  if (!['paid', 'pending'].includes(payment_status)) {
    return res.status(400).json({ success: false, message: "payment_status must be 'paid' or 'pending'" });
  }
  // Service GST slab: admin-chosen on the form. Products ignore it (per-line rates).
  let serviceGstRate = 18;
  if (gst_rate != null && String(gst_rate).trim() !== '') {
    serviceGstRate = Number(gst_rate);
    if (!SERVICE_GST_RATES.includes(serviceGstRate)) {
      return res.status(400).json({ success: false, message: `gst_rate must be one of ${SERVICE_GST_RATES.join(', ')}` });
    }
  }
  if (!customer_name) {
    return res.status(400).json({ success: false, message: 'customer_name is required' });
  }
  if ((outcome === 'booking' || outcome === 'subscription') && !customer_phone) {
    return res.status(400).json({ success: false, message: 'customer_phone is required to create a record' });
  }

  // ── Server-side validation (mirrors the dashboard form rules) ──
  // Phone: accept "+91 98765 43210" style input but store a bare 10-digit number.
  let normalizedPhone = null;
  if (customer_phone != null && String(customer_phone).trim() !== '') {
    normalizedPhone = String(customer_phone).replace(/[^0-9]/g, ''); // drop +, spaces, dashes
    if (normalizedPhone.length === 12 && normalizedPhone.startsWith('91')) normalizedPhone = normalizedPhone.slice(2); // +91 prefix
    else if (normalizedPhone.length === 11 && normalizedPhone.startsWith('0')) normalizedPhone = normalizedPhone.slice(1); // leading 0
    if (!/^[0-9]{10}$/.test(normalizedPhone)) {
      return res.status(400).json({ success: false, message: 'customer_phone must be a valid 10-digit mobile number' });
    }
  }
  // Email: sane shape check when provided.
  if (customer_email != null && String(customer_email).trim() !== '' &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(customer_email).trim())) {
    return res.status(400).json({ success: false, message: 'customer_email is not a valid email address' });
  }
  // Customer GSTIN (B2B input credit): standard 15-char format, stored uppercase.
  let normalizedGstin = null;
  if (customer_gstin != null && String(customer_gstin).trim() !== '') {
    normalizedGstin = String(customer_gstin).trim().toUpperCase();
    if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(normalizedGstin)) {
      return res.status(400).json({ success: false, message: 'customer_gstin is not a valid 15-character GSTIN' });
    }
  }
  // Scheduled date: an invoice cannot be dated in the future (today is allowed).
  if (scheduled_date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(scheduled_date))) {
      return res.status(400).json({ success: false, message: 'scheduled_date must be in YYYY-MM-DD format' });
    }
    if (String(scheduled_date) > todayIST()) {
      return res.status(400).json({ success: false, message: 'scheduled_date cannot be in the future' });
    }
  }
  // Invoice date: what prints on the PDF. Backdating is allowed (offline bills
  // entered late); future-dating a GST invoice is not.
  if (invoice_date != null && String(invoice_date).trim() !== '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(invoice_date))) {
      return res.status(400).json({ success: false, message: 'invoice_date must be in YYYY-MM-DD format' });
    }
    if (String(invoice_date) > todayIST()) {
      return res.status(400).json({ success: false, message: 'invoice_date cannot be in the future' });
    }
  }
  // Product invoices are a pure sale — no booking/subscription can hang off
  // them, and an inclusive override_total is ambiguous with per-line rates.
  if (invoice_type === 'products') {
    if (outcome !== 'invoice_only') {
      return res.status(400).json({ success: false, message: 'Product invoices only support the invoice_only outcome' });
    }
    if (override_total != null && String(override_total).trim() !== '') {
      return res.status(400).json({ success: false, message: 'override_total is not supported for product invoices' });
    }
  }
  // Green Makeover invoices are quoted, custom-priced services: explicit lines
  // are mandatory (there is no plan/zone price to derive from), and there is no
  // plan to subscribe to — only invoice_only and booking make sense.
  if (invoice_type === 'makeover') {
    if (outcome === 'subscription') {
      return res.status(400).json({ success: false, message: 'Green Makeover invoices do not support the subscription outcome' });
    }
    if (!Array.isArray(line_items) || !line_items.length) {
      return res.status(400).json({ success: false, message: 'At least one line item is required for a Green Makeover invoice' });
    }
    for (const l of line_items) {
      const name = String(l?.name || '').trim();
      if (!name) {
        return res.status(400).json({ success: false, message: 'Each line item needs a name' });
      }
      const amt = Number(l.amount);
      if (!Number.isFinite(amt) || amt < 0) {
        return res.status(400).json({ success: false, message: `Line "${name}": amount must be a non-negative pre-GST number` });
      }
    }
  }

  try {
    // Resolve the plan (for plan invoices / subscriptions). Irrelevant for
    // product and makeover invoices — a stray plan_id from the form is ignored.
    const plan = (invoice_type !== 'products' && invoice_type !== 'makeover' && plan_id)
      ? await ServicePlan.findByPk(plan_id) : null;
    if ((invoice_type === 'plan' || outcome === 'subscription') && !plan) {
      return res.status(404).json({ success: false, message: 'Plan not found' });
    }

    let items, total, subtotal, gst_amount;
    let odPricing = null; // on-demand derived pricing → copied onto a created booking
    if (invoice_type === 'products') {
      // Shop convention: GST-exclusive unit prices, per-line rates added on top.
      ({ items, total, subtotal, gst_amount } = await priceProductInvoice(line_items));
    } else {
      // Build line items. Prefer explicit custom lines; else derive from plan/zone.
      items = Array.isArray(line_items) && line_items.length
        ? line_items.map((l) => ({ name: String(l.name || 'Item'), amount: Number(l.amount) || 0 }))
        : [];

      if (!items.length) {
        if (plan) {
          items = [{ name: `${plan.name} Plan${plan.visits_per_month ? ` — ${plan.visits_per_month} visits/month` : ''}`, amount: Number(plan.price) || 0 }];
        } else {
          // On-demand: the same one-time pricing as online bookings — zone
          // base price (first 10 plants) + progressive per-plant interval
          // rates, optional vermicompost, and any active zone surcharges, each
          // as its own line. A zone is required: never price from a guess.
          const pricingEngine = require('../services/oneTimePricing');
          const zone = (geofence_id || zone_id) ? await Geofence.findByPk(geofence_id || zone_id) : null;
          const hasOverride = override_total != null && Number(override_total) > 0;
          if (!zone) {
            return res.status(400).json({ success: false, message: 'Select the service zone to price an on-demand visit (or enter custom line items)' });
          }
          const zp = pricingEngine.zonePricing(zone);
          const plants = Math.max(pricingEngine.MIN_PLANTS, parseInt(plant_count) || 0);
          let q;
          try {
            q = pricingEngine.buildQuote({
              pricing: zp, plantCount: plants, vermicompostKg: vermicompost_kg,
              surcharges: await pricingEngine.getActiveSurcharges(),
              date: scheduled_date || todayIST(),
            });
          } catch (e) {
            if (e.httpStatus) return res.status(e.httpStatus).json({ success: false, message: e.message });
            throw e;
          }
          if (!q.ok) {
            if (!hasOverride) {
              return res.status(400).json({
                success: false,
                message: `More than ${q.max_plants} plants needs a custom quote — enter the agreed price as the override total`,
              });
            }
            items = [{ name: `On-Demand Gardener Visit (${plants} plants — custom quote)`, amount: 0 }];
          } else {
            items = [{ name: `On-Demand Gardener Visit (${q.plants} plants)`, amount: q.service.amount }];
            // Vermicompost is goods (unbranded organic manure, HSN 31010099),
            // taxed at the GST-master rate (0% — 16 Dec ruling), never the service slab.
            if (q.vermicompost) items.push({
              name: `Vermicompost (${q.vermicompost.kg} kg)`, amount: q.vermicompost.amount,
              gst_rate: serviceGstRate === 0 ? 0 : q.vermicompost.gst_rate, hsn: q.vermicompost.hsn, unit: 'Pack',
            });
            for (const s of q.surcharges) {
              items.push({ name: `Surcharge: ${s.name}${s.type === 'percentage' ? ` (${s.value}% of service)` : ''}`, amount: s.amount });
            }
            odPricing = {
              service_amount: q.service.amount,
              vermicompost_kg: q.vermicompost ? q.vermicompost.kg : null,
              vermicompost_amount: q.vermicompost ? q.vermicompost.amount : 0,
              surcharge_amount: q.surcharge_total,
              surcharge_details: q.surcharges.length ? q.surcharges : null,
              pricing_snapshot: pricingEngine.pricingSnapshot(zp, q),
            };
          }
        }
      }

      // On-demand add-ons: billed as extra service lines at the SERVER's price
      // (same add-on catalog the online booking flow uses).
      if (invoice_type === 'ondemand' && Array.isArray(addon_ids) && addon_ids.length) {
        const ids = addon_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
        const addons = ids.length ? await AddOnService.findAll({ where: { id: ids, is_active: true } }) : [];
        if (addons.length !== ids.length) {
          return res.status(404).json({ success: false, message: 'One or more add-ons not found or inactive' });
        }
        for (const a of addons) {
          items.push({ name: `Add-on: ${a.name}`, amount: Number(a.price) || 0 });
        }
      }

      ({ total, subtotal, gst_amount } = priceInvoice({ items, override_total, gst_rate: serviceGstRate }));
    }
    // Tax split: the admin can force CGST+SGST (intra-state, within UP) or
    // IGST (inter-state) on the form; 'auto' derives it from the address.
    // Company is registered in UP, so outside-UP must always bill IGST.
    if (!['auto', 'cgst_sgst', 'igst'].includes(tax_type)) {
      return res.status(400).json({ success: false, message: "tax_type must be 'auto', 'cgst_sgst' or 'igst'" });
    }
    const isUP = tax_type === 'cgst_sgst' ? true
      : tax_type === 'igst' ? false
        : isUPAddress(service_address, city, state);

    // Everything (customer creation + record + invoice) in one transaction.
    const result = await sequelize.transaction(async (t) => {
      let customer = null;
      let booking = null;
      let subscription = null;

      if (outcome === 'booking' || outcome === 'subscription') {
        customer = await findOrCreateCustomer(
          { phone: normalizedPhone, name: customer_name, email: customer_email, city, state, pincode, address: service_address },
          t
        );
      }

      // ── Create a real Booking ──
      if (outcome === 'booking') {
        let gardener_id = null;
        const activeZoneId = geofence_id || zone_id || customer?.geofence_id || null;
        const zone = activeZoneId ? await Geofence.findByPk(activeZoneId, { transaction: t }) : null;

        if (assign_mode === 'pick' && pickedGardenerId) {
          gardener_id = pickedGardenerId;
        } else if (assign_mode === 'auto' && activeZoneId) {
          // Best available gardener in the zone (rating desc). Simplified vs the
          // full slot-locking flow — admin bookings are lower-volume.
          const zoneGardeners = await GardenerZone.findAll({
            where: { geofence_id: activeZoneId }, attributes: ['gardener_id'], transaction: t,
          });
          const ids = zoneGardeners.map((z) => z.gardener_id);
          if (ids.length) {
            const cand = await GardenerProfile.findOne({
              where: { user_id: { [Op.in]: ids }, is_available: true },
              include: [{ model: User, as: 'user', where: { is_active: true, is_approved: true, role: 'gardener' } }],
              order: [['rating', 'DESC']], transaction: t,
            });
            if (cand) gardener_id = cand.user_id;
          }
        }

        // Resolve coordinates (form → zone centroid → customer → 0 fallback).
        const { lat, lng } = resolveCoords(service_latitude, service_longitude, zone, customer);

        booking = await Booking.create({
          booking_number: genBookingNumber(),
          customer_id: customer.id,
          gardener_id,
          zone_id: activeZoneId,
          geofence_id: activeZoneId,
          booking_type: invoice_type === 'plan' ? 'subscription' : 'ondemand',
          status: gardener_id ? 'assigned' : 'pending',
          assigned_at: gardener_id ? new Date() : null,
          scheduled_date: scheduled_date || todayIST(),
          scheduled_time: scheduled_time || '09:00:00',
          otp: genVisitOTP(),
          service_address: service_address || '—',
          // Live bookings table still has NOT NULL on these; use 0 when unknown.
          service_latitude: lat != null ? lat : 0,
          service_longitude: lng != null ? lng : 0,
          plant_count: parseInt(plant_count) || 0,
          // Derived on-demand pricing keeps its separate lines on the booking;
          // custom/override invoices store the whole pre-GST amount as base.
          base_amount: odPricing && !(override_total != null && Number(override_total) > 0) ? odPricing.service_amount : subtotal,
          ...(odPricing && !(override_total != null && Number(override_total) > 0) ? {
            vermicompost_kg: odPricing.vermicompost_kg,
            vermicompost_amount: odPricing.vermicompost_amount,
            surcharge_amount: odPricing.surcharge_amount,
            surcharge_details: odPricing.surcharge_details,
            pricing_snapshot: odPricing.pricing_snapshot,
          } : {}),
          total_amount: total,
          payment_status,
          customer_notes: notes || null,
        }, { transaction: t });

        // Audit trail — mirrors the customer-flow BookingLog entries.
        try {
          await BookingLog.create({
            booking_id: booking.id, event_type: 'created',
            actor_id: req.user.id, actor_role: req.user.role,
            meta: { source: 'manual_invoice', zone_id: activeZoneId },
            description: `Booking ${booking.booking_number} created by admin (manual invoice)`,
          }, { transaction: t });
          if (gardener_id) {
            await BookingLog.create({
              booking_id: booking.id, event_type: 'assigned',
              actor_id: req.user.id, actor_role: req.user.role,
              meta: { gardener_id },
              description: assign_mode === 'auto' ? 'Auto-assigned to gardener' : 'Assigned to gardener by admin',
            }, { transaction: t });
          }
        } catch (e) { console.error('[manualInvoice] BookingLog failed:', e.message); }
      }

      // ── Create a real Subscription ──
      if (outcome === 'subscription') {
        const startDate = todayIST();
        const endDate = nowIST().add(plan.duration_days, 'days').format('YYYY-MM-DD');
        subscription = await Subscription.create({
          customer_id: customer.id,
          plan_id: plan.id,
          zone_id: geofence_id || zone_id || null,
          geofence_id: geofence_id || zone_id || null,
          status: 'active',
          start_date: startDate,
          end_date: endDate,
          auto_renew: false,
          visits_total: plan.visits_per_month,
          visits_used: 0,
          amount_paid: total,
          service_address: service_address || null,
          plant_count: parseInt(plant_count) || 0,
        }, { transaction: t });

        // Optionally schedule the first visits immediately.
        if (Array.isArray(schedule_dates) && schedule_dates.length) {
          const capped = schedule_dates.slice(0, plan.visits_per_month);
          for (const d of capped) {
            await Booking.create({
              booking_number: genBookingNumber(),
              customer_id: customer.id,
              subscription_id: subscription.id,
              zone_id: subscription.zone_id,
              geofence_id: subscription.geofence_id,
              booking_type: 'subscription',
              status: 'pending',
              scheduled_date: d,
              scheduled_time: '09:00:00',
              otp: genVisitOTP(),
              service_address: service_address || '—',
              service_latitude: 0,
              service_longitude: 0,
              plant_count: parseInt(plant_count) || 0,
              base_amount: Math.round((subtotal / plan.visits_per_month) * 100) / 100,
              total_amount: Math.round((total / plan.visits_per_month) * 100) / 100,
              payment_status: 'paid',
            }, { transaction: t });
          }
        }
      }

      // ── Save the ManualInvoice (always) ──
      const invoice = await ManualInvoice.create({
        invoice_number: genInvoiceNumber(),
        invoice_type,
        payment_status,
        outcome,
        plan_id: plan?.id || null,
        customer_id: customer?.id || null,
        customer_name,
        customer_phone: normalizedPhone,
        customer_email: customer_email || null,
        customer_gstin: normalizedGstin,
        service_address: service_address || null,
        city: city || null,
        state: state || null,
        pincode: pincode || null,
        scheduled_date: scheduled_date || null,
        scheduled_time: scheduled_time || null,
        invoice_date: invoice_date || null,
        plant_count: parseInt(plant_count) || 0,
        notes: notes || null,
        line_items: items,
        gst_rate: invoice_type === 'products' ? 18 : serviceGstRate,
        subtotal,
        gst_amount,
        total_amount: total,
        is_up: isUP,
        booking_id: booking?.id || null,
        subscription_id: subscription?.id || null,
        created_by: req.user.id,
      }, { transaction: t });

      return { invoice, booking, subscription, gardenerId: booking?.gardener_id || null };
    });

    // ── Post-commit notifications (best-effort; never fail the request) ──
    // Fired AFTER commit so a rolled-back booking never triggers a notification.
    if (result.booking && result.gardenerId) {
      const b = result.booking;
      (async () => {
        try {
          const g = await User.findByPk(result.gardenerId, { attributes: ['id', 'name', 'fcm_token'] });
          if (g?.fcm_token) {
            await pushNotify.newJobAssigned(g.fcm_token, b.booking_number, b.service_address, b.scheduled_date);
          }
          await notificationService.notifyUser(result.gardenerId, {
            title: '📅 New Job Assigned',
            body: `You have a new visit ${b.booking_number} scheduled for ${b.scheduled_date}.`,
            type: 'info',
            data: { booking_id: b.id },
          });
        } catch (e) { console.error('[manualInvoice] gardener notify failed:', e.message); }
      })();
    }
    if (result.booking || result.subscription) {
      (async () => {
        try {
          await notificationService.notifyAdmins({
            title: result.subscription ? '💎 New Subscription (Manual)' : '🧾 New Booking (Manual)',
            body: `${customer_name} — ${result.invoice.invoice_number}${result.booking ? ` / ${result.booking.booking_number}` : ''}`,
            type: 'success',
            data: { invoice_id: result.invoice.id, booking_id: result.booking?.id || null, subscription_id: result.subscription?.id || null },
          });
        } catch (e) { console.error('[manualInvoice] admin notify failed:', e.message); }
      })();
    }

    // Mint (or read back) the official sequential number NOW so the admin sees
    // the real GKM number immediately, not the internal INV reference. The
    // afterCreate hook mints it post-commit anyway; getOrCreate is idempotent.
    let gkmNumber = null;
    try {
      const { getOrCreateInvoiceIssue } = require('../services/invoiceNumber.service');
      gkmNumber = (await getOrCreateInvoiceIssue('manual', result.invoice.id)).number;
    } catch (e) { console.error('[manualInvoice] GKM number mint failed:', e.message); }

    res.status(201).json({
      success: true,
      message: `Invoice ${gkmNumber || result.invoice.invoice_number} created${result.booking ? ` (booking ${result.booking.booking_number})` : ''}${result.subscription ? ` (subscription SUB-${result.subscription.id})` : ''}`,
      data: {
        invoice_id: result.invoice.id,
        invoice_number: result.invoice.invoice_number,
        gkm_invoice_number: gkmNumber,
        booking_id: result.booking?.id || null,
        subscription_id: result.subscription?.id || null,
      },
    });
  } catch (err) {
    console.error('[manualInvoice] create failed:', err.message);
    res.status(err.httpStatus || 500).json({ success: false, message: err.message });
  }
};

// ── LIST (admin history) ─────────────────────────────────────────────────────
exports.listManualInvoices = async (req, res) => {
  try {
    const { page = 1, limit = 20, search, from_date, to_date } = req.query;
    const where = {};
    // ?void=exclude hides voided invoices, ?void=only lists just them (default: all, each row has is_void).
    if (req.query.void === 'exclude') where.is_void = { [Op.not]: true };
    else if (req.query.void === 'only') where.is_void = true;
    // Period filter — SERVER-SIDE so it spans every page, not just the 20
    // loaded rows. Filters on the admin-chosen invoice_date, falling back to
    // the creation date for invoices made before that field existed.
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const effDate = sequelize.literal('COALESCE(`ManualInvoice`.`invoice_date`, DATE(`ManualInvoice`.`created_at`))');
    const dateConds = [];
    if (DATE_RE.test(String(from_date || ''))) dateConds.push(sequelize.where(effDate, { [Op.gte]: from_date }));
    if (DATE_RE.test(String(to_date || ''))) dateConds.push(sequelize.where(effDate, { [Op.lte]: to_date }));
    if (dateConds.length) where[Op.and] = dateConds;
    if (search) {
      where[Op.or] = [
        { invoice_number: { [Op.like]: `%${search}%` } },
        { customer_name: { [Op.like]: `%${search}%` } },
        { customer_phone: { [Op.like]: `%${search}%` } },
      ];
    }
    const { count, rows } = await ManualInvoice.findAndCountAll({
      where,
      include: [
        { model: ServicePlan, as: 'plan', attributes: ['name'] },
        { model: User, as: 'creator', attributes: ['name'] },
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (parseInt(page) - 1) * parseInt(limit),
    });
    // Attach the OFFICIAL sequential GST number. Manual invoices carry their
    // own OFF series (GKM/OFF/26-27/000xxx); automatic invoices use ONL — two
    // independent, each-consecutive series. The INV… value is only internal.
    const { IssuedInvoice } = require('../models');
    const issued = await IssuedInvoice.findAll({
      where: { entity_type: 'manual', entity_id: rows.map((r) => r.id) },
      attributes: ['entity_id', 'invoice_number'],
    });
    const gkmById = Object.fromEntries(issued.map((i) => [i.entity_id, i.invoice_number]));
    const items = rows.map((r) => ({ ...r.toJSON(), gkm_invoice_number: gkmById[r.id] || null }));
    res.json({ success: true, data: { items, total: count, page: parseInt(page), pages: Math.ceil(count / parseInt(limit)) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── UPDATE (corrections) ─────────────────────────────────────────────────────
// Edits the NON-FINANCIAL fields of an issued manual invoice: customer name,
// address, invoice date and the tax split. Amounts, lines, GST rate and the
// GKM number are deliberately NOT editable — re-downloading the PDF renders
// the corrected details under the same invoice number.
exports.updateManualInvoice = async (req, res) => {
  try {
    const m = await ManualInvoice.findByPk(req.params.id);
    if (!m) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const { customer_name, customer_phone, customer_gstin, service_address, city, state, pincode, invoice_date, tax_type } = req.body;
    const patch = {};

    if (customer_gstin !== undefined) {
      const g = String(customer_gstin).trim().toUpperCase();
      if (g && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(g)) {
        return res.status(400).json({ success: false, message: 'customer_gstin is not a valid 15-character GSTIN' });
      }
      patch.customer_gstin = g || null; // '' clears it
    }

    if (customer_name !== undefined) {
      if (!String(customer_name).trim()) {
        return res.status(400).json({ success: false, message: 'customer_name cannot be empty' });
      }
      patch.customer_name = String(customer_name).trim();
    }
    if (customer_phone !== undefined) {
      let p = String(customer_phone).replace(/[^0-9]/g, '');
      if (p.length === 12 && p.startsWith('91')) p = p.slice(2);
      else if (p.length === 11 && p.startsWith('0')) p = p.slice(1);
      if (p && !/^[0-9]{10}$/.test(p)) {
        return res.status(400).json({ success: false, message: 'customer_phone must be a valid 10-digit mobile number' });
      }
      patch.customer_phone = p || null;
    }
    if (service_address !== undefined) patch.service_address = String(service_address).trim() || null;
    if (city !== undefined) patch.city = String(city).trim() || null;
    if (state !== undefined) patch.state = String(state).trim() || null;
    if (pincode !== undefined) patch.pincode = String(pincode).trim() || null;
    if (invoice_date !== undefined && String(invoice_date).trim() !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(invoice_date))) {
        return res.status(400).json({ success: false, message: 'invoice_date must be in YYYY-MM-DD format' });
      }
      if (String(invoice_date) > todayIST()) {
        return res.status(400).json({ success: false, message: 'invoice_date cannot be in the future' });
      }
      patch.invoice_date = invoice_date;
    }
    // Tax split: explicit choice, or 'auto' to re-derive from the (possibly
    // just-corrected) address. Silently unchanged when not sent.
    if (tax_type !== undefined) {
      if (!['auto', 'cgst_sgst', 'igst'].includes(tax_type)) {
        return res.status(400).json({ success: false, message: "tax_type must be 'auto', 'cgst_sgst' or 'igst'" });
      }
      patch.is_up = tax_type === 'cgst_sgst' ? true
        : tax_type === 'igst' ? false
          : isUPAddress(
            patch.service_address ?? m.service_address,
            patch.city ?? m.city,
            patch.state ?? m.state
          );
    }

    if (!Object.keys(patch).length) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }
    await m.update(patch);
    res.json({ success: true, message: 'Invoice updated — re-download the PDF for the corrected copy', data: m });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── DELETE ───────────────────────────────────────────────────────────────────
// Removes a manual invoice AND its issued GKM number. The OFF counter is rolled
// back to the highest sequence still issued, so deleting the LATEST invoice
// frees its number for reuse (delete-and-redo stays gapless); deleting an older
// one leaves a gap (issued numbers are never re-shuffled). A booking or
// subscription created alongside the invoice is NOT touched.
exports.deleteManualInvoice = async (req, res) => {
  try {
    const { IssuedInvoice, InvoiceCounter } = require('../models');
    const m = await ManualInvoice.findByPk(req.params.id);
    if (!m) return res.status(404).json({ success: false, message: 'Invoice not found' });

    await sequelize.transaction(async (t) => {
      const issued = await IssuedInvoice.findOne({
        where: { entity_type: 'manual', entity_id: m.id }, transaction: t,
      });
      if (issued) {
        const { financial_year: fy, channel } = issued;
        await issued.destroy({ transaction: t });
        // Roll the counter back to the remaining max so the freed tail number
        // gets reused. Locked FOR UPDATE — same discipline as minting.
        const counter = await InvoiceCounter.findOne({
          where: { financial_year: fy, channel }, order: [['id', 'ASC']],
          transaction: t, lock: t.LOCK.UPDATE,
        });
        if (counter) {
          const maxLeft = await IssuedInvoice.max('seq', {
            where: { financial_year: fy, channel }, transaction: t,
          });
          await counter.update({ last_seq: Number(maxLeft) || 0 }, { transaction: t });
        }
      }
      await m.destroy({ transaction: t });
    });

    const kept = [
      m.booking_id ? `booking #${m.booking_id}` : null,
      m.subscription_id ? `subscription #${m.subscription_id}` : null,
    ].filter(Boolean);
    res.json({
      success: true,
      message: `Invoice deleted${kept.length ? ` (linked ${kept.join(' and ')} kept)` : ''}`,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── VOID ─────────────────────────────────────────────────────────────────────
// The route-level replacement for DELETE: an issued GST invoice is never
// destroyed. It keeps its GKM/OFF number (no gaps, no reuse), is flagged void
// with a mandatory reason, and drops out of revenue/sales totals. The PDF can
// still be downloaded for the record. A linked booking/subscription is untouched.
exports.voidManualInvoice = async (req, res) => {
  try {
    const reason = String((req.body && req.body.reason) || req.query.reason || '').trim();
    if (reason.length < 3) return res.status(400).json({ success: false, message: 'A reason (at least 3 characters) is required to void an invoice' });
    const m = await ManualInvoice.findByPk(req.params.id);
    if (!m) return res.status(404).json({ success: false, message: 'Invoice not found' });
    if (m.is_void) return res.status(409).json({ success: false, message: 'Invoice is already void' });
    await m.update({ is_void: true, void_reason: reason.slice(0, 500), voided_at: new Date(), voided_by: req.user.id });
    res.json({ success: true, message: 'Invoice voided — its number is kept and it no longer counts in totals', data: m });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
