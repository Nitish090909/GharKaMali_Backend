// ─── ENGAGEMENT MODEL SWITCHING (Gardener Policy v1.1 §10) ────────────────────
//
//  • Once in switching.min_gap_months (3), with switching.notice_days (15)
//    notice, effective on the 1st of a month. Mid-month only as an approved
//    exception (pay then splits by date: A salary pro-rated by attendance in
//    the A period, B paid by job completion date, C counts only days worked
//    in the C period, commissions follow the model on the sale date — the
//    accruals already use the model at the time of the event; salary uses
//    salariedRanges() below).
//  • EVERY request needs ops approval (founder ruling, 16 Dec 2026).
//  • Moving to A: the approver confirms a vacancy and sets the salary within
//    the policy band. Leaving A uses the same 15-day notice (ruling).
//  • No second registration fee — switching never touches the fee ledger.
//  • Accepted jobs first: a switch is held (and ops alerted daily) while the
//    gardener still has open accepted jobs dated before the effective date.
//    Open offers are revoked when the switch applies (spec 12h).
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const moment = require('moment');
const { ModelSwitchRequest, GardenerProfile, Booking, DispatchOffer, User, sequelize } = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { todayIST } = require('../utils/time');

const MODELS = ['SALARIED', 'COMMISSION', 'DAY_BASED'];
const MODEL_LABEL = { SALARIED: 'Salaried (A)', COMMISSION: 'Commission (B)', DAY_BASED: 'Day-based (C)' };
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const OPEN_JOB = ['assigned', 'en_route', 'arrived', 'in_progress'];

const httpError = (status, message) => Object.assign(new Error(message), { status });
const ymd = (d) => moment(d).format('YYYY-MM-DD');
const firstOnOrAfter = (dateStr) => {
  const m = moment(dateStr);
  return m.date() === 1 ? m.format('YYYY-MM-DD') : m.add(1, 'month').startOf('month').format('YYYY-MM-DD');
};
const entry = (by, action, note) => ({ at: new Date().toISOString(), by, action, note: note || null });
const notify = (userId, payload) =>
  require('./notification.service').notifyUserEverywhere(userId, payload).catch((e) => console.error('[switch] notify failed:', e.message));
const notifyOps = (payload) => require('./notification.service').notifyAdmins(payload).catch(() => {});
const fmt = (d) => moment(d).format('D MMM YYYY');

// ─── Rules for one gardener ──────────────────────────────────────────────────
async function lastChangeDate(profile) {
  const last = await ModelSwitchRequest.findOne({
    where: { gardener_id: profile.user_id, status: 'applied' }, order: [['effective_date', 'DESC'], ['id', 'DESC']],
  });
  if (last) return String(last.effective_date).slice(0, 10);
  return profile.model_selected_at ? ymd(profile.model_selected_at) : null;
}

async function rules(gardenerId, cfg) {
  cfg = cfg || await getPolicy();
  const profile = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!profile) throw httpError(404, 'Gardener profile not found');
  const today = todayIST();
  const gapMonths = Number(cfg.switching?.min_gap_months) || 3;
  const noticeDays = Number(cfg.switching?.notice_days) || 15;
  const last = await lastChangeDate(profile);
  const nextEligible = last ? moment(last).add(gapMonths, 'months').format('YYYY-MM-DD') : today;
  const noticeFloor = moment(today).add(noticeDays, 'days').format('YYYY-MM-DD');
  const floor = nextEligible > noticeFloor ? nextEligible : noticeFloor;
  const open = await ModelSwitchRequest.findOne({
    where: { gardener_id: gardenerId, status: { [Op.in]: ['pending', 'approved'] } }, order: [['id', 'DESC']],
  });
  let blocked = null;
  if (profile.engagement_status !== 'ACTIVE' || !profile.engagement_model) blocked = 'Only active gardeners with a chosen model can request a switch.';
  else if (open) blocked = 'You already have a switch request in progress.';
  return {
    profile, today, gap_months: gapMonths, notice_days: noticeDays,
    current_model: profile.engagement_model, last_change_date: last,
    next_eligible_date: nextEligible, earliest_effective_date: firstOnOrAfter(floor),
    // Mid-month exception: still respects the 3-month gap, needs only 1 day.
    earliest_mid_month_date: nextEligible > moment(today).add(1, 'day').format('YYYY-MM-DD') ? nextEligible : moment(today).add(1, 'day').format('YYYY-MM-DD'),
    open_request: open, can_request: !blocked, blocked_reason: blocked,
  };
}

// ─── Gardener actions ────────────────────────────────────────────────────────
async function requestSwitch(gardener, body = {}) {
  const cfg = await getPolicy();
  const r = await rules(gardener.id, cfg);
  if (!r.can_request) throw httpError(409, r.blocked_reason);
  const to = String(body.to_model || '').toUpperCase();
  if (!MODELS.includes(to)) throw httpError(400, 'Choose SALARIED, COMMISSION or DAY_BASED');
  if (to === r.current_model) throw httpError(400, 'You are already on this model');

  let days = null;
  if (to === 'DAY_BASED') {
    days = Array.isArray(body.available_days)
      ? [...new Set(body.available_days.map((d) => String(d).toLowerCase()).filter((d) => DAYS.includes(d)))] : [];
    if (!days.length) throw httpError(400, 'Pick at least one available day for the day-based model');
  }

  const midMonth = body.mid_month === true;
  let effective = body.effective_date ? String(body.effective_date).slice(0, 10) : null;
  if (effective && !/^\d{4}-\d{2}-\d{2}$/.test(effective)) throw httpError(400, 'effective_date must be YYYY-MM-DD');
  if (midMonth) {
    if (!effective) throw httpError(400, 'Choose the date a mid-month switch should start');
    if (effective < r.earliest_mid_month_date) {
      throw httpError(400, effective < r.next_eligible_date
        ? `You can switch once every ${r.gap_months} months — the earliest date is ${fmt(r.next_eligible_date)}`
        : 'A mid-month switch must start tomorrow or later');
    }
  } else {
    effective = effective || r.earliest_effective_date;
    if (moment(effective).date() !== 1) throw httpError(400, 'A switch takes effect on the 1st of a month (or ask for a mid-month exception)');
    if (effective < r.earliest_effective_date) {
      throw httpError(400, effective < r.next_eligible_date
        ? `You can switch once every ${r.gap_months} months — the earliest date is ${fmt(r.earliest_effective_date)}`
        : `${r.notice_days} days' notice is needed — the earliest date is ${fmt(r.earliest_effective_date)}`);
    }
  }
  const reason = String(body.reason || '').trim().slice(0, 2000) || null;
  if (midMonth && (!reason || reason.length < 10)) throw httpError(400, 'Please explain why you need a mid-month switch (at least 10 characters)');

  const req = await ModelSwitchRequest.create({
    gardener_id: gardener.id, from_model: r.current_model, to_model: to, available_days: days,
    effective_date: effective, mid_month: midMonth, reason, source: 'gardener', status: 'pending',
    history: [entry(gardener.name || `Gardener #${gardener.id}`, 'requested', reason)],
  });
  notifyOps({
    title: '🔁 Model switch requested',
    body: `${gardener.name || `Gardener #${gardener.id}`}: ${MODEL_LABEL[r.current_model]} → ${MODEL_LABEL[to]} from ${fmt(effective)}${midMonth ? ' (mid-month exception)' : ''}${to === 'SALARIED' ? ' — needs a salaried vacancy' : ''}.`,
    type: 'info', data: { model_switch_id: req.id },
  });
  await notify(gardener.id, {
    title: 'Switch request sent',
    body: `Your request to move to ${MODEL_LABEL[to]} from ${fmt(effective)} is with ops for approval.`,
    type: 'info', data: { type: 'model_switch', screen: 'engagement', model_switch_id: req.id },
  });
  return req;
}

async function cancelRequest(gardener, id) {
  const req = await ModelSwitchRequest.findOne({ where: { id, gardener_id: gardener.id } });
  if (!req) throw httpError(404, 'Request not found');
  if (!['pending', 'approved'].includes(req.status)) throw httpError(409, `This request is already ${req.status}`);
  const wasApproved = req.status === 'approved';
  await req.update({ status: 'cancelled', history: [...(req.history || []), entry(gardener.name || 'Gardener', 'cancelled')] });
  if (wasApproved) {
    notifyOps({ title: 'Model switch cancelled', body: `Gardener #${gardener.id} cancelled an approved switch to ${MODEL_LABEL[req.to_model]}.`, type: 'info', data: { model_switch_id: req.id } });
  }
  return req;
}

// ─── Admin decisions ─────────────────────────────────────────────────────────
async function approve(id, reviewer, body = {}) {
  const cfg = await getPolicy();
  const req = await ModelSwitchRequest.findByPk(id);
  if (!req) throw httpError(404, 'Request not found');
  if (req.status !== 'pending') throw httpError(409, `This request is already ${req.status}`);
  const patch = {};
  if (req.to_model === 'SALARIED') {
    if (body.vacancy_confirmed !== true) throw httpError(400, 'Moving to salaried needs a vacancy — confirm one before approving');
    const salary = Math.round(Number(body.monthly_salary_paise));
    if (!Number.isFinite(salary) || salary < cfg.salaried.salary_min_paise || salary > cfg.salaried.salary_max_paise) {
      throw httpError(400, `Set a monthly salary within the policy band (₹${cfg.salaried.salary_min_paise / 100}–₹${cfg.salaried.salary_max_paise / 100})`);
    }
    patch.monthly_salary_paise = salary;
    patch.vacancy_confirmed = true;
  }
  if (body.effective_date) {
    const eff = String(body.effective_date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eff) || eff <= todayIST()) throw httpError(400, 'effective_date must be a future date (YYYY-MM-DD)');
    patch.effective_date = eff;
    patch.mid_month = moment(eff).date() !== 1;
  }
  const note = String(body.reason || '').trim() || null;
  await req.update({
    ...patch, status: 'approved', reviewer_id: reviewer.id, reviewer_name: reviewer.name || null,
    decision_reason: note, decided_at: new Date(),
    history: [...(req.history || []), entry(reviewer.name || `Admin #${reviewer.id}`, 'approved', note)],
  });
  await notify(req.gardener_id, {
    title: '✅ Model switch approved',
    body: `You move to ${MODEL_LABEL[req.to_model]} from ${fmt(req.effective_date)}.${req.to_model === 'SALARIED' ? ` Monthly salary: ₹${(req.monthly_salary_paise / 100).toLocaleString('en-IN')}.` : ''} Please finish any accepted jobs before then.`,
    type: 'success', data: { type: 'model_switch', screen: 'engagement', model_switch_id: req.id },
  });
  if (String(req.effective_date).slice(0, 10) <= todayIST()) await applyOne(req);
  return req.reload();
}

async function reject(id, reviewer, body = {}) {
  const note = String(body.reason || '').trim();
  if (note.length < 5) throw httpError(400, 'A reason is required to reject a request');
  const req = await ModelSwitchRequest.findByPk(id);
  if (!req) throw httpError(404, 'Request not found');
  if (req.status !== 'pending') throw httpError(409, `This request is already ${req.status}`);
  await req.update({
    status: 'rejected', reviewer_id: reviewer.id, reviewer_name: reviewer.name || null,
    decision_reason: note, decided_at: new Date(),
    history: [...(req.history || []), entry(reviewer.name || `Admin #${reviewer.id}`, 'rejected', note)],
  });
  await notify(req.gardener_id, {
    title: 'Model switch not approved',
    body: `Your request to move to ${MODEL_LABEL[req.to_model]} was not approved: ${note}`,
    type: 'info', data: { type: 'model_switch', screen: 'engagement', model_switch_id: req.id },
  });
  return req;
}

// ─── Applying on the effective date ──────────────────────────────────────────
const openJobs = (gid, where) => Booking.findAll({
  where: { gardener_id: gid, status: { [Op.in]: OPEN_JOB }, ...where },
  attributes: ['id', 'booking_number', 'scheduled_date', 'status'], order: [['scheduled_date', 'ASC']],
});

async function applyOne(req, today = todayIST()) {
  const eff = String(req.effective_date).slice(0, 10);
  const before = await openJobs(req.gardener_id, { scheduled_date: { [Op.lt]: eff } });
  if (before.length) {
    const why = `${before.length} accepted job(s) before ${fmt(eff)} still open: ${before.slice(0, 5).map((b) => b.booking_number).join(', ')}`;
    const alert = String(req.held_alerted_on || '') !== today;
    await req.update({ hold_reason: why.slice(0, 255), ...(alert ? { held_alerted_on: today } : {}) });
    if (alert) {
      notifyOps({
        title: '⏸️ Model switch on hold',
        body: `Gardener #${req.gardener_id} → ${MODEL_LABEL[req.to_model]}: ${why}. Complete or reassign them; the switch applies automatically after.`,
        type: 'warning', data: { model_switch_id: req.id },
      });
      notify(req.gardener_id, {
        title: 'Finish your accepted jobs',
        body: `Your move to ${MODEL_LABEL[req.to_model]} is waiting for ${before.length} accepted job(s) to be completed.`,
        type: 'warning', data: { type: 'model_switch', screen: 'engagement', model_switch_id: req.id },
      });
    }
    return { applied: false, held: true };
  }

  const cfg = await getPolicy();
  await sequelize.transaction(async (t) => {
    const profile = await GardenerProfile.findOne({ where: { user_id: req.gardener_id }, transaction: t, lock: t.LOCK.UPDATE });
    const updates = { engagement_model: req.to_model, model_policy_version: cfg.version };
    if (req.to_model === 'DAY_BASED') updates.available_days = req.available_days;
    if (req.to_model === 'SALARIED') updates.monthly_salary_paise = req.monthly_salary_paise;
    await profile.update(updates, { transaction: t });
    await req.update({
      status: 'applied', applied_at: new Date(), hold_reason: null,
      history: [...(req.history || []), entry('system', 'applied')],
    }, { transaction: t });
    // Offers made under the old model are void (spec 12h).
    await DispatchOffer.update({ status: 'revoked', responded_at: new Date() },
      { where: { gardener_id: req.gardener_id, status: 'offered' }, transaction: t });
  });

  const later = await openJobs(req.gardener_id, { scheduled_date: { [Op.gte]: eff } });
  if (later.length) {
    notifyOps({
      title: 'Model switched — review upcoming jobs',
      body: `Gardener #${req.gardener_id} is now ${MODEL_LABEL[req.to_model]} and has ${later.length} accepted job(s) from ${fmt(eff)} (${later.slice(0, 5).map((b) => `${b.booking_number} ${b.scheduled_date}`).join(', ')}). Reassign any that no longer fit.`,
      type: 'info', data: { model_switch_id: req.id },
    });
  }
  await notify(req.gardener_id, {
    title: `You're now ${MODEL_LABEL[req.to_model]}`,
    body: `Your engagement model changed from ${MODEL_LABEL[req.from_model] || 'your previous model'} to ${MODEL_LABEL[req.to_model]} from ${fmt(eff)}. No registration fee is charged again.`,
    type: 'success', data: { type: 'model_switch', screen: 'engagement', model_switch_id: req.id },
  });
  return { applied: true };
}

async function applyDue(today = todayIST()) {
  const due = await ModelSwitchRequest.findAll({
    where: { status: 'approved', effective_date: { [Op.lte]: today } }, order: [['effective_date', 'ASC']],
  });
  const out = { applied: 0, held: 0 };
  for (const r of due) {
    try {
      const res = await applyOne(r, today);
      if (res.applied) out.applied++; else out.held++;
    } catch (e) { console.error(`[switch] apply ${r.id} failed:`, e.message); }
  }
  return out;
}

// Admin changed the model directly (PATCH engagement): keep the timeline whole.
async function recordAdminChange(gardenerId, fromModel, toModel, admin) {
  if (!fromModel || !toModel || fromModel === toModel) return null;
  return ModelSwitchRequest.create({
    gardener_id: gardenerId, from_model: fromModel, to_model: toModel, effective_date: todayIST(),
    mid_month: moment(todayIST()).date() !== 1, source: 'admin', status: 'applied', applied_at: new Date(),
    reviewer_id: admin?.id || null, reviewer_name: admin?.name || null, decided_at: new Date(),
    decision_reason: 'Changed directly by admin',
    history: [entry(admin?.name || 'Admin', 'applied', 'Changed directly by admin')],
  });
}

// ─── Model timeline (for pay) ────────────────────────────────────────────────
// [{ model, from, to }] inclusive date ranges, oldest first.
async function modelTimeline(gardenerId, currentModel) {
  const applied = await ModelSwitchRequest.findAll({
    where: { gardener_id: gardenerId, status: 'applied' }, order: [['effective_date', 'ASC'], ['id', 'ASC']],
  });
  const segs = [];
  let model = applied.length ? applied[0].from_model : currentModel;
  let from = '0000-01-01';
  for (const a of applied) {
    const eff = String(a.effective_date).slice(0, 10);
    const to = moment(eff).subtract(1, 'day').format('YYYY-MM-DD');
    if (to >= from) segs.push({ model, from, to });
    model = a.to_model; from = eff;
  }
  segs.push({ model: currentModel || model, from, to: '9999-12-31' });
  return segs;
}

// Date ranges inside `period` (YYYY-MM) during which the gardener was salaried.
async function salariedRanges(gardenerId, period, currentModel) {
  const start = `${period}-01`;
  const end = moment(start).endOf('month').format('YYYY-MM-DD');
  const segs = await modelTimeline(gardenerId, currentModel);
  return segs
    .filter((s) => s.model === 'SALARIED' && s.to >= start && s.from <= end)
    .map((s) => ({ from: s.from > start ? s.from : start, to: s.to < end ? s.to : end }));
}

// ─── Views ───────────────────────────────────────────────────────────────────
async function gardenerView(gardenerId) {
  const cfg = await getPolicy();
  const r = await rules(gardenerId, cfg);
  const requests = await ModelSwitchRequest.findAll({ where: { gardener_id: gardenerId }, order: [['id', 'DESC']], limit: 20 });
  return {
    current_model: r.current_model, last_change_date: r.last_change_date,
    gap_months: r.gap_months, notice_days: r.notice_days,
    next_eligible_date: r.next_eligible_date, earliest_effective_date: r.earliest_effective_date,
    earliest_mid_month_date: r.earliest_mid_month_date,
    can_request: r.can_request, blocked_reason: r.blocked_reason,
    salary_band_paise: { min: cfg.salaried.salary_min_paise, max: cfg.salaried.salary_max_paise },
    requests: requests.map((q) => ({
      id: q.id, from_model: q.from_model, to_model: q.to_model, available_days: q.available_days,
      effective_date: q.effective_date, mid_month: q.mid_month, reason: q.reason, source: q.source, status: q.status,
      monthly_salary_paise: q.monthly_salary_paise, decision_reason: q.decision_reason, decided_at: q.decided_at,
      hold_reason: q.hold_reason, applied_at: q.applied_at, created_at: q.created_at,
      can_cancel: q.source === 'gardener' && ['pending', 'approved'].includes(q.status),
    })),
  };
}

const STATUSES = ['pending', 'approved', 'rejected', 'cancelled', 'applied'];
async function adminList({ status } = {}) {
  const where = {};
  if (status) {
    if (status === 'held') { where.status = 'approved'; where.hold_reason = { [Op.ne]: null }; }
    else if (!STATUSES.includes(status)) throw httpError(400, `status must be one of: ${[...STATUSES, 'held'].join(', ')}`);
    else where.status = status;
  }
  const rows = await ModelSwitchRequest.findAll({
    where, include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
    order: [['status', 'ASC'], ['effective_date', 'ASC']], limit: 500,
  });
  const salariedCount = await GardenerProfile.count({ where: { engagement_status: 'ACTIVE', engagement_model: 'SALARIED' } });
  const data = [];
  for (const r of rows) {
    const eff = String(r.effective_date).slice(0, 10);
    const open = ['pending', 'approved'].includes(r.status);
    data.push({
      ...r.toJSON(),
      open_jobs_before: open ? (await openJobs(r.gardener_id, { scheduled_date: { [Op.lt]: eff } })).length : null,
      open_jobs_after: open ? (await openJobs(r.gardener_id, { scheduled_date: { [Op.gte]: eff } })).length : null,
    });
  }
  return { salaried_active: salariedCount, requests: data };
}

module.exports = {
  MODELS, MODEL_LABEL, rules, requestSwitch, cancelRequest, approve, reject, applyOne, applyDue,
  recordAdminChange, modelTimeline, salariedRanges, gardenerView, adminList,
};
