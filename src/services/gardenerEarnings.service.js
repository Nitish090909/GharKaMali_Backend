// ─── GARDENER EARNINGS & MONTHLY PAYOUTS (Policy v1.1) ───────────────────────
// Accrues earnings as work happens, then rolls them into monthly statements on
// the policy's payout cadence (claims close 2nd, statement 4th, payment 7th).
//
// Pay models (policy config, editable live in the admin panel):
//   A SALARIED   — 4.1.5: salary × payable days ÷ days in the month, only for
//                  the days the gardener was on A (model switches split the
//                  month). Payable day = present, weekly off or company holiday
//                  (approved leave only if salaried.approved_leave_paid = 1).
//   B COMMISSION — 4.2.1: job_share_pct (35%) of the booking cost: service
//                  charge after discounts, pre-GST, excluding compost/products.
//                  4.2.2: 5% on partner products (recorded by ops, see
//                  gardenerClaims.service). 4.4 refunds / no-shows re-base it.
//   C DAY_BASED  — 4.3.4 successful day (selected day, checked in by shift
//                  start + grace, completed every assigned job or stayed till
//                  shift end, no upheld misconduct) pays day_rate; any other
//                  day worked pays partial_rate per COMPLETED hour, capped
//                  (4.4 / 12f). 4.3.5: d >= 4 successful days pays
//                  5000 + (d−4)×1000 — one milestone top-up per month.
//                  4.3.6: overtime only via an ops-approved OvertimeClaim
//                  raised from the LAST JOB's end time (never from checkout).
//   Compost      — 10% commission for A, B and C (4.1.3 / 4.2.2 / 4.3.8).
//
// Referrals live in gardenerReferrals.service; claims, pay events (refunds,
// returns, partner sales) and misconduct in gardenerClaims.service; rating
// assessment in ratingAppeals.service.
//
// Every accrual is idempotent (unique gardener+type+source index) so hooks,
// sweeps and re-runs never double-pay. Day-based day lines are re-evaluated
// (replaced) while they are not yet on a statement.
const moment = require('moment');
const { Op } = require('sequelize');
const {
  GardenerEarning, GardenerStatement, GardenerProfile, Booking, Attendance, LeaveRequest,
  GardenerDayOutcome, OvertimeClaim, GardenerMisconduct, sequelize
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST, todayIST } = require('../utils/time');
const ratings = require('./ratingAppeals.service');
const modelSwitch = require('./modelSwitch.service');

const IST = 330;
const periodOf = (m) => m.format('YYYY-MM');
const currentPeriod = () => periodOf(nowIST());
const nextPeriod = (p) => moment(`${p}-01`).add(1, 'month').format('YYYY-MM');
const monthEnd = (p) => moment(`${p}-01`).endOf('month').format('YYYY-MM-DD');
const toPaise = (rupees) => Math.round((parseFloat(rupees) || 0) * 100);
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// DATE columns come back as Date objects (sqlite / Sequelize typecast) or as
// zone-less IST wall-clock strings (prod MySQL, dateStrings=true). Normalise
// both to an IST moment.
function istMoment(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return moment(v).utcOffset(IST);
  const s = String(v);
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) return moment(s).utcOffset(IST);
  return moment(s.replace(' ', 'T')).utcOffset(IST, true);
}
// IST wall-clock moment for `date` (YYYY-MM-DD) at `hhmm` (HH:MM).
function istAt(date, hhmm = '00:00') {
  const [h, m] = String(hhmm).split(':').map(Number);
  return moment(`${date}T00:00:00`).utcOffset(IST, true).add(h || 0, 'hours').add(m || 0, 'minutes');
}
const weekdayOf = (date) => WEEKDAYS[moment(date, 'YYYY-MM-DD').day()];

const notifyGardener = (userId, payload) =>
  require('./notification.service').notifyUserEverywhere(userId, payload)
    .catch((e) => console.error('[earnings] notify failed:', e.message));
const notifyOps = (payload) => require('./notification.service').notifyAdmins(payload).catch(() => {});

// Insert an earning once; silently skip if this (gardener, type, source)
// already accrued. Returns the row or null when skipped.
async function accrue(entry, options = {}) {
  try {
    return await GardenerEarning.create(entry, options);
  } catch (e) {
    if (e.name === 'SequelizeUniqueConstraintError') return null;
    throw e;
  }
}

// The period a new line should land in: the month it belongs to, unless that
// month's statement has already been issued — then the next open statement
// (the current month), so nothing is ever lost or added to a closed statement.
async function openPeriod(gardenerId, period) {
  const p = period || currentPeriod();
  const st = await GardenerStatement.findOne({ where: { gardener_id: gardenerId, period: p }, attributes: ['id'] });
  return st ? currentPeriod() : p;
}

// Engagement model in force on `date` (model switches split months, §10).
async function modelOn(gardenerId, date, currentModel) {
  try {
    const segs = await modelSwitch.modelTimeline(gardenerId, currentModel);
    const seg = segs.find((s) => s.from <= date && s.to >= date);
    return seg ? seg.model : currentModel;
  } catch { return currentModel; }
}

const compostRateFor = (cfg, model) => ({
  SALARIED: cfg.salaried.compost_rate_pct, COMMISSION: cfg.commission.compost_rate_pct, DAY_BASED: cfg.day.compost_rate_pct,
}[model] || 0);

// ─── Booking value split (policy §2 definitions) ─────────────────────────────
// Booking cost = service charge after discounts, pre-GST, excluding compost,
// materials, products and tips. Compost sale value = compost charged after
// discounts, pre-GST. The coupon is validated against the whole pre-GST
// subtotal, so its rupee discount is shared pro rata across service, compost
// and surcharges.
function bookingValues(booking) {
  const service = toPaise(booking.base_amount) + toPaise(booking.extra_amount) + toPaise(booking.extra_time_amount);
  const compost = toPaise(booking.vermicompost_amount);
  const surcharge = toPaise(booking.surcharge_amount);
  const discount = toPaise(booking.discount_amount);
  const pre = service + compost + surcharge;
  const share = (part) => (pre > 0 && discount > 0 ? Math.round(discount * part / pre) : 0);
  return {
    service_paise: service, compost_paise: compost, discount_paise: discount,
    booking_cost_paise: Math.max(0, service - share(service)),
    compost_value_paise: Math.max(0, compost - share(compost)),
  };
}

// ─── Booking completion: job share (B) + compost commission (A, B, C) ────────
async function accrueForCompletedBooking(bookingId) {
  const booking = await Booking.findByPk(bookingId);
  if (!booking || booking.status !== 'completed' || !booking.gardener_id) return;
  const gid = booking.gardener_id;
  const profile = await GardenerProfile.findOne({ where: { user_id: gid } });
  if (!profile || profile.engagement_status !== 'ACTIVE') return;

  const cfg = await getPolicy();
  const doneAt = istMoment(booking.completed_at) || nowIST();
  const doneDate = doneAt.format('YYYY-MM-DD');
  // §10: B is paid by completion date; commissions follow the model on the sale date.
  const model = await modelOn(gid, doneDate, profile.engagement_model);
  const period = await openPeriod(gid, doneDate.slice(0, 7));
  const v = bookingValues(booking);
  const ref = booking.booking_number || `#${booking.id}`;

  if (model === 'COMMISSION' && v.booking_cost_paise > 0) {
    const pct = cfg.commission.job_share_pct || 0;
    const row = await accrue({
      gardener_id: gid, period, entry_type: 'job_share',
      amount_paise: Math.round(v.booking_cost_paise * pct / 100),
      source_type: 'booking', source_id: booking.id,
      notes: `${pct}% of ${rupees(v.booking_cost_paise)} booking cost (${ref})`.slice(0, 255),
      meta: { booking_cost_paise: v.booking_cost_paise, discount_paise: v.discount_paise, pct, model },
      policy_version: cfg.version
    });
    if (row) {
      notifyGardener(gid, {
        title: `Job pay added: ${rupees(row.amount_paise)}`,
        body: `${pct}% of ${rupees(v.booking_cost_paise)} for booking ${ref}.`,
        type: 'success', data: { type: 'earning', screen: 'earnings', entry_type: 'job_share', booking_id: booking.id },
      });
    }
  }

  const pct = compostRateFor(cfg, model);
  if (v.compost_value_paise > 0 && pct > 0) {
    await accrue({
      gardener_id: gid, period, entry_type: 'compost_commission',
      amount_paise: Math.round(v.compost_value_paise * pct / 100),
      source_type: 'booking', source_id: booking.id,
      notes: `${pct}% of ${rupees(v.compost_value_paise)} compost (${ref})`.slice(0, 255),
      meta: { compost_value_paise: v.compost_value_paise, pct, model },
      policy_version: cfg.version
    });
  }

  // Day-based: a finished job can complete the day (4.3.4) or end after 6 PM
  // (overtime claim, 12d.2).
  if (model === 'DAY_BASED') {
    await evaluateDay(gid, doneDate).catch((e) => console.error('[earnings] day evaluation failed:', e.message));
  }
}

// ─── Visit extra paid AFTER the completion accrual (visit extras, 16 Dec) ────
// A paid extra lands on booking.extra_amount / extra_time_amount, so the
// completion accrual already counts every extra paid before it runs. An extra
// whose payment finishes after completion (allowed within its 30 minutes) is
// topped up here: the job share on the booking cost not yet accrued, at the
// same % as the booking's own job_share line. Idempotent per extra.
async function accrueForPaidExtra(bookingId, extraId) {
  const booking = await Booking.findByPk(bookingId);
  if (!booking || booking.status !== 'completed' || !booking.gardener_id) return null;
  const gid = booking.gardener_id;
  const share = await GardenerEarning.findOne({ where: { gardener_id: gid, entry_type: 'job_share', source_type: 'booking', source_id: booking.id } });
  if (!share) return null; // completion accrual not run yet (it will include the extra) or not a commission job
  const parse = (m) => { if (typeof m === 'string') { try { return JSON.parse(m); } catch { return {}; } } return m || {}; };
  const shareMeta = parse(share.meta);
  const { BookingExtra } = require('../models');
  const extraIds = (await BookingExtra.findAll({ where: { booking_id: booking.id, status: 'paid' }, attributes: ['id'] })).map((e) => e.id);
  const tops = extraIds.length ? await GardenerEarning.findAll({
    where: { gardener_id: gid, entry_type: 'job_share', source_type: 'booking_extra', source_id: { [Op.in]: extraIds } },
  }) : [];
  const accrued = (Number(shareMeta.booking_cost_paise) || 0) + tops.reduce((s, r) => s + (Number(parse(r.meta).booking_cost_paise) || 0), 0);
  const diff = bookingValues(booking).booking_cost_paise - accrued;
  if (diff <= 0) return null;
  const pct = Number(shareMeta.pct) || 0;
  const amount = Math.round(diff * pct / 100);
  if (amount <= 0) return null;
  const cfg = await getPolicy();
  const doneAt = istMoment(booking.completed_at) || nowIST();
  const period = await openPeriod(gid, doneAt.format('YYYY-MM'));
  const ref = booking.booking_number || `#${booking.id}`;
  const row = await accrue({
    gardener_id: gid, period, entry_type: 'job_share', amount_paise: amount,
    source_type: 'booking_extra', source_id: extraId,
    notes: `${pct}% of ${rupees(diff)} visit extra paid after completion (${ref})`.slice(0, 255),
    meta: { booking_id: booking.id, booking_cost_paise: diff, pct, model: shareMeta.model || 'COMMISSION' },
    policy_version: cfg.version,
  });
  if (row) {
    notifyGardener(gid, {
      title: `Job pay added: ${rupees(amount)}`,
      body: `${pct}% of ${rupees(diff)} for the extras on booking ${ref}.`,
      type: 'success', data: { type: 'earning', screen: 'earnings', entry_type: 'job_share', booking_id: booking.id },
    });
  }
  return row;
}

// ─── Model C: successful day / partial day / overtime claim / milestone ──────
// Replace the day line for one attendance while it is not on a statement.
async function setDayLine(gid, att, period, type, amount, notes, cfg) {
  const rows = await GardenerEarning.findAll({
    where: { gardener_id: gid, source_type: 'attendance', source_id: att.id, entry_type: { [Op.in]: ['day_pay', 'partial_day'] } },
  });
  if (rows.some((r) => r.statement_id)) return; // closed month — ops corrects with an adjustment
  let keep = null;
  for (const r of rows) {
    if (!keep && type && r.entry_type === type && r.amount_paise === amount) keep = r;
    else await r.destroy();
  }
  if (keep) { if (keep.notes !== notes) await keep.update({ notes }); return; }
  if (type && amount > 0) {
    await accrue({
      gardener_id: gid, period, entry_type: type, amount_paise: amount,
      source_type: 'attendance', source_id: att.id, notes: notes.slice(0, 255), policy_version: cfg.version,
    });
  }
}

// 4.3.5 / 12f: d successful days → d×day_rate, but d >= milestone_days pays
// milestone_payout + (d − milestone_days)×day_rate. Day lines already pay
// d×day_rate, so ONE top-up of (payout − milestone_days×day_rate) per month.
async function syncMilestone(gid, period, cfg) {
  const d = cfg.day;
  const successful = await GardenerDayOutcome.count({
    where: { gardener_id: gid, outcome: 'successful', date: { [Op.between]: [`${period}-01`, monthEnd(period)] } },
  });
  const base = parseInt(period.replace('-', ''), 10) * 100;
  const rows = await GardenerEarning.findAll({
    where: { gardener_id: gid, entry_type: 'milestone_bonus', source_type: 'milestone', source_id: { [Op.between]: [base + 1, base + 99] } },
  });
  const mDays = d.milestone_days || 4;
  const bonus = Math.max(0, (d.milestone_payout_paise || 0) - mDays * d.day_rate_paise);
  const due = successful >= mDays && bonus > 0;
  for (const r of rows) {
    if (r.statement_id) continue;
    // Old code paid one top-up per 4-day block; only block 1 is policy.
    if (r.source_id !== base + 1 || !due) await r.destroy();
    else if (r.amount_paise !== bonus) await r.update({ amount_paise: bonus });
  }
  if (due && !rows.some((r) => r.source_id === base + 1)) {
    const row = await accrue({
      gardener_id: gid, period, entry_type: 'milestone_bonus', amount_paise: bonus,
      source_type: 'milestone', source_id: base + 1,
      notes: `${mDays} successful days in ${period}: flat ${rupees(d.milestone_payout_paise)} (+${rupees(bonus)})`,
      policy_version: cfg.version,
    });
    if (row) {
      notifyGardener(gid, {
        title: `🎉 ${mDays}-day milestone reached`,
        body: `${mDays} successful days this month: your base pay is now ${rupees(d.milestone_payout_paise)}, plus ${rupees(d.day_rate_paise)} for each further successful day.`,
        type: 'success', data: { type: 'earning', screen: 'earnings', entry_type: 'milestone_bonus', period },
      });
    }
  }
  return successful;
}

function addWorkingDays(m, n) {
  const out = m.clone();
  let left = n;
  while (left > 0) { out.add(1, 'day'); if (out.day() !== 0) left--; }
  return out;
}

// Raise / refresh the overtime claim for a day whose last job ended after
// shift end. Never pays by itself (4.3.6: overtime needs ops approval).
async function syncOvertimeClaim(gid, date, att, lastJob, lastEnd, shiftEnd, cfg) {
  const d = cfg.day;
  const minutes = Math.max(0, lastEnd.diff(shiftEnd, 'minutes'));
  const block = d.overtime_block_minutes || 30;
  const blocks = Math.floor(minutes / block);
  if (blocks < 1) return null;
  const paise = Math.round(blocks * d.overtime_rate_paise_per_hour * block / 60);
  const existing = await OvertimeClaim.findOne({ where: { gardener_id: gid, date } });
  if (existing) {
    if (existing.status === 'pending' && (existing.claimed_minutes !== minutes || existing.last_booking_id !== lastJob.id)) {
      await existing.update({ claimed_minutes: minutes, claimed_paise: paise, last_booking_id: lastJob.id, last_job_end_at: lastEnd.toDate(), attendance_id: att?.id || null });
    }
    return existing;
  }
  let claim;
  try {
    claim = await OvertimeClaim.create({
      gardener_id: gid, date, attendance_id: att?.id || null, last_booking_id: lastJob.id,
      last_job_end_at: lastEnd.toDate(), claimed_minutes: minutes, claimed_paise: paise,
      due_at: addWorkingDays(nowIST(), d.overtime_review_working_days || 2).toDate(),
    });
  } catch (e) {
    if (e.name === 'SequelizeUniqueConstraintError') return OvertimeClaim.findOne({ where: { gardener_id: gid, date } });
    throw e;
  }
  notifyOps({
    title: '⏱️ Overtime awaiting approval',
    body: `Gardener #${gid}: last job on ${date} ended ${lastEnd.format('h:mm A')} (${blocks}×${block} min = ${rupees(paise)}). Approve or reject within ${d.overtime_review_working_days || 2} working days.`,
    type: 'warning', data: { overtime_claim_id: claim.id, gardener_id: gid },
  });
  notifyGardener(gid, {
    title: 'Overtime sent for approval',
    body: `Your last job on ${moment(date).format('D MMM')} ended at ${lastEnd.format('h:mm A')}. ${rupees(paise)} overtime is waiting for ops approval.`,
    type: 'info', data: { type: 'overtime_claim', screen: 'earnings', overtime_claim_id: claim.id, status: 'pending' },
  });
  return claim;
}

// Evaluate one day-based gardener's day. Safe to call any number of times.
async function evaluateDay(gid, date) {
  const cfg = await getPolicy();
  const d = cfg.day;
  const profile = await GardenerProfile.findOne({ where: { user_id: gid } });
  if (!profile || profile.engagement_status !== 'ACTIVE') return null;
  if ((await modelOn(gid, date, profile.engagement_model)) !== 'DAY_BASED') return null;

  const att = await Attendance.findOne({ where: { gardener_id: gid, date } });
  let row = await GardenerDayOutcome.findOne({ where: { gardener_id: gid, date } });
  if (!att?.checkin_at && !row) return null;
  // Day already paid on an issued statement → frozen (corrections go through
  // an adjustment, so the outcome never disagrees with what was paid).
  if (row && att && await GardenerEarning.count({
    where: { source_type: 'attendance', source_id: att.id, statement_id: { [Op.ne]: null } },
  })) return row;

  const shiftStart = istAt(date, d.shift_start);
  const shiftEnd = istAt(date, d.shift_end);
  const now = nowIST();
  const dayOver = date < todayIST() || now.isSameOrAfter(shiftEnd.clone().add(3, 'hours'));

  const jobs = await Booking.findAll({
    where: { gardener_id: gid, scheduled_date: date, status: { [Op.ne]: 'cancelled' } },
    attributes: ['id', 'status', 'completed_at'],
  });
  // A customer no-show (visit marked failed) still counts for the day (4.4).
  const done = jobs.filter((j) => j.status === 'completed' || j.status === 'failed');
  const allDone = jobs.length > 0 && done.length === jobs.length;
  let lastJob = null, lastEnd = null;
  for (const j of jobs) {
    const t = j.status === 'completed' ? istMoment(j.completed_at) : null;
    if (t && (!lastEnd || t.isAfter(lastEnd))) { lastEnd = t; lastJob = j; }
  }

  const checkin = att?.checkin_at ? istMoment(att.checkin_at) : null;
  const checkout = att?.checkout_at ? istMoment(att.checkout_at) : null;
  const selected = (Array.isArray(profile.available_days) ? profile.available_days : [])
    .map((x) => String(x).toLowerCase()).includes(weekdayOf(date));
  const onTime = !!checkin && checkin.isSameOrBefore(shiftStart.clone().add(d.checkin_grace_minutes ?? 15, 'minutes'));
  const stayedFull = !!checkout && checkout.isSameOrAfter(shiftEnd);
  const misconduct = (await GardenerMisconduct.count({ where: { gardener_id: gid, incident_date: date, status: 'upheld' } })) > 0;

  // Worked time inside the shift, for partial pay (completed hours only).
  const endAt = checkout || ((allDone || dayOver) ? lastEnd : null);
  let workedMin = null;
  if (checkin && endAt) {
    const s = moment.max(checkin, shiftStart), e = moment.min(endAt, shiftEnd);
    workedMin = Math.max(0, e.diff(s, 'minutes'));
  }
  const partialFor = (hours) => Math.min(d.partial_cap_paise, Math.floor(hours) * d.partial_rate_paise_per_hour);

  let outcome, reason = null, amount = 0;
  if (!checkin) {
    outcome = 'absent';
  } else if (row?.ops_override === 'successful') {
    outcome = 'successful'; reason = 'ops_approved';
  } else if (row?.ops_override === 'partial') {
    outcome = 'partial'; reason = 'ops_partial';
    const h = row.override_hours != null ? parseFloat(row.override_hours) : (workedMin != null ? workedMin / 60 : 0);
    amount = partialFor(h);
  } else {
    if (misconduct) reason = 'misconduct';
    else if (!selected) reason = 'not_selected';
    else if (!onTime) reason = 'late';
    if (!reason && (stayedFull || allDone)) {
      outcome = 'successful';
    } else {
      if (!reason) reason = checkout ? 'left_early' : 'missing_checkout';
      if (workedMin != null && (checkout || dayOver || allDone)) { outcome = 'partial'; amount = partialFor(workedMin / 60); }
      else if (dayOver) { outcome = 'needs_review'; reason = reason === 'left_early' ? reason : 'missing_checkout'; }
      else outcome = 'open';
    }
  }
  if (outcome === 'successful') amount = d.day_rate_paise;

  const values = {
    attendance_id: att?.id || null, selected, on_time: onTime, stayed_full: stayedFull,
    jobs_assigned: jobs.length, jobs_done: done.length, last_job_end_at: lastEnd ? lastEnd.toDate() : null,
    worked_minutes: workedMin, misconduct, outcome, reason, amount_paise: amount,
  };
  if (row) await row.update(values);
  else {
    try { row = await GardenerDayOutcome.create({ gardener_id: gid, date, ...values }); }
    catch (e) {
      if (e.name !== 'SequelizeUniqueConstraintError') throw e;
      row = await GardenerDayOutcome.findOne({ where: { gardener_id: gid, date } });
      await row.update(values);
    }
  }

  const period = date.slice(0, 7);
  if (att) {
    const linePeriod = await openPeriod(gid, period);
    const label = { late: 'late check-in', left_early: 'left before shift end', not_selected: 'not a selected day', misconduct: 'upheld misconduct', missing_checkout: 'no check-out', ops_partial: 'set by ops' }[reason] || reason;
    if (outcome === 'successful') {
      await setDayLine(gid, att, linePeriod, 'day_pay', amount, `Successful day ${date}${reason === 'ops_approved' ? ' (ops approved)' : ''}`, cfg);
    } else if (outcome === 'partial') {
      const h = Math.floor(amount / (d.partial_rate_paise_per_hour || 1));
      await setDayLine(gid, att, linePeriod, 'partial_day', amount, `Partial day ${date}: ${h} completed h × ${rupees(d.partial_rate_paise_per_hour)} (${label})`, cfg);
    } else {
      await setDayLine(gid, att, linePeriod, null, 0, '', cfg);
    }
  }
  await syncMilestone(gid, period, cfg);

  if (lastEnd && lastEnd.isAfter(shiftEnd)) await syncOvertimeClaim(gid, date, att, lastJob, lastEnd, shiftEnd, cfg);

  if (outcome === 'needs_review' && !row.review_alerted_at) {
    await row.update({ review_alerted_at: new Date() });
    notifyOps({
      title: 'Day-based attendance needs review',
      body: `Gardener #${gid} on ${date}: no check-out and the day could not be decided. Set it as successful or partial (with hours) from Payouts → Day outcomes.`,
      type: 'warning', data: { day_outcome_id: row.id, gardener_id: gid },
    });
  }
  return row;
}

// Checkout hook (field.controller) — evaluates the attendance's day.
async function accrueAttendanceDay(attendanceId) {
  const row = await Attendance.findByPk(attendanceId);
  if (!row || !row.checkin_at) return null;
  return evaluateDay(row.gardener_id, String(row.date).slice(0, 10));
}

// Nightly sweep: (re)evaluate today's and yesterday's day-based attendance —
// catches checkouts the live hook missed and days without a check-out.
async function sweepAttendance(dateStr) {
  const dates = dateStr ? [dateStr] : [nowIST().clone().subtract(1, 'day').format('YYYY-MM-DD'), todayIST()];
  let n = 0;
  for (const date of dates) {
    const rows = await Attendance.findAll({ where: { date, checkin_at: { [Op.ne]: null } }, attributes: ['gardener_id'] });
    for (const r of rows) {
      try { if (await evaluateDay(r.gardener_id, date)) n++; }
      catch (e) { console.error(`[earnings] day sweep ${r.gardener_id} ${date} failed:`, e.message); }
    }
  }
  return n;
}

// Ops decision on a day (12g.2): approve a late arrival / early leave as a
// successful day, or set it partial with the hours worked. Reason required.
async function overrideDay(outcomeId, admin, { outcome, worked_hours, reason } = {}) {
  const httpError = (s, m) => Object.assign(new Error(m), { status: s });
  if (!['successful', 'partial', 'clear'].includes(outcome)) throw httpError(400, "outcome must be 'successful', 'partial' or 'clear'");
  const note = String(reason || '').trim();
  if (note.length < 3) throw httpError(400, 'A reason is required');
  const row = await GardenerDayOutcome.findByPk(outcomeId);
  if (!row) throw httpError(404, 'Day not found');
  if (outcome === 'successful' && !row.selected) throw httpError(400, 'Only a day the gardener selected can be a successful day (rule 4.3.4)');
  let hours = null;
  if (outcome === 'partial' && worked_hours !== undefined && worked_hours !== null && worked_hours !== '') {
    hours = Number(worked_hours);
    if (!Number.isFinite(hours) || hours < 0 || hours > 24) throw httpError(400, 'worked_hours must be between 0 and 24');
  }
  const locked = row.attendance_id && await GardenerEarning.count({
    where: { source_type: 'attendance', source_id: row.attendance_id, statement_id: { [Op.ne]: null } },
  });
  if (locked) throw httpError(409, 'This day is already on an issued statement; use an adjustment instead');
  await row.update({
    ops_override: outcome === 'clear' ? null : outcome, override_hours: hours,
    override_reason: note.slice(0, 255), overridden_by: admin.id, overridden_at: new Date(),
  });
  const fresh = await evaluateDay(row.gardener_id, String(row.date).slice(0, 10));
  if (fresh) {
    notifyGardener(row.gardener_id, {
      title: 'Attendance day updated',
      body: `${moment(String(row.date).slice(0, 10)).format('D MMM')}: ${fresh.outcome === 'successful' ? 'counted as a successful day' : fresh.outcome === 'partial' ? `paid as a partial day (${rupees(fresh.amount_paise)})` : fresh.outcome}. Reason: ${note}`,
      type: 'info', data: { type: 'day_outcome', screen: 'earnings', day_outcome_id: row.id },
    });
  }
  return fresh || row;
}

// ─── Model A: payable days (4.1.5) ───────────────────────────────────────────
async function payableDays(gid, from, to, cfg) {
  const out = { payable: 0, present: 0, weekly_off: 0, holiday: 0, leave: 0 };
  if (!from || !to || from > to) return out;
  const att = await Attendance.findAll({
    where: { gardener_id: gid, date: { [Op.between]: [from, to] }, checkin_at: { [Op.ne]: null } }, attributes: ['date'],
  });
  const present = new Set(att.map((a) => String(a.date).slice(0, 10)));
  const offs = new Set(String(cfg.salaried.weekly_offs || '').toLowerCase().split(',').map((s) => s.trim()).filter((s) => WEEKDAYS.includes(s)));
  let holidays = new Set();
  if (cfg.salaried.holidays_paid) {
    try { holidays = new Set((await require('./blockedDates.service').getBlockedDates()).map((x) => x.date)); } catch { /* none */ }
  }
  const leave = new Set();
  if (cfg.salaried.approved_leave_paid) {
    const rows = await LeaveRequest.findAll({
      where: { gardener_id: gid, status: 'approved', from_date: { [Op.lte]: to }, to_date: { [Op.gte]: from } },
    });
    for (const l of rows) {
      for (let m = moment(String(l.from_date).slice(0, 10)); m.format('YYYY-MM-DD') <= String(l.to_date).slice(0, 10); m.add(1, 'day')) leave.add(m.format('YYYY-MM-DD'));
    }
  }
  for (let m = moment(from); m.format('YYYY-MM-DD') <= to; m.add(1, 'day')) {
    const ds = m.format('YYYY-MM-DD');
    if (present.has(ds)) out.present++;
    else if (offs.has(WEEKDAYS[m.day()])) out.weekly_off++;
    else if (holidays.has(ds)) out.holiday++;
    else if (leave.has(ds)) out.leave++;
    else continue;
    out.payable++;
  }
  return out;
}

// First / last day the gardener actually worked — clips salaried ranges so a
// mid-month joiner (or leaver) isn't paid weekly offs outside their tenure.
async function workSpan(gid) {
  const first = await Attendance.min('date', { where: { gardener_id: gid, checkin_at: { [Op.ne]: null } } });
  const last = await Attendance.max('date', { where: { gardener_id: gid, checkin_at: { [Op.ne]: null } } });
  return { first: first ? String(first).slice(0, 10) : null, last: last ? String(last).slice(0, 10) : null };
}

async function accrueSalary(gid, p, profile, cfg) {
  const current = profile?.engagement_model || null;
  if (!current) return null;
  const ranges = await modelSwitch.salariedRanges(gid, p, current);
  if (!ranges.length) return null;
  const span = await workSpan(gid);
  if (!span.first) return null;
  const active = profile.engagement_status === 'ACTIVE';
  const tally = { payable: 0, present: 0, weekly_off: 0, holiday: 0, leave: 0 };
  const used = [];
  for (const rg of ranges) {
    const from = rg.from > span.first ? rg.from : span.first;
    const to = !active && span.last && span.last < rg.to ? span.last : rg.to;
    if (from > to) continue;
    const t = await payableDays(gid, from, to, cfg);
    for (const k of Object.keys(tally)) tally[k] += t[k];
    used.push({ from, to });
  }
  const dim = moment(`${p}-01`).daysInMonth();
  const salary = profile.monthly_salary_paise || cfg.salaried.salary_min_paise;
  const amount = Math.round(salary * Math.min(tally.payable, dim) / dim);
  if (amount <= 0) return null;
  const full = used.length === 1 && used[0].from === `${p}-01` && used[0].to === monthEnd(p);
  const parts = [`${tally.present} present`, tally.weekly_off && `${tally.weekly_off} weekly off`, tally.holiday && `${tally.holiday} holiday`, tally.leave && `${tally.leave} paid leave`].filter(Boolean).join(' + ');
  return accrue({
    gardener_id: gid, period: p, entry_type: 'salary', amount_paise: amount,
    source_type: 'period', source_id: parseInt(p.replace('-', ''), 10),
    notes: `Salary ${p}: ${rupees(salary)} × ${tally.payable}/${dim} payable days (${parts})${full ? '' : `; salaried ${used.map((r) => `${r.from.slice(8)}–${r.to.slice(8)}`).join(', ')}`}`.slice(0, 255),
    meta: { salary_paise: salary, days_in_month: dim, ...tally, ranges: used }, policy_version: cfg.version,
  });
}

// ─── Statement lines (policy 9.2 order) ──────────────────────────────────────
const GROUPS = [
  ['base', 'Base pay', ['salary', 'day_pay', 'partial_day', 'milestone_bonus']],
  ['commission', 'Commissions', ['job_share', 'no_show_share', 'partner_commission', 'compost_commission']],
  ['overtime', 'Overtime', ['overtime']],
  ['petrol', 'Petrol', ['petrol']],
  ['referral', 'Referral', ['referral_m1', 'referral_m6']],
  // Founder decision 9: customer tips are paid with the statement (own line).
  ['tips', 'Tips', ['tip']],
  ['adjustment', 'Adjustments', ['adjustment']],
  ['penalties_reversals', 'Penalties and reversals', ['rating_deduction', 'refund_reversal', 'compost_reversal', 'tip_reversal', 'carry_forward']],
  ['statutory', 'TDS and statutory deductions', ['tds']],
];
const LABELS = {
  salary: 'Salary', day_pay: 'Successful days', partial_day: 'Partial days', milestone_bonus: 'Successful-days milestone',
  job_share: 'Job share', no_show_share: 'Customer no-show share', partner_commission: 'Partner products', compost_commission: 'Compost commission',
  overtime: 'Overtime (approved)', petrol: 'Petrol reimbursement', referral_m1: 'Referral – 1 month', referral_m6: 'Referral – 6 months',
  adjustment: 'Adjustments', rating_deduction: 'Rating deduction', refund_reversal: 'Refund reversals', compost_reversal: 'Compost returns',
  carry_forward: 'Balance brought forward', tds: 'TDS', tip: 'Customer tips', tip_reversal: 'Tip refunds',
};
const groupOf = (type) => (GROUPS.find((g) => g[2].includes(type)) || ['other'])[0];
// The deduction base for rating penalties (8.3 / 12f): base pay, commissions
// and overtime, net of refund/compost reversals — never referral, petrol or
// adjustments.
const RATING_BASE_TYPES = new Set([...GROUPS[0][2], ...GROUPS[1][2], ...GROUPS[2][2], 'refund_reversal', 'compost_reversal']);

function buildLines(items) {
  const byType = {};
  for (const it of items) {
    byType[it.type] = byType[it.type] || { type: it.type, count: 0, amount_paise: 0 };
    byType[it.type].count++; byType[it.type].amount_paise += it.amount_paise;
  }
  const lines = [];
  const order = [...GROUPS.slice(0, 7), ['other', 'Other', Object.keys(byType).filter((t) => groupOf(t) === 'other')], ...GROUPS.slice(7)];
  for (const [group, groupLabel, types] of order) {
    for (const t of types) {
      if (!byType[t]) continue;
      lines.push({ group, group_label: groupLabel, type: t, label: LABELS[t] || t, count: byType[t].count, amount_paise: byType[t].amount_paise });
    }
  }
  return lines;
}

// ─── Monthly statement generation ─────────────────────────────────────────────
// period 'YYYY-MM' (defaults to the previous IST month). Idempotent per
// gardener: existing statements for the period are skipped.
async function generateStatements(period) {
  const cfg = await getPolicy();
  const p = period || periodOf(nowIST().clone().subtract(1, 'month'));

  // Decision 9: any successful tip not yet on the ledger goes onto this cycle.
  try { await require('./gardenerTips.service').backfill(p); }
  catch (e) { console.error('[earnings] tip backfill failed:', e.message); }

  // Everyone with an active engagement, plus anyone with loose earnings in p.
  const activeProfiles = await GardenerProfile.findAll({ where: { engagement_status: 'ACTIVE' } });
  // Unstatemented lines of p or EARLIER months (e.g. a month the gardener had
  // no statement for) are all settled on this statement.
  const looseEarners = await GardenerEarning.findAll({
    where: { period: { [Op.lte]: p }, statement_id: null },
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
      const active = profile?.engagement_status === 'ACTIVE';
      const model = active ? profile.engagement_model : null;

      // Model A salary — only for the days the gardener was salaried (§10).
      if (profile?.engagement_model) await accrueSalary(gid, p, profile, cfg);

      const entries = await GardenerEarning.findAll({ where: { gardener_id: gid, period: { [Op.lte]: p }, statement_id: null } });
      if (!entries.length && !model) { results.skipped++; continue; }

      const sumOf = (pred) => entries.filter(pred).reduce((s, e) => s + e.amount_paise, 0);
      const ratingBase = Math.max(0, sumOf((e) => RATING_BASE_TYPES.has(e.entry_type)));

      // Rating check (policy 8.1): first month below the threshold is a written
      // warning only; a deduction needs a valid warning AND a second
      // consecutive month below. Excluded (appealed) ratings don't count.
      const assessment = await ratings.assessMonth(gid, p, ratingBase, cfg);
      const { avg, count } = assessment;
      const ratingDeduction = assessment.action === 'deduction' ? assessment.amount_paise : 0;

      // 9.3 TDS on the month's pay after penalties/reversals, excluding petrol
      // reimbursement, customer tips (passed through, not company pay) and any
      // balance brought forward. Rate set by the CA.
      const salaried = entries.some((e) => e.entry_type === 'salary') || model === 'SALARIED';
      const tdsPct = Number(salaried ? cfg.payout.tds_salary_pct : cfg.payout.tds_other_pct) || 0;
      const taxable = Math.max(0, sumOf((e) => !['petrol', 'carry_forward', 'tip', 'tip_reversal'].includes(e.entry_type)) - ratingDeduction);
      const tds = tdsPct > 0 ? Math.round(taxable * tdsPct / 100) : 0;

      const items = entries.map((e) => ({ type: e.entry_type, amount_paise: e.amount_paise }));
      if (ratingDeduction > 0) items.push({ type: 'rating_deduction', amount_paise: -ratingDeduction });
      if (tds > 0) items.push({ type: 'tds', amount_paise: -tds });
      const lines = buildLines(items);

      const gross = items.filter((i) => i.amount_paise > 0).reduce((s, i) => s + i.amount_paise, 0);
      const deduction = items.filter((i) => i.amount_paise < 0).reduce((s, i) => s - i.amount_paise, 0);
      const balance = gross - deduction;
      const carryOut = balance < 0 ? -balance : 0;
      const carriedIn = -sumOf((e) => e.entry_type === 'carry_forward');

      const statement = await GardenerStatement.create({
        gardener_id: gid, period: p, engagement_model: model || profile?.engagement_model || null,
        gross_paise: gross, deduction_paise: deduction, net_paise: Math.max(0, balance),
        tds_paise: tds, carried_in_paise: Math.max(0, carriedIn), carry_forward_paise: carryOut, lines,
        rating_avg: avg, rating_count: count, rating_action: assessment.action,
        breakdown: Object.fromEntries(lines.map((l) => [l.type, { total_paise: l.amount_paise, count: l.count }])),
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
          notes: `Rating ${avg} over ${count} reviews (${assessment.pct}% of ${rupees(ratingBase)} base, commissions & overtime; 2nd month below ${cfg.rating.warn_threshold})`.slice(0, 255),
          meta: { band: assessment.band, pct: assessment.pct, base_paise: ratingBase }, policy_version: cfg.version
        });
      }
      if (tds > 0) {
        await accrue({
          gardener_id: gid, period: p, entry_type: 'tds', amount_paise: -tds,
          source_type: 'statement', source_id: statement.id, statement_id: statement.id,
          notes: `TDS ${tdsPct}% on ${rupees(taxable)} (${salaried ? 'salary' : 'other payments'})`,
          meta: { pct: tdsPct, taxable_paise: taxable, category: salaried ? 'salary' : 'other' }, policy_version: cfg.version
        });
      }
      // 9.4: negative balance → recovered on the next statement, not paid negative.
      if (carryOut > 0) {
        await accrue({
          gardener_id: gid, period: await openPeriod(gid, nextPeriod(p)), entry_type: 'carry_forward', amount_paise: -carryOut,
          source_type: 'statement', source_id: statement.id,
          notes: `Negative balance from ${p} statement carried forward`, policy_version: cfg.version
        });
      }
      try { await ratings.applyAssessment(gid, p, statement, assessment, cfg); }
      catch (e) { console.error(`[earnings] rating assessment follow-up for ${gid} failed:`, e.message); }

      results.created++;
      notifyGardener(gid, {
        title: '💰 Monthly Statement Ready',
        body: carryOut > 0
          ? `Your ${p} statement is ready: deductions exceeded earnings, so ${rupees(carryOut)} carries forward to next month. Nothing is payable this cycle.`
          : `Your ${p} earnings statement is ready: ${rupees(Math.max(0, balance))} net${tds ? ` after ${rupees(tds)} TDS` : ''}. Payment by day ${cfg.payout.payment_day}.`,
        type: 'info', data: { type: 'statement', screen: 'statements', statement_id: statement.id, period: p }
      });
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
  // Decision 9: the statement's tips are now paid out.
  try { await require('./gardenerTips.service').markPaidForStatement(st, reference, adminId); }
  catch (e) { console.error(`[earnings] tip payout stamp for statement ${st.id} failed:`, e.message); }
  notifyGardener(st.gardener_id, {
    title: '✅ Payout Sent',
    body: `Your ${st.period} payout of ${rupees(st.net_paise)} has been paid${reference ? ` (ref ${reference})` : ''}.`,
    type: 'success', data: { type: 'payout', screen: 'statements', statement_id: st.id }
  });
  return { ok: true, statement: st };
}

async function addAdjustment(gardenerId, amountPaise, note, adminId, period) {
  const amt = Math.round(Number(amountPaise));
  if (!Number.isInteger(amt) || amt === 0) { const e = new Error('amount_paise must be a non-zero integer'); e.status = 400; throw e; }
  if (period && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) { const e = new Error('period must be YYYY-MM'); e.status = 400; throw e; }
  const cfg = await getPolicy();
  const row = await GardenerEarning.create({
    gardener_id: gardenerId, period: await openPeriod(gardenerId, period || currentPeriod()), entry_type: 'adjustment',
    amount_paise: amt, notes: note || null, created_by: adminId, policy_version: cfg.version
  });
  notifyGardener(gardenerId, {
    title: amt > 0 ? `Pay adjustment: +${rupees(amt)}` : `Pay adjustment: −${rupees(-amt)}`,
    body: `${note ? `${note}. ` : ''}It will appear on your ${row.period} statement.`,
    type: 'info', data: { type: 'earning', screen: 'earnings', entry_type: 'adjustment', earning_id: row.id },
  });
  return row;
}

// Day-based summary for a month (gardener app + admin).
async function dayBasedSummary(gid, period) {
  const cfg = await getPolicy();
  const days = await GardenerDayOutcome.findAll({
    where: { gardener_id: gid, date: { [Op.between]: [`${period}-01`, monthEnd(period)] } }, order: [['date', 'ASC']],
  });
  const successful = days.filter((x) => x.outcome === 'successful').length;
  const m = cfg.day.milestone_days || 4;
  const dayPay = successful >= m ? cfg.day.milestone_payout_paise + (successful - m) * cfg.day.day_rate_paise : successful * cfg.day.day_rate_paise;
  return {
    successful_days: successful, milestone_days: m, milestone_reached: successful >= m,
    successful_day_pay_paise: dayPay,
    days: days.map((x) => ({
      id: x.id, date: x.date, outcome: x.outcome, reason: x.reason, amount_paise: x.amount_paise, selected: x.selected,
      on_time: x.on_time, stayed_full: x.stayed_full, jobs_assigned: x.jobs_assigned, jobs_done: x.jobs_done,
      last_job_end_at: x.last_job_end_at, worked_minutes: x.worked_minutes, misconduct: x.misconduct,
      ops_override: x.ops_override, override_reason: x.override_reason,
    })),
  };
}

module.exports = {
  accrueForCompletedBooking, accrueForPaidExtra, accrueAttendanceDay, evaluateDay, sweepAttendance, overrideDay,
  generateStatements, markStatementPaid, addAdjustment, dayBasedSummary,
  payableDays, workSpan, bookingValues, modelOn, openPeriod, accrue, istMoment, compostRateFor,
  currentPeriod, GROUPS, LABELS,
  // Referral milestones moved to gardenerReferrals.service; kept here so the
  // cron/e2e call sites keep working.
  runReferralMilestones: (...a) => require('./gardenerReferrals.service').runReferralMilestones(...a),
};
