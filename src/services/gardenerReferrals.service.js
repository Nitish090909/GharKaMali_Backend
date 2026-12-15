// ─── GARDENER REFERRALS (Gardener Policy v1.1 §7) ────────────────────────────
// 7.1 Any ACTIVE gardener may refer; the code is entered before the referee
//     pays the registration fee (captured at registration).
// 7.2 ₹1,000 after 1 month of work + ₹1,500 after 6 successful months, each
//     queued once into the next payout.
// 7.3 Successful month: rating >= 4.0 (or too few reviews), no upheld
//     misconduct, and >= 22 payable days (A) / 20 successful jobs (B) /
//     4 successful days (C).
// 7.4 "1 month" = 30 days from the referee's FIRST job, meeting that activity
//     level (counted from the first job — a slow starter earns it once the
//     level is reached). The 6 months may be non-consecutive, within 9 months
//     of joining.
// 7.5 Referee leaves before a milestone → not paid. Referrer quits or is
//     terminated → unearned amounts forfeited (earned ones stay paid).
// 7.6 Fraud: no self-referral; one referrer per referee (unique referred_id);
//     unique mobile, ID and bank account; no referral of someone who exited
//     within 12 months. A failed check HOLDS the referral for ops.
const moment = require('moment');
const { Op } = require('sequelize');
const {
  GardenerReferral, GardenerProfile, GardenerStatement, GardenerDayOutcome, GardenerMisconduct, Booking, Attendance, User,
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST, todayIST } = require('../utils/time');

const rupees = (p) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`;
const httpError = (s, m) => Object.assign(new Error(m), { status: s });
const notify = (uid, payload) => require('./notification.service').notifyUserEverywhere(uid, payload).catch(() => {});
const notifyOps = (payload) => require('./notification.service').notifyAdmins(payload).catch(() => {});
const norm = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();
const dateStr = (v) => (v ? String(v instanceof Date ? moment(v).utcOffset(330).format('YYYY-MM-DD') : v).slice(0, 10) : null);

// ─── 7.6 fraud checks ────────────────────────────────────────────────────────
// Returns a reason string when the pair fails a check, else null.
async function fraudCheck(referrerId, referredId, cfg) {
  if (Number(referrerId) === Number(referredId)) return 'Self-referral';
  const [a, b] = await Promise.all([
    GardenerProfile.findOne({ where: { user_id: referrerId } }),
    GardenerProfile.findOne({ where: { user_id: referredId } }),
  ]);
  if (!b) return null;
  const id = norm(b.id_proof_number), bank = norm(b.bank_account);
  if (a && ((id && id === norm(a.id_proof_number)) || (bank && bank === norm(a.bank_account)))) {
    return 'Self-referral: referrer and referee share an ID or bank account';
  }
  if (!id && !bank) return null;
  const or = [];
  if (id) or.push({ id_proof_number: b.id_proof_number });
  if (bank) or.push({ bank_account: b.bank_account });
  const dups = await GardenerProfile.findAll({ where: { user_id: { [Op.ne]: referredId }, [Op.or]: or } });
  const lookback = nowIST().clone().subtract(cfg.fees.referral_exit_lookback_months || 12, 'months').toDate();
  for (const d of dups) {
    if (!((id && norm(d.id_proof_number) === id) || (bank && norm(d.bank_account) === bank))) continue;
    if (d.engagement_status === 'EXITED' && new Date(d.updated_at) >= lookback) {
      return `Referee exited within the last ${cfg.fees.referral_exit_lookback_months || 12} months (gardener #${d.user_id})`;
    }
    return `Duplicate ID or bank account with gardener #${d.user_id}`;
  }
  return null;
}

// ─── Capture at registration (auth.controller gardenerRegister) ──────────────
// Returns { applied, reason }. Never throws (registration must not fail).
async function captureAtRegistration(user, code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return { applied: false, reason: null };
  try {
    const cfg = await getPolicy();
    const referrer = await User.findOne({ where: { referral_code: c, role: 'gardener' } });
    if (!referrer || referrer.id === user.id) return { applied: false, reason: 'Referral code not found' };
    const rp = await GardenerProfile.findOne({ where: { user_id: referrer.id } });
    if (!referrer.is_active || rp?.engagement_status !== 'ACTIVE') return { applied: false, reason: 'Referral codes can only come from an active gardener' };
    if (await GardenerReferral.findOne({ where: { referred_id: user.id } })) return { applied: false, reason: 'Already referred' };
    const reason = await fraudCheck(referrer.id, user.id, cfg);
    await user.update({ referred_by: referrer.id });
    await GardenerReferral.create({
      referrer_id: referrer.id, referred_id: user.id, referred_joined_at: todayIST(),
      status: reason ? 'held' : 'active', hold_reason: reason, notes: 'Code entered at registration',
    });
    if (reason) notifyOps({ title: 'Referral held for review', body: `Gardener #${user.id} (code ${c}): ${reason}`, type: 'warning', data: { gardener_id: user.id } });
    return { applied: true, reason };
  } catch (e) {
    console.error('[referral] capture at registration failed:', e.message);
    return { applied: false, reason: 'Could not apply the referral code' };
  }
}

// ─── Admin create (backfill a code given on paper) ───────────────────────────
async function adminCreate(body, admin) {
  const { referrer_id, referred_id, referred_joined_at } = body || {};
  if (!referrer_id || !referred_id) throw httpError(400, 'referrer_id and referred_id are required');
  if (Number(referrer_id) === Number(referred_id)) throw httpError(400, 'A gardener cannot refer themselves');
  for (const [label, id] of [['Referrer', referrer_id], ['Referred gardener', referred_id]]) {
    const u = await User.findOne({ where: { id, role: 'gardener' } });
    if (!u) throw httpError(404, `${label} not found (must be a gardener)`);
  }
  if (await GardenerReferral.findOne({ where: { referred_id } })) throw httpError(409, 'This gardener already has a recorded referrer');
  const rp = await GardenerProfile.findOne({ where: { user_id: referrer_id } });
  if (rp?.engagement_status !== 'ACTIVE') throw httpError(400, 'The referrer must be an active gardener (policy 7.1)');
  // 7.1: the code must be entered before the referee pays the fee.
  const bp = await GardenerProfile.findOne({ where: { user_id: referred_id } });
  if (bp && ['paid', 'partial'].includes(bp.fee_status) && body.code_entered_before_fee !== true) {
    throw httpError(409, 'The referee has already paid the registration fee. Policy 7.1 needs the code entered before payment — send code_entered_before_fee: true only if it was.');
  }
  const cfg = await getPolicy();
  let joined = referred_joined_at;
  if (!joined) {
    const u = await User.findByPk(referred_id, { attributes: ['created_at'] });
    joined = dateStr(u.created_at);
  }
  const reason = await fraudCheck(referrer_id, referred_id, cfg);
  return GardenerReferral.create({
    referrer_id, referred_id, referred_joined_at: joined, created_by: admin.id,
    status: reason ? 'held' : 'active', hold_reason: reason, notes: body?.notes || null,
  });
}

// Ops clears (→ active) or confirms (→ cancelled) a held referral.
async function adminResolveHold(id, admin, { action, reason } = {}) {
  const ref = await GardenerReferral.findByPk(id);
  if (!ref) throw httpError(404, 'Referral not found');
  if (ref.status !== 'held') throw httpError(409, 'Referral is not on hold');
  if (!['release', 'cancel'].includes(action)) throw httpError(400, "action must be 'release' or 'cancel'");
  const note = String(reason || '').trim();
  if (note.length < 3) throw httpError(400, 'A reason is required');
  await ref.update({ status: action === 'release' ? 'active' : 'cancelled', notes: `${action === 'release' ? 'Released' : 'Cancelled'} by ${admin.name || `admin #${admin.id}`}: ${note}`.slice(0, 255) });
  return ref;
}

// ─── Activity measures (7.3) ─────────────────────────────────────────────────
async function firstJobDate(gid) {
  const [b, a] = await Promise.all([
    Booking.min('completed_at', { where: { gardener_id: gid, status: 'completed' } }),
    Attendance.min('date', { where: { gardener_id: gid, checkin_at: { [Op.ne]: null } } }),
  ]);
  const ds = [b ? require('./gardenerEarnings.service').istMoment(b).format('YYYY-MM-DD') : null, a ? String(a).slice(0, 10) : null].filter(Boolean);
  return ds.length ? ds.sort()[0] : null;
}

async function activity(gid, model, from, to, cfg) {
  if (model === 'SALARIED') {
    const t = await require('./gardenerEarnings.service').payableDays(gid, from, to, cfg);
    return { measure: 'payable_days', value: t.payable, needed: cfg.monthly.paid_days_a };
  }
  if (model === 'COMMISSION') {
    const n = await Booking.count({
      where: {
        gardener_id: gid, status: 'completed', scheduled_date: { [Op.between]: [from, to] },
      },
    });
    return { measure: 'successful_jobs', value: n, needed: cfg.monthly.successful_jobs_b };
  }
  if (model === 'DAY_BASED') {
    const n = await GardenerDayOutcome.count({ where: { gardener_id: gid, outcome: 'successful', date: { [Op.between]: [from, to] } } });
    return { measure: 'successful_days', value: n, needed: cfg.monthly.successful_days_c };
  }
  return { measure: null, value: 0, needed: Infinity };
}

const ratingOk = (avg, count, cfg) => avg == null || count < (cfg.rating.min_ratings || 10) || Number(avg) >= cfg.rating.warn_threshold;

async function misconductBetween(gid, from, to) {
  return GardenerMisconduct.count({ where: { gardener_id: gid, status: 'upheld', incident_date: { [Op.between]: [from, to] } } });
}

async function monthSuccessful(gid, period, currentModel, cfg) {
  const from = `${period}-01`, to = moment(from).endOf('month').format('YYYY-MM-DD');
  const earnings = require('./gardenerEarnings.service');
  const model = await earnings.modelOn(gid, to, currentModel);
  const act = await activity(gid, model, from, to, cfg);
  if (act.value < act.needed) return false;
  if (await misconductBetween(gid, from, to)) return false;
  const st = await GardenerStatement.findOne({ where: { gardener_id: gid, period }, attributes: ['rating_avg', 'rating_count'] });
  if (st) return ratingOk(st.rating_avg, st.rating_count || 0, cfg);
  const w = await require('./ratingAppeals.service').ratingWindow(gid, cfg);
  return ratingOk(w.avg, w.count, cfg);
}

// ─── Daily run ───────────────────────────────────────────────────────────────
async function runReferralMilestones() {
  const cfg = await getPolicy();
  const fees = cfg.fees;
  const earnings = require('./gardenerEarnings.service');
  const refs = await GardenerReferral.findAll({ where: { status: 'active' } });
  const today = todayIST();
  let awarded = 0;

  for (const ref of refs) {
    try {
      const [referred, referredUser, referrer, referrerUser] = await Promise.all([
        GardenerProfile.findOne({ where: { user_id: ref.referred_id } }),
        User.findByPk(ref.referred_id, { attributes: ['id', 'name', 'is_active'] }),
        GardenerProfile.findOne({ where: { user_id: ref.referrer_id } }),
        User.findByPk(ref.referrer_id, { attributes: ['id', 'is_active'] }),
      ]);
      // 7.5 referee left before the milestone → not paid.
      if (!referred || referred.engagement_status === 'EXITED' || !referredUser?.is_active) {
        await ref.update({ status: 'cancelled', notes: 'Referred gardener exited/inactive before the milestone' });
        continue;
      }
      // 7.5 referrer quit/terminated → unearned amounts forfeited.
      if (!referrer || referrer.engagement_status === 'EXITED' || !referrerUser?.is_active) {
        await ref.update({ status: 'cancelled', notes: 'Referrer exited — unearned referral amounts forfeited (7.5)' });
        continue;
      }
      if (referrer.engagement_status !== 'ACTIVE' || referred.engagement_status !== 'ACTIVE') continue; // suspended / not started

      // 7.6 — re-checked as KYC details arrive after registration.
      const fraud = await fraudCheck(ref.referrer_id, ref.referred_id, cfg);
      if (fraud) {
        await ref.update({ status: 'held', hold_reason: fraud.slice(0, 255) });
        notifyOps({ title: 'Referral held for review', body: `Referral #${ref.id} (gardener #${ref.referred_id}): ${fraud}`, type: 'warning', data: { referral_id: ref.id } });
        continue;
      }

      let first = dateStr(ref.first_job_date);
      if (!first) {
        first = await firstJobDate(ref.referred_id);
        if (first) await ref.update({ first_job_date: first });
      }
      const joined = dateStr(ref.referred_joined_at);
      const windowMonths = fees.referral_window_months || 9;
      const windowEnd = moment(joined).add(windowMonths, 'months').format('YYYY-MM-DD');
      const who = referredUser.name || `gardener #${ref.referred_id}`;

      // ── Milestone 1: 30 days from the first job at the activity level ──
      if (!ref.m1_paid_at && first && moment(today).diff(moment(first), 'days') >= (fees.referral_m1_days || 30)) {
        const model = await earnings.modelOn(ref.referred_id, today, referred.engagement_model);
        const act = await activity(ref.referred_id, model, first, today, cfg);
        const w = await require('./ratingAppeals.service').ratingWindow(ref.referred_id, cfg);
        if (act.value >= act.needed && ratingOk(w.avg, w.count, cfg) && !(await misconductBetween(ref.referred_id, first, today))) {
          const row = await earnings.accrue({
            gardener_id: ref.referrer_id, period: await earnings.openPeriod(ref.referrer_id), entry_type: 'referral_m1',
            amount_paise: fees.referral_month1_paise, source_type: 'referral', source_id: ref.id,
            notes: `Referral: ${who} completed 1 month (${act.value} ${act.measure.replace('_', ' ')})`.slice(0, 255),
            policy_version: cfg.version,
          });
          await ref.update({ m1_paid_at: new Date() });
          if (row) {
            awarded++;
            notify(ref.referrer_id, {
              title: `🎁 Referral bonus: ${rupees(row.amount_paise)}`,
              body: `${who} completed their first month. ${rupees(row.amount_paise)} is added to your next payout.`,
              type: 'success', data: { type: 'referral', screen: 'earnings', referral_id: ref.id, milestone: 'm1' },
            });
          }
        }
      }

      // ── Milestone 2: 6 successful calendar months within the window ──
      if (!ref.m6_paid_at) {
        const months = new Set(Array.isArray(ref.successful_months) ? ref.successful_months : []);
        const lastClosed = moment(today).startOf('month').subtract(1, 'month');
        for (let m = moment(joined).startOf('month'); m.isSameOrBefore(lastClosed) && m.format('YYYY-MM-DD') < windowEnd; m.add(1, 'month')) {
          const p = m.format('YYYY-MM');
          if (months.has(p)) continue;
          if (await monthSuccessful(ref.referred_id, p, referred.engagement_model, cfg)) months.add(p);
        }
        const list = [...months].sort();
        if (list.length !== (ref.successful_months || []).length) await ref.update({ successful_months: list });
        if (list.length >= (fees.referral_m6_months || 6)) {
          const row = await earnings.accrue({
            gardener_id: ref.referrer_id, period: await earnings.openPeriod(ref.referrer_id), entry_type: 'referral_m6',
            amount_paise: fees.referral_month6_paise, source_type: 'referral', source_id: ref.id,
            notes: `Referral: ${who} completed ${list.length} successful months`.slice(0, 255), policy_version: cfg.version,
          });
          await ref.update({ m6_paid_at: new Date(), status: ref.m1_paid_at ? 'completed' : 'active' });
          if (row) {
            awarded++;
            notify(ref.referrer_id, {
              title: `🎁 Referral bonus: ${rupees(row.amount_paise)}`,
              body: `${who} completed ${list.length} successful months. ${rupees(row.amount_paise)} is added to your next payout.`,
              type: 'success', data: { type: 'referral', screen: 'earnings', referral_id: ref.id, milestone: 'm6' },
            });
          }
        }
      }

      // Window closed (last month in it has been assessed) → nothing further.
      const fresh = await GardenerReferral.findByPk(ref.id);
      if (fresh.status === 'active') {
        if (fresh.m1_paid_at && fresh.m6_paid_at) await fresh.update({ status: 'completed' });
        else if (moment(today).isAfter(moment(windowEnd).add(1, 'month'))) {
          await fresh.update({ status: 'completed', notes: `${windowMonths}-month window closed` });
        }
      }
    } catch (e) { console.error(`[referrals] referral ${ref.id} failed:`, e.message); }
  }
  return awarded;
}

module.exports = { fraudCheck, captureAtRegistration, adminCreate, adminResolveHold, runReferralMilestones, monthSuccessful, firstJobDate };
