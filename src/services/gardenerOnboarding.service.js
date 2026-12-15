// ─── GARDENER ONBOARDING, T&C, KIT, EXIT, SAFETY & GRIEVANCES ────────────────
// Gardener Policy v1.1 §3 (notice by model), §6 (fee, kit, refund), §11
// (conduct, exit, grievances), §12a (onboarding flow), §12h (duplicates,
// revocation) and the Onboarding Pack (Terms Part A + Annexure B, Part B
// acceptance with OTP e-signature, §14 safety, §19 grievances).
//
// Founder decisions (16 Dec 2026): no training videos, no quiz; the policy's 4
// statuses (PENDING / ACTIVE / SUSPENDED / EXITED). Going ACTIVE needs the
// current T&C accepted, the registration fee paid (fee ledger) and the
// required documents verified — plus a chosen model and no open duplicate-
// identity flag (12h "block and send to ops"). A Super Admin may override with
// a mandatory reason, which is recorded.
const crypto = require('crypto');
const { Op } = require('sequelize');
const {
  User, GardenerProfile, GardenerDocument, GardenerFeeLedger, GardenerConsent, SystemSetting,
  Booking, DispatchOffer, GardenerEarning, GardenerStatement, AssetAllocation, Asset,
  PhoneOtp, GardenerTncDocument, GardenerKitIssue, GardenerFeeRefund, GardenerExit,
  GardenerGrievance, GardenerSosAlert, GardenerStatusEvent,
} = require('../models');
const policy = require('./gardenerPolicy.service');
const { DEFAULT_TERMS, SCOPES } = require('./gardenerTerms.defaults');
const { nowIST, todayIST } = require('../utils/time');

const err = (status, message, extra) => Object.assign(new Error(message), { status, ...(extra || {}) });
const notifications = () => require('./notification.service');
const LANGS = ['en', 'hi'];
const normLang = (v) => (LANGS.includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : null);
const inr = (paise) => '₹' + Math.round((paise || 0) / 100).toLocaleString('en-IN');
const OPEN_JOB = ['assigned', 'en_route', 'arrived', 'in_progress'];
// Timestamps: the JS attribute is createdAt/updatedAt (column created_at/updated_at).
const createdOf = (row, updated) => (updated ? (row.updatedAt || row.get?.('updated_at')) : (row.createdAt || row.get?.('created_at')));
// Prod MySQL runs with dateStrings + typeCast, so DATETIME values come back as
// zone-less IST strings ('YYYY-MM-DD HH:mm:ss'); new Date() on those would read
// them as UTC. Parse them as IST; Dates and zoned strings pass through.
function toDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) return new Date(s.replace(' ', 'T') + '+05:30');
  return new Date(s);
}

// ═══ Onboarding settings (admin-editable, not money) ═════════════════════════
const SETTINGS_KEY = 'gardener_onboarding_settings';
const DEFAULT_SETTINGS = {
  grievance_officer: { name: 'Grievance Officer', email: '', phone: '' },
  ops_phone: '',                       // shown with SOS ("Call Ops") and gets SOS WhatsApp alerts
  // Policy 6.1: publish the kit quantities before payment (suggested values).
  kit_items: [
    { item: 'T-shirt', qty: 2 },
    { item: 'Windcheater', qty: 1 },
    { item: 'Bag', qty: 1 },
    { item: 'Tool set', qty: 1 },
    { item: 'Cap', qty: 1 },
    { item: 'Documentation (ID card and handbook)', qty: 1 },
  ],
};

async function getSettings() {
  let saved = {};
  try {
    const row = await SystemSetting.findOne({ where: { key: SETTINGS_KEY } });
    if (row?.value) saved = JSON.parse(row.value) || {};
  } catch { /* defaults */ }
  return {
    grievance_officer: { ...DEFAULT_SETTINGS.grievance_officer, ...(saved.grievance_officer || {}) },
    ops_phone: typeof saved.ops_phone === 'string' ? saved.ops_phone : DEFAULT_SETTINGS.ops_phone,
    kit_items: Array.isArray(saved.kit_items) && saved.kit_items.length ? saved.kit_items : DEFAULT_SETTINGS.kit_items,
  };
}

function cleanKitItems(items) {
  if (!Array.isArray(items) || !items.length) throw err(400, 'kit items must be a non-empty list of { item, qty }');
  return items.slice(0, 30).map((x) => {
    const item = String(x?.item || '').trim().slice(0, 100);
    const qty = Math.round(Number(x?.qty));
    if (!item || !Number.isFinite(qty) || qty < 1 || qty > 100) throw err(400, 'Each kit item needs a name and a quantity of 1–100');
    return { item, qty };
  });
}

async function saveSettings(patch, admin) {
  const cur = await getSettings();
  const next = { ...cur };
  if (patch.grievance_officer && typeof patch.grievance_officer === 'object') {
    const g = patch.grievance_officer;
    next.grievance_officer = {
      name: g.name !== undefined ? String(g.name || '').trim().slice(0, 100) : cur.grievance_officer.name,
      email: g.email !== undefined ? String(g.email || '').trim().slice(0, 100) : cur.grievance_officer.email,
      phone: g.phone !== undefined ? String(g.phone || '').trim().slice(0, 20) : cur.grievance_officer.phone,
    };
    if (next.grievance_officer.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(next.grievance_officer.email)) throw err(400, 'Invalid grievance officer email');
  }
  if (patch.ops_phone !== undefined) {
    const p = String(patch.ops_phone || '').replace(/\D/g, '');
    if (p && !/^\d{10}$/.test(p)) throw err(400, 'ops_phone must be a 10-digit mobile number');
    next.ops_phone = p;
  }
  if (patch.kit_items !== undefined) next.kit_items = cleanKitItems(patch.kit_items);
  const [row] = await SystemSetting.findOrCreate({ where: { key: SETTINGS_KEY }, defaults: { value: JSON.stringify(next), updated_by: admin?.id || null } });
  await row.update({ value: JSON.stringify(next), updated_by: admin?.id || null });
  return next;
}

// What the gardener app shows on Help / SOS / Grievances.
async function supportInfo() {
  const [s, cfg] = await Promise.all([getSettings(), policy.getPolicy()]);
  return {
    grievance_officer: s.grievance_officer,
    ops_phone: s.ops_phone || null,
    grievance_ack_hours: cfg.onboarding.grievance_ack_hours,
    grievance_resolve_days: cfg.onboarding.grievance_resolve_days,
    escalation_path: ['ops', 'grievance_officer', 'legal_forum'],   // policy 11.6
    grievance_categories: GRIEVANCE_CATEGORIES,
    sos_enabled: true,
  };
}

// ═══ Phone OTPs (registration check, T&C e-signature) ════════════════════════
const OTP_TTL_MIN = () => parseInt(process.env.OTP_EXPIRY_MINUTES || '10', 10);
const otpHash = (reference, otp) => crypto.createHash('sha256').update(`${reference}:${otp}`).digest('hex');
const staticOtpMode = () => process.env.USE_STATIC_OTP === 'true';

async function issueOtp({ phone, purpose, userId = null, ip = null }) {
  if (!/^\d{10}$/.test(String(phone || ''))) throw err(400, 'Invalid phone number');
  const recent = await PhoneOtp.findOne({ where: { phone, purpose }, order: [['id', 'DESC']] });
  if (recent && Date.now() - toDate(createdOf(recent)).getTime() < 30 * 1000) {
    throw err(429, 'Please wait 30 seconds before asking for another OTP');
  }
  const lastHour = await PhoneOtp.count({ where: { phone, purpose, created_at: { [Op.gte]: new Date(Date.now() - 3600e3) } } });
  if (lastHour >= 5) throw err(429, 'Too many OTP requests. Try again in an hour.');

  const { generateOTP, sendOTP } = require('./otp.service');
  const otp = staticOtpMode() ? (process.env.STATIC_OTP || '123456') : generateOTP();
  const reference = `${purpose === 'tnc_sign' ? 'TNC' : 'REG'}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`.toUpperCase();
  const row = await PhoneOtp.create({
    phone, purpose, user_id: userId, reference, otp_hash: otpHash(reference, otp),
    expires_at: new Date(Date.now() + OTP_TTL_MIN() * 60e3), ip,
  });
  const sent = await sendOTP(phone, otp);
  if (!sent.success && !staticOtpMode()) throw err(502, 'Failed to send OTP. Please try again.');
  return { otp_reference: row.reference, expires_at: row.expires_at, ...(staticOtpMode() ? { otp } : {}) };
}

// Verifies and consumes. Throws 400/429 with a user-facing message.
async function verifyOtp({ phone, purpose, otp, reference }) {
  if (!otp || !/^\d{4,8}$/.test(String(otp))) throw err(400, 'Enter the OTP sent to your phone');
  const where = { phone, purpose, consumed_at: null, ...(reference ? { reference: String(reference) } : {}) };
  const row = await PhoneOtp.findOne({ where, order: [['id', 'DESC']] });
  if (!row) throw err(400, 'Please request an OTP first');
  if (toDate(row.expires_at) < new Date()) throw err(400, 'OTP expired. Please request a new one.');
  if (row.attempts >= 5) throw err(429, 'Too many wrong attempts. Please request a new OTP.');
  if (row.otp_hash !== otpHash(row.reference, String(otp))) {
    await row.update({ attempts: row.attempts + 1 });
    throw err(400, 'Invalid OTP');
  }
  const now = new Date();
  await row.update({ verified_at: now, consumed_at: now });
  return row;
}

// ═══ Identity duplicates (policy 7.6 / 12h: block and send to ops) ═══════════
const NORM = {
  id_proof_number: (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
  bank_account: (v) => String(v || '').replace(/\D/g, ''),
  upi_id: (v) => String(v || '').trim().toLowerCase(),
};

async function findIdentityMatches(userId, values) {
  const keys = Object.keys(NORM).filter((k) => NORM[k](values[k]).length >= 4);
  if (!keys.length) return [];
  const others = await GardenerProfile.findAll({
    where: { user_id: { [Op.ne]: userId } },
    attributes: ['user_id', 'id_proof_number', 'bank_account', 'upi_id'],
  });
  const matches = [];
  for (const o of others) {
    for (const k of keys) {
      if (NORM[k](o[k]) && NORM[k](o[k]) === NORM[k](values[k])) matches.push({ field: k, gardener_id: o.user_id });
    }
  }
  return matches;
}

const matchSig = (m) => m.map((x) => `${x.field}:${x.gardener_id}`).sort().join('|');

// Re-run after any change to ID / bank / UPI. Flags (and alerts ops) on new
// matches; a match set ops already cleared is not flagged again; a flag whose
// matches have gone away clears itself.
async function runIdentityCheck(userId) {
  const p = await GardenerProfile.findOne({ where: { user_id: userId } });
  if (!p) return null;
  const matches = await findIdentityMatches(userId, p);
  const cur = p.identity_review || null;
  if (matches.length) {
    if (cur && matchSig(cur.matches || []) === matchSig(matches) && ['flagged', 'cleared'].includes(cur.status)) return cur;
    const review = { status: 'flagged', matches, flagged_at: new Date().toISOString() };
    await p.update({ identity_review: review });
    const u = await User.findByPk(userId, { attributes: ['id', 'name', 'phone'] });
    notifications().notifyAdmins({
      title: '🔎 Duplicate gardener identity',
      body: `${u?.name || 'Gardener'} (#${userId}) shares ${[...new Set(matches.map((m) => m.field.replace(/_/g, ' ')))].join(', ')} with gardener(s) ${[...new Set(matches.map((m) => '#' + m.gardener_id))].join(', ')}. Activation is blocked until ops reviews.`,
      type: 'warning', data: { type: 'gardener_identity_review', gardener_id: userId, matches },
    }).catch(() => {});
    return review;
  }
  if (cur && cur.status === 'flagged') {
    const review = { ...cur, status: 'cleared', matches: [], cleared_at: new Date().toISOString(), note: 'No duplicates on re-check' };
    await p.update({ identity_review: review });
    return review;
  }
  return cur;
}

async function reviewIdentity(userId, admin, { action, note }) {
  const p = await GardenerProfile.findOne({ where: { user_id: userId } });
  if (!p) throw err(404, 'Gardener profile not found');
  if (!['clear', 'flag'].includes(action)) throw err(400, "action must be 'clear' or 'flag'");
  if (!note || String(note).trim().length < 5) throw err(400, 'A review note is required');
  const cur = p.identity_review || { matches: [] };
  const review = action === 'clear'
    ? { ...cur, status: 'cleared', cleared_by: admin.id, cleared_at: new Date().toISOString(), note: String(note).trim().slice(0, 500) }
    : { ...cur, status: 'flagged', flagged_at: new Date().toISOString(), flagged_by: admin.id, note: String(note).trim().slice(0, 500) };
  await p.update({ identity_review: review });
  return review;
}

// ═══ T&C state and dispatch eligibility ══════════════════════════════════════
function isTncCurrent(profile, cfg) {
  const want = (cfg || policy.DEFAULT_POLICY).tnc_version;
  return !!(profile && profile.tnc_accepted_at && profile.tnc_version && profile.tnc_version === want);
}

// THE dispatch gate (synchronous; call it inside candidate loops with the
// policy config you already loaded). True only for:
//   • ACTIVE gardeners who have accepted the CURRENT T&C version, or
//   • legacy gardeners (no engagement status yet) who have accepted the
//     current T&C, while policy.onboarding.legacy_dispatch = 1.
// PENDING, SUSPENDED and EXITED never get offers. A tnc_version bump makes
// everyone ineligible until they accept again (Terms §21). Callers still
// apply their own availability / area / overlap rules on top of this.
// Rollout grace (policy.onboarding.tnc_grace_until, an IST date): until then
// a gardener who has not accepted the current version is not cut off.
function inTncGrace(c) {
  const until = c.onboarding?.tnc_grace_until;
  if (!until || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return false;
  const todayIst = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  return todayIst <= until;
}

function isDispatchEligible(profile, cfg) {
  if (!profile) return false;
  const c = cfg || policy.DEFAULT_POLICY;
  if (!isTncCurrent(profile, c) && !inTncGrace(c)) return false;
  if (profile.engagement_status === 'ACTIVE') return true;
  if (profile.engagement_status == null) return Number(c.onboarding?.legacy_dispatch ?? 1) === 1;
  return false;
}

// ═══ Fee ledger state (single source of truth for fee_status) ═══════════════
async function syncFeeState(gardenerId, cfg) {
  const c = cfg || await policy.getPolicy();
  const rows = await GardenerFeeLedger.findAll({ where: { gardener_id: gardenerId } });
  let paid = 0, waived = false;
  for (const r of rows) {
    if (r.entry_type === 'payment') paid += r.amount_paise;
    else if (r.entry_type === 'refund') paid -= r.amount_paise;
    else if (r.entry_type === 'waiver') waived = true;
  }
  const required = c.fees.registration_fee_paise;
  const fee_status = waived ? 'waived' : paid >= required ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
  await GardenerProfile.update({ fee_status, fee_paid_paise: Math.max(paid, 0) }, { where: { user_id: gardenerId } });
  return { fee_status, fee_paid_paise: Math.max(paid, 0), required_paise: required };
}

// ═══ Onboarding checklist + activation gate ══════════════════════════════════
// Required documents for activation (policy: "Active = verified …"; 9.4 pays
// to a verified account): one verified ID proof AND one verified bank proof.
const REQUIRED_DOC_GROUPS = [
  { key: 'id_proof', label_en: 'ID proof (Aadhaar or PAN)', label_hi: 'पहचान पत्र (आधार या पैन)', types: ['aadhaar', 'pan'] },
  { key: 'bank_proof', label_en: 'Bank proof (passbook or cancelled cheque)', label_hi: 'बैंक प्रमाण (पासबुक या कैंसल चेक)', types: ['passbook', 'cancelled_cheque'] },
];

const ITEM_LABELS = {
  phone_verified: ['Phone verified', 'फ़ोन वेरिफ़ाइड'],
  home_location: ['Home location set', 'घर की लोकेशन'],
  model_selected: ['Engagement model chosen', 'काम का मॉडल चुना'],
  tnc_accepted: ['Current terms accepted', 'मौजूदा शर्तें स्वीकार'],
  documents_verified: ['Documents verified', 'दस्तावेज़ वेरिफ़ाइड'],
  fee_paid: ['Registration fee paid', 'रजिस्ट्रेशन फ़ीस जमा'],
  identity_review: ['No duplicate identity', 'पहचान की दोहराव जाँच'],
  bank_details: ['Bank account or UPI added', 'बैंक खाता या UPI'],
  kit_issued: ['Kit issued', 'किट मिली'],
};

async function checklist(gardenerId, cfgIn) {
  const cfg = cfgIn || await policy.getPolicy();
  const user = await User.findOne({
    where: { id: gardenerId, role: 'gardener' },
    attributes: ['id', 'name', 'phone', 'is_active', 'is_approved', 'last_login', 'latitude', 'longitude', 'address', 'city', 'pincode'],
  });
  if (!user) throw err(404, 'Gardener not found');
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!p) throw err(404, 'Gardener profile not found');
  const [docs, kit, openExit] = await Promise.all([
    GardenerDocument.findAll({ where: { user_id: gardenerId }, attributes: ['id', 'doc_type', 'status', 'admin_notes'] }),
    GardenerKitIssue.findOne({ where: { gardener_id: gardenerId } }),
    GardenerExit.findOne({ where: { gardener_id: gardenerId, status: { [Op.in]: ['scheduled', 'exited'] } }, order: [['id', 'DESC']] }),
  ]);

  const groups = REQUIRED_DOC_GROUPS.map((g) => {
    const ds = docs.filter((d) => g.types.includes(d.doc_type));
    const status = ds.some((d) => d.status === 'verified') ? 'verified'
      : ds.some((d) => d.status === 'pending') ? 'pending'
        : ds.some((d) => d.status === 'rejected') ? 'rejected' : 'missing';
    const rejected = ds.find((d) => d.status === 'rejected');
    return { key: g.key, label_en: g.label_en, label_hi: g.label_hi, accepted_types: g.types, status, ...(rejected?.admin_notes ? { note: rejected.admin_notes } : {}) };
  });
  const days = Array.isArray(p.available_days) ? p.available_days : [];
  const tncCurrent = isTncCurrent(p, cfg);
  const flagged = p.identity_review?.status === 'flagged';

  const item = (key, required, done, data) => ({ key, label_en: ITEM_LABELS[key][0], label_hi: ITEM_LABELS[key][1], required, done: !!done, ...(data ? { data } : {}) });
  const items = [
    item('phone_verified', false, p.phone_verified_at || user.last_login, { verified_at: p.phone_verified_at }),
    item('home_location', false, user.latitude != null && user.longitude != null,
      { latitude: user.latitude, longitude: user.longitude, address: user.address, pincode: user.pincode }),
    item('model_selected', true, p.engagement_model && (p.engagement_model !== 'DAY_BASED' || days.length),
      { engagement_model: p.engagement_model, available_days: p.engagement_model === 'DAY_BASED' ? days : undefined }),
    item('tnc_accepted', true, tncCurrent,
      { current_version: cfg.tnc_version, accepted_version: p.tnc_version, accepted_at: p.tnc_accepted_at, reaccept_required: !!p.tnc_version && !tncCurrent }),
    item('documents_verified', true, groups.every((g) => g.status === 'verified'), { groups }),
    item('fee_paid', true, ['paid', 'waived'].includes(p.fee_status),
      { fee_status: p.fee_status, paid_paise: p.fee_paid_paise || 0, required_paise: cfg.fees.registration_fee_paise }),
    item('identity_review', true, !flagged, flagged ? { status: 'flagged', fields: [...new Set((p.identity_review.matches || []).map((m) => m.field))] } : null),
    item('bank_details', false, (p.bank_account && p.bank_ifsc) || p.upi_id, { has_bank: !!(p.bank_account && p.bank_ifsc), has_upi: !!p.upi_id }),
    item('kit_issued', false, kit, kit ? { issued_at: kit.issued_at, acknowledged_at: kit.acknowledged_at, items: kit.items } : null),
  ];
  const missing = items.filter((i) => i.required && !i.done).map((i) => i.key);
  return {
    gardener_id: user.id,
    engagement_status: p.engagement_status,
    engagement_model: p.engagement_model,
    preferred_language: p.preferred_language || null,
    tnc_current: tncCurrent,
    tnc_version_required: cfg.tnc_version,
    tnc_grace_until: !tncCurrent && inTncGrace(cfg) ? cfg.onboarding.tnc_grace_until : null,
    can_activate: missing.length === 0,
    dispatch_eligible: !!(user.is_active && user.is_approved && isDispatchEligible(p, cfg)),
    missing,
    items,
    exit: openExit ? { id: openExit.id, status: openExit.status, exit_type: openExit.exit_type, exit_date: openExit.exit_date } : null,
  };
}

// Side effects of an engagement status change (any source): the append-only
// status event, approval on activation, offer revocation on suspend/exit
// (12h), and the gardener's notification.
async function afterStatusChange(profile, from, to, { actor, reason, override = false, missing = null, source = 'admin' } = {}) {
  if (from === to) return;
  await GardenerStatusEvent.create({
    gardener_id: profile.user_id, from_status: from || null, to_status: to || null,
    reason: reason ? String(reason).slice(0, 2000) : null, override: !!override, missing,
    actor_id: actor?.id || null, actor_name: actor?.name || null, actor_role: actor?.role || 'system', source,
  });
  if (to === 'ACTIVE') {
    await User.update({ is_approved: true }, { where: { id: profile.user_id, is_approved: false } });
    if (!profile.activated_at) await profile.update({ activated_at: new Date() });
  }
  if (to === 'SUSPENDED' || to === 'EXITED') {
    await DispatchOffer.update({ status: 'revoked', responded_at: new Date() }, { where: { gardener_id: profile.user_id, status: 'offered' } });
  }
  const msg = {
    ACTIVE: ['✅ You are now active', 'Your onboarding is complete. You will start receiving job offers.'],
    SUSPENDED: ['⏸️ Account suspended', `Your account has been suspended${reason ? `: ${reason}` : ''}. Contact ops for details.`],
    EXITED: ['Your engagement has ended', 'Your engagement with GharKaMali has ended. Your final settlement will appear in the app.'],
    PENDING: ['Onboarding in progress', 'Your account is back in onboarding. Open the app to see what is pending.'],
  }[to];
  if (msg) {
    notifications().notifyUserEverywhere(profile.user_id, {
      title: msg[0], body: msg[1], type: to === 'ACTIVE' ? 'success' : 'info',
      data: { type: 'engagement_status', screen: 'engagement', status: to },
    }).catch(() => {});
  }
}

// ═══ Terms (versioned text, EN/HI) ═══════════════════════════════════════════
async function termsVars(cfgIn) {
  const cfg = cfgIn || await policy.getPolicy();
  const s = await getSettings();
  const g = s.grievance_officer;
  const officer = [g.name, g.email, g.phone].filter(Boolean).join(', ') || 'details in the App (Help > Grievances)';
  return {
    shift_start: cfg.day.shift_start, shift_end: cfg.day.shift_end,
    day_change_notice_hours: cfg.day.change_notice_hours,
    rating_window_days: cfg.rating.window_days, rating_min: cfg.rating.min_ratings,
    rating_warn: Number(cfg.rating.warn_threshold).toFixed(2), rating_low: Number(cfg.rating.low_threshold).toFixed(2),
    rating_mid_pct: cfg.rating.deduct_mid_pct, rating_low_pct: cfg.rating.deduct_low_pct, rating_cap_pct: cfg.rating.cap_pct,
    appeal_days: cfg.rating.appeal_days,
    claims_close_day: cfg.payout.claims_close_day, statement_day: cfg.payout.statement_day, payment_day: cfg.payout.payment_day,
    registration_fee: inr(cfg.fees.registration_fee_paise), kit_issue_days: cfg.fees.kit_issue_days,
    notice_salaried: cfg.salaried.exit_notice_days, notice_commission: cfg.commission.exit_notice_days, notice_day: cfg.day.exit_notice_days,
    grievance_officer: officer,
    grievance_ack_hours: cfg.onboarding.grievance_ack_hours, grievance_resolve_days: cfg.onboarding.grievance_resolve_days,
  };
}

const fill = (text, vars) => String(text || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));

function cleanSections(sections) {
  if (!Array.isArray(sections) || !sections.length) throw err(400, 'sections must be a non-empty list of { heading, body }');
  if (sections.length > 80) throw err(400, 'Too many sections (max 80)');
  return sections.map((s) => {
    const heading = String(s?.heading || '').trim().slice(0, 300);
    const body = String(s?.body || '').trim().slice(0, 20000);
    if (!heading || !body) throw err(400, 'Every section needs a heading and a body');
    return { heading, body };
  });
}

// The text a gardener (or the public page) sees for (version, language):
// the published stored text, else the built-in default. `raw` keeps the
// {{placeholders}} (admin editor).
async function getTerms({ version, language, raw = false, includeDrafts = false } = {}) {
  const cfg = await policy.getPolicy();
  const v = version || cfg.tnc_version;
  const lang = normLang(language) || 'en';
  const stored = await GardenerTncDocument.findOne({ where: { version: v, language: lang } });
  let doc;
  if (stored && (stored.status === 'published' || includeDrafts)) {
    doc = { title: stored.title, sections: stored.sections, source: 'stored', status: stored.status, published_at: stored.published_at, updated_at: createdOf(stored, true) };
  } else {
    if (version && version !== cfg.tnc_version && !stored) throw err(404, `No terms text for version ${v}`);
    doc = { title: DEFAULT_TERMS[lang].title, sections: DEFAULT_TERMS[lang].sections, source: 'default', status: 'default' };
  }
  const vars = raw ? null : await termsVars(cfg);
  return {
    version: v, language: lang, is_current: v === cfg.tnc_version,
    title: raw ? doc.title : fill(doc.title, vars),
    sections: raw ? doc.sections : doc.sections.map((s) => ({ heading: fill(s.heading, vars), body: fill(s.body, vars) })),
    source: doc.source, status: doc.status, published_at: doc.published_at || null,
    scopes: SCOPES,
    esign_required: Number(cfg.onboarding.tnc_esign_required) === 1,
    review_note: doc.source === 'default' ? 'Draft adapted from the Onboarding Pack to Policy v1.1 — legal review pending.' : undefined,
  };
}

async function listTermsVersions() {
  const cfg = await policy.getPolicy();
  const rows = await GardenerTncDocument.findAll({ order: [['created_at', 'DESC']], attributes: ['id', 'version', 'language', 'title', 'status', 'published_at', 'updated_at', 'updated_by'] });
  const accepted = await GardenerProfile.count({ where: { tnc_version: cfg.tnc_version, tnc_accepted_at: { [Op.ne]: null } } });
  return { current_version: cfg.tnc_version, accepted_current: accepted, documents: rows, placeholders: Object.keys(await termsVars(cfg)) };
}

async function saveTermsDraft(version, language, body, admin) {
  const v = String(version || '').trim();
  if (!/^[\w.\-]{1,20}$/.test(v)) throw err(400, 'version must be 1–20 letters, digits, dot, dash or underscore');
  const lang = normLang(language);
  if (!lang) throw err(400, 'language must be en or hi');
  const existing = await GardenerTncDocument.findOne({ where: { version: v, language: lang } });
  if (existing && existing.status === 'published') throw err(409, 'Published terms cannot be edited — create a new version');
  const src = body?.from_default ? DEFAULT_TERMS[lang] : null;
  const title = String(body?.title || src?.title || '').trim().slice(0, 200);
  if (!title) throw err(400, 'title is required');
  const sections = cleanSections(body?.sections || src?.sections);
  if (existing) {
    await existing.update({ title, sections, updated_by: admin.id });
    return existing;
  }
  return GardenerTncDocument.create({ version: v, language: lang, title, sections, status: 'draft', updated_by: admin.id });
}

// Publishing makes `version` the policy's tnc_version: every gardener has to
// accept it before their next offer (Terms §21; dispatch gate checks it).
async function publishTerms(version, admin) {
  const v = String(version || '').trim();
  const cfg = await policy.getPolicy();
  const docs = await GardenerTncDocument.findAll({ where: { version: v } });
  const langs = docs.map((d) => d.language);
  const missing = LANGS.filter((l) => !langs.includes(l));
  if (missing.length) throw err(400, `Add the ${missing.join(' and ')} text before publishing (Hindi and English are both required, policy 12a.5)`);
  if (v === cfg.tnc_version && docs.every((d) => d.status === 'published')) throw err(409, `Version ${v} is already the current published version`);
  const now = new Date();
  await GardenerTncDocument.update({ status: 'published', published_at: now, updated_by: admin.id }, { where: { version: v, status: 'draft' } });
  const changed = v !== cfg.tnc_version;
  if (changed) await policy.savePolicy({ tnc_version: v });
  if (changed) notifyTermsChanged(v).catch((e) => console.error('[onboarding] terms notify failed:', e.message));
  return { version: v, published_at: now, reacceptance_required: changed };
}

async function notifyTermsChanged(version) {
  const profiles = await GardenerProfile.findAll({
    where: { [Op.or]: [{ engagement_status: { [Op.in]: ['ACTIVE', 'PENDING'] } }, { engagement_status: null }] },
    attributes: ['user_id'],
  });
  for (const p of profiles) {
    await notifications().notifyUserEverywhere(p.user_id, {
      title: '📄 Updated terms — please accept',
      body: 'Our gardener terms have changed. Open the app and accept the new version to keep receiving job offers.',
      type: 'warning', data: { type: 'tnc_update', screen: 'terms', tnc_version: version },
    }).catch(() => {});
  }
}

const publicTermsUrl = (version, lang) =>
  `${(process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/public/gardener-terms/view?version=${encodeURIComponent(version)}&lang=${lang}`;

// Onboarding Pack part B: "A copy goes to the gardener by WhatsApp or an SMS
// link." The OTP SMS route is a DLT template that can't carry free text, so
// the copy goes by WhatsApp (Twilio; logged in dev) plus an in-app message,
// both with the public read-only link.
async function sendTermsCopy(user, consent, version, lang) {
  const url = publicTermsUrl(version, lang);
  const text = lang === 'hi'
    ? `🌿 GharKaMali\nनमस्ते ${user.name}, आपने गार्डनर शर्तें (संस्करण ${version}) OTP से स्वीकार की हैं। आपकी कॉपी: ${url}\nसंदर्भ: ${consent.otp_reference || consent.id}`
    : `🌿 GharKaMali\nHi ${user.name}, you accepted the Gardener Terms (version ${version}) with OTP. Your copy: ${url}\nReference: ${consent.otp_reference || consent.id}`;
  let channel = 'in_app';
  try {
    const r = await require('./otp.service').sendWhatsApp(user.phone, text);
    if (r?.success) channel = 'whatsapp';
  } catch { /* fall back to in-app */ }
  await notifications().notifyUser(user.id, {
    title: lang === 'hi' ? '📄 आपकी शर्तों की कॉपी' : '📄 Your copy of the terms',
    body: lang === 'hi' ? `आपने संस्करण ${version} स्वीकार किया। कॉपी देखने के लिए खोलें।` : `You accepted version ${version}. Tap to view your copy.`,
    type: 'info', data: { type: 'tnc_copy', screen: 'terms', tnc_version: version, url },
  }).catch(() => {});
  await consent.update({ copy_sent_at: new Date(), copy_channel: channel });
  return { channel, url };
}

// ═══ Kit issue (policy 6.1 / 6.2) ════════════════════════════════════════════
async function recordKitIssue(gardenerId, body, admin) {
  const g = await User.findOne({ where: { id: gardenerId, role: 'gardener' } });
  if (!g) throw err(404, 'Gardener not found');
  if (await GardenerKitIssue.findOne({ where: { gardener_id: gardenerId } })) throw err(409, 'The registration kit is already recorded as issued for this gardener');
  const items = body?.items ? cleanKitItems(body.items) : (await getSettings()).kit_items;
  let issuedAt = body?.issued_at ? new Date(body.issued_at) : new Date();
  if (Number.isNaN(issuedAt.getTime())) throw err(400, 'Invalid issued_at');
  if (issuedAt.getTime() > Date.now() + 60e3) throw err(400, 'issued_at cannot be in the future');
  const kit = await GardenerKitIssue.create({
    gardener_id: gardenerId, items, issued_at: issuedAt, issued_by: admin.id, issued_by_name: admin.name,
    notes: body?.notes ? String(body.notes).slice(0, 2000) : null,
  });
  notifications().notifyUserEverywhere(gardenerId, {
    title: '🎒 Registration kit issued',
    body: 'Your GharKaMali kit has been issued. Open the app to confirm you received it.',
    type: 'info', data: { type: 'kit_issued', screen: 'onboarding', kit_id: kit.id },
  }).catch(() => {});
  return kit;
}

async function acknowledgeKit(gardenerId, { device, ip }) {
  const kit = await GardenerKitIssue.findOne({ where: { gardener_id: gardenerId } });
  if (!kit) throw err(404, 'No kit has been issued to you yet');
  if (kit.acknowledged_at) return kit;
  await kit.update({ acknowledged_at: new Date(), ack_device: device ? String(device).slice(0, 200) : null, ack_ip: ip || null });
  return kit;
}

// ═══ Registration-fee refunds (policy 6.2) ═══════════════════════════════════
const REFUND_REASONS = ['company_rejected', 'withdrew_before_kit', 'kit_not_issued_in_time'];
const GARDENER_REFUND_REASONS = ['withdrew_before_kit', 'kit_not_issued_in_time'];

// 6.2: full refund if the company rejects him, he withdraws before kit issue
// and documentation, or the kit is not issued within kit_issue_days (on
// request). Otherwise none.
async function refundEligibility(gardenerId, reasonCode, cfgIn) {
  const cfg = cfgIn || await policy.getPolicy();
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  const paid = p?.fee_paid_paise || 0;
  if (paid <= 0) return { eligible: false, amount_paise: 0, note: 'No registration fee has been paid' };
  const kit = await GardenerKitIssue.findOne({ where: { gardener_id: gardenerId } });
  const firstPay = await GardenerFeeLedger.findOne({ where: { gardener_id: gardenerId, entry_type: 'payment' }, order: [['created_at', 'ASC']] });
  const days = cfg.fees.kit_issue_days;
  const deadline = firstPay ? new Date(toDate(createdOf(firstPay)).getTime() + days * 864e5) : null;
  switch (reasonCode) {
    case 'company_rejected':
      return { eligible: true, amount_paise: paid, note: 'Company rejected the application (6.2)' };
    case 'withdrew_before_kit':
      return kit
        ? { eligible: false, amount_paise: 0, note: `Kit was issued on ${nowISTDate(kit.issued_at)} — no refund after kit issue (6.2)` }
        : { eligible: true, amount_paise: paid, note: 'Withdrew before kit issue and documentation (6.2)' };
    case 'kit_not_issued_in_time':
      if (kit) return { eligible: false, amount_paise: 0, note: `Kit was issued on ${nowISTDate(kit.issued_at)}` };
      if (!deadline || Date.now() <= deadline.getTime()) {
        return { eligible: false, amount_paise: 0, note: `The kit can be issued until ${deadline ? nowISTDate(deadline) : 'payment + ' + days + ' days'} (${days} days from payment)` };
      }
      return { eligible: true, amount_paise: paid, note: `Kit not issued within ${days} days of payment (6.2)` };
    default:
      throw err(400, `reason_code must be one of: ${REFUND_REASONS.join(', ')}`);
  }
}
const nowISTDate = (d) => require('moment')(toDate(d)).utcOffset(330).format('DD MMM YYYY');

async function requestRefund(gardenerId, body, actor) {
  const reason = String(body?.reason_code || '');
  const isGardener = actor.role === 'gardener';
  if (!(isGardener ? GARDENER_REFUND_REASONS : REFUND_REASONS).includes(reason)) {
    throw err(400, `reason_code must be one of: ${(isGardener ? GARDENER_REFUND_REASONS : REFUND_REASONS).join(', ')}`);
  }
  if (await GardenerFeeRefund.findOne({ where: { gardener_id: gardenerId, status: 'pending' } })) throw err(409, 'A refund request is already pending');
  const e = await refundEligibility(gardenerId, reason);
  if (e.amount_paise <= 0 && /No registration fee/.test(e.note)) throw err(400, e.note);
  const row = await GardenerFeeRefund.create({
    gardener_id: gardenerId, reason_code: reason, note: body?.note ? String(body.note).slice(0, 2000) : null,
    requested_by: actor.id, requested_role: actor.role, eligible: e.eligible, eligibility_note: e.note.slice(0, 255),
    amount_paise: e.amount_paise || ((await GardenerProfile.findOne({ where: { user_id: gardenerId } }))?.fee_paid_paise || 0),
  });
  if (isGardener) {
    notifications().notifyAdmins({
      title: '💸 Registration fee refund request',
      body: `Gardener #${gardenerId} asked for a fee refund (${reason.replace(/_/g, ' ')}). ${e.eligible ? 'Eligible under 6.2.' : 'Not eligible: ' + e.note}`,
      type: 'info', data: { type: 'gardener_fee_refund', refund_id: row.id, gardener_id: gardenerId },
    }).catch(() => {});
  }
  return row;
}

async function decideRefund(id, admin, body) {
  const row = await GardenerFeeRefund.findByPk(id);
  if (!row) throw err(404, 'Refund request not found');
  if (row.status !== 'pending') throw err(409, `This request is already ${row.status}`);
  const action = body?.action;
  const note = body?.note ? String(body.note).trim().slice(0, 2000) : null;
  if (!['approve', 'reject'].includes(action)) throw err(400, "action must be 'approve' or 'reject'");
  if (action === 'reject') {
    if (!note) throw err(400, 'A reason is required to reject');
    await row.update({ status: 'rejected', decided_by: admin.id, decided_at: new Date(), decision_note: note });
  } else {
    const cfg = await policy.getPolicy();
    const e = await refundEligibility(row.gardener_id, row.reason_code, cfg);
    let override = false;
    if (!e.eligible) {
      const why = String(body?.override_reason || '').trim();
      if (admin.role !== 'admin' || why.length < 10) {
        throw err(409, `Not refundable under policy 6.2: ${e.note}. Only the Super Admin can override, with override_reason (10+ characters).`);
      }
      override = true;
    }
    const p = await GardenerProfile.findOne({ where: { user_id: row.gardener_id } });
    const amount = Math.min(row.amount_paise || 0, p?.fee_paid_paise || 0);
    if (amount <= 0) throw err(409, 'Nothing left to refund on the fee ledger');
    const entry = await GardenerFeeLedger.create({
      gardener_id: row.gardener_id, entry_type: 'refund', amount_paise: amount,
      method: body?.method ? String(body.method).slice(0, 30) : null,
      reference: body?.reference ? String(body.reference).slice(0, 100) : null,
      notes: `Refund request #${row.id} (${row.reason_code})${override ? ` — OVERRIDE: ${String(body.override_reason).trim()}` : ''}${note ? ` — ${note}` : ''}`,
      recorded_by: admin.id, recorded_by_name: admin.name,
    });
    await syncFeeState(row.gardener_id, cfg);
    await row.update({
      status: 'approved', amount_paise: amount, decided_by: admin.id, decided_at: new Date(),
      decision_note: override ? `OVERRIDE: ${String(body.override_reason).trim()}${note ? ' — ' + note : ''}` : note,
      override, ledger_entry_id: entry.id,
    });
    // Withdrawal / rejection before going live ends the onboarding.
    if (['withdrew_before_kit', 'company_rejected'].includes(row.reason_code) && p && p.engagement_status !== 'ACTIVE' && p.engagement_status !== 'EXITED') {
      const from = p.engagement_status;
      await p.update({ engagement_status: 'EXITED' });
      await afterStatusChange(p, from, 'EXITED', { actor: admin, reason: `Fee refunded (${row.reason_code})`, source: 'refund' });
    }
  }
  notifications().notifyUserEverywhere(row.gardener_id, {
    title: row.status === 'approved' ? '💸 Fee refund approved' : 'Fee refund request',
    body: row.status === 'approved'
      ? `Your registration fee refund of ${inr(row.amount_paise)} has been approved.`
      : `Your fee refund request was not approved${row.decision_note ? `: ${row.decision_note}` : '.'}`,
    type: 'info', data: { type: 'fee_refund', screen: 'onboarding', refund_id: row.id, status: row.status },
  }).catch(() => {});
  return row;
}

// ═══ Exit & final settlement (policy §3, 6.4, 11.3) ══════════════════════════
const EXIT_TYPES = ['resignation', 'company_exit', 'termination'];
// 6.4: clothing, cap and bag belong to the gardener — never "outstanding".
const GARDENER_OWNED_CATEGORIES = ['uniform', 'tshirt', 't-shirt', 'cap', 'bag', 'windcheater', 'clothing'];

function noticeDays(model, cfg) {
  if (model === 'SALARIED') return cfg.salaried.exit_notice_days;
  if (model === 'DAY_BASED') return cfg.day.exit_notice_days;
  return cfg.commission.exit_notice_days;   // COMMISSION and legacy (no model)
}
// IST calendar date of a DATE value (a Date, or a zone-less IST string from MySQL).
const istDateOf = (v) => (typeof v === 'string' ? v.slice(0, 10) : require('moment')(v).utcOffset(330).format('YYYY-MM-DD'));
const addDays = (dateStr, n) => require('moment')(dateStr, 'YYYY-MM-DD').add(n, 'days').format('YYYY-MM-DD');
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && require('moment')(s, 'YYYY-MM-DD', true).isValid();
const hist = (actor, action, note) => ({ at: new Date().toISOString(), by: actor?.id || null, role: actor?.role || 'system', action, ...(note ? { note: String(note).slice(0, 500) } : {}) });

// Company tools still held (policy 6.4: durable tools are returned on exit).
// Minimal check on the asset allocations; consumables and the gardener's own
// clothing/cap/bag are excluded. Ops resolve an item by recording its return,
// or by writing it off with POST /admin/assets/:id/return { condition: 'missing' }.
async function outstandingAssets(gardenerId) {
  const rows = await AssetAllocation.findAll({
    where: { gardener_id: gardenerId, status: 'issued' },
    include: [{ model: Asset, as: 'asset', attributes: ['id', 'asset_code', 'name', 'category', 'is_consumable'] }],
  });
  return rows
    .filter((r) => r.asset && !r.asset.is_consumable && !GARDENER_OWNED_CATEGORIES.includes(String(r.asset.category || '').toLowerCase()))
    .map((r) => ({ allocation_id: r.id, asset_id: r.asset.id, asset_code: r.asset.asset_code, name: r.asset.name, category: r.asset.category, issued_at: r.issued_at }));
}

async function openJobsAfter(gardenerId, fromDate) {
  return Booking.findAll({
    where: { gardener_id: gardenerId, status: { [Op.in]: OPEN_JOB }, ...(fromDate ? { scheduled_date: { [Op.gte]: fromDate } } : {}) },
    attributes: ['id', 'booking_number', 'scheduled_date', 'status', 'booking_type'], order: [['scheduled_date', 'ASC']],
  });
}

async function alertOpsAboutExit(exit, gardener, jobs) {
  notifications().notifyAdmins({
    title: exit.exit_type === 'resignation' ? '👋 Gardener resignation' : '👋 Gardener exit scheduled',
    body: `${gardener?.name || 'Gardener'} (#${exit.gardener_id}) — ${exit.exit_type.replace('_', ' ')}, exit on ${exit.exit_date}.`
      + (jobs.length ? ` ${jobs.length} accepted job(s) on/after that date will be re-dispatched: ${jobs.slice(0, 5).map((b) => `${b.booking_number} ${b.scheduled_date}`).join(', ')}.` : ''),
    type: 'warning', data: { type: 'gardener_exit', exit_id: exit.id, gardener_id: exit.gardener_id },
  }).catch(() => {});
}

async function createExit(gardenerId, actor, { exit_type, reason, hearing_notes, exit_date, waive_notice }) {
  const cfg = await policy.getPolicy();
  const user = await User.findOne({ where: { id: gardenerId, role: 'gardener' }, attributes: ['id', 'name', 'phone'] });
  if (!user) throw err(404, 'Gardener not found');
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!p) throw err(404, 'Gardener profile not found');
  if (p.engagement_status === 'EXITED') throw err(409, 'This gardener has already exited');
  if (await GardenerExit.findOne({ where: { gardener_id: gardenerId, status: 'scheduled' } })) throw err(409, 'An exit is already scheduled');
  if (!EXIT_TYPES.includes(exit_type)) throw err(400, `exit_type must be one of: ${EXIT_TYPES.join(', ')}`);
  if (!reason || String(reason).trim().length < 3) throw err(400, 'A reason is required');
  if (exit_type === 'termination' && (!hearing_notes || String(hearing_notes).trim().length < 10)) {
    throw err(400, 'Termination needs hearing_notes: policy 11.3 terminates for proven misconduct only after hearing the gardener');
  }
  if (exit_date && !isDate(exit_date)) throw err(400, 'exit_date must be YYYY-MM-DD');

  const today = todayIST();
  const notice = exit_type === 'termination' ? 0 : noticeDays(p.engagement_model, cfg);
  const earliest = addDays(today, notice);
  let date = exit_date || (exit_type === 'termination' ? today : earliest);
  let waived = false;
  if (date < today) throw err(400, 'exit_date cannot be in the past');
  if (exit_type !== 'termination' && date < earliest) {
    if (actor.role === 'gardener') date = earliest;     // resignation: notice runs from today (§3)
    else if (waive_notice) waived = true;               // ops agreed a shorter notice
    else throw err(400, `Notice for this model is ${notice} days — the earliest exit date is ${earliest}. Pass waive_notice: true to agree a shorter notice.`);
  }

  const exit = await GardenerExit.create({
    gardener_id: gardenerId, exit_type, reason: String(reason).trim().slice(0, 2000),
    hearing_notes: hearing_notes ? String(hearing_notes).trim().slice(0, 4000) : null,
    engagement_model: p.engagement_model, notice_days: notice, notice_waived: waived,
    requested_at: new Date(), exit_date: date, status: 'scheduled',
    initiated_by: actor.id, initiated_role: actor.role,
    history: [hist(actor, 'created', `${exit_type}, exit ${date}${waived ? ' (notice waived)' : ''}`)],
  });
  await alertOpsAboutExit(exit, user, await openJobsAfter(gardenerId, date));
  if (actor.role !== 'gardener') {
    notifications().notifyUserEverywhere(gardenerId, {
      title: exit_type === 'termination' ? 'Your engagement is ending' : 'Exit notice',
      body: `Your engagement with GharKaMali ends on ${date}.${exit_type === 'termination' ? '' : ` (${notice} days' notice${waived ? ', shortened by agreement' : ''})`}`,
      type: 'warning', data: { type: 'gardener_exit', screen: 'exit', exit_id: exit.id, exit_date: date },
    }).catch(() => {});
  }
  if (date <= today) return applyExit(exit, actor);
  return exit;
}

// Applies an exit on its date: EXITED, offers revoked, open jobs released and
// re-dispatched (on-demand) or flagged to ops (subscription / mid-visit).
async function applyExit(exit, actor) {
  if (exit.status !== 'scheduled') return exit;
  const p = await GardenerProfile.findOne({ where: { user_id: exit.gardener_id } });
  const from = p?.engagement_status || null;
  const offersRevoked = await DispatchOffer.count({ where: { gardener_id: exit.gardener_id, status: 'offered' } });
  if (p) {
    await p.update({ engagement_status: 'EXITED', is_available: false });
    await afterStatusChange(p, from, 'EXITED', { actor, reason: `${exit.exit_type}: ${exit.reason || ''}`.slice(0, 2000), source: 'exit' });
  }
  // (afterStatusChange revokes open offers; a profile already EXITED has none.)
  if (!p || from === 'EXITED') await DispatchOffer.update({ status: 'revoked', responded_at: new Date() }, { where: { gardener_id: exit.gardener_id, status: 'offered' } });

  const released = [];
  const dispatch = require('./dispatch.service');
  for (const b of await openJobsAfter(exit.gardener_id, null)) {
    if (['assigned', 'en_route'].includes(b.status)) {
      await Booking.update(
        { gardener_id: null, status: 'pending', assigned_at: null, en_route_at: null, dispatch_state: b.booking_type === 'ondemand' ? 'offering' : null },
        { where: { id: b.id, gardener_id: exit.gardener_id } },
      );
      await DispatchOffer.update({ status: 'cancelled', responded_at: new Date() }, { where: { booking_id: b.id, gardener_id: exit.gardener_id, status: 'accepted' } });
      if (b.booking_type === 'ondemand') {
        try { await dispatch.startDispatch(b.id); } catch (e) { console.error('[exit] re-dispatch failed:', e.message); }
        released.push({ booking_id: b.id, booking_number: b.booking_number, scheduled_date: b.scheduled_date, action: 'redispatched' });
      } else {
        released.push({ booking_id: b.id, booking_number: b.booking_number, scheduled_date: b.scheduled_date, action: 'needs_manual_assignment' });
      }
    } else {
      released.push({ booking_id: b.id, booking_number: b.booking_number, scheduled_date: b.scheduled_date, action: 'in_progress_flagged' });
    }
  }
  const assets = await outstandingAssets(exit.gardener_id);
  await exit.update({
    status: 'exited', exited_at: new Date(), offers_revoked: offersRevoked, jobs_released: released,
    outstanding_assets: assets,
    settlement_status: assets.length ? 'blocked' : 'pending',
    settlement_block_reason: assets.length ? `${assets.length} company tool(s) not returned` : null,
    history: [...(exit.history || []), hist(actor, 'exited', released.length ? `${released.length} job(s) released` : null)],
  });
  const manual = released.filter((r) => r.action !== 'redispatched');
  notifications().notifyAdmins({
    title: '👋 Gardener exited — settle final dues',
    body: `Gardener #${exit.gardener_id} is now EXITED (${exit.exit_type}).`
      + (manual.length ? ` Assign manually: ${manual.map((r) => r.booking_number).join(', ')}.` : '')
      + (assets.length ? ` ${assets.length} company tool(s) to collect before settlement.` : ' Ready for final settlement.'),
    type: 'warning', data: { type: 'gardener_exit', exit_id: exit.id, gardener_id: exit.gardener_id },
  }).catch(() => {});
  return exit;
}

async function processDueExits() {
  const due = await GardenerExit.findAll({ where: { status: 'scheduled', exit_date: { [Op.lte]: todayIST() } } });
  let applied = 0;
  for (const x of due) {
    try { await applyExit(x, null); applied++; } catch (e) { console.error(`[exit] apply #${x.id} failed:`, e.message); }
  }
  return { applied };
}

async function updateExit(id, actor, { exit_date, note, waive_notice }) {
  const exit = await GardenerExit.findByPk(id);
  if (!exit) throw err(404, 'Exit not found');
  if (exit.status !== 'scheduled') throw err(409, `This exit is already ${exit.status}`);
  if (!isDate(exit_date)) throw err(400, 'exit_date must be YYYY-MM-DD');
  const today = todayIST();
  if (exit_date < today) throw err(400, 'exit_date cannot be in the past');
  const earliest = addDays(istDateOf(exit.requested_at), exit.notice_days);
  let waived = exit.notice_waived;
  if (exit_date < earliest) {
    if (!waive_notice) throw err(400, `That is inside the ${exit.notice_days}-day notice (earliest ${earliest}). Pass waive_notice: true with a note to shorten it.`);
    if (!note || String(note).trim().length < 5) throw err(400, 'A note is required to shorten the notice');
    waived = true;
  }
  await exit.update({ exit_date, notice_waived: waived, history: [...(exit.history || []), hist(actor, 'date_changed', `${exit.exit_date} → ${exit_date}${note ? ': ' + note : ''}`)] });
  notifications().notifyUserEverywhere(exit.gardener_id, {
    title: 'Exit date updated', body: `Your last day is now set to end on ${exit_date}.`,
    type: 'info', data: { type: 'gardener_exit', screen: 'exit', exit_id: exit.id, exit_date },
  }).catch(() => {});
  if (exit_date <= today) return applyExit(exit, actor);
  return exit;
}

async function cancelExit(id, actor, note) {
  const exit = await GardenerExit.findByPk(id);
  if (!exit) throw err(404, 'Exit not found');
  if (actor.role === 'gardener' && (exit.gardener_id !== actor.id || exit.exit_type !== 'resignation')) throw err(404, 'Exit not found');
  if (exit.status !== 'scheduled') throw err(409, `This exit is already ${exit.status}`);
  await exit.update({ status: 'cancelled', cancelled_by: actor.id, cancelled_at: new Date(), history: [...(exit.history || []), hist(actor, 'cancelled', note)] });
  if (actor.role === 'gardener') {
    notifications().notifyAdmins({
      title: 'Resignation withdrawn', body: `Gardener #${exit.gardener_id} withdrew their resignation (exit was ${exit.exit_date}).`,
      type: 'info', data: { type: 'gardener_exit', exit_id: exit.id, gardener_id: exit.gardener_id },
    }).catch(() => {});
  } else {
    notifications().notifyUserEverywhere(exit.gardener_id, {
      title: 'Exit cancelled', body: 'Your scheduled exit has been cancelled.',
      type: 'info', data: { type: 'gardener_exit', screen: 'exit', exit_id: exit.id },
    }).catch(() => {});
  }
  return exit;
}

// Final settlement: final statement (pay service) for the partial month +
// unpaid issued statements + fee refund if 6.2 allows. Policy 6.4 gives no
// right to deduct unreturned tools, so settlement is BLOCKED until every
// durable tool is returned or written off by ops.
async function settleExit(id, admin, body = {}) {
  const exit = await GardenerExit.findByPk(id);
  if (!exit) throw err(404, 'Exit not found');
  if (exit.status !== 'exited') throw err(409, exit.status === 'settled' ? 'Already settled' : `Exit is ${exit.status} — settle after the exit date`);
  const gid = exit.gardener_id;
  const cfg = await policy.getPolicy();

  const assets = await outstandingAssets(gid);
  if (assets.length) {
    await exit.update({ settlement_status: 'blocked', outstanding_assets: assets, settlement_block_reason: `${assets.length} company tool(s) not returned` });
    throw err(409, `Settlement blocked: ${assets.length} company tool(s) not returned (policy 6.4 allows no deduction). Record the return, or write the item off with POST /admin/assets/:id/return { condition: 'missing' }.`, { data: { outstanding_assets: assets } });
  }

  // Final statement for the partial month — the pay service owns it.
  const earnings = require('./gardenerEarnings.service');
  let finalStatement = null, finalSource;
  if (typeof earnings.generateFinalStatement === 'function') {
    finalStatement = await earnings.generateFinalStatement(gid, { exitDate: exit.exit_date, exitId: exit.id });
    finalSource = 'final_statement';
  }
  const pendingRows = finalStatement ? [] : await GardenerEarning.findAll({ where: { gardener_id: gid, statement_id: null }, attributes: ['id', 'period', 'entry_type', 'amount_paise'] });
  const pendingPaise = pendingRows.reduce((s, r) => s + r.amount_paise, 0);
  if (!finalStatement) finalSource = 'pending_earnings';
  const unpaid = await GardenerStatement.findAll({
    where: { gardener_id: gid, status: 'issued', ...(finalStatement ? { id: { [Op.ne]: finalStatement.id } } : {}) },
    attributes: ['id', 'period', 'net_paise'],
  });
  const unpaidPaise = unpaid.reduce((s, r) => s + (r.net_paise || 0), 0);
  const finalPaise = finalStatement ? (finalStatement.net_paise || 0) : pendingPaise;

  // Fee refund (6.2) — on exit only the before-kit withdrawal case can apply.
  let feeRefund = 0, refundRow = null;
  const e = await refundEligibility(gid, 'withdrew_before_kit', cfg);
  if (e.eligible && e.amount_paise > 0 && !(await GardenerFeeRefund.findOne({ where: { gardener_id: gid, status: 'pending' } }))) {
    const entry = await GardenerFeeLedger.create({
      gardener_id: gid, entry_type: 'refund', amount_paise: e.amount_paise, method: body.method ? String(body.method).slice(0, 30) : null,
      reference: body.reference ? String(body.reference).slice(0, 100) : null,
      notes: `Exit #${exit.id} settlement — ${e.note}`, recorded_by: admin.id, recorded_by_name: admin.name,
    });
    await syncFeeState(gid, cfg);
    refundRow = await GardenerFeeRefund.create({
      gardener_id: gid, reason_code: 'withdrew_before_kit', note: 'Final settlement', requested_by: admin.id, requested_role: admin.role,
      eligible: true, eligibility_note: e.note.slice(0, 255), amount_paise: e.amount_paise, status: 'approved',
      decided_by: admin.id, decided_at: new Date(), ledger_entry_id: entry.id, exit_id: exit.id,
    });
    feeRefund = e.amount_paise;
  }

  const total = finalPaise + unpaidPaise + feeRefund;
  const snapshot = {
    final_source: finalSource,
    final_statement: finalStatement ? { id: finalStatement.id, period: finalStatement.period, net_paise: finalStatement.net_paise } : null,
    pending_earnings: finalStatement ? null : {
      total_paise: pendingPaise,
      by_period: pendingRows.reduce((acc, r) => { acc[r.period] = (acc[r.period] || 0) + r.amount_paise; return acc; }, {}),
      note: 'Not yet on a statement — paid through the monthly statement cycle (policy 9.1)',
    },
    unpaid_statements: unpaid.map((s) => ({ id: s.id, period: s.period, net_paise: s.net_paise })),
    fee_refund: refundRow ? { refund_id: refundRow.id, amount_paise: feeRefund, note: e.note } : { amount_paise: 0, note: e.note },
    tools: { outstanding: 0 },
    total_paise: total,
    note: body.note ? String(body.note).slice(0, 2000) : null,
  };
  await exit.update({
    status: 'settled', settlement_status: 'settled', settlement_block_reason: null, outstanding_assets: [],
    final_statement_id: finalStatement?.id || null, final_earnings_paise: finalPaise, fee_refund_paise: feeRefund,
    settlement_total_paise: total, settlement: snapshot, settled_by: admin.id, settled_at: new Date(),
    history: [...(exit.history || []), hist(admin, 'settled', `total ${inr(total)}`)],
  });
  notifications().notifyUserEverywhere(gid, {
    title: '🧾 Final settlement ready',
    body: `Your final settlement is ${inr(total)}${feeRefund ? ` (includes ${inr(feeRefund)} fee refund)` : ''}. It will be paid as per the payout cycle.`,
    type: 'info', data: { type: 'exit_settled', screen: 'exit', exit_id: exit.id, total_paise: total },
  }).catch(() => {});
  return exit;
}

async function listExits(q = {}) {
  const where = {};
  if (q.status) where.status = String(q.status);
  if (q.settlement_status) where.settlement_status = String(q.settlement_status);
  if (q.gardener_id) where.gardener_id = parseInt(q.gardener_id, 10) || 0;
  const rows = await GardenerExit.findAll({
    where, order: [['id', 'DESC']], limit: Math.min(parseInt(q.limit, 10) || 200, 500),
    include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
  });
  return rows;
}

async function myExit(gardenerId) {
  const cfg = await policy.getPolicy();
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId }, attributes: ['engagement_model', 'engagement_status'] });
  const exits = await GardenerExit.findAll({ where: { gardener_id: gardenerId }, order: [['id', 'DESC']], limit: 5 });
  const notice = noticeDays(p?.engagement_model, cfg);
  return {
    notice_days: notice,
    earliest_exit_date: addDays(todayIST(), notice),
    notice_by_model: { SALARIED: cfg.salaried.exit_notice_days, COMMISSION: cfg.commission.exit_notice_days, DAY_BASED: cfg.day.exit_notice_days },
    outstanding_tools: await outstandingAssets(gardenerId),
    exits: exits.map((x) => ({
      id: x.id, exit_type: x.exit_type, status: x.status, reason: x.reason, exit_date: x.exit_date, notice_days: x.notice_days,
      requested_at: x.requested_at, exited_at: x.exited_at, settlement_status: x.settlement_status,
      settlement_total_paise: x.settlement_total_paise, settlement: x.status === 'settled' ? x.settlement : null,
    })),
  };
}

// ═══ Grievances (Terms §19, policy 11.6) ═════════════════════════════════════
const GRIEVANCE_CATEGORIES = [
  'payment', 'jobs_dispatch', 'rating_deduction', 'customer_misbehaviour', 'harassment',
  'unsafe_situation', 'supervisor_ops', 'kit_tools', 'app_technical', 'other',
];
const URGENT_CATEGORIES = ['harassment', 'unsafe_situation', 'customer_misbehaviour'];
const GRIEVANCE_STATUSES = ['open', 'acknowledged', 'in_progress', 'resolved', 'closed'];

async function supervisorOf(gardenerId) {
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId }, attributes: ['supervisor_id'] });
  return p?.supervisor_id ? User.findByPk(p.supervisor_id, { attributes: ['id', 'name', 'phone', 'fcm_token'] }) : null;
}

async function alertOps({ title, body, type, data, gardenerId, push = false }) {
  await notifications().notifyAdmins({ title, body, type, data }).catch(() => {});
  const sup = gardenerId ? await supervisorOf(gardenerId) : null;
  if (sup) await notifications().notifyUser(sup.id, { title, body, type, data }).catch(() => {});
  if (push) {
    const { sendMulticast } = require('./push.service');
    const staff = await User.findAll({ where: { role: 'admin', is_active: true, fcm_token: { [Op.ne]: null } }, attributes: ['fcm_token'] });
    const tokens = [...staff.map((s) => s.fcm_token), sup?.fcm_token].filter(Boolean);
    const strData = Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, v == null ? '' : String(v)]));
    if (tokens.length) await sendMulticast(tokens, title, body, strData).catch(() => {});
  }
}

const msg = (actor, message) => ({ at: new Date().toISOString(), by: actor.id, role: actor.role, name: actor.name, message: String(message).trim().slice(0, 4000) });

async function createGrievance(gardener, body) {
  const cfg = await policy.getPolicy();
  const category = String(body?.category || '');
  if (!GRIEVANCE_CATEGORIES.includes(category)) throw err(400, `category must be one of: ${GRIEVANCE_CATEGORIES.join(', ')}`);
  const subject = String(body?.subject || '').trim().slice(0, 200);
  const description = String(body?.description || '').trim().slice(0, 4000);
  if (subject.length < 3) throw err(400, 'subject is required');
  if (description.length < 10) throw err(400, 'Please describe the problem (at least 10 characters)');
  let bookingId = null;
  if (body?.booking_id) {
    const b = await Booking.findOne({ where: { id: body.booking_id, gardener_id: gardener.id }, attributes: ['id'] });
    if (!b) throw err(404, 'Booking not found');
    bookingId = b.id;
  }
  const now = Date.now();
  const g = await GardenerGrievance.create({
    gardener_id: gardener.id, category, subject, description, booking_id: bookingId, status: 'open', level: 'ops',
    ack_due_at: new Date(now + cfg.onboarding.grievance_ack_hours * 3600e3),
    resolve_due_at: new Date(now + cfg.onboarding.grievance_resolve_days * 864e5),
    messages: [],
  });
  await g.update({ ticket_no: `GRV-${nowIST().format('YYMM')}-${String(g.id).padStart(5, '0')}` });
  const urgent = URGENT_CATEGORIES.includes(category);
  await alertOps({
    title: urgent ? '🚨 Gardener grievance (safety)' : '📨 New gardener grievance',
    body: `${gardener.name} (#${gardener.id}) — ${category.replace(/_/g, ' ')}: ${subject}`,
    type: urgent ? 'warning' : 'info', gardenerId: gardener.id, push: urgent,
    data: { type: 'gardener_grievance', grievance_id: g.id, gardener_id: gardener.id, category },
  });
  return g;
}

async function myGrievances(gardenerId) {
  return GardenerGrievance.findAll({ where: { gardener_id: gardenerId }, order: [['id', 'DESC']], limit: 100 });
}

async function getGrievance(id, actor) {
  const g = await GardenerGrievance.findByPk(id, { include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }] });
  if (!g || (actor.role === 'gardener' && g.gardener_id !== actor.id)) throw err(404, 'Grievance not found');
  return g;
}

async function gardenerReply(id, gardener, message) {
  const g = await getGrievance(id, gardener);
  if (!message || String(message).trim().length < 2) throw err(400, 'message is required');
  if (g.status === 'closed') throw err(409, 'This grievance is closed — raise a new one');
  const reopen = g.status === 'resolved';
  await g.update({ messages: [...(g.messages || []), msg(gardener, message)], ...(reopen ? { status: 'in_progress', resolved_at: null } : {}) });
  notifications().notifyAdmins({
    title: reopen ? 'Grievance reopened' : 'Grievance reply', body: `${g.ticket_no}: ${String(message).slice(0, 140)}`,
    type: 'info', data: { type: 'gardener_grievance', grievance_id: g.id, gardener_id: g.gardener_id },
  }).catch(() => {});
  return g;
}

// 11.6: complaints go to ops, then the grievance officer, then the legal forum.
async function escalateGrievance(id, gardener, message) {
  const g = await getGrievance(id, gardener);
  if (g.level === 'grievance_officer') throw err(409, 'Already with the Grievance Officer');
  if (g.status === 'closed') throw err(409, 'This grievance is closed');
  const cfg = await policy.getPolicy();
  await g.update({
    level: 'grievance_officer', status: g.status === 'resolved' ? 'in_progress' : g.status, resolved_at: g.status === 'resolved' ? null : g.resolved_at,
    resolve_due_at: new Date(Date.now() + cfg.onboarding.grievance_resolve_days * 864e5), overdue_alerted_at: null,
    messages: [...(g.messages || []), msg(gardener, message ? `Escalated to the Grievance Officer: ${message}` : 'Escalated to the Grievance Officer')],
  });
  const s = await getSettings();
  await alertOps({
    title: '⬆️ Grievance escalated to Grievance Officer',
    body: `${g.ticket_no} (${g.category.replace(/_/g, ' ')}) — ${g.subject}. Officer: ${s.grievance_officer.name || 'not set'}${s.grievance_officer.email ? ` <${s.grievance_officer.email}>` : ''}`,
    type: 'warning', gardenerId: g.gardener_id,
    data: { type: 'gardener_grievance', grievance_id: g.id, gardener_id: g.gardener_id, level: 'grievance_officer' },
  });
  return g;
}

async function adminListGrievances(q = {}) {
  const where = {};
  if (q.status) where.status = String(q.status);
  if (q.level) where.level = String(q.level);
  if (q.category) where.category = String(q.category);
  if (q.gardener_id) where.gardener_id = parseInt(q.gardener_id, 10) || 0;
  if (q.overdue === 'true') {
    where.status = { [Op.in]: ['open', 'acknowledged', 'in_progress'] };
    where[Op.or] = [{ resolve_due_at: { [Op.lt]: new Date() } }, { acknowledged_at: null, ack_due_at: { [Op.lt]: new Date() } }];
  }
  return GardenerGrievance.findAll({
    where, order: [['id', 'DESC']], limit: Math.min(parseInt(q.limit, 10) || 200, 500),
    include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
  });
}

async function adminRespondGrievance(id, admin, body) {
  const g = await getGrievance(id, admin);
  const updates = {};
  const status = body?.status;
  if (status !== undefined) {
    if (!GRIEVANCE_STATUSES.includes(status) || status === 'open') throw err(400, 'status must be acknowledged, in_progress, resolved or closed');
    if (['resolved', 'closed'].includes(status) && !String(body?.resolution || g.resolution || '').trim()) throw err(400, 'A resolution is required to resolve or close');
    updates.status = status;
    if (!g.acknowledged_at) updates.acknowledged_at = new Date();
    if (status === 'resolved') updates.resolved_at = new Date();
  }
  if (body?.resolution !== undefined) updates.resolution = String(body.resolution || '').trim().slice(0, 4000) || null;
  if (body?.assigned_to !== undefined) updates.assigned_to = body.assigned_to ? parseInt(body.assigned_to, 10) || null : null;
  if (body?.message && String(body.message).trim()) {
    updates.messages = [...(g.messages || []), msg(admin, body.message)];
    if (!g.acknowledged_at) updates.acknowledged_at = new Date();
    if (!updates.status && g.status === 'open') updates.status = 'acknowledged';
  }
  if (!Object.keys(updates).length) throw err(400, 'Nothing to update');
  await g.update(updates);
  notifications().notifyUserEverywhere(g.gardener_id, {
    title: g.status === 'resolved' ? '✅ Grievance resolved' : '📨 Update on your grievance',
    body: `${g.ticket_no}: ${g.status === 'resolved' ? (g.resolution || 'Resolved') : (body?.message ? String(body.message).slice(0, 140) : `Status: ${g.status.replace('_', ' ')}`)}`,
    type: 'info', data: { type: 'grievance_update', screen: 'grievance', grievance_id: g.id, status: g.status },
  }).catch(() => {});
  return g;
}

async function sweepOverdueGrievances() {
  const now = new Date();
  const rows = await GardenerGrievance.findAll({
    where: {
      status: { [Op.in]: ['open', 'acknowledged', 'in_progress'] },
      [Op.or]: [{ resolve_due_at: { [Op.lt]: now } }, { acknowledged_at: null, ack_due_at: { [Op.lt]: now } }],
    },
  });
  const today = todayIST();
  let alerted = 0;
  for (const g of rows) {
    if (g.overdue_alerted_at && require('moment')(toDate(g.overdue_alerted_at)).utcOffset(330).format('YYYY-MM-DD') === today) continue;
    const what = !g.acknowledged_at && toDate(g.ack_due_at) < now ? 'not acknowledged in time' : 'past its resolution deadline';
    await notifications().notifyAdmins({
      title: '⏰ Gardener grievance overdue', body: `${g.ticket_no} (${g.category.replace(/_/g, ' ')}) is ${what}.`,
      type: 'warning', data: { type: 'gardener_grievance', grievance_id: g.id, gardener_id: g.gardener_id },
    }).catch(() => {});
    await g.update({ overdue_alerted_at: now });
    alerted++;
  }
  return { alerted };
}

// ═══ SOS (Terms §14) ═════════════════════════════════════════════════════════
async function raiseSos(gardener, body) {
  const recent = await GardenerSosAlert.findOne({
    where: { gardener_id: gardener.id, status: 'open', created_at: { [Op.gte]: new Date(Date.now() - 60e3) } },
    order: [['id', 'DESC']],
  });
  if (recent) return { alert: recent, duplicate: true, ops_phone: (await getSettings()).ops_phone || null };

  let lat = Number(body?.latitude), lng = Number(body?.longitude);
  const valid = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
  if (!valid) {
    const p = await GardenerProfile.findOne({ where: { user_id: gardener.id }, attributes: ['current_latitude', 'current_longitude'] });
    lat = p?.current_latitude != null ? Number(p.current_latitude) : null;
    lng = p?.current_longitude != null ? Number(p.current_longitude) : null;
  }
  let bookingId = null;
  if (body?.booking_id) {
    const b = await Booking.findOne({ where: { id: body.booking_id, gardener_id: gardener.id }, attributes: ['id'] });
    bookingId = b ? b.id : null;
  }
  const alert = await GardenerSosAlert.create({
    gardener_id: gardener.id, booking_id: bookingId, latitude: lat, longitude: lng,
    accuracy_m: Number.isFinite(Number(body?.accuracy_m)) ? Math.round(Number(body.accuracy_m)) : null,
    note: body?.note ? String(body.note).slice(0, 2000) : null, status: 'open',
  });
  const where = lat != null && lng != null ? `https://maps.google.com/?q=${lat},${lng}` : 'location unavailable';
  const title = `🆘 SOS — ${gardener.name}`;
  const text = `${gardener.name} (${gardener.phone}) pressed SOS${bookingId ? ` on booking #${bookingId}` : ''}. ${where}${alert.note ? ` — "${alert.note}"` : ''}`;
  await alertOps({
    title, body: text, type: 'warning', gardenerId: gardener.id, push: true,
    data: { type: 'gardener_sos', sos_id: alert.id, gardener_id: gardener.id, phone: gardener.phone, latitude: lat, longitude: lng, booking_id: bookingId },
  });
  const s = await getSettings();
  if (s.ops_phone) require('./otp.service').sendWhatsApp(s.ops_phone, `🆘 GharKaMali SOS\n${text}`).catch(() => {});
  return { alert, duplicate: false, ops_phone: s.ops_phone || null };
}

async function adminListSos(q = {}) {
  const where = {};
  if (q.status) where.status = String(q.status);
  return GardenerSosAlert.findAll({
    where, order: [['id', 'DESC']], limit: Math.min(parseInt(q.limit, 10) || 200, 500),
    include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
  });
}

async function adminUpdateSos(id, admin, action, note) {
  const a = await GardenerSosAlert.findByPk(id);
  if (!a) throw err(404, 'SOS alert not found');
  if (action === 'acknowledge') {
    if (a.status !== 'open') throw err(409, `Alert is already ${a.status}`);
    await a.update({ status: 'acknowledged', acknowledged_by: admin.id, acknowledged_at: new Date() });
    notifications().notifyUserEverywhere(a.gardener_id, {
      title: 'Ops has your SOS', body: 'Our team has seen your SOS and is contacting you now. Stay in a safe place.',
      type: 'info', data: { type: 'sos_update', screen: 'sos', sos_id: a.id, status: 'acknowledged' },
    }).catch(() => {});
  } else if (action === 'resolve') {
    if (a.status === 'resolved') throw err(409, 'Alert is already resolved');
    if (!note || String(note).trim().length < 3) throw err(400, 'A resolution note is required');
    await a.update({
      status: 'resolved', resolved_by: admin.id, resolved_at: new Date(), resolution_note: String(note).trim().slice(0, 2000),
      ...(a.acknowledged_at ? {} : { acknowledged_by: admin.id, acknowledged_at: new Date() }),
    });
    notifications().notifyUser(a.gardener_id, {
      title: 'SOS closed', body: 'Your SOS has been closed by ops. Raise a grievance if anything is still wrong.',
      type: 'info', data: { type: 'sos_update', screen: 'sos', sos_id: a.id, status: 'resolved' },
    }).catch(() => {});
  } else throw err(400, "action must be 'acknowledge' or 'resolve'");
  return a;
}

module.exports = {
  // settings / support
  getSettings, saveSettings, supportInfo,
  // OTP
  issueOtp, verifyOtp,
  // identity
  findIdentityMatches, runIdentityCheck, reviewIdentity,
  // gate
  isTncCurrent, inTncGrace, isDispatchEligible, checklist, afterStatusChange, syncFeeState, REQUIRED_DOC_GROUPS,
  // terms
  getTerms, listTermsVersions, saveTermsDraft, publishTerms, sendTermsCopy, publicTermsUrl, notifyTermsChanged, SCOPES,
  // kit + refunds
  recordKitIssue, acknowledgeKit, refundEligibility, requestRefund, decideRefund, REFUND_REASONS,
  // exits
  noticeDays, createExit, applyExit, processDueExits, updateExit, cancelExit, settleExit, listExits, myExit, outstandingAssets,
  // grievances + SOS
  GRIEVANCE_CATEGORIES, createGrievance, myGrievances, getGrievance, gardenerReply, escalateGrievance,
  adminListGrievances, adminRespondGrievance, sweepOverdueGrievances,
  raiseSos, adminListSos, adminUpdateSos,
};
