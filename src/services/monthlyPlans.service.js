// ─────────────────────────────────────────────────────────────────────────────
// Monthly plant-care booking — 3-step flow (spec "Monthly Booking FINAL",
// 10 Oct 2026): plants → visits/month + recurring weekday(s) → review & pay.
//
// The approved price matrix lives here as defaults and is admin-editable via
// SystemSetting 'monthly_plan_matrix'. Eligibility is encoded by which visit
// prices exist on a tier (a missing cell = combination not offered):
//   10–50 plants  → 3 or 4 visits
//   60–100 plants → 2, 3 or 4 visits
//   150–300       → 2, 3, 4 or 8 visits
// Weekend surcharge is per actual scheduled weekend visit, from the generated
// dates — never a flat maximum. The server generates the first month's dates
// from the selected start date + recurring weekday(s) and is the authority on
// the final amount (client calculations are display-only).
// ─────────────────────────────────────────────────────────────────────────────
const { SystemSetting } = require('../models');

const MATRIX_KEY = 'monthly_plan_matrix';
const CACHE_MS = 30 * 1000;

// Approved pricing matrix (₹/month, GST extra). prices keys = visits/month.
const DEFAULT_MATRIX = {
  version: 1,
  weekend_surcharge: 100,          // ₹ per scheduled Saturday/Sunday visit
  gst_rate: 0.18,
  tiers: [
    { plants: 10,  compost_kg: 3,  prices: { 3: 1199, 4: 1299 } },
    { plants: 15,  compost_kg: 5,  prices: { 3: 1499, 4: 1899 } },
    { plants: 20,  compost_kg: 5,  prices: { 3: 1699, 4: 2199 } },
    { plants: 30,  compost_kg: 5,  prices: { 3: 1899, 4: 2499 } },
    { plants: 40,  compost_kg: 7,  prices: { 3: 2499, 4: 2999 } },
    { plants: 50,  compost_kg: 7,  prices: { 3: 2999, 4: 3499 } },
    { plants: 60,  compost_kg: 10, prices: { 2: 2599, 3: 3299, 4: 3999 } },
    { plants: 70,  compost_kg: 10, prices: { 2: 2799, 3: 3499, 4: 4399 } },
    { plants: 80,  compost_kg: 15, prices: { 2: 2999, 3: 3999, 4: 4799 } },
    { plants: 100, compost_kg: 20, prices: { 2: 3499, 3: 4999, 4: 5699 } },
    { plants: 150, compost_kg: 20, prices: { 2: 3999, 3: 5499, 4: 6499, 8: 11999 } },
    { plants: 200, compost_kg: 40, prices: { 2: 4499, 3: 5699, 4: 6799, 8: 12999 } },
    { plants: 300, compost_kg: 60, prices: { 2: 4999, 3: 6999, 4: 7999, 8: 14999 } },
  ],
};

const WEEKDAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ALLOWED_VISITS = [2, 3, 4, 8];

let cache = null;
let cacheAt = 0;

function validateMatrix(m) {
  const errors = [];
  if (!Number.isFinite(m.weekend_surcharge) || m.weekend_surcharge < 0) errors.push('weekend_surcharge must be 0 or more');
  if (!Number.isFinite(m.gst_rate) || m.gst_rate < 0 || m.gst_rate > 1) errors.push('gst_rate must be between 0 and 1');
  if (!Array.isArray(m.tiers) || !m.tiers.length) errors.push('tiers must be a non-empty list');
  else {
    const seen = new Set();
    for (const t of m.tiers) {
      if (!Number.isFinite(t.plants) || t.plants <= 0) { errors.push('every tier needs a positive plant count'); continue; }
      if (seen.has(t.plants)) errors.push(`duplicate tier for ${t.plants} plants`);
      seen.add(t.plants);
      if (!Number.isFinite(t.compost_kg) || t.compost_kg < 0) errors.push(`tier ${t.plants}: compost_kg must be 0 or more`);
      const prices = t.prices || {};
      const keys = Object.keys(prices);
      if (!keys.length) errors.push(`tier ${t.plants}: needs at least one visit price`);
      for (const k of keys) {
        if (!ALLOWED_VISITS.includes(Number(k))) errors.push(`tier ${t.plants}: visits must be one of ${ALLOWED_VISITS.join('/')}`);
        if (!Number.isFinite(Number(prices[k])) || Number(prices[k]) <= 0) errors.push(`tier ${t.plants}: price for ${k} visits must be positive`);
      }
    }
  }
  return errors;
}

function normalizeMatrix(raw) {
  const m = {
    version: Number.isFinite(raw?.version) ? raw.version : 1,
    weekend_surcharge: Number(raw?.weekend_surcharge ?? DEFAULT_MATRIX.weekend_surcharge),
    gst_rate: Number(raw?.gst_rate ?? DEFAULT_MATRIX.gst_rate),
    tiers: Array.isArray(raw?.tiers) && raw.tiers.length
      ? raw.tiers.map((t) => ({
          plants: Number(t.plants),
          compost_kg: Number(t.compost_kg) || 0,
          prices: Object.fromEntries(Object.entries(t.prices || {}).map(([k, v]) => [Number(k), Number(v)])),
        })).sort((a, b) => a.plants - b.plants)
      : DEFAULT_MATRIX.tiers,
  };
  return m;
}

async function getMatrix() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  let saved = null;
  try {
    const row = await SystemSetting.findOne({ where: { key: MATRIX_KEY } });
    if (row && row.value) saved = JSON.parse(row.value);
  } catch { /* defaults */ }
  const m = normalizeMatrix(saved || DEFAULT_MATRIX);
  cache = m;
  cacheAt = Date.now();
  return m;
}

async function saveMatrix(patch) {
  const current = await getMatrix();
  const next = normalizeMatrix({ ...current, ...patch });
  const errors = validateMatrix(next);
  if (errors.length) { const e = new Error(errors.join('; ')); e.status = 400; throw e; }
  next.version = (current.version || 1) + 1;
  const [row] = await SystemSetting.findOrCreate({ where: { key: MATRIX_KEY }, defaults: { value: JSON.stringify(next) } });
  if (row.value !== JSON.stringify(next)) await row.update({ value: JSON.stringify(next) });
  cache = next;
  cacheAt = Date.now();
  return next;
}

// ── Date generation ──────────────────────────────────────────────────────────
const toUTC = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
};
const fmt = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const isWeekend = (d) => d.getUTCDay() === 0 || d.getUTCDay() === 6;

// First occurrence of `dow` on or after `from`.
function firstOnOrAfter(from, dow) {
  const diff = (dow - from.getUTCDay() + 7) % 7;
  return addDays(from, diff);
}

// Generate the first month's visit dates per the scheduling rules.
//   2 visits: selected weekday, second ~15 days later (same weekday, +14).
//   3 visits: three consecutive weekly occurrences of the weekday.
//   4 visits: weekly on the weekday.
//   8 visits: both selected weekdays each week for 4 weeks.
function generateVisitDates({ visits, weekdays, start_date }) {
  const v = Number(visits);
  if (!ALLOWED_VISITS.includes(v)) { const e = new Error('visits must be 2, 3, 4 or 8'); e.status = 400; throw e; }

  const days = (Array.isArray(weekdays) ? weekdays : [weekdays])
    .map((w) => String(w || '').toLowerCase().slice(0, 3))
    .filter((w) => w in WEEKDAYS);
  const unique = [...new Set(days)];
  if (v === 8) {
    if (unique.length !== 2) { const e = new Error('Pick two different weekdays for the 8-visit plan'); e.status = 400; throw e; }
  } else if (unique.length !== 1) {
    const e = new Error('Pick one preferred weekday'); e.status = 400; throw e;
  }

  // Never plan a visit before tomorrow (IST), whatever start date was sent.
  const { tomorrowIST } = require('./availability.service');
  const earliest = toUTC(tomorrowIST());
  const asked = toUTC(start_date);
  const from = asked && asked > earliest ? asked : earliest;
  let dates = [];
  if (v === 8) {
    const [a, b] = unique.map((w) => firstOnOrAfter(from, WEEKDAYS[w]));
    for (let w = 0; w < 4; w++) dates.push(addDays(a, w * 7), addDays(b, w * 7));
    dates.sort((x, y) => x - y);
  } else {
    const first = firstOnOrAfter(from, WEEKDAYS[unique[0]]);
    if (v === 2) dates = [first, addDays(first, 14)];
    else dates = Array.from({ length: v }, (_, i) => addDays(first, i * 7));
  }
  return { weekdays: unique, dates: dates.map(fmt), weekend_count: dates.filter(isWeekend).length };
}

// Swap individual generated dates for customer-picked alternatives. Each
// replacement must sit within ±ALT_WINDOW_DAYS of the date it replaces, be
// tomorrow or later, and not collide with another planned date.
function applyDateOverrides(dates, overrides) {
  if (!overrides || typeof overrides !== 'object' || !Object.keys(overrides).length) return dates;
  const { ALT_WINDOW_DAYS, tomorrowIST } = require('./availability.service');
  const minDate = tomorrowIST();
  const out = [...dates];
  for (const [from, to] of Object.entries(overrides)) {
    const i = out.indexOf(from);
    if (i === -1) { const e = new Error(`${from} is not one of the planned visit dates`); e.status = 400; throw e; }
    const a = toUTC(from), b = toUTC(to);
    if (!b) { const e = new Error(`Invalid replacement date for ${from}`); e.status = 400; throw e; }
    if (Math.abs(b - a) / 86400000 > ALT_WINDOW_DAYS) {
      const e = new Error(`A replacement for ${from} must be within ${ALT_WINDOW_DAYS} days of it`); e.status = 400; throw e;
    }
    if (to < minDate) { const e = new Error('Replacement dates must be from tomorrow onwards'); e.status = 400; throw e; }
    out[i] = to;
  }
  if (new Set(out).size !== out.length) { const e = new Error('Two visits cannot fall on the same day'); e.status = 400; throw e; }
  return out.sort();
}

// Last day of a monthly period that starts on `startIso` (start + 1 month − 1 day).
function periodEnd(startIso) {
  const d = toUTC(startIso);
  const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate();
  const lastOfNext = new Date(Date.UTC(y, mo + 2, 0)).getUTCDate();
  return fmt(addDays(new Date(Date.UTC(y, mo + 1, Math.min(day, lastOfNext))), -1));
}

// ── Quote: the single source of truth for the payable amount ────────────────
// With a location (geofence_id and/or service_latitude/longitude) the quote
// also carries `availability` for every planned date; checkout is refused
// unless every date is open.
async function quote({
  plants, visits, weekdays, start_date, coupon_code, date_overrides,
  geofence_id, zone_id, service_latitude, service_longitude,
}) {
  const m = await getMatrix();
  const tier = m.tiers.find((t) => t.plants === Number(plants));
  if (!tier) { const e = new Error('Please choose one of the offered plant quantities'); e.status = 400; throw e; }
  const base = Number(tier.prices[Number(visits)]);
  if (!Number.isFinite(base)) { const e = new Error(`${visits} visits/month is not offered for ${tier.plants} plants`); e.status = 400; throw e; }

  const schedule = generateVisitDates({ visits, weekdays, start_date });
  schedule.dates = applyDateOverrides(schedule.dates, date_overrides);
  schedule.weekend_count = schedule.dates.filter((d) => isWeekend(toUTC(d))).length;
  const weekend_surcharge = schedule.weekend_count * m.weekend_surcharge;

  let availability = { checked: false };
  const location = {
    geofence_id: geofence_id || zone_id || null,
    lat: service_latitude, lng: service_longitude,
  };
  const hasLocation = location.geofence_id
    || (Number.isFinite(parseFloat(location.lat)) && Number.isFinite(parseFloat(location.lng)));
  if (hasLocation) {
    availability = await require('./availability.service').checkSchedule({
      location,
      dates: schedule.dates,
      currentWeekdays: schedule.weekdays,
      generate: (wd) => generateVisitDates({ visits, weekdays: [wd], start_date }).dates,
    });
  }

  // Coupon (scope 'subscription') validates against the pre-GST base.
  let discount = 0, coupon = null;
  if (coupon_code && String(coupon_code).trim()) {
    const { validateCoupon } = require('../utils/coupon');
    const result = await validateCoupon(coupon_code, base, 'subscription');
    if (!result.ok) { const e = new Error(result.reason || 'Coupon could not be applied'); e.status = 400; throw e; }
    discount = result.discount;
    coupon = result.coupon;
  }

  const taxable = Math.max(0, base + weekend_surcharge - discount);
  const gst = Math.round(taxable * m.gst_rate * 100) / 100;
  const total = Math.round((taxable + gst) * 100) / 100;

  return {
    matrix_version: m.version,
    plants: tier.plants,
    compost_kg: tier.compost_kg,
    visits: Number(visits),
    weekdays: schedule.weekdays,
    start_date: schedule.dates[0],
    visit_dates: schedule.dates,
    weekend_visits: schedule.weekend_count,
    weekend_surcharge_per_visit: m.weekend_surcharge,
    weekend_surcharge,
    base_price: base,
    discount,
    coupon,
    gst_rate: m.gst_rate,
    gst,
    total,
    period_end: periodEnd(schedule.dates[0]),
    availability,
  };
}

// Hidden anchor plan so matrix subscriptions satisfy the plan_id FK and every
// consumer that renders `plan.name` keeps working. Never shown as a card
// (is_active false; GET /plans filters on is_active).
async function ensureMatrixPlan() {
  const { ServicePlan } = require('../models');
  const [plan] = await ServicePlan.findOrCreate({
    where: { slug: 'monthly-care-matrix' },
    defaults: {
      name: 'Monthly Plant Care',
      slug: 'monthly-care-matrix',
      description: 'Monthly plant-care subscription (plants × visits matrix pricing)',
      plan_type: 'subscription',
      visits_per_month: 4,
      price: 0,
      duration_days: 30,
      is_active: false,
    },
  });
  return plan;
}

// The matrix anchor plan doubles as the ONE monthly card customers see on the
// app and website ("Monthly Plant Care — from ₹X / month"). Tapping a
// subscription card already opens the 3-step builder on both, so this needs no
// app release. Kept in step with the matrix on every save.
async function syncMatrixPlanCard() {
  const m = await getMatrix();
  const plan = await ensureMatrixPlan();
  const prices = m.tiers.flatMap((t) => Object.values(t.prices).map(Number)).filter((n) => n > 0);
  const plantsMin = Math.min(...m.tiers.map((t) => t.plants));
  const plantsMax = Math.max(...m.tiers.map((t) => t.plants));
  const visitOpts = [...new Set(m.tiers.flatMap((t) => Object.keys(t.prices).map(Number)))].sort((a, b) => a - b);
  await plan.update({
    name: 'Monthly Plant Care',
    tagline: 'Build your own plan — your plants, your visits, your days',
    plan_summary: 'Custom monthly plan',
    description: 'Choose how many plants you have, how many visits you want each month and your preferred day(s). The price is worked out for your exact choices.',
    price: prices.length ? Math.min(...prices) : 0,
    price_subtitle: 'per month, onwards',
    visits_per_month: 0,
    max_plants: plantsMax,
    duration_days: 30,
    is_best_value: true,
    button_text: 'Build my plan',
    features: [
      `${plantsMin} to ${plantsMax} plants`,
      `${visitOpts.join(', ').replace(/, (\d+)$/, ' or $1')} visits a month`,
      'Pick your visit day(s) — gardener availability checked before you pay',
      'Compost included every month',
      `₹${m.weekend_surcharge} extra only for visits on Saturday or Sunday`,
      'Renews monthly from your wallet, with autopay as backup',
    ],
    is_active: true,
  });
  return plan;
}

// Remove every fixed subscription plan (monthly AND annual). Plans no
// subscription ever used are deleted outright; plans that existing customers
// bought are kept only as hidden history (deleting them would orphan those
// subscriptions and their invoices). Then publish the matrix card.
async function retireLegacyPlans() {
  const { ServicePlan, Subscription } = require('../models');
  const { Op } = require('sequelize');
  const legacy = await ServicePlan.findAll({
    where: { plan_type: 'subscription', slug: { [Op.or]: [{ [Op.ne]: 'monthly-care-matrix' }, { [Op.is]: null }] } },
  });
  const deleted = [], hidden = [];
  for (const p of legacy) {
    const inUse = await Subscription.count({ where: { plan_id: p.id } });
    if (!inUse) {
      try { await p.destroy(); deleted.push(p.name); continue; } catch { /* referenced elsewhere */ }
    }
    await p.update({ is_active: false });
    hidden.push(p.name);
  }
  await syncMatrixPlanCard();
  return { deleted, hidden };
}

// Create visit bookings for an ACTIVE matrix subscription's planned_dates.
// Idempotent per date, so it serves both the first month and every renewal.
async function scheduleSubscriptionVisits(subscriptionId) {
  const { Subscription, Booking } = require('../models');
  const { Op } = require('sequelize');
  const sub = await Subscription.findByPk(subscriptionId);
  if (!sub || sub.status !== 'active') return { created: 0 };
  const allDates = Array.isArray(sub.planned_dates) ? sub.planned_dates : [];
  if (!allDates.length) return { created: 0 };
  const existing = await Booking.findAll({
    where: { subscription_id: sub.id, scheduled_date: { [Op.in]: allDates } },
    attributes: ['scheduled_date'], raw: true,
  });
  const have = new Set(existing.map((b) => String(b.scheduled_date).slice(0, 10)));
  const dates = allDates.filter((d) => !have.has(d));
  if (!dates.length) return { created: 0, skipped: 'already scheduled' };

  const snapshot = sub.plan_snapshot || {};
  const basePerVisit = Math.round(((Number(snapshot.base_price) || 0) / allDates.length) * 100) / 100;
  const surchargePerWeekendVisit = Number(snapshot.weekend_surcharge_per_visit) || 0;
  const genOTP = () => Math.floor(1000 + Math.random() * 9000).toString();
  const genNumber = () => `GKM${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 90 + 10)}`.slice(0, 20);

  let created = 0;
  const unassigned = [];
  for (const d of dates) {
    const dt = toUTC(d);
    if (!dt) continue;
    const visit = await Booking.create({
      booking_number: genNumber(),
      customer_id: sub.customer_id,
      gardener_id: sub.preferred_gardener_id || null,
      subscription_id: sub.id,
      zone_id: sub.zone_id,
      geofence_id: sub.geofence_id || sub.zone_id,
      booking_type: 'subscription',
      status: sub.preferred_gardener_id ? 'assigned' : 'pending',
      assigned_at: sub.preferred_gardener_id ? new Date() : null,
      scheduled_date: d,
      scheduled_time: '09:00:00',
      otp: genOTP(),
      service_address: sub.service_address,
      service_latitude: sub.service_latitude,
      service_longitude: sub.service_longitude,
      plant_count: sub.plant_count,
      base_amount: basePerVisit,
      extra_amount: isWeekend(dt) ? surchargePerWeekendVisit : 0,
      total_amount: basePerVisit + (isWeekend(dt) ? surchargePerWeekendVisit : 0),
    });
    if (!visit.gardener_id) unassigned.push(visit.id);
    created++;
  }
  // Visits with no preferred gardener go to wave dispatch: those already within
  // policy.dispatch.lead_days now, the rest when the dispatch tick reaches them.
  const dispatch = require('./dispatch.service');
  for (const id of unassigned) {
    await dispatch.startDispatch(id).catch((e) => console.error('[dispatch] subscription visit start failed:', e.message));
  }
  return { created };
}

module.exports = {
  DEFAULT_MATRIX, getMatrix, saveMatrix, quote, generateVisitDates, periodEnd,
  ensureMatrixPlan, syncMatrixPlanCard, retireLegacyPlans, scheduleSubscriptionVisits, MATRIX_KEY,
};
