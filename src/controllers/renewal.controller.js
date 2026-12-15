// Customer autopay + monthly-plan renewal endpoints, and the admin renewals view.
const { Op } = require('sequelize');
const { Subscription, SubscriptionRenewal, User } = require('../models');
const autopay = require('../services/autopay.service');
const renewal = require('../services/subscriptionRenewal.service');

// Customer apps treat any error mentioning "token" as an expired session.
const fail = (res, status, message) => res.status(status).json({ success: false, message: autopay.customerSafe(message) });

async function ownSub(req, res) {
  const sub = await Subscription.findOne({ where: { id: req.params.id, customer_id: req.user.id } });
  if (!sub) { fail(res, 404, 'Subscription not found'); return null; }
  return sub;
}

// ── Autopay ──────────────────────────────────────────────────────────────────
exports.getAutopay = async (req, res) => {
  try {
    const m = await autopay.activeMandate(req.user.id);
    const waiting = m ? null : await autopay.awaitingMandate(req.user.id);
    res.json({
      success: true,
      data: {
        autopay: autopay.publicView(m || waiting),
        methods: autopay.METHODS,
        available: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
        max_amount: autopay.maxAmountPaise() / 100,
      },
    });
  } catch (err) { fail(res, 500, err.message); }
};

exports.setupAutopay = async (req, res) => {
  try {
    const data = await autopay.startSetup(req.user.id, String(req.body?.method || '').toLowerCase());
    res.json({ success: true, data });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

exports.verifyAutopay = async (req, res) => {
  try {
    const m = await autopay.confirmSetup(req.user.id, req.body || {});
    res.json({
      success: true,
      message: m.status === 'active' ? 'Autopay is on' : 'Autopay requested — your bank or UPI app will confirm shortly',
      data: autopay.publicView(m),
    });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

exports.cancelAutopay = async (req, res) => {
  try {
    const n = await autopay.cancelForUser(req.user.id);
    res.json({ success: true, message: n ? 'Autopay turned off' : 'Autopay was not on' });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

// ── Renewal (customer) ───────────────────────────────────────────────────────
exports.getRenewal = async (req, res) => {
  try {
    const sub = await ownSub(req, res); if (!sub) return;
    if (!sub.plan_snapshot) return fail(res, 400, 'This plan does not renew automatically');
    res.json({ success: true, data: await renewal.renewalStatus(sub) });
  } catch (err) { fail(res, 500, err.message); }
};

exports.setAutoRenew = async (req, res) => {
  try {
    const sub = await ownSub(req, res); if (!sub) return;
    const on = req.body?.auto_renew === true || req.body?.auto_renew === 'true' || req.body?.auto_renew === 1;
    await sub.update({ auto_renew: on });
    if (!on) {
      await SubscriptionRenewal.update(
        { status: 'cancelled', last_error: 'Auto-renew turned off by customer' },
        { where: { subscription_id: sub.id, status: { [Op.in]: ['scheduled', 'failed'] } } },
      );
    }
    res.json({ success: true, message: on ? 'Auto-renew is on' : 'Auto-renew is off — the plan ends after this month', data: { auto_renew: on } });
  } catch (err) { fail(res, 500, err.message); }
};

// "Pay now": settle the upcoming renewal immediately (wallet, else autopay).
exports.renewNow = async (req, res) => {
  try {
    const sub = await ownSub(req, res); if (!sub) return;
    const row = await SubscriptionRenewal.findOne({
      where: { subscription_id: sub.id, status: { [Op.in]: ['scheduled', 'failed'] } },
      order: [['period_start', 'DESC']],
    });
    if (!row) return fail(res, 400, 'Nothing to pay yet — the renewal is prepared a few days before your plan ends');
    const r = await renewal.attempt(row, { force: true });
    if (r.status === 'paid') return res.json({ success: true, message: 'Plan renewed', data: r });
    if (r.status === 'charging') return res.json({ success: true, message: 'Autopay charge started — you will be notified once it goes through', data: r });
    return fail(res, 400, r.error || 'Could not renew — please recharge your wallet');
  } catch (err) { fail(res, 500, err.message); }
};

// ── Admin ────────────────────────────────────────────────────────────────────
exports.adminList = async (req, res) => {
  try {
    const STATUSES = ['scheduled', 'charging', 'failed', 'paid', 'expired', 'cancelled'];
    const where = {};
    if (req.query.status) {
      if (!STATUSES.includes(req.query.status)) return fail(res, 400, `status must be one of: ${STATUSES.join(', ')}`);
      where.status = req.query.status;
    }
    const rows = await SubscriptionRenewal.findAll({
      where,
      include: [{ model: User, as: 'customer', attributes: ['id', 'name', 'phone'] }],
      order: [['period_start', 'DESC'], ['id', 'DESC']],
      limit: 500,
    });
    const paidIds = rows.filter((r) => r.status === 'paid').map((r) => r.id);
    const issued = paidIds.length ? await require('../models').IssuedInvoice.findAll({
      where: { entity_type: 'renewal', entity_id: paidIds }, attributes: ['entity_id', 'invoice_number'],
    }) : [];
    const numberOf = Object.fromEntries(issued.map((i) => [i.entity_id, i.invoice_number]));
    const data = rows.map((r) => ({
      ...r.toJSON(),
      prior_period: undefined,
      invoice_number: numberOf[r.id] || null,
      invoice_path: r.status === 'paid' ? `/admin/renewals/${r.id}/invoice` : null,
    }));
    res.json({ success: true, data });
  } catch (err) { fail(res, 500, err.message); }
};

exports.adminRun = async (req, res) => {
  try { res.json({ success: true, data: await renewal.runDaily() }); }
  catch (err) { fail(res, 500, err.message); }
};
