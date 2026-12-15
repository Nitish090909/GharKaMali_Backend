// ─── GARDENER EARNINGS & PAYOUTS — HTTP layer ─────────────────────────────────
const { Op } = require('sequelize');
const {
  GardenerEarning, GardenerStatement, GardenerReferral, GardenerProfile, User
} = require('../models');
const earnings = require('../services/gardenerEarnings.service');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

// ── Gardener side ─────────────────────────────────────────────────────────────

// GET /gardener/earnings?period=YYYY-MM — this month's running total + entries.
exports.myEarnings = async (req, res) => {
  try {
    const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : earnings.currentPeriod();
    const entries = await GardenerEarning.findAll({
      where: { gardener_id: req.user.id, period },
      order: [['created_at', 'DESC']]
    });
    const total = entries.reduce((s, e) => s + e.amount_paise, 0);
    res.json({ success: true, data: { period, total_paise: total, entries } });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /gardener/statements — issued/paid monthly statements, newest first.
exports.myStatements = async (req, res) => {
  try {
    const rows = await GardenerStatement.findAll({
      where: { gardener_id: req.user.id },
      order: [['period', 'DESC']], limit: 24
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /gardener/statements/:id — one statement with its line entries.
exports.myStatementDetail = async (req, res) => {
  try {
    const st = await GardenerStatement.findOne({
      where: { id: req.params.id, gardener_id: req.user.id },
      include: [{ model: GardenerEarning, as: 'entries' }]
    });
    if (!st) return fail(res, 404, 'Statement not found');
    res.json({ success: true, data: st });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Admin side ────────────────────────────────────────────────────────────────

// GET /admin/payouts/statements?period=&status=
exports.listStatements = async (req, res) => {
  try {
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
      if (r.status === 'issued') a.unpaid_paise += r.net_paise;
      return a;
    }, { net_paise: 0, unpaid_paise: 0 });
    res.json({ success: true, data: { statements: rows, totals } });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/payouts/generate { period? } — run statement generation now.
exports.generate = async (req, res) => {
  try {
    const period = req.body?.period;
    if (period && !PERIOD_RE.test(period)) return fail(res, 400, 'period must be YYYY-MM');
    const result = await earnings.generateStatements(period);
    res.json({ success: true, message: `Statements for ${result.period}: ${result.created} created, ${result.skipped} skipped${result.errors ? `, ${result.errors} errors` : ''}`, data: result });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/payouts/statements/:id/pay { reference? }
exports.markPaid = async (req, res) => {
  try {
    const r = await earnings.markStatementPaid(req.params.id, req.user.id, req.body?.reference);
    if (!r.ok) return fail(res, r.code, r.message);
    res.json({ success: true, message: 'Statement marked paid', data: r.statement });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/payouts/gardeners/:id/earnings?period=
exports.gardenerEarnings = async (req, res) => {
  try {
    const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : earnings.currentPeriod();
    const entries = await GardenerEarning.findAll({
      where: { gardener_id: req.params.id, period },
      order: [['created_at', 'DESC']]
    });
    res.json({ success: true, data: { period, total_paise: entries.reduce((s, e) => s + e.amount_paise, 0), entries } });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/payouts/gardeners/:id/adjustment { amount_paise, note, period? }
// Signed paise: positive = bonus/correction up, negative = recovery/deduction.
exports.addAdjustment = async (req, res) => {
  try {
    const row = await earnings.addAdjustment(
      req.params.id, req.body?.amount_paise, req.body?.note, req.user.id, req.body?.period
    );
    res.json({ success: true, message: 'Adjustment recorded', data: row });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

// ── Referrals ─────────────────────────────────────────────────────────────────

// GET /admin/gardener-referrals
exports.listReferrals = async (req, res) => {
  try {
    const rows = await GardenerReferral.findAll({
      include: [
        { model: User, as: 'referrer', attributes: ['id', 'name', 'phone'] },
        { model: User, as: 'referred', attributes: ['id', 'name', 'phone'] }
      ],
      order: [['created_at', 'DESC']], limit: 500
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/gardener-referrals { referrer_id, referred_id, referred_joined_at? }
exports.createReferral = async (req, res) => {
  try {
    const { referrer_id, referred_id, referred_joined_at } = req.body || {};
    if (!referrer_id || !referred_id) return fail(res, 400, 'referrer_id and referred_id are required');
    if (Number(referrer_id) === Number(referred_id)) return fail(res, 400, 'A gardener cannot refer themselves');
    for (const [label, id] of [['Referrer', referrer_id], ['Referred gardener', referred_id]]) {
      const u = await User.findOne({ where: { id, role: 'gardener' } });
      if (!u) return fail(res, 404, `${label} not found (must be a gardener)`);
    }
    const existing = await GardenerReferral.findOne({ where: { referred_id } });
    if (existing) return fail(res, 409, 'This gardener already has a recorded referrer');

    // Default joined date: the referred gardener's own account creation.
    let joined = referred_joined_at;
    if (!joined) {
      const u = await User.findByPk(referred_id, { attributes: ['created_at'] });
      joined = String(u.created_at).slice(0, 10);
    }
    const row = await GardenerReferral.create({
      referrer_id, referred_id, referred_joined_at: joined, created_by: req.user.id,
      notes: req.body?.notes || null
    });
    res.json({ success: true, message: 'Referral recorded', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// DELETE /admin/gardener-referrals/:id — cancel (no further bonuses).
exports.cancelReferral = async (req, res) => {
  try {
    const row = await GardenerReferral.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Referral not found');
    await row.update({ status: 'cancelled', notes: req.body?.reason || 'Cancelled by admin' });
    res.json({ success: true, message: 'Referral cancelled' });
  } catch (err) { fail(res, 500, err.message); }
};
