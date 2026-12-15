// ─── GARDENER EARNINGS & MONTHLY PAYOUTS (Policy v1.1) ───────────────────────
// Accrues earnings as work happens, then rolls them into monthly statements on
// the policy's payout cadence (claims close 2nd, statement 4th, payment 7th).
//
// Pay models (policy config, editable live in the admin panel):
//   A SALARIED    — monthly salary (profile.monthly_salary_paise, else policy
//                   minimum), pro-rated by attendance days / paid_days_a (22).
//                   Plus compost commission on completed jobs.
//   B COMMISSION  — job_share_pct (35%) of each completed job's service value
//                   (base + extra plants + extra time, pre-GST, pre-compost).
//                   Plus compost commission.
//   C DAY_BASED   — day_rate (₹1,000) per attended day of >= expected_hours_min
//                   hours; shorter days pay partial_rate/hour capped at the
//                   day rate; checkout past shift_end pays overtime in 30-min
//                   blocks; every milestone_days (4) full days in a month adds
//                   the difference up to milestone_payout (₹5,000 per block).
//
// Referrals: referrer earns referral_month1 (₹1,000) once the referred gardener
// has been active 1 month, and referral_month6 (₹1,500) at 6 months, provided
// the referred joined within referral_window_months (9) and hasn't exited.
//
// Rating check at statement time (policy 8.1, see ratingAppeals.service): the
// first month below warn_threshold is a written warning; a deduction
// (deduct_mid_pct / deduct_low_pct, capped) needs a valid warning AND a second
// consecutive month below. Gardeners can appeal ratings and deductions (8.3).
// Every accrual is idempotent (unique gardener+type+source index) so hooks,
// sweeps and re-runs never double-pay.
const { Op } = require('sequelize');
const {
  GardenerEarning, GardenerStatement, GardenerReferral, GardenerProfile,
  Booking, Attendance, User, sequelize
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST } = require('../utils/time');
const ratings = require('./ratingAppeals.service');
const modelSwitch = require('./modelSwitch.service');

const periodOf = (m) => m.format('YYYY-MM');
const currentPeriod = () => periodOf(nowIST());

// Insert an earning once; silently skip if this (gardener, type, source)
// already accrued. Returns the row or null when skipped.
async function accrue(entry) {
  try {
    return await GardenerEarning.create(entry);
  } catch (e) {
    if (e.name === 'SequelizeUniqueConstraintError') return null;
    throw e;
  }
}

const toPaise = (rupees) => Math.round((parseFloat(rupees) || 0) * 100);

// ─── Booking completion: job share (B) + compost commission (A & B) ──────────
async function accrueForCompletedBooking(bookingId) {
  const booking = await Booking.findByPk(bookingId);
  if (!booking || booking.status !== 'completed' || !booking.gardener_id) return;
  const profile = await GardenerProfile.findOne({ where: { user_id: booking.gardener_id } });
  if (!profile || profile.engagement_status !== 'ACTIVE') return;

  const cfg = await getPolicy();
  const period = currentPeriod();
  const model = profile.engagement_model;

  // Service value: gardening charge + extra plants + extra time (pre-GST,
  // compost excluded — it has its own commission line).
  const servicePaise = toPaise(booking.base_amount) + toPaise(booking.extra_amount) + toPaise(booking.extra_time_amount);

  if (model === 'COMMISSION' && servicePaise > 0) {
    const pct = cfg.commission.job_share_pct || 0;
    await accrue({
      gardener_id: booking.gardener_id, period, entry_type: 'job_share',
      amount_paise: Math.round(servicePaise * pct / 100),
      source_type: 'booking', source_id: booking.id,
      notes: `${pct}% of ₹${(servicePaise / 100).toFixed(0)} (${booking.booking_number})`,
      policy_version: cfg.version
    });
  }

  const compostPaise = toPaise(booking.vermicompost_amount);
  if (compostPaise > 0 && (model === 'COMMISSION' || model === 'SALARIED')) {
    const pct = (model === 'COMMISSION' ? cfg.commission.compost_rate_pct : cfg.salaried.compost_rate_pct) || 0;
    if (pct > 0) {
      await accrue({
        gardener_id: booking.gardener_id, period, entry_type: 'compost_commission',
        amount_paise: Math.round(compostPaise * pct / 100),
        source_type: 'booking', source_id: booking.id,
        notes: `${pct}% of ₹${(compostPaise / 100).toFixed(0)} compost (${booking.booking_number})`,
        policy_version: cfg.version
      });
    }
  }
}

// ─── Attendance: day pay / partial day / overtime / milestone (model C) ──────
// Minutes of the checkout past the shift end (IST wall clock), for overtime.
function minutesPastShiftEnd(checkoutAt, shiftEnd) {
  const [h, m] = String(shiftEnd || '18:00').split(':').map(Number);
  const checkout = require('moment')(checkoutAt).utcOffset(330);
  const end = checkout.clone().startOf('day').hour(h).minute(m || 0).second(0);
  return Math.max(0, checkout.diff(end, 'minutes'));
}

async function accrueAttendanceDay(attendanceId) {
  const row = await Attendance.findByPk(attendanceId);
  if (!row || !row.checkin_at || !row.checkout_at) return;
  const profile = await GardenerProfile.findOne({ where: { user_id: row.gardener_id } });
  if (!profile || profile.engagement_status !== 'ACTIVE' || profile.engagement_model !== 'DAY_BASED') return;

  const cfg = await getPolicy();
  const d = cfg.day;
  const period = String(row.date).slice(0, 7);
  const hours = parseFloat(row.hours) || 0;

  if (hours >= (d.expected_hours_min || 4)) {
    await accrue({
      gardener_id: row.gardener_id, period, entry_type: 'day_pay',
      amount_paise: d.day_rate_paise,
      source_type: 'attendance', source_id: row.id,
      notes: `Full day ${row.date} (${hours.toFixed(1)}h)`, policy_version: cfg.version
    });
  } else if (hours > 0) {
    const partial = Math.min(d.partial_cap_paise, Math.round(hours * d.partial_rate_paise_per_hour));
    if (partial > 0) {
      await accrue({
        gardener_id: row.gardener_id, period, entry_type: 'partial_day',
        amount_paise: partial,
        source_type: 'attendance', source_id: row.id,
        notes: `Partial day ${row.date} (${hours.toFixed(1)}h)`, policy_version: cfg.version
      });
    }
  }

  // Overtime past shift end, in whole blocks.
  const pastMin = minutesPastShiftEnd(row.checkout_at, d.shift_end);
  const blockMin = d.overtime_block_minutes || 30;
  const blocks = Math.floor(pastMin / blockMin);
  if (blocks > 0) {
    const amount = Math.round(blocks * (d.overtime_rate_paise_per_hour * blockMin / 60));
    await accrue({
      gardener_id: row.gardener_id, period, entry_type: 'overtime',
      amount_paise: amount,
      source_type: 'attendance', source_id: row.id,
      notes: `${blocks}×${blockMin}min overtime on ${row.date}`, policy_version: cfg.version
    });
  }

  // Milestone: every milestone_days full days this month top up to the
  // milestone payout (bonus = payout − days×day_rate, if positive).
  const fullDays = await GardenerEarning.count({
    where: { gardener_id: row.gardener_id, period, entry_type: 'day_pay' }
  });
  const mDays = d.milestone_days || 4;
  const bonusPer = Math.max(0, (d.milestone_payout_paise || 0) - mDays * d.day_rate_paise);
  if (bonusPer > 0) {
    const blocksDone = Math.floor(fullDays / mDays);
    for (let b = 1; b <= blocksDone; b++) {
      // source_id encodes period+block so each block pays exactly once
      const sid = parseInt(period.replace('-', '')) * 100 + b;
      await accrue({
        gardener_id: row.gardener_id, period, entry_type: 'milestone_bonus',
        amount_paise: bonusPer,
        source_type: 'milestone', source_id: sid,
        notes: `${b * mDays}-day milestone (block ${b})`, policy_version: cfg.version
      });
    }
  }
}

// Nightly sweep: (re)accrue today's checked-out attendance for day-based
// gardeners — catches checkouts the live hook missed. Idempotent.
async function sweepAttendance(dateStr) {
  const date = dateStr || nowIST().format('YYYY-MM-DD');
  const rows = await Attendance.findAll({ where: { date, checkout_at: { [Op.ne]: null } }, attributes: ['id'] });
  for (const r of rows) {
    try { await accrueAttendanceDay(r.id); }
    catch (e) { console.error(`[earnings] attendance sweep ${r.id} failed:`, e.message); }
  }
  return rows.length;
}

// ─── Referral milestones (daily) ──────────────────────────────────────────────
async function runReferralMilestones() {
  const cfg = await getPolicy();
  const fees = cfg.fees;
  const refs = await GardenerReferral.findAll({ where: { status: 'active' } });
  const now = nowIST();
  let awarded = 0;

  for (const ref of refs) {
    try {
      const referred = await GardenerProfile.findOne({ where: { user_id: ref.referred_id } });
      const referredUser = await User.findByPk(ref.referred_id, { attributes: ['is_active'] });
      // Referred gardener exited/deactivated → referral closes without pay-out.
      if (!referred || referred.engagement_status === 'EXITED' || !referredUser?.is_active) {
        await ref.update({ status: 'cancelled', notes: 'Referred gardener exited/inactive' });
        continue;
      }
      if (referred.engagement_status !== 'ACTIVE') continue; // not working yet

      const joined = require('moment')(String(ref.referred_joined_at)).utcOffset(330, true);
      const monthsIn = now.diff(joined, 'months');
      const windowMonths = fees.referral_window_months || 9;

      if (!ref.m1_paid_at && monthsIn >= 1 && monthsIn <= windowMonths) {
        const row = await accrue({
          gardener_id: ref.referrer_id, period: currentPeriod(), entry_type: 'referral_m1',
          amount_paise: fees.referral_month1_paise,
          source_type: 'referral', source_id: ref.id,
          notes: `Referral month-1 bonus (gardener #${ref.referred_id})`, policy_version: cfg.version
        });
        await ref.update({ m1_paid_at: new Date() });
        if (row) awarded++;
      }
      if (!ref.m6_paid_at && monthsIn >= 6 && monthsIn <= windowMonths) {
        const row = await accrue({
          gardener_id: ref.referrer_id, period: currentPeriod(), entry_type: 'referral_m6',
          amount_paise: fees.referral_month6_paise,
          source_type: 'referral', source_id: ref.id,
          notes: `Referral month-6 bonus (gardener #${ref.referred_id})`, policy_version: cfg.version
        });
        await ref.update({ m6_paid_at: new Date(), status: 'completed' });
        if (row) awarded++;
      }
      // Window closed without reaching month 6 → nothing further is payable.
      if (ref.status === 'active' && monthsIn > windowMonths) {
        await ref.update({ status: 'completed', notes: `${windowMonths}-month window closed` });
      }
    } catch (e) { console.error(`[earnings] referral ${ref.id} failed:`, e.message); }
  }
  return awarded;
}

// Rating window, warnings and the month-end check live in ratingAppeals.service.

// ─── Monthly statement generation ─────────────────────────────────────────────
// period 'YYYY-MM' (defaults to the previous IST month). Idempotent per
// gardener: existing statements for the period are skipped.
async function generateStatements(period) {
  const cfg = await getPolicy();
  const p = period || periodOf(nowIST().clone().subtract(1, 'month'));

  // Everyone with an active engagement, plus anyone with loose earnings in p.
  const activeProfiles = await GardenerProfile.findAll({ where: { engagement_status: 'ACTIVE' } });
  const looseEarners = await GardenerEarning.findAll({
    where: { period: p, statement_id: null },
    attributes: [[sequelize.fn('DISTINCT', sequelize.col('gardener_id')), 'gardener_id']], raw: true
  });
  const ids = [...new Set([...activeProfiles.map(x => x.user_id), ...looseEarners.map(x => x.gardener_id)])];
  const profileById = Object.fromEntries(activeProfiles.map(x => [x.user_id, x]));

  const results = { period: p, created: 0, skipped: 0, errors: 0 };
  for (const gid of ids) {
    try {
      const existing = await GardenerStatement.findOne({ where: { gardener_id: gid, period: p } });
      if (existing) { results.skipped++; continue; }
      const profile = profileById[gid] || await GardenerProfile.findOne({ where: { user_id: gid } });
      const model = profile?.engagement_status === 'ACTIVE' ? profile.engagement_model : null;

      // Salary accrual for model A — pro-rated by attendance days, counting
      // only the days the gardener was actually salaried this month (policy
      // §10: a switch in or out of A splits the month; the statement is issued
      // after the month ends, so the CURRENT model alone can't decide this).
      const aRanges = profile?.engagement_model || model
        ? await modelSwitch.salariedRanges(gid, p, profile?.engagement_model || model) : [];
      if (aRanges.length && (model === 'SALARIED' || profile?.engagement_status === 'ACTIVE')) {
        // NOTE: a LIKE pattern here would be run through the DATEONLY
        // stringifier and silently match nothing — use a real date range.
        let days = 0;
        for (const rg of aRanges) {
          days += await Attendance.count({
            where: { gardener_id: gid, date: { [Op.between]: [rg.from, rg.to] }, checkout_at: { [Op.ne]: null } }
          });
        }
        const paidDays = cfg.monthly.paid_days_a || 22;
        const salary = profile.monthly_salary_paise || cfg.salaried.salary_min_paise;
        const amount = Math.round(salary * Math.min(1, days / paidDays));
        const partial = aRanges.length !== 1 || aRanges[0].from !== `${p}-01` || aRanges[0].to !== require('moment')(`${p}-01`).endOf('month').format('YYYY-MM-DD');
        if (amount > 0) {
          await accrue({
            gardener_id: gid, period: p, entry_type: 'salary', amount_paise: amount,
            source_type: 'period', source_id: parseInt(p.replace('-', '')),
            notes: `Salary ${p} (${days}/${paidDays} days${partial ? `, salaried ${aRanges.map((r) => `${r.from.slice(8)}–${r.to.slice(8)}`).join(', ')}` : ''})`,
            meta: partial ? { salaried_ranges: aRanges } : null, policy_version: cfg.version
          });
        }
      }

      const entries = await GardenerEarning.findAll({ where: { gardener_id: gid, period: p, statement_id: null } });
      if (!entries.length && !model) { results.skipped++; continue; }

      const gross = entries.filter(e => e.amount_paise > 0).reduce((s, e) => s + e.amount_paise, 0);
      let deduction = entries.filter(e => e.amount_paise < 0).reduce((s, e) => s - e.amount_paise, 0);

      // Rating check (policy 8.1): first month below the threshold is a written
      // warning only; a deduction needs a valid warning AND a second
      // consecutive month below. Excluded (appealed) ratings don't count.
      const assessment = await ratings.assessMonth(gid, p, gross, cfg);
      const { avg, count } = assessment;
      const ratingDeduction = assessment.action === 'deduction' ? assessment.amount_paise : 0;

      const statement = await GardenerStatement.create({
        gardener_id: gid, period: p, engagement_model: model,
        gross_paise: gross, deduction_paise: deduction + ratingDeduction,
        net_paise: gross - deduction - ratingDeduction,
        rating_avg: avg, rating_count: count, rating_action: assessment.action,
        breakdown: Object.fromEntries(
          Object.entries(entries.reduce((acc, e) => {
            acc[e.entry_type] = acc[e.entry_type] || { total_paise: 0, count: 0 };
            acc[e.entry_type].total_paise += e.amount_paise; acc[e.entry_type].count++;
            return acc;
          }, ratingDeduction > 0 ? { rating_deduction: { total_paise: -ratingDeduction, count: 1 } } : {}))
        ),
        status: 'issued', issued_at: new Date(), policy_version: cfg.version
      });

      await GardenerEarning.update({ statement_id: statement.id }, {
        where: { id: { [Op.in]: entries.map(e => e.id) } }
      });
      if (ratingDeduction > 0) {
        await accrue({
          gardener_id: gid, period: p, entry_type: 'rating_deduction',
          amount_paise: -ratingDeduction,
          source_type: 'statement', source_id: statement.id, statement_id: statement.id,
          notes: `Rating ${avg} over ${count} reviews (${assessment.pct}%, 2nd month below ${cfg.rating.warn_threshold})`,
          meta: { band: assessment.band, pct: assessment.pct }, policy_version: cfg.version
        });
      }
      try { await ratings.applyAssessment(gid, p, statement, assessment, cfg); }
      catch (e) { console.error(`[earnings] rating assessment follow-up for ${gid} failed:`, e.message); }

      results.created++;
      require('./notification.service').notifyUser(gid, {
        title: '💰 Monthly Statement Ready',
        body: `Your ${p} earnings statement is ready: ₹${((gross - deduction - ratingDeduction) / 100).toFixed(0)} net. Payment by day ${cfg.payout.payment_day}.`,
        type: 'info', data: { statement_id: statement.id }
      }).catch(() => {});
    } catch (e) {
      results.errors++;
      console.error(`[earnings] statement for gardener ${gid} failed:`, e.message);
    }
  }
  return results;
}

async function markStatementPaid(statementId, adminId, reference) {
  const st = await GardenerStatement.findByPk(statementId);
  if (!st) return { ok: false, code: 404, message: 'Statement not found' };
  if (st.status === 'paid') return { ok: false, code: 400, message: 'Already marked paid' };
  await st.update({ status: 'paid', paid_at: new Date(), paid_by: adminId, payment_reference: reference || null });
  require('./notification.service').notifyUser(st.gardener_id, {
    title: '✅ Payout Sent',
    body: `Your ${st.period} payout of ₹${(st.net_paise / 100).toFixed(0)} has been paid${reference ? ` (ref ${reference})` : ''}.`,
    type: 'success', data: { statement_id: st.id }
  }).catch(() => {});
  return { ok: true, statement: st };
}

async function addAdjustment(gardenerId, amountPaise, note, adminId, period) {
  const amt = Math.round(Number(amountPaise));
  if (!Number.isInteger(amt) || amt === 0) { const e = new Error('amount_paise must be a non-zero integer'); e.status = 400; throw e; }
  const cfg = await getPolicy();
  return GardenerEarning.create({
    gardener_id: gardenerId, period: period || currentPeriod(), entry_type: 'adjustment',
    amount_paise: amt, notes: note || null, created_by: adminId, policy_version: cfg.version
  });
}

module.exports = {
  accrueForCompletedBooking, accrueAttendanceDay, sweepAttendance,
  runReferralMilestones, generateStatements, markStatementPaid, addAdjustment,
  currentPeriod
};
