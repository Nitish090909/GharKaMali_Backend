// ─────────────────────────────────────────────────────────────────────────────
// Gardener policy (v1.1 spec): engagement models A/B/C, fees, dispatch, rating.
// All rates and limits live here as a versioned, admin-editable config — never
// hardcoded at call sites (spec 12b.1). Money is stored in PAISE.
// The defaults below are the DRAFT v1.1 numbers; every value can be changed
// from the admin panel, and each save bumps `version` so payout lines can
// record the rate version they were computed under.
// ─────────────────────────────────────────────────────────────────────────────
const { SystemSetting } = require('../models');

const POLICY_KEY = 'gardener_policy_config';
const CACHE_MS = 30 * 1000;

const DEFAULT_POLICY = {
  version: 1,
  tnc_version: 'v1.1',
  salaried: {
    salary_min_paise: 1800000,        // Rs 18,000
    salary_max_paise: 2000000,        // Rs 20,000
    compost_rate_pct: 10,
    petrol: 'provided_or_reimbursed',
    exit_notice_days: 30,
    // 4.1.5 part-month salary = salary × payable days ÷ days in month.
    // Payable day = present, or a weekly off, or a company holiday (blocked
    // date) — and approved leave only when approved_leave_paid = 1 (the policy
    // leaves leave to law; off by default until HR/CA decides).
    weekly_offs: 'sun',               // comma list of mon..sun, or 'none'
    holidays_paid: 1,
    approved_leave_paid: 0,
  },
  commission: {
    job_share_pct: 35,                // of booking cost per successful job
    partner_rate_pct: 5,
    compost_rate_pct: 10,
    petrol: 'none',
    exit_notice_days: 15,
  },
  day: {
    day_rate_paise: 100000,           // Rs 1,000 per worked day
    milestone_days: 4,                // 4 successful days →
    milestone_payout_paise: 500000,   // flat Rs 5,000
    overtime_rate_paise_per_hour: 12000, // Rs 120/h after shift end
    overtime_block_minutes: 30,       // completed 30-minute blocks
    overtime_review_working_days: 2,  // unapproved overtime reviewed within 2 working days
    partial_rate_paise_per_hour: 25000,  // Rs 250 per completed hour (not a successful day)
    partial_cap_paise: 100000,        // max Rs 1,000
    shift_start: '09:00',
    shift_end: '18:00',
    expected_hours_min: 4,
    expected_hours_max: 5,
    checkin_grace_minutes: 15,
    change_notice_hours: 48,          // free-day changes 48h ahead
    compost_rate_pct: 10,
    petrol: 'reimbursed',
    exit_notice_days: 7,
  },
  fees: {
    registration_fee_paise: 300000,   // Rs 3,000 once
    instalments: 3,
    instalment_amount_paise: 100000,
    kit_issue_days: 15,               // refundable if kit not issued in 15 days
    referral_month1_paise: 100000,    // Rs 1,000 after 1 month
    referral_month6_paise: 150000,    // Rs 1,500 after 6 successful months
    referral_window_months: 9,        // 6 successful months within 9 months of joining
    referral_m1_days: 30,             // "1 month" = 30 days from the first job (7.4)
    referral_m6_months: 6,
    referral_exit_lookback_months: 12, // no referral of someone who exited within 12 months (7.6)
  },
  // Petrol reimbursement (A 4.1.2, C 4.3.7; B none). With a per-km rate set,
  // a claim's amount is km × rate; otherwise the gardener states the amount.
  petrol: {
    rate_per_km_paise: 0,
    max_claim_paise: 0,               // 0 = no per-claim cap
  },
  // Wave dispatch (ruling 15 Dec 2026: waves win over one-at-a-time):
  // wave 1 = top `wave_size` ranked gardeners, wave 2 = next `wave_size`,
  // wave 3 = all remaining eligible within expanded_radius_km (policy 5.5:
  // widen 5 → 8 km and re-broadcast), then ops escalation. First acceptance
  // wins, atomically. Straight-line distance; ranking is the strict 5.4 order.
  dispatch: {
    wave_size: 5,
    waves: 3,
    window_minutes_near: 10,          // job starts within near_threshold_hours
    window_minutes_far: 20,           // job further out
    near_threshold_hours: 24,
    radius_km: 5,
    expanded_radius_km: 8,
    live_location_fresh_minutes: 15,
    halfway_reminder: 1,              // 1 = remind at half the window
    alert_after_minutes: 30,          // ops alert if still unaccepted
    new_gardener_rating: 4.0,
    // Visits one gardener can take in a 9–6 day; drives the availability
    // check customers see before paying for a monthly plan.
    daily_visit_capacity: 6,
    // RETIRED (founder decision 6, 16 Dec 2026): ranking is now the strict
    // policy 5.4 order — 1-km distance band, then rating, then longest wait
    // since last job. Kept only so saved configs / the admin form still load.
    rank_weights: { proximity: 35, cluster: 25, quality: 20, reliability: 10, fairness: 10 },
    distance_band_km: 1,              // 5.4: nearest first in 1-km bands
    // Subscription / admin visits enter dispatch this many days before the
    // visit (one-time bookings are dispatched as soon as they are paid).
    lead_days: 3,
    // Travel buffer between two jobs (Dispatch spec §4 / policy 5.3).
    travel_buffer_minutes: 45,
    travel_buffer_same_society_minutes: 30,
    same_society_km: 0.3,             // two addresses this close = same society
    // Ops alerts (policy 5.5.1): at once when a job starting within this many
    // hours has no gardener; otherwise after this many failed offers.
    urgent_alert_hours: 2,
    failed_offers_alert: 3,
    // Customer no-show (policy 4.4 + dispatch spec §8): wait at the door, then
    // the required contact attempts, before the visit can close as no-show.
    customer_wait_minutes: 15,
    customer_contact_attempts: 3,
    // Gardener-side job alerts (dispatch spec §14).
    gardener_prompt_minutes: 60,      // "your job starts in 1 hour" prompt
    no_travel_alert_minutes: 15,      // ops alert if travel not started by then
    // Gardener no-show (policy 5.7, founder decision 7): not travelling and not
    // arrived by start + grace → re-dispatch + conduct record (no money).
    no_show_grace_minutes: 15,
    // Automatic detection applies only to visits on/after this IST date, so
    // rows left stale before the rule shipped are never flagged.
    no_show_auto_from: '2026-12-17',
    no_show_window_days: 90,
    arrived_stuck_minutes: 45,        // ops alert: arrived, visit not started
  },
  rating: {
    window_days: 90,
    min_ratings: 10,                  // no penalty below this many reviews
    warn_threshold: 4.0,
    low_threshold: 3.5,
    deduct_mid_pct: 2,                // 3.50–3.99, second consecutive month
    deduct_low_pct: 3,                // below 3.50, second consecutive month
    cap_pct: 3,                       // deduction cap per cycle
    appeal_days: 7,
  },
  attendance: {
    checkin_flag_distance_m: 200,
  },
  monthly: {                           // "successful month" activity levels (7.3), referrals only
    paid_days_a: 22,                   // (salary itself is pro-rated by payable days, 4.1.5)
    successful_jobs_b: 20,
    successful_days_c: 4,
  },
  payout: {
    claims_close_day: 2,
    statement_day: 4,
    payment_day: 7,
    // 9.3 TDS — the CA sets category and rate, so both default to 0 (off).
    // tds_salary_pct applies to Model A statements (salary, s.392), and
    // tds_other_pct to B/C (other payments, s.393). Base: the statement's
    // pay after penalties/reversals, excluding petrol reimbursement.
    tds_salary_pct: 0,
    tds_other_pct: 0,
  },
  switching: {
    min_gap_months: 3,
    notice_days: 15,
  },
  // Onboarding gate, T&C e-signature, grievances (gardenerOnboarding.service).
  onboarding: {
    // Rollout defaults: e-sign stays OFF (tick-only acceptance, which the
    // current gardener app supports) until the new app is in the stores.
    tnc_esign_required: 0,            // 1 = acceptance needs scroll-to-end + 4 boxes + OTP (Pack part B)
    legacy_dispatch: 1,               // 1 = gardeners with no status yet get offers only once they accept the current T&C; 0 = ACTIVE only
    // Until this IST date (inclusive), ACTIVE and legacy gardeners keep
    // getting offers without having accepted the current T&C; the app keeps
    // prompting them. Set a past date to enforce immediately.
    tnc_grace_until: '2027-01-31',
    // 1 = /auth/gardener-register requires the phone OTP and the home pin.
    // 0 = both optional at sign-up (current app); they show on the checklist.
    strict_registration: 0,
    grievance_ack_hours: 48,          // Terms §19
    grievance_resolve_days: 15,
  },
};

// Fields that must be STRICTLY positive (spec 12h: reject zero timeout etc.).
const MUST_BE_POSITIVE = new Set([
  'dispatch.wave_size', 'dispatch.waves', 'dispatch.window_minutes_near',
  'dispatch.window_minutes_far', 'dispatch.near_threshold_hours',
  'dispatch.radius_km', 'dispatch.expanded_radius_km', 'dispatch.daily_visit_capacity',
  'dispatch.distance_band_km', 'dispatch.customer_contact_attempts', 'dispatch.no_show_window_days',
  'day.day_rate_paise', 'day.milestone_days', 'day.overtime_block_minutes',
  'fees.registration_fee_paise', 'rating.window_days', 'rating.min_ratings',
]);

let cache = null;
let cacheAt = 0;

const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

// Merge a saved/patch object onto the defaults, keeping ONLY known keys so a
// typo'd or malicious field can never enter the config.
function mergeKnown(base, patch) {
  const out = {};
  for (const [k, def] of Object.entries(base)) {
    const v = patch ? patch[k] : undefined;
    if (isPlainObject(def)) out[k] = mergeKnown(def, isPlainObject(v) ? v : undefined);
    else out[k] = v === undefined ? def : v;
  }
  return out;
}

// Validate against the defaults' shape: numbers stay numbers and non-negative,
// positives stay positive, strings stay non-empty strings, HH:MM stays HH:MM.
function validate(cfg, base = DEFAULT_POLICY, path = []) {
  const errors = [];
  for (const [k, def] of Object.entries(base)) {
    const p = [...path, k].join('.');
    const v = cfg[k];
    if (isPlainObject(def)) {
      errors.push(...validate(v, def, [...path, k]));
      continue;
    }
    if (typeof def === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) { errors.push(`${p} must be a number`); continue; }
      if (v < 0) errors.push(`${p} cannot be negative`);
      if (MUST_BE_POSITIVE.has(p) && v <= 0) errors.push(`${p} must be greater than zero`);
      if (p.endsWith('_pct') && v > 100) errors.push(`${p} cannot exceed 100`);
    } else if (typeof def === 'string') {
      if (typeof v !== 'string' || !v.trim()) { errors.push(`${p} must be a non-empty string`); continue; }
      if (/^\d{2}:\d{2}$/.test(def) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) errors.push(`${p} must be HH:MM`);
      if (/^\d{4}-\d{2}-\d{2}$/.test(def) && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))) errors.push(`${p} must be YYYY-MM-DD`);
    }
  }
  if (path.length === 0) {
    if (cfg.dispatch.expanded_radius_km < cfg.dispatch.radius_km) {
      errors.push('dispatch.expanded_radius_km must be at least dispatch.radius_km');
    }
    if (cfg.salaried.salary_max_paise < cfg.salaried.salary_min_paise) {
      errors.push('salaried.salary_max_paise must be at least salary_min_paise');
    }
    const offs = String(cfg.salaried.weekly_offs || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    if (!(offs.length === 1 && offs[0] === 'none') && !offs.every((d) => ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].includes(d))) {
      errors.push("salaried.weekly_offs must be a comma list of mon..sun, or 'none'");
    }
  }
  return errors;
}

async function getPolicy() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  let saved = null;
  try {
    const row = await SystemSetting.findOne({ where: { key: POLICY_KEY } });
    if (row && row.value) saved = JSON.parse(row.value);
  } catch { /* fall through to defaults */ }
  const cfg = mergeKnown(DEFAULT_POLICY, saved || {});
  cfg.version = Number.isFinite(saved?.version) ? saved.version : 1;
  cache = cfg;
  cacheAt = Date.now();
  return cfg;
}

async function savePolicy(patch) {
  const current = await getPolicy();
  const next = mergeKnown(DEFAULT_POLICY, mergeKnown(current, patch || {}));
  if (typeof patch?.tnc_version === 'string' && patch.tnc_version.trim()) next.tnc_version = patch.tnc_version.trim();
  const errors = validate(next);
  if (errors.length) { const e = new Error(errors.join('; ')); e.status = 400; throw e; }
  next.version = (current.version || 1) + 1;
  const [row] = await SystemSetting.findOrCreate({ where: { key: POLICY_KEY }, defaults: { value: JSON.stringify(next) } });
  if (row.value !== JSON.stringify(next)) await row.update({ value: JSON.stringify(next) });
  cache = next;
  cacheAt = Date.now();
  return next;
}

const inr = (paise) => '₹' + Math.round(paise / 100).toLocaleString('en-IN');

// The 3 onboarding cards (spec 12a.2) with live config values, in English and
// Hindi. The app shows them with none pre-selected.
function modelCards(cfg) {
  const s = cfg.salaried, b = cfg.commission, d = cfg.day;
  return [
    {
      model: 'SALARIED',
      title_en: 'Monthly Salaried',
      title_hi: 'मासिक वेतन',
      text_en: `${inr(s.salary_min_paise)}–${inr(s.salary_max_paise)} a month. Petrol provided or reimbursed. ${s.compost_rate_pct}% on compost. Subject to company approval.`,
      text_hi: `${inr(s.salary_min_paise)}–${inr(s.salary_max_paise)} प्रति माह। पेट्रोल कंपनी देगी या भरपाई करेगी। कम्पोस्ट बिक्री पर ${s.compost_rate_pct}% कमीशन। कंपनी की मंज़ूरी ज़रूरी है।`,
    },
    {
      model: 'COMMISSION',
      title_en: 'Commission-Based',
      title_hi: 'कमीशन आधारित',
      text_en: `${b.job_share_pct}% per booking. ${b.partner_rate_pct}% on partner products, ${b.compost_rate_pct}% on compost. No petrol.`,
      text_hi: `हर बुकिंग पर ${b.job_share_pct}%। पार्टनर प्रोडक्ट पर ${b.partner_rate_pct}%, कम्पोस्ट पर ${b.compost_rate_pct}%। पेट्रोल नहीं मिलेगा।`,
    },
    {
      model: 'DAY_BASED',
      title_en: 'Day-Based',
      title_hi: 'दिन के हिसाब से',
      text_en: `${inr(d.day_rate_paise)} a day; ${inr(d.milestone_payout_paise)} for ${d.milestone_days} successful days a month. ${d.shift_start}–${d.shift_end}, about ${d.expected_hours_min}–${d.expected_hours_max} hours of work. ${inr(d.overtime_rate_paise_per_hour)} per hour after ${d.shift_end}. ${d.compost_rate_pct}% on compost. Petrol reimbursed.`,
      text_hi: `${inr(d.day_rate_paise)} प्रति दिन; महीने में ${d.milestone_days} सफल दिनों पर ${inr(d.milestone_payout_paise)}। समय ${d.shift_start}–${d.shift_end}, करीब ${d.expected_hours_min}–${d.expected_hours_max} घंटे काम। ${d.shift_end} के बाद ${inr(d.overtime_rate_paise_per_hour)} प्रति घंटा। कम्पोस्ट पर ${d.compost_rate_pct}%। पेट्रोल की भरपाई होगी।`,
    },
  ];
}

module.exports = { DEFAULT_POLICY, getPolicy, savePolicy, modelCards, POLICY_KEY };
