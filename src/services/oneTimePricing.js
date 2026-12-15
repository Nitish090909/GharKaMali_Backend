// ─────────────────────────────────────────────────────────────────────────────
// One-time plant-care pricing — founder ruling 16 Dec 2026: the "Booking
// FINAL" slab table. The service price is the EXACT price of the plant-count
// range the quantity falls in (no proportional maths, no interpolation):
//
//   1–10 ₹349 · 11–15 ₹499 · 16–20 ₹599 · 21–30 ₹749 · 31–40 ₹799 · 41–50 ₹999
//   51–60 ₹1,199 · 61–70 ₹1,399 · 71–80 ₹1,599 · 81–100 ₹1,699
//   101–150 ₹2,199 · 151–200 ₹2,399 · more than 200 → custom quote
//
// Every zone uses that table unless an admin saved a zone-specific one
// (geofences.plant_price_slabs). The zone's old base_price / progressive
// interval columns are no longer read.
//
// A quote is a list of lines, each with its own HSN/SAC and GST rate:
//   service (slab, or the catalogue price for a standalone service such as
//   pest control) · vermicompost (0% — unbranded, exempt) · add-ons (qty ×
//   unit price) · surcharges (rules + booking-specific) · store products.
// A coupon comes off BEFORE GST (same as monthly plans): it is spread over the
// service-side lines (store products are not discounted) and GST is charged
// on the discounted value of each line (utils/taxLines.js).
//
// Pure functions (no DB) so they unit-test; DB helpers at the bottom require
// the models lazily.
// ─────────────────────────────────────────────────────────────────────────────
const { priceLines, totals: lineTotals } = require('../utils/taxLines');
const hsn = require('./hsnMaster.service');

const MIN_PLANTS = 1;                // smallest bookable quantity
const SPEC_MAX_PLANTS = 200;         // the table must cover 1..200 with no gaps
const MAX_PLANT_LIMIT = 1000;        // sanity cap for an admin-entered table
const GST_RATE = 0.18;               // service / add-ons / surcharges
const LEGACY_BASE_PLANTS = 10;       // older app builds price "first 10" as a block

const DEFAULT_SLABS = [
  { min: 1, max: 10, price: 349 },
  { min: 11, max: 15, price: 499 },
  { min: 16, max: 20, price: 599 },
  { min: 21, max: 30, price: 749 },
  { min: 31, max: 40, price: 799 },
  { min: 41, max: 50, price: 999 },
  { min: 51, max: 60, price: 1199 },
  { min: 61, max: 70, price: 1399 },
  { min: 71, max: 80, price: 1599 },
  { min: 81, max: 100, price: 1699 },
  { min: 101, max: 150, price: 2199 },
  { min: 151, max: 200, price: 2399 },
];

// RETIRED progressive rates (Nov 2026 spec). Kept only because the old
// ensureSchema seed statement still references them; nothing prices from them.
const DEFAULT_INTERVALS = [
  { min: 11, max: 15, rate: 30.2 }, { min: 16, max: 20, rate: 20 }, { min: 21, max: 30, rate: 15 },
  { min: 31, max: 40, rate: 15 }, { min: 41, max: 50, rate: 10 }, { min: 51, max: 60, rate: 20 },
  { min: 61, max: 70, rate: 20 }, { min: 71, max: 80, rate: 20 }, { min: 81, max: 100, rate: 20 },
  { min: 101, max: 150, rate: 10 }, { min: 151, max: 200, rate: 10 },
];

// Optional vermicompost add-on (per zone).
const VERMICOMPOST_SIZES = [1, 5, 10];
const DEFAULT_VERMICOMPOST = [
  { kg: 1, price: 100 },
  { kg: 5, price: 300 },
  { kg: 10, price: 580 },
];

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const isNum = (v) => v !== null && v !== '' && Number.isFinite(Number(v));

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return null; }
  }
  return v;
}

// Vermicompost tax treatment from the GST master (default 0%, HSN 31010099).
function vermicompostTax() {
  const row = hsn.vermicompost();
  return { hsn: row.code, gst_rate: row.gst_rate == null ? 0 : Number(row.gst_rate) };
}

// ── Validation ───────────────────────────────────────────────────────────────

function normalizeSlabs(list) {
  return (Array.isArray(list) ? list : []).map((s) => ({
    min: Number(s?.min),
    max: Number(s?.max),
    price: isNum(s?.price) ? round2(s.price) : NaN,
  }));
}

// Slabs must start at 1 plant, be continuous (no gaps / overlaps), reach at
// least 200 plants, and each range must cost more than the one before.
function validateSlabs(list) {
  if (!Array.isArray(list) || !list.length) return 'Add at least one plant-count range';
  let prevMax = 0;
  let prevPrice = 0;
  for (const s of list) {
    const { min, max, price } = s;
    if (!Number.isInteger(min) || !Number.isInteger(max)) return 'Each range needs whole-number From and To plant counts';
    const label = `${min}–${max} plants`;
    if (min !== prevMax + 1) {
      return min > prevMax + 1
        ? `${label}: gap after ${prevMax} plants — must start at ${prevMax + 1}`
        : `${label}: overlaps the previous range — must start at ${prevMax + 1}`;
    }
    if (max < min) return `${label}: To is below From`;
    if (!Number.isFinite(price) || price <= 0) return `${label}: price must be more than ₹0`;
    if (price <= prevPrice) return `${label}: price must be higher than the previous range (₹${prevPrice})`;
    prevMax = max;
    prevPrice = price;
  }
  if (prevMax < SPEC_MAX_PLANTS) return `Ranges must cover every quantity up to ${SPEC_MAX_PLANTS} plants (they stop at ${prevMax})`;
  if (prevMax > MAX_PLANT_LIMIT) return `Ranges cannot go beyond ${MAX_PLANT_LIMIT} plants`;
  return null;
}

function normalizeVermicompost(list) {
  return (Array.isArray(list) ? list : [])
    .map((v) => ({ kg: Number(v?.kg), price: isNum(v?.price) ? round2(v.price) : NaN }))
    .sort((a, b) => a.kg - b.kg);
}

function validateVermicompost(list) {
  if (!Array.isArray(list)) return 'Vermicompost prices are required';
  for (const kg of VERMICOMPOST_SIZES) {
    const rows = list.filter((v) => v.kg === kg);
    if (rows.length !== 1) return `Enter one price for ${kg} kg vermicompost`;
    if (!Number.isFinite(rows[0].price) || rows[0].price <= 0) return `${kg} kg vermicompost: price must be more than ₹0`;
  }
  if (list.length !== VERMICOMPOST_SIZES.length) return `Vermicompost comes only in ${VERMICOMPOST_SIZES.join(', ')} kg`;
  return null;
}

// ── Zone pricing config ──────────────────────────────────────────────────────

// Resolve a Geofence row (or plain object) into the pricing config used for
// quotes. A zone with no valid saved table uses the approved default table.
function zonePricing(zone) {
  const saved = normalizeSlabs(parseJson(zone?.plant_price_slabs));
  const slabsOk = saved.length && !validateSlabs(saved);
  const slabs = slabsOk ? saved : DEFAULT_SLABS.map((s) => ({ ...s }));
  const vSaved = normalizeVermicompost(parseJson(zone?.vermicompost_prices));
  const vOk = vSaved.length && !validateVermicompost(vSaved);
  return {
    zone_id: zone?.id ?? null,
    zone_name: zone?.name ?? null,
    slabs,
    min_plants: MIN_PLANTS,
    max_plants: slabs[slabs.length - 1].max,
    // Derived for older clients only ("base price covers the first 10
    // plants"): the price of the range that holds 10 plants.
    base_price: (slabs.find((s) => LEGACY_BASE_PLANTS >= s.min && LEGACY_BASE_PLANTS <= s.max) || slabs[0]).price,
    base_plants: LEGACY_BASE_PLANTS,
    vermicompost: vOk ? vSaved : DEFAULT_VERMICOMPOST.map((v) => ({ ...v })),
    uses_default_slabs: !slabsOk,
    uses_default_vermicompost: !vOk,
  };
}

// ── Calculations ─────────────────────────────────────────────────────────────

// Service price for a plant quantity: the price of the range it falls in.
//  - below 1 → priced as 1, flagged `clamped`
//  - above the last range → { ok:false, code:'CUSTOM_QUOTE' } unless
//    `extendBeyondMax` (extra plants found during a visit, which can't be
//    refused): then the last range's price applies, flagged `beyond_max` so
//    ops can quote the difference by hand.
function serviceCharge(quantity, pricing, { extendBeyondMax = false } = {}) {
  const asked = parseInt(quantity, 10);
  const plants = Number.isInteger(asked) && asked >= MIN_PLANTS ? asked : MIN_PLANTS;
  const slabs = pricing.slabs;
  const last = slabs[slabs.length - 1];
  if (plants > last.max) {
    if (!extendBeyondMax) return { ok: false, code: 'CUSTOM_QUOTE', plants, max_plants: last.max };
    return {
      ok: true, plants, clamped: plants !== asked, beyond_max: true, max_plants: last.max,
      slab: { ...last }, raw_amount: last.price, amount: last.price, base_price: pricing.base_price,
    };
  }
  const slab = slabs.find((s) => plants >= s.min && plants <= s.max);
  return {
    ok: true,
    plants,
    clamped: plants !== asked,
    max_plants: last.max,
    slab: { ...slab },
    raw_amount: slab.price,     // kept for older readers (no rounding in slab pricing)
    amount: slab.price,
    base_price: pricing.base_price,
  };
}

// Selected vermicompost pack, or null when not chosen. Throws on an unknown size.
function vermicompostLine(kg, pricing) {
  if (kg === undefined || kg === null || kg === '' || Number(kg) === 0) return null;
  const want = Number(kg);
  const row = pricing.vermicompost.find((v) => v.kg === want);
  if (!row) {
    const e = new Error(`Vermicompost is available in ${VERMICOMPOST_SIZES.join(', ')} kg only`);
    e.httpStatus = 400;
    throw e;
  }
  const tax = vermicompostTax();
  return { kg: row.kg, amount: round2(row.price), gst_rate: tax.gst_rate, hsn: tax.hsn };
}

// ── Surcharges (admin rules, spec section 11) ────────────────────────────────

const ymd = (d) => (d ? String(d).slice(0, 10) : null);

function surchargeApplies(s, zoneId, dateStr) {
  if (!s || !s.is_active) return false;
  if (s.zone_scope !== 'all') {
    const ids = (parseJson(s.zone_ids) || []).map(Number);
    if (!zoneId || !ids.includes(Number(zoneId))) return false;
  }
  const day = ymd(dateStr);
  const from = ymd(s.starts_on);
  const to = ymd(s.ends_on);
  if (from && day && day < from) return false;
  if (to && day && day > to) return false;
  return true;
}

function surchargeAmount(s, serviceAmount) {
  const value = Number(s.value) || 0;
  if (s.type === 'percentage') return Math.round((Number(serviceAmount) || 0) * value / 100);
  return round2(value);
}

const surchargeBasis = (s) => (s.type === 'percentage' ? `${Number(s.value)}% of the gardening service charge` : 'Fixed amount');

// Applicable surcharge lines for a booking — each surcharge at most once.
function computeSurcharges(all, { zoneId, date, serviceAmount }) {
  const seen = new Set();
  const lines = [];
  for (const s of all || []) {
    if (seen.has(s.id) || !surchargeApplies(s, zoneId, date)) continue;
    seen.add(s.id);
    const amount = surchargeAmount(s, serviceAmount);
    if (amount <= 0) continue;
    lines.push({
      id: s.id,
      key: `rule:${s.id}`,
      source: 'rule',
      name: s.name,
      reason: s.reason || null,
      type: s.type,
      value: Number(s.value),
      basis: surchargeBasis(s),
      amount,
    });
  }
  return lines;
}

// Surcharge lines after booking-specific changes: rule lines may be removed or
// overridden (amount/type/name), manual lines are added. Keys never repeat.
function effectiveSurcharges({ rules = [], overrides = {}, manual = [] }, serviceAmount) {
  const out = [];
  const seen = new Set();
  for (const r of rules) {
    const key = r.key || `rule:${r.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const o = overrides[key];
    if (o && o.removed) continue;
    const s = { ...r, ...(o || {}), key, source: 'rule', overridden: !!o };
    const amount = surchargeAmount(s, serviceAmount);
    if (amount <= 0) continue;
    out.push({
      id: r.id ?? null, key, source: 'rule', overridden: !!o, name: s.name, reason: s.reason || null,
      type: s.type, value: Number(s.value), basis: surchargeBasis(s), amount,
    });
  }
  for (const m of manual) {
    if (!m || !m.key || seen.has(m.key)) continue;
    seen.add(m.key);
    const amount = surchargeAmount(m, serviceAmount);
    if (amount <= 0) continue;
    out.push({
      id: null, key: m.key, source: 'booking', name: m.name, reason: m.reason || null,
      type: m.type, value: Number(m.value), basis: surchargeBasis(m), amount,
    });
  }
  return out;
}

// ── Full quote ───────────────────────────────────────────────────────────────

const lineAmount = (unit, qty) => round2((Number(unit) || 0) * (Number(qty) || 0));

// Everything needed to (re)price a booking, without the zone table: frozen in
// the booking's pricing_snapshot.inputs so a later re-quote (booking-specific
// surcharge, extra plants) uses exactly what the customer was quoted.
function quoteFromInputs(inputs) {
  const svc = inputs.service;
  const serviceAmount = round2(svc.amount);
  const surcharges = effectiveSurcharges({
    rules: inputs.surcharge_rules || [],
    overrides: inputs.surcharge_overrides || {},
    manual: inputs.manual_surcharges || [],
  }, serviceAmount);

  const lines = [];
  lines.push({
    kind: 'service', ref: inputs.service_type || null,
    description: svc.description, hsn: svc.hsn, unit: svc.unit || 'Visit',
    qty: 1, unit_price: serviceAmount, gross: serviceAmount, gst_rate: svc.gst_rate ?? 18,
    coupon_eligible: true,
  });
  if (inputs.vermicompost) {
    const v = inputs.vermicompost;
    lines.push({
      kind: 'vermicompost', ref: v.kg,
      description: `Vermicompost (${v.kg} kg)`, hsn: v.hsn, unit: 'Pack',
      qty: 1, unit_price: round2(v.amount), gross: round2(v.amount), gst_rate: Number(v.gst_rate) || 0,
      coupon_eligible: true,
    });
  }
  for (const a of inputs.addons || []) {
    lines.push({
      kind: 'addon', ref: a.addon_id,
      description: a.name, hsn: a.hsn, unit: a.unit || 'Nos',
      qty: a.quantity, unit_price: round2(a.unit_price), gross: lineAmount(a.unit_price, a.quantity),
      gst_rate: a.gst_rate ?? 18, coupon_eligible: true,
    });
  }
  for (const s of surcharges) {
    lines.push({
      kind: 'surcharge', ref: s.key,
      description: `Surcharge: ${s.name}${s.type === 'percentage' ? ` (${s.value}% of service)` : ''}`,
      hsn: inputs.surcharge_hsn || svc.hsn, unit: 'Nos',
      qty: 1, unit_price: s.amount, gross: s.amount, gst_rate: inputs.surcharge_gst_rate ?? 18,
      coupon_eligible: true,
    });
  }
  for (const p of inputs.products || []) {
    lines.push({
      kind: 'product', ref: p.product_id,
      description: p.name, hsn: p.hsn || '', unit: p.unit || 'Nos',
      qty: p.quantity, unit_price: round2(p.unit_price), gross: lineAmount(p.unit_price, p.quantity),
      gst_rate: Number(p.gst_rate) || 0, coupon_eligible: false,
    });
  }
  for (const x of inputs.extra_lines || []) lines.push({ ...x, coupon_eligible: false });

  const couponBase = round2(lines.filter((l) => l.coupon_eligible).reduce((s, l) => s + l.gross, 0));
  const discount = Math.min(round2(inputs.discount || 0), couponBase);
  const priced = priceLines(lines, discount);
  const t = lineTotals(priced);

  const sumKind = (k) => round2(priced.filter((l) => l.kind === k).reduce((s, l) => s + l.gross, 0));
  const vLine = priced.find((l) => l.kind === 'vermicompost');
  return {
    ok: true,
    plants: svc.plants,
    service_type: inputs.service_type || null,
    pricing_mode: svc.pricing_mode || 'plant_slab',
    service: {
      amount: serviceAmount, raw_amount: serviceAmount, plants: svc.plants,
      slab: svc.slab || null, description: svc.description, hsn: svc.hsn,
      pricing_mode: svc.pricing_mode || 'plant_slab',
    },
    vermicompost: inputs.vermicompost
      ? { kg: inputs.vermicompost.kg, amount: round2(inputs.vermicompost.amount), gst_rate: vLine.gst_rate, hsn: vLine.hsn }
      : null,
    addons: priced.filter((l) => l.kind === 'addon').map((l) => ({
      addon_id: l.ref, name: l.description, unit_price: l.unit_price, quantity: l.qty,
      line_total: l.gross, gst_rate: l.gst_rate, hsn: l.hsn,
    })),
    addon_total: sumKind('addon'),
    products: priced.filter((l) => l.kind === 'product').map((l) => ({
      product_id: l.ref, name: l.description, unit_price: l.unit_price, quantity: l.qty,
      line_total: l.gross, gst_rate: l.gst_rate, hsn: l.hsn,
    })),
    product_total: sumKind('product'),
    surcharges,
    surcharge_total: round2(surcharges.reduce((s, l) => s + l.amount, 0)),
    subtotal: t.gross,                    // all lines, before coupon and GST
    coupon_base: couponBase,              // what a booking coupon is validated against
    discount_amount: t.discount,
    coupon_pre_tax: true,
    taxable_total: t.taxable,             // subtotal − discount
    gst_rate: GST_RATE,                   // service rate (fraction; older readers)
    vermicompost_gst_rate: (vermicompostTax().gst_rate) / 100,
    gst_breakup: t.gst_breakup,           // [{ rate: 18, taxable, amount }, …]
    gst_amount: t.gst,
    total: t.total,
    lines: priced.map(({ coupon_eligible, ...l }) => l),
  };
}

/**
 * Build a full quote.
 *  pricing          zonePricing(...) result
 *  plantCount       exact number of plants
 *  vermicompostKg   1 | 5 | 10 | null
 *  surcharges       active Surcharge rule rows (filtered here by zone/date)
 *  date             visit date (YYYY-MM-DD) for surcharge windows
 *  addons           [{ addon_id, name, unit_price, quantity, gst_rate, hsn, unit }]
 *  products         [{ product_id, name, unit_price, quantity, gst_rate, hsn, unit }]
 *  discount         coupon amount in rupees (validated by the caller against coupon_base)
 *  serviceType      config/serviceTypes.js slug
 *  catalogueService { name, amount } → price the service from the catalogue, not the slab
 */
function buildQuote({
  pricing, plantCount, vermicompostKg, surcharges = [], date, addons = [], products = [],
  discount = 0, serviceType = null, catalogueService = null, surchargeOverrides = {}, manualSurcharges = [],
}) {
  const sac = hsn.sacForServiceType(serviceType);
  let service;
  if (catalogueService) {
    const plants = Math.max(0, parseInt(plantCount, 10) || 0);
    service = {
      pricing_mode: 'catalogue', plants, slab: null, amount: round2(catalogueService.amount),
      description: catalogueService.name,
    };
  } else {
    const sc = serviceCharge(plantCount, pricing);
    if (!sc.ok) return { ok: false, code: sc.code, max_plants: sc.max_plants, plants: sc.plants, custom_quote: true };
    const types = require('../config/serviceTypes');
    const label = (serviceType && types.SERVICE_TYPES[serviceType] && serviceType !== types.DEFAULT_SERVICE_TYPE)
      ? `${types.SERVICE_TYPES[serviceType].name} — one-time visit`
      : 'Gardening & Plant Maintenance Service';
    service = {
      pricing_mode: 'plant_slab', plants: sc.plants, slab: sc.slab, amount: sc.amount,
      description: `${label} (${sc.plants} plant${sc.plants === 1 ? '' : 's'})`,
    };
  }
  service.hsn = sac.code;
  service.gst_rate = sac.gst_rate == null ? 18 : Number(sac.gst_rate);
  service.unit = 'Visit';

  const vermicompost = vermicompostLine(vermicompostKg, pricing);
  const rules = computeSurcharges(surcharges, { zoneId: pricing.zone_id, date, serviceAmount: service.amount })
    .map(({ amount, basis, ...r }) => r);
  const surchargeRow = hsn.forKey('line:surcharge');

  const inputs = {
    service_type: serviceType || null,
    service,
    vermicompost,
    addons,
    products,
    surcharge_rules: rules,
    surcharge_overrides: surchargeOverrides || {},
    manual_surcharges: manualSurcharges || [],
    surcharge_hsn: surchargeRow.code,
    surcharge_gst_rate: surchargeRow.gst_rate == null ? 18 : Number(surchargeRow.gst_rate),
    discount: round2(discount || 0),
  };
  const q = quoteFromInputs(inputs);
  q.zone_id = pricing.zone_id;
  q.inputs = inputs;
  return q;
}

// What a booking keeps so a later admin price change never alters it.
// version 2 = slab pricing, per-line tax, coupon before GST.
function pricingSnapshot(pricing, quote) {
  return {
    version: 2,
    coupon_pre_tax: true,
    zone_id: pricing.zone_id,
    slabs: pricing.slabs,
    vermicompost: pricing.vermicompost,
    plants: quote.plants,
    service_type: quote.service_type,
    pricing_mode: quote.pricing_mode,
    service_amount: quote.service.amount,
    inputs: quote.inputs,
    lines: quote.lines,
    subtotal: quote.subtotal,
    discount: quote.discount_amount,
    taxable_total: quote.taxable_total,
    gst_amount: quote.gst_amount,
    total: quote.total,
    priced_at: new Date().toISOString(),
  };
}

// Older app/website builds compute "base_price (first 10 plants) + Σ plants in
// each interval × rate" locally from GET /pricing/one-time. These intervals
// reproduce the slab table EXACTLY under that formula: a one-plant interval at
// the start of each range carries the price jump, the rest of the range is ₹0.
function legacyIntervals(pricing) {
  const out = [];
  let prevPrice = pricing.base_price;   // price at 10 plants
  for (const s of pricing.slabs) {
    if (s.max <= LEGACY_BASE_PLANTS) continue;                       // inside the "first 10" block
    const from = Math.max(s.min, LEGACY_BASE_PLANTS + 1);
    const jump = s.min > LEGACY_BASE_PLANTS ? round2(s.price - prevPrice) : 0;
    out.push({ min: from, max: from, rate: jump });
    if (s.max > from) out.push({ min: from + 1, max: s.max, rate: 0 });
    prevPrice = s.price;
  }
  return out;
}

// Legacy per-plant slab view (GET /pricing/plant-slabs) for app builds that
// add zone.base_price + slab.extra: one row per range.
function legacySlabs(pricing) {
  return pricing.slabs
    .filter((s) => s.max > LEGACY_BASE_PLANTS)
    .map((s) => ({ min: Math.max(s.min, LEGACY_BASE_PLANTS + 1), max: s.max, extra: round2(s.price - pricing.base_price) }));
}

// ── DB helpers ───────────────────────────────────────────────────────────────

let surchargeCache = { rows: null, at: 0 };
const SURCHARGE_CACHE_MS = 30 * 1000;

async function getActiveSurcharges() {
  if (surchargeCache.rows && Date.now() - surchargeCache.at < SURCHARGE_CACHE_MS) return surchargeCache.rows;
  const { Surcharge } = require('../models');
  const rows = (await Surcharge.findAll({ where: { is_active: true }, order: [['id', 'ASC']] }))
    .map((r) => r.get({ plain: true }));
  surchargeCache = { rows, at: Date.now() };
  return rows;
}

function invalidateSurchargeCache() { surchargeCache = { rows: null, at: 0 }; }

function todayIST() {
  const now = new Date(Date.now() + 330 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

async function logPricingAudit({ entity_type, entity_id, zone_id = null, action, before = null, after = null, actor_id = null, note = null }, opts = {}) {
  try {
    const { PricingAudit } = require('../models');
    await PricingAudit.create({
      entity_type, entity_id, zone_id, action,
      before_value: before, after_value: after, actor_id, note: note ? String(note).slice(0, 255) : null,
    }, opts);
  } catch (e) {
    console.error('[pricing] audit write failed:', e.message);
  }
}

module.exports = {
  MIN_PLANTS, SPEC_MAX_PLANTS, GST_RATE, LEGACY_BASE_PLANTS,
  get VERMICOMPOST_GST_RATE() { return vermicompostTax().gst_rate / 100; },
  // Kept for older callers: plants covered by the first range.
  BASE_PLANTS: DEFAULT_SLABS[0].max,
  DEFAULT_SLABS, DEFAULT_INTERVALS, DEFAULT_VERMICOMPOST, VERMICOMPOST_SIZES,
  parseJson, round2, vermicompostTax,
  normalizeSlabs, validateSlabs, normalizeVermicompost, validateVermicompost,
  zonePricing, serviceCharge, vermicompostLine,
  surchargeApplies, computeSurcharges, effectiveSurcharges,
  buildQuote, quoteFromInputs, pricingSnapshot, legacyIntervals, legacySlabs,
  getActiveSurcharges, invalidateSurchargeCache, todayIST, logPricingAudit,
};
