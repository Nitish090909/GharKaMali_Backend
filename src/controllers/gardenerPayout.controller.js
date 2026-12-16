// ─── GARDENER EARNINGS & PAYOUTS — HTTP layer ─────────────────────────────────
const {
  GardenerEarning, GardenerStatement, GardenerReferral, GardenerProfile, OvertimeClaim, PetrolClaim, User
} = require('../models');
const earnings = require('../services/gardenerEarnings.service');
const claims = require('../services/gardenerClaims.service');
const referrals = require('../services/gardenerReferrals.service');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { fail(res, err.status || 500, err.message); }
};

// Per-group totals in policy 9.2 order (for the running month view).
function groupTotals(entries) {
  return earnings.GROUPS.map(([group, label, types]) => {
    const rows = entries.filter((e) => types.includes(e.entry_type));
    return { group, label, total_paise: rows.reduce((s, e) => s + e.amount_paise, 0), count: rows.length };
  }).filter((g) => g.count);
}

// ── Gardener side ─────────────────────────────────────────────────────────────

// GET /gardener/earnings?period=YYYY-MM — running total + entries (+ groups,
// day-based summary for model C, pending overtime/petrol claims).
exports.myEarnings = handle(async (req, res) => {
  const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : earnings.currentPeriod();
  const entries = await GardenerEarning.findAll({
    where: { gardener_id: req.user.id, period },
    order: [['created_at', 'DESC']]
  });
  const total = entries.reduce((s, e) => s + e.amount_paise, 0);
  const profile = await GardenerProfile.findOne({ where: { user_id: req.user.id }, attributes: ['engagement_model'] });
  const [pendingOvertime, pendingPetrol] = await Promise.all([
    OvertimeClaim.findAll({ where: { gardener_id: req.user.id, status: 'pending' }, order: [['date', 'DESC']] }),
    PetrolClaim.findAll({ where: { gardener_id: req.user.id, status: 'pending' }, order: [['claim_date', 'DESC']] }),
  ]);
  res.json({
    success: true,
    data: {
      period, total_paise: total, entries, groups: groupTotals(entries),
      day_based: profile?.engagement_model === 'DAY_BASED' ? await earnings.dayBasedSummary(req.user.id, period) : null,
      pending_overtime: pendingOvertime, pending_petrol: pendingPetrol,
    }
  });
});

// GET /gardener/statements — issued/paid monthly statements, newest first.
exports.myStatements = handle(async (req, res) => {
  const rows = await GardenerStatement.findAll({
    where: { gardener_id: req.user.id },
    order: [['period', 'DESC']], limit: 24
  });
  res.json({ success: true, data: rows });
});

// GET /gardener/statements/:id — one statement with its line entries.
exports.myStatementDetail = handle(async (req, res) => {
  const st = await GardenerStatement.findOne({
    where: { id: req.params.id, gardener_id: req.user.id },
    include: [{ model: GardenerEarning, as: 'entries' }]
  });
  if (!st) return fail(res, 404, 'Statement not found');
  res.json({ success: true, data: st });
});

// GET /gardener/overtime-claims
exports.myOvertime = handle(async (req, res) => {
  res.json({ success: true, data: await OvertimeClaim.findAll({ where: { gardener_id: req.user.id }, order: [['date', 'DESC']], limit: 100 }) });
});

// POST /gardener/petrol-claims (multipart: receipt photo field 'receipt')
//   { claim_date, km?, amount_paise? | amount_rupees?, notes? }
exports.submitPetrol = handle(async (req, res) => {
  const row = await claims.submitPetrol(req.user, req.body || {}, req.file);
  res.status(201).json({ success: true, message: 'Petrol claim sent for approval', data: row });
});

// GET /gardener/petrol-claims
exports.myPetrol = handle(async (req, res) => {
  res.json({ success: true, data: await PetrolClaim.findAll({ where: { gardener_id: req.user.id }, order: [['claim_date', 'DESC']], limit: 100 }) });
});

// GET /gardener/referrals — gardeners I referred and their milestone status.
exports.myReferrals = handle(async (req, res) => {
  const rows = await GardenerReferral.findAll({
    where: { referrer_id: req.user.id },
    include: [{ model: User, as: 'referred', attributes: ['id', 'name'] }],
    order: [['created_at', 'DESC']],
  });
  // Bonus amounts come from the live policy (policy v1.1 §7), so the app shows
  // what the gardener will earn per referral; `program` is additive (old app
  // builds read only `data`).
  const f = (await require('../services/gardenerPolicy.service').getPolicy()).fees;
  const m1 = f.referral_month1_paise, m6 = f.referral_month6_paise;
  res.json({
    success: true,
    program: {
      month1_paise: m1, month6_paise: m6, total_paise: m1 + m6,
      m1_days: f.referral_m1_days, m6_months: f.referral_m6_months, window_months: f.referral_window_months,
    },
    data: rows.map((r) => ({
      id: r.id, referred: r.referred, status: r.status, joined: r.referred_joined_at, first_job_date: r.first_job_date,
      successful_months: (r.successful_months || []).length, m1_paid: !!r.m1_paid_at, m6_paid: !!r.m6_paid_at,
      month1_paise: m1, month6_paise: m6,
      earned_paise: (r.m1_paid_at ? m1 : 0) + (r.m6_paid_at ? m6 : 0),
    })),
  });
});

// ── Admin side ────────────────────────────────────────────────────────────────

// GET /admin/payouts/statements?period=&status=
exports.listStatements = handle(async (req, res) => {
  const where = {};
  if (PERIOD_RE.test(req.query.period || '')) where.period = req.query.period;
  if (['issued', 'paid'].includes(req.query.status)) where.status = req.query.status;
  const rows = await GardenerStatement.findAll({
    where,
    include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
    order: [['period', 'DESC'], ['net_paise', 'DESC']], limit: 500
  });
  const totals = rows.reduce((a, r) => {
    a.net_paise += r.net_paise;
    a.tds_paise += r.tds_paise || 0;
    a.carry_forward_paise += r.carry_forward_paise || 0;
    if (r.status === 'issued') a.unpaid_paise += r.net_paise;
    return a;
  }, { net_paise: 0, unpaid_paise: 0, tds_paise: 0, carry_forward_paise: 0 });
  res.json({ success: true, data: { statements: rows, totals } });
});

// GET /admin/payouts/statements/:id — statement with ordered lines + entries.
exports.statementDetail = handle(async (req, res) => {
  const st = await GardenerStatement.findByPk(req.params.id, {
    include: [{ model: GardenerEarning, as: 'entries' }, { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
  });
  if (!st) return fail(res, 404, 'Statement not found');
  res.json({ success: true, data: st });
});

// POST /admin/payouts/generate { period? } — run statement generation now.
exports.generate = handle(async (req, res) => {
  const period = req.body?.period;
  if (period && !PERIOD_RE.test(period)) return fail(res, 400, 'period must be YYYY-MM');
  const result = await earnings.generateStatements(period);
  res.json({ success: true, message: `Statements for ${result.period}: ${result.created} created, ${result.skipped} skipped${result.errors ? `, ${result.errors} errors` : ''}`, data: result });
});

// PATCH /admin/payouts/statements/:id/pay { reference? }
exports.markPaid = handle(async (req, res) => {
  const r = await earnings.markStatementPaid(req.params.id, req.user.id, req.body?.reference);
  if (!r.ok) return fail(res, r.code, r.message);
  res.json({ success: true, message: 'Statement marked paid', data: r.statement });
});

// GET /admin/payouts/gardeners/:id/earnings?period=
exports.gardenerEarnings = handle(async (req, res) => {
  const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : earnings.currentPeriod();
  const entries = await GardenerEarning.findAll({
    where: { gardener_id: req.params.id, period },
    order: [['created_at', 'DESC']]
  });
  const profile = await GardenerProfile.findOne({ where: { user_id: req.params.id }, attributes: ['engagement_model'] });
  res.json({
    success: true,
    data: {
      period, total_paise: entries.reduce((s, e) => s + e.amount_paise, 0), entries, groups: groupTotals(entries),
      day_based: profile?.engagement_model === 'DAY_BASED' ? await earnings.dayBasedSummary(Number(req.params.id), period) : null,
    }
  });
});

// POST /admin/payouts/gardeners/:id/adjustment { amount_paise, note, period? }
// Signed paise: positive = bonus/correction up, negative = recovery/deduction.
exports.addAdjustment = handle(async (req, res) => {
  const row = await earnings.addAdjustment(
    req.params.id, req.body?.amount_paise, req.body?.note, req.user.id, req.body?.period
  );
  res.json({ success: true, message: 'Adjustment recorded', data: row });
});

// ── Overtime approvals (4.3.6) ────────────────────────────────────────────────
// GET /admin/payouts/overtime?status=&gardener_id=&period=
exports.listOvertime = handle(async (req, res) => {
  res.json({ success: true, data: await claims.listOvertime(req.query) });
});
// POST /admin/payouts/overtime/:id/decide { decision: approve|reject, approved_minutes?, reason }
exports.decideOvertime = handle(async (req, res) => {
  const row = await claims.decideOvertime(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: `Overtime ${row.status}`, data: row });
});

// ── Petrol claims ─────────────────────────────────────────────────────────────
// GET /admin/payouts/petrol?status=&gardener_id=&period=
exports.listPetrol = handle(async (req, res) => {
  res.json({ success: true, data: await claims.listPetrol(req.query) });
});
// POST /admin/payouts/petrol/:id/decide { decision: approve|reject, approved_paise?, reason }
exports.decidePetrol = handle(async (req, res) => {
  const row = await claims.decidePetrol(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: `Petrol claim ${row.status}`, data: row });
});

// ── Pay events: refunds, no-shows, compost returns, partner/compost sales ─────
// GET /admin/payouts/pay-events?kind=&gardener_id=&booking_id=
exports.listPayEvents = handle(async (req, res) => {
  res.json({ success: true, data: await claims.listPayEvents(req.query) });
});
// POST /admin/payouts/pay-events { kind, value_paise, booking_id? | gardener_id? | sale_event_id?, reason, ... }
exports.recordPayEvent = handle(async (req, res) => {
  const ev = await claims.recordPayEvent(req.user, req.body || {});
  res.status(201).json({ success: true, message: ev.earning_paise ? `Recorded — ledger ${ev.earning_paise > 0 ? '+' : ''}${(ev.earning_paise / 100).toFixed(2)}` : 'Recorded (no pay effect for this model/case)', data: ev });
});

// ── Day-based day outcomes ────────────────────────────────────────────────────
// GET /admin/payouts/day-outcomes?period=&gardener_id=&outcome=
exports.listDayOutcomes = handle(async (req, res) => {
  res.json({ success: true, data: await claims.listDayOutcomes(req.query) });
});
// POST /admin/payouts/day-outcomes/:id/override { outcome: successful|partial|clear, worked_hours?, reason }
exports.overrideDay = handle(async (req, res) => {
  const row = await earnings.overrideDay(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: `Day is now ${row.outcome}`, data: row });
});

// ── Misconduct ────────────────────────────────────────────────────────────────
exports.listMisconduct = handle(async (req, res) => {
  res.json({ success: true, data: await claims.listMisconduct(req.query) });
});
exports.recordMisconduct = handle(async (req, res) => {
  const row = await claims.recordMisconduct(req.params.id, req.user, req.body || {});
  res.status(201).json({ success: true, message: 'Misconduct recorded', data: row });
});
exports.withdrawMisconduct = handle(async (req, res) => {
  const row = await claims.withdrawMisconduct(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: 'Misconduct withdrawn', data: row });
});

// ── Referrals ─────────────────────────────────────────────────────────────────

// GET /admin/gardener-referrals?status=
exports.listReferrals = handle(async (req, res) => {
  const where = {};
  if (['active', 'held', 'completed', 'cancelled'].includes(req.query.status)) where.status = req.query.status;
  const rows = await GardenerReferral.findAll({
    where,
    include: [
      { model: User, as: 'referrer', attributes: ['id', 'name', 'phone'] },
      { model: User, as: 'referred', attributes: ['id', 'name', 'phone'] }
    ],
    order: [['created_at', 'DESC']], limit: 500
  });
  res.json({ success: true, data: rows });
});

// POST /admin/gardener-referrals { referrer_id, referred_id, referred_joined_at?, code_entered_before_fee? }
exports.createReferral = handle(async (req, res) => {
  const row = await referrals.adminCreate(req.body || {}, req.user);
  res.json({ success: true, message: row.status === 'held' ? `Referral recorded but held: ${row.hold_reason}` : 'Referral recorded', data: row });
});

// POST /admin/gardener-referrals/:id/hold { action: release|cancel, reason }
exports.resolveReferralHold = handle(async (req, res) => {
  const row = await referrals.adminResolveHold(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: `Referral ${row.status}`, data: row });
});

// DELETE /admin/gardener-referrals/:id — cancel (no further bonuses).
exports.cancelReferral = handle(async (req, res) => {
  const row = await GardenerReferral.findByPk(req.params.id);
  if (!row) return fail(res, 404, 'Referral not found');
  await row.update({ status: 'cancelled', notes: req.body?.reason || 'Cancelled by admin' });
  res.json({ success: true, message: 'Referral cancelled' });
});
