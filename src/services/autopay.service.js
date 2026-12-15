// ─────────────────────────────────────────────────────────────────────────────
// Autopay — Razorpay recurring tokens (UPI Autopay / card mandate) used to pay
// a monthly-plan renewal when the customer's wallet can't cover it.
//
// Setup: a ₹1 authorisation payment on a recurring-enabled order creates the
// token (the ₹1 is refunded). Cards confirm at once; UPI tokens confirm a
// little later via the `token.confirmed` webhook. Renewal charges then go
// through orders.create + payments.createRecurringPayment, and their outcome
// arrives asynchronously on the payment webhooks.
//
// Needs Recurring Payments enabled on the Razorpay account and the webhook
// subscribed to token.confirmed / token.rejected / token.cancelled /
// token.paused / payment.captured / payment.failed.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { Op } = require('sequelize');
const { AutopayMandate, User } = require('../models');

const AUTH_AMOUNT_PAISE = 100;
const METHODS = ['upi', 'card'];
const maxAmountPaise = () => Number(process.env.AUTOPAY_MAX_AMOUNT_PAISE) || 2000000; // ₹20,000
const MANDATE_YEARS = 5;

function getRazorpay() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    const e = new Error('Online payments are not configured'); e.status = 503; throw e;
  }
  const Razorpay = require('razorpay');
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
}

const rzpError = (e) => e?.error?.description || e?.message || 'Payment gateway error';

async function activeMandate(userId) {
  return AutopayMandate.findOne({
    where: { user_id: userId, status: 'active', token_id: { [Op.ne]: null } },
    order: [['id', 'DESC']],
  });
}

// A setup the customer completed at checkout that the bank/UPI app hasn't
// confirmed yet (token known, status still pending) — shown as "awaiting
// confirmation" instead of "not set up".
async function awaitingMandate(userId) {
  return AutopayMandate.findOne({
    where: { user_id: userId, status: 'pending', token_id: { [Op.ne]: null } },
    order: [['id', 'DESC']],
  });
}

// Gateway wording can mention "token"; the apps treat that word as an expired
// session. Customer-facing text says "autopay mandate" instead.
const customerSafe = (msg) => (msg ? String(msg).replace(/tokens?/gi, 'autopay mandate') : msg);

// Reuse the customer's Razorpay customer id across mandates.
async function ensureCustomer(user) {
  const prior = await AutopayMandate.findOne({ where: { user_id: user.id }, order: [['id', 'DESC']] });
  if (prior?.razorpay_customer_id) return prior.razorpay_customer_id;
  const rzp = getRazorpay();
  const c = await rzp.customers.create({
    name: user.name || 'GharKaMali customer',
    contact: user.phone || undefined,
    email: user.email || undefined,
    fail_existing: '0',
  });
  return c.id;
}

// Start setup → returns what the app/website passes to Razorpay Checkout
// (with recurring: '1' and customer_id).
async function startSetup(userId, method) {
  if (!METHODS.includes(method)) { const e = new Error('Choose UPI or card for autopay'); e.status = 400; throw e; }
  const user = await User.findByPk(userId);
  if (!user) { const e = new Error('User not found'); e.status = 404; throw e; }
  const rzp = getRazorpay();
  // Setups abandoned at checkout (no token ever arrived) are closed so they
  // don't pile up; a token-bearing pending one may still confirm, so keep it.
  await AutopayMandate.update(
    { status: 'failed' },
    { where: { user_id: userId, status: 'pending', token_id: null } },
  );
  let customerId, order;
  try {
    customerId = await ensureCustomer(user);
    const expireAt = Math.floor(Date.now() / 1000) + MANDATE_YEARS * 365 * 86400;
    order = await rzp.orders.create({
      amount: AUTH_AMOUNT_PAISE,
      currency: 'INR',
      customer_id: customerId,
      method,
      payment_capture: 1,
      receipt: `GKM-AP-${userId}-${Date.now()}`.slice(0, 40),
      token: { max_amount: maxAmountPaise(), expire_at: expireAt, frequency: 'as_presented' },
      notes: { purpose: 'autopay_setup', user_id: String(userId) },
    });
  } catch (e) {
    const err = new Error(`Could not start autopay setup: ${rzpError(e)}`); err.status = 502; throw err;
  }
  await AutopayMandate.create({
    user_id: userId, razorpay_customer_id: customerId, auth_order_id: order.id,
    method, status: 'pending', max_amount_paise: maxAmountPaise(),
    expires_at: new Date(Date.now() + MANDATE_YEARS * 365 * 86400000),
  });
  return {
    key_id: process.env.RAZORPAY_KEY_ID,
    order_id: order.id,
    customer_id: customerId,
    amount: AUTH_AMOUNT_PAISE,
    currency: 'INR',
    recurring: '1',
    method,
    name: 'GharKaMali',
    description: 'Set up autopay for your monthly plan (₹1, refunded)',
    prefill: { name: user.name || '', email: user.email || '', contact: user.phone || '' },
  };
}

// Pull token state from Razorpay onto our row.
async function refreshFromGateway(mandate, paymentId) {
  const rzp = getRazorpay();
  const patch = {};
  if (paymentId && !mandate.token_id) {
    const p = await rzp.payments.fetch(paymentId);
    if (p.token_id) patch.token_id = p.token_id;
    if (p.method) patch.method = p.method;
    // Give the ₹1 authorisation back (best-effort).
    if (p.status === 'captured') {
      try { await rzp.payments.refund(paymentId, { amount: AUTH_AMOUNT_PAISE }); } catch { /* already refunded / not refundable */ }
    }
  }
  const tokenId = patch.token_id || mandate.token_id;
  if (tokenId) {
    try {
      const t = await rzp.customers.fetchToken(mandate.razorpay_customer_id, tokenId);
      const st = t?.recurring_details?.status;
      if (st === 'confirmed') patch.status = 'active';
      else if (st === 'rejected') patch.status = 'failed';
      else if (st === 'cancelled') patch.status = 'cancelled';
      else if (st === 'paused') patch.status = 'paused';
      patch.details = t.vpa ? { vpa: t.vpa.username ? `${t.vpa.username}@${t.vpa.handle}` : t.vpa }
        : t.card ? { last4: t.card.last4, network: t.card.network } : mandate.details;
    } catch { /* token not readable yet — webhook will confirm */ }
  }
  if (Object.keys(patch).length) await mandate.update(patch);
  return mandate;
}

// Checkout success callback (signature-verified).
async function confirmSetup(userId, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    const e = new Error('Missing payment verification fields'); e.status = 400; throw e;
  }
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
    .update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  if (expected !== razorpay_signature) { const e = new Error('Payment signature verification failed'); e.status = 400; throw e; }
  const mandate = await AutopayMandate.findOne({ where: { auth_order_id: razorpay_order_id, user_id: userId } });
  if (!mandate) { const e = new Error('Autopay setup not found'); e.status = 404; throw e; }
  await refreshFromGateway(mandate, razorpay_payment_id);
  // Older mandates are superseded once this one is live.
  if (mandate.status === 'active') await supersedeOthers(mandate);
  return mandate;
}

async function supersedeOthers(mandate) {
  const others = await AutopayMandate.findAll({
    where: { user_id: mandate.user_id, id: { [Op.ne]: mandate.id }, status: { [Op.in]: ['active', 'pending', 'paused'] } },
  });
  for (const m of others) await cancelOne(m);
}

// Webhook: authorisation payment captured (if the client never called verify).
async function onSetupPaymentCaptured(orderId, paymentId) {
  const mandate = await AutopayMandate.findOne({ where: { auth_order_id: orderId } });
  if (!mandate) return false;
  if (mandate.status === 'pending') {
    await refreshFromGateway(mandate, paymentId);
    if (mandate.status === 'active') await supersedeOthers(mandate);
  }
  return true;
}

// Webhook: token.* events.
async function onTokenEvent(event, token) {
  if (!token?.id) return;
  let mandate = await AutopayMandate.findOne({ where: { token_id: token.id } });
  if (!mandate && token.customer_id) {
    mandate = await AutopayMandate.findOne({
      where: { razorpay_customer_id: token.customer_id, status: 'pending', token_id: null }, order: [['id', 'DESC']],
    });
    if (mandate) await mandate.update({ token_id: token.id });
  }
  if (!mandate) return;
  const map = { 'token.confirmed': 'active', 'token.rejected': 'failed', 'token.cancelled': 'cancelled', 'token.paused': 'paused' };
  const status = map[event];
  if (!status || mandate.status === status) return;
  await mandate.update({ status });
  if (status === 'active') await supersedeOthers(mandate);
  try {
    const n = require('./notification.service');
    if (status === 'active') {
      await n.notifyUserEverywhere(mandate.user_id, {
        title: '✅ Autopay is on', body: 'Your monthly plan will renew automatically if your wallet runs short.',
        type: 'success', data: { type: 'autopay', screen: 'autopay' },
      });
    } else if (status === 'failed' || status === 'cancelled') {
      await n.notifyUserEverywhere(mandate.user_id, {
        title: 'Autopay is off', body: 'Keep your wallet recharged, or set up autopay again, so your monthly visits continue.',
        type: 'warning', data: { type: 'autopay', screen: 'autopay' },
      });
    }
  } catch { /* best-effort */ }
}

async function cancelOne(m) {
  if (m.token_id) {
    try { await getRazorpay().customers.deleteToken(m.razorpay_customer_id, m.token_id); } catch { /* already gone */ }
  }
  await m.update({ status: 'cancelled' });
}

async function cancelForUser(userId) {
  const rows = await AutopayMandate.findAll({ where: { user_id: userId, status: { [Op.in]: ['active', 'pending', 'paused'] } } });
  for (const m of rows) await cancelOne(m);
  return rows.length;
}

// Charge a renewal on the token. Resolves once Razorpay accepts the request;
// the money arrives (or fails) later on the payment webhook for `order_id`.
async function chargeRecurring({ mandate, user, amountPaise, description, notes }) {
  const rzp = getRazorpay();
  const order = await rzp.orders.create({
    amount: amountPaise, currency: 'INR', payment_capture: 1,
    receipt: `GKM-RN-${Date.now()}`.slice(0, 40), notes,
  });
  try {
    const r = await rzp.payments.createRecurringPayment({
      email: user.email || 'void@razorpay.com',
      contact: user.phone,
      amount: amountPaise,
      currency: 'INR',
      order_id: order.id,
      customer_id: mandate.razorpay_customer_id,
      token: mandate.token_id,
      recurring: '1',
      description,
      notes,
    });
    await mandate.update({ last_used_at: new Date() });
    return { order_id: order.id, razorpay_payment_id: r?.razorpay_payment_id || null };
  } catch (e) {
    const err = new Error(rzpError(e)); err.order_id = order.id; throw err;
  }
}

function publicView(m) {
  if (!m) return null;
  return {
    id: m.id, method: m.method, status: m.status, details: m.details || null,
    max_amount: (m.max_amount_paise || 0) / 100, created_at: m.created_at || m.createdAt,
  };
}

module.exports = {
  METHODS, activeMandate, awaitingMandate, customerSafe, startSetup, confirmSetup, onSetupPaymentCaptured, onTokenEvent,
  cancelForUser, chargeRecurring, publicView, maxAmountPaise,
};
