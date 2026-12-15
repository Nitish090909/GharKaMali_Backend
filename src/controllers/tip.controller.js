// ─────────────────────────────────────────────────────────────────────────────
// Online tips (customer → gardener). ONLINE ONLY — there is deliberately no
// cash tip entry, reporting or reconciliation anywhere in the product.
//
// Invariants:
//   • Amounts are integer PAISE end-to-end.
//   • A tip is 'successful' only after server-side Razorpay verification
//     (checkout signature or webhook) — client redirects prove nothing.
//   • The ledger here is the single source of truth for every total shown in
//     the customer app, gardener app and admin panel.
//   • Payout allocation stamps tips atomically (payout_id set only where NULL)
//     so the same tip can never be paid twice.
//   • Completed records are never edited silently — every status transition
//     lands in tip_audits; corrections are reversal entries.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { Op } = require('sequelize');
const {
  Tip, TipPayout, TipAudit, Booking, User, SystemSetting, Geofence, sequelize,
} = require('../models');

const IST_MIN = 330; // UTC+5:30

// ── Config (admin-editable suggested amounts + limits, in rupees) ────────────
const TIP_CONFIG_KEY = 'tip_config';
// pending_expiry_minutes: an unpaid checkout older than this is closed as
// abandoned ('cancelled', audit action 'expired') by the tip cron.
const DEFAULT_TIP_CONFIG = {
  suggested: [20, 50, 100, 200], min: 10, max: 5000,
  pending_expiry_minutes: parseInt(process.env.TIP_PENDING_EXPIRY_MINUTES) || 30,
};
const validExpiry = (n) => Number.isInteger(n) && n >= 5 && n <= 1440;

async function getTipConfig() {
  try {
    const row = await SystemSetting.findOne({ where: { key: TIP_CONFIG_KEY } });
    if (row?.value) {
      const c = JSON.parse(row.value);
      if (Array.isArray(c.suggested) && c.min > 0 && c.max >= c.min) {
        return { ...c, pending_expiry_minutes: validExpiry(c.pending_expiry_minutes) ? c.pending_expiry_minutes : DEFAULT_TIP_CONFIG.pending_expiry_minutes };
      }
    }
  } catch (_) { /* fall through to defaults */ }
  return DEFAULT_TIP_CONFIG;
}
exports.getTipConfig = getTipConfig;

function razorpay() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw Object.assign(new Error('Online payments are not configured'), { httpStatus: 500 });
  }
  const Razorpay = require('razorpay');
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
}

// Gardener-statement ledger (pay branch, decision 9/9b). Optional so this file
// works with or without it; once merged, refunds also reverse the ledger entry.
function tipLedger() {
  try { return require('../services/gardenerTips.service'); }
  catch (e) { if (e.code === 'MODULE_NOT_FOUND' && /gardenerTips\.service/.test(e.message)) return null; throw e; }
}

exports.getConfig = async (req, res) => {
  try {
    res.json({ success: true, data: await getTipConfig() });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.saveConfig = async (req, res) => {
  try {
    const suggested = (req.body?.suggested || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const min = parseInt(req.body?.min), max = parseInt(req.body?.max);
    if (!suggested.length || !(min > 0) || !(max >= min)) {
      return res.status(400).json({ success: false, message: 'Need suggested amounts and 0 < min <= max (rupees)' });
    }
    let pending_expiry_minutes = (await getTipConfig()).pending_expiry_minutes;
    if (req.body?.pending_expiry_minutes !== undefined && req.body?.pending_expiry_minutes !== null && req.body?.pending_expiry_minutes !== '') {
      pending_expiry_minutes = parseInt(req.body.pending_expiry_minutes);
      if (!validExpiry(pending_expiry_minutes)) {
        return res.status(400).json({ success: false, message: 'pending_expiry_minutes must be between 5 and 1440' });
      }
    }
    const value = JSON.stringify({ suggested, min, max, pending_expiry_minutes });
    const [row] = await SystemSetting.findOrCreate({ where: { key: TIP_CONFIG_KEY }, defaults: { value } });
    if (row.value !== value) await row.update({ value });
    res.json({ success: true, message: 'Tip settings saved', data: { suggested, min, max, pending_expiry_minutes } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── Audit helper (best-effort: an audit hiccup never fails the transaction) ──
const audit = async (fields) => {
  try { await TipAudit.create(fields); } catch (e) { console.error('[tips] audit failed:', e.message); }
};

// ── Per-visit serialisation ──────────────────────────────────────────────────
// Create and fulfil for the same visit run one at a time in this process
// (production runs a single instance), so a double-tap can't open two orders
// and two concurrent callbacks can't both credit the visit.
const visitLocks = new Map();
function withVisitLock(bookingId, fn) {
  const key = String(bookingId);
  const prev = visitLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  visitLocks.set(key, tail);
  tail.then(() => { if (visitLocks.get(key) === tail) visitLocks.delete(key); });
  return run;
}

// Razorpay payment entity → the gateway facts we keep on the tip.
const gatewayFacts = (p) => (p ? {
  amount: p.amount != null ? Number(p.amount) : null,
  currency: p.currency || null,
  status: p.status || null,
  method: p.method || null,
  fee: p.fee != null ? Number(p.fee) : null,
  tax: p.tax != null ? Number(p.tax) : null,
} : null);
const gatewayPatch = (gw) => {
  if (!gw) return {};
  const patch = {};
  if (gw.amount != null) patch.captured_amount_paise = gw.amount;
  if (gw.fee != null) patch.gateway_fee_paise = gw.fee;
  if (gw.tax != null) patch.gateway_tax_paise = gw.tax;
  if (gw.status) patch.gateway_status = String(gw.status).slice(0, 20);
  if (gw.method) patch.gateway_method = String(gw.method).slice(0, 20);
  return patch;
};

// What the customer apps show for a tip (no internal/finance fields).
const publicTip = (t) => t && ({
  tip_id: t.id, booking_id: t.booking_id, status: t.needs_review && t.status === 'pending' ? 'under_review' : t.status,
  amount_paise: t.amount_paise, amount: (t.amount_paise || 0) / 100,
  reference: t.status === 'successful' || t.status === 'refunded' ? t.gateway_payment_id : null,
  verified_at: t.verified_at, refund_status: t.refund_status || null,
});

function checkoutPayload(tip, booking, customer, reused) {
  return {
    tip_id: tip.id, key_id: process.env.RAZORPAY_KEY_ID, order_id: tip.gateway_order_id,
    amount: tip.amount_paise, amount_paise: tip.amount_paise, currency: tip.currency || 'INR', name: 'GharKaMali',
    description: `Tip for visit ${booking.booking_number || booking.id}`,
    prefill: { name: customer?.name || '', email: customer?.email || '', contact: customer?.phone || '' },
    notes: { kind: 'tip', tip_id: String(tip.id), booking_id: String(booking.id) },
    reused: !!reused,
  };
}

// The visit's closing tip, if any: a successful one, or a captured payment
// waiting for finance review (the customer must not be asked to pay again).
async function settledTipForVisit(bookingId) {
  const ok = await Tip.findOne({ where: { booking_id: bookingId, status: 'successful' } });
  if (ok) return { successful: ok };
  const review = await Tip.findOne({ where: { booking_id: bookingId, status: 'pending', needs_review: true } });
  return review ? { review } : {};
}

// ── 1) CREATE — customer opens a tip payment for an eligible completed visit ─
// Idempotent: one successful tip per visit; a retry with the same
// idempotency_key, or a second create for the same visit and amount while the
// first checkout is still open, returns the SAME Razorpay order (reused: true).
exports.createTip = async (req, res) => {
  try {
    const { amount, idempotency_key } = req.body; // amount in RUPEES from the form
    const bid = parseInt(req.body.booking_id || req.body.visit_id || req.params.booking_id);
    if (!bid) return res.status(400).json({ success: false, message: 'booking_id is required' });

    const booking = await Booking.findByPk(bid);
    if (!booking) return res.status(404).json({ success: false, message: 'Visit not found' });
    if (booking.customer_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'This visit is not yours' });
    }
    if (booking.status !== 'completed') {
      return res.status(400).json({ success: false, message: 'You can tip only after the visit is completed' });
    }
    if (!booking.gardener_id) {
      return res.status(400).json({ success: false, message: 'No gardener was assigned to this visit' });
    }

    const cfg = await getTipConfig();
    const rupees = Math.round(Number(amount));
    if (!Number.isInteger(rupees) || rupees < cfg.min || rupees > cfg.max) {
      return res.status(400).json({ success: false, message: `Tip must be between ₹${cfg.min} and ₹${cfg.max}` });
    }
    const amount_paise = rupees * 100;
    const idem = String(idempotency_key || '').slice(0, 80) || null;

    const out = await withVisitLock(bid, async () => {
      const settled = await settledTipForVisit(bid);
      if (settled.successful) {
        return { status: 409, body: { success: false, code: 'TIP_ALREADY_PAID', message: 'This visit has already been tipped — thank you!', data: publicTip(settled.successful) } };
      }
      if (settled.review) {
        return { status: 409, body: { success: false, code: 'TIP_UNDER_REVIEW', message: 'We have received a tip payment for this visit and are checking it — no need to pay again', data: publicTip(settled.review) } };
      }
      const customer = await User.findByPk(req.user.id, { attributes: ['name', 'email', 'phone'] });

      if (idem) {
        const dup = await Tip.findOne({ where: { idempotency_key: idem } });
        if (dup) {
          if (dup.customer_id !== req.user.id || dup.booking_id !== bid) {
            return { status: 409, body: { success: false, code: 'IDEMPOTENCY_KEY_REUSED', message: 'This idempotency_key was already used for another tip' } };
          }
          if (dup.status === 'pending' && !dup.needs_review) return { status: 200, body: { success: true, data: checkoutPayload(dup, booking, customer, true) } };
          return { status: 409, body: { success: false, code: 'TIP_ATTEMPT_CLOSED', message: 'This tip attempt was already processed — start a new one', data: publicTip(dup) } };
        }
      }

      // Reuse the still-open checkout for this visit instead of opening a
      // second order; a different amount supersedes (closes) the old one.
      const cutoff = new Date(Date.now() - cfg.pending_expiry_minutes * 60000);
      const open = await Tip.findOne({
        where: { booking_id: bid, customer_id: req.user.id, status: 'pending', needs_review: false, created_at: { [Op.gte]: cutoff } },
        order: [['created_at', 'DESC']],
      });
      if (open && open.amount_paise === amount_paise) {
        return { status: 200, body: { success: true, data: checkoutPayload(open, booking, customer, true) } };
      }
      if (open) {
        const [n] = await Tip.update({ status: 'cancelled', failure_reason: 'superseded by a new tip attempt' }, { where: { id: open.id, status: 'pending' } });
        if (n) await audit({ tip_id: open.id, actor_id: req.user.id, action: 'superseded', from_status: 'pending', to_status: 'cancelled', reason: 'customer started a new tip attempt' });
      }

      const rzpOrder = await razorpay().orders.create({
        amount: amount_paise, currency: 'INR',
        receipt: `TIP-${bid}-${Date.now()}`,
        notes: { kind: 'tip', booking_id: String(bid), customer_id: String(req.user.id), gardener_id: String(booking.gardener_id) },
      });

      const tip = await Tip.create({
        customer_id: req.user.id,
        gardener_id: booking.gardener_id,
        booking_id: bid,
        amount: rupees, // legacy rupee mirror (NOT NULL on the live table)
        amount_paise,
        geofence_id: booking.geofence_id || null,
        gateway_order_id: rzpOrder.id,
        idempotency_key: idem,
        status: 'pending',
      });
      await audit({ tip_id: tip.id, actor_id: req.user.id, action: 'created', to_status: 'pending' });
      return { status: 200, body: { success: true, data: checkoutPayload(tip, booking, customer, false) } };
    });
    res.status(out.status).json(out.body);
  } catch (err) { res.status(err.httpStatus || 500).json({ success: false, message: err.message }); }
};

// Decide whether a gateway success may credit this tip. Runs under the visit
// lock. Returns 'credited' | 'already' | 'review' | 'refused'. Never credits:
// a refunded tip, a captured amount that differs from the tip amount, or a
// second successful payment for a visit that is already tipped — those are
// flagged needs_review for finance (normally resolved by a refund).
async function claimTipSuccess(tip, paymentId, actorId, gw) {
  await tip.reload();
  const patch = gatewayPatch(gw);
  // Captured money we won't credit: held as 'pending' + needs_review (never
  // auto-expired, never counted) until finance refunds it.
  const flag = async (reason) => {
    const from = tip.status;
    const to = ['cancelled', 'failed'].includes(from) ? 'pending' : from;
    await tip.update({ ...patch, status: to, gateway_payment_id: paymentId || tip.gateway_payment_id, needs_review: true, review_reason: reason.slice(0, 255) });
    await audit({ tip_id: tip.id, actor_id: actorId || null, action: 'flagged_for_review', from_status: from, to_status: to, reason });
  };
  if (tip.status === 'successful') {
    if (paymentId && tip.gateway_payment_id && paymentId !== tip.gateway_payment_id) {
      await audit({ tip_id: tip.id, actor_id: actorId || null, action: 'flagged_for_review', from_status: 'successful', to_status: 'successful', reason: `second payment ${paymentId} on the same order` });
      await tip.update({ needs_review: true, review_reason: `second payment ${paymentId} on the same order`.slice(0, 255) });
    } else if (Object.keys(patch).length) {
      await tip.update(patch); // webhook after verify: fee/tax/method arrive here
      if (gw?.amount != null && gw.amount !== tip.amount_paise && !tip.needs_review) {
        await flag(`amount_mismatch: captured ${gw.amount} paise, expected ${tip.amount_paise} (already credited)`);
      }
    }
    return 'already';
  }
  if (tip.status === 'refunded') {
    await audit({ tip_id: tip.id, actor_id: actorId || null, action: 'late_capture_ignored', from_status: 'refunded', to_status: 'refunded', reason: `payment ${paymentId || '?'} reported after refund` });
    return 'refused';
  }
  if (tip.needs_review) {
    if (Object.keys(patch).length) await tip.update(patch);
    return 'review';
  }
  if (gw?.amount != null && (gw.amount !== tip.amount_paise || (gw.currency && gw.currency !== (tip.currency || 'INR')))) {
    await flag(`amount_mismatch: captured ${gw.amount} ${gw.currency || ''} paise, expected ${tip.amount_paise}`.replace('  ', ' '));
    return 'review';
  }
  const other = await Tip.findOne({ where: { booking_id: tip.booking_id, status: 'successful', id: { [Op.ne]: tip.id } } });
  if (other) {
    await flag(`duplicate_visit_tip: visit already tipped by tip #${other.id} — refund this payment`);
    return 'review';
  }
  const from = tip.status;
  const [n] = await Tip.update(
    { ...patch, status: 'successful', gateway_payment_id: paymentId || tip.gateway_payment_id, verified_at: new Date(), failure_reason: null },
    { where: { id: tip.id, status: from } },
  );
  if (!n) return 'already';
  await tip.reload();
  if (from !== 'pending') {
    await audit({ tip_id: tip.id, actor_id: actorId || null, action: 'late_capture', from_status: from, to_status: 'successful', reason: `payment captured after the attempt was marked ${from}` });
  }
  return 'credited';
}

// Shared idempotent fulfillment — safe from both verify and the webhook.
// `gateway` = Razorpay payment facts (amount/currency/status/method/fee/tax)
// when known. tip.fulfilOutcome tells the caller what happened (see
// claimTipSuccess); only 'credited' runs the success side effects below.
async function fulfillTip(tip, paymentId, actorId, gateway) {
  tip.fulfilOutcome = await withVisitLock(tip.booking_id, () => claimTipSuccess(tip, paymentId, actorId, gateway));
  if (tip.fulfilOutcome !== 'credited') return tip; // duplicate callback / review / refunded — no side effects
  await audit({ tip_id: tip.id, actor_id: actorId || null, action: 'payment_verified', from_status: 'pending', to_status: 'successful' });
  // Decision 9: the tip goes onto the gardener's earnings ledger and is paid
  // with the monthly statement. Best-effort — statement generation backfills.
  try { await require('../services/gardenerTips.service').accrueTip(tip); }
  catch (e) { console.error('[tips] ledger accrual failed:', e.message); }
  // Tell the gardener (informational only — never determines payment status).
  try {
    const g = await User.findByPk(tip.gardener_id);
    if (g?.fcm_token) {
      const { notify } = require('../services/push.service');
      await notify.custom(g.fcm_token, 'You received a tip! 🎉', `A customer tipped you ₹${(tip.amount_paise / 100).toLocaleString('en-IN')}. It will be paid with your monthly statement.`);
    }
  } catch (e) { console.error('[tips] gardener push failed:', e.message); }
  return tip;
}
// Webhook hook-in: called by payment.controller's webhook when an order id
// doesn't belong to a Payment row.
exports.fulfillTipByOrderId = async (orderId, paymentId, paymentEntity) => {
  const tip = await Tip.findOne({ where: { gateway_order_id: orderId } });
  if (tip) await fulfillTip(tip, paymentId, null, gatewayFacts(paymentEntity));
  return !!tip;
};

// ── 2) VERIFY — Razorpay Checkout signature, server-side only ────────────────
// The signature proves the payment belongs to our order; we then ask Razorpay
// what was actually paid and credit only an exact, INR match. Works the same
// for the mobile SDK and the website's checkout.js handler response.
exports.verifyTip = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }
    const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
      .update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    const a = Buffer.from(expected), b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(400).json({ success: false, message: 'Payment signature verification failed' });
    }
    const tip = await Tip.findOne({ where: { gateway_order_id: razorpay_order_id } });
    if (!tip) return res.status(404).json({ success: false, message: 'Tip record not found' });
    if (tip.customer_id !== req.user.id) return res.status(403).json({ success: false, message: 'This tip does not belong to you' });

    // Authoritative amount check. If Razorpay can't be reached the signed
    // order (amount fixed server-side) still stands; the webhook fills the
    // captured amount/fee later and flags any mismatch.
    let payment = null;
    try { payment = await razorpay().payments.fetch(razorpay_payment_id); }
    catch (e) { console.warn('[tips] payment fetch failed, relying on signature:', e.message); }
    if (payment && payment.order_id && payment.order_id !== razorpay_order_id) {
      return res.status(400).json({ success: false, message: 'Payment does not belong to this tip order' });
    }
    if (payment && payment.status === 'failed') {
      return res.status(400).json({ success: false, code: 'TIP_PAYMENT_FAILED', message: 'The payment failed — no money was taken for this tip' });
    }

    await fulfillTip(tip, razorpay_payment_id, req.user.id, gatewayFacts(payment));
    if (tip.fulfilOutcome === 'review') {
      return res.status(409).json({ success: false, code: 'TIP_UNDER_REVIEW', message: 'We received your payment but need to check it — our team will refund or confirm it shortly', data: publicTip(tip) });
    }
    if (tip.fulfilOutcome === 'refused' || tip.status !== 'successful') {
      return res.status(409).json({ success: false, code: 'TIP_NOT_CREDITED', message: `This tip is ${tip.status}`, data: publicTip(tip) });
    }
    res.json({ success: true, message: 'Tip received — thank you!', data: { ...publicTip(tip), reference: tip.gateway_payment_id } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Customer dismissed checkout — close the attempt so it never counts anywhere.
// A payment that still lands later (webhook) is credited normally.
exports.cancelTip = async (req, res) => {
  try {
    const tip = await Tip.findOne({ where: { gateway_order_id: req.body.razorpay_order_id || req.body.order_id || '' } });
    if (!tip) return res.status(404).json({ success: false, message: 'Tip not found' });
    if (tip.customer_id !== req.user.id) return res.status(403).json({ success: false, message: 'Not yours' });
    if (tip.status === 'successful') return res.status(409).json({ success: false, message: 'Tip already completed' });
    if (tip.status !== 'pending' || tip.needs_review) return res.json({ success: true, message: 'Already closed' });
    const [n] = await Tip.update({ status: 'cancelled', failure_reason: 'checkout dismissed' }, { where: { id: tip.id, status: 'pending' } });
    if (n) await audit({ tip_id: tip.id, actor_id: req.user.id, action: 'cancelled', from_status: 'pending', to_status: 'cancelled' });
    res.json({ success: true, message: 'Tip cancelled' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Gateway failure → 'failed'. Shared by the webhook (payment.failed) and the
// client report (checkout's payment.failed handler). Only a still-pending
// attempt moves; a later successful retry on the same order is still credited.
async function markTipFailed(tip, { paymentId, reason, actorId, source }) {
  if (tip.status !== 'pending' || tip.needs_review) return false;
  const [n] = await Tip.update(
    { status: 'failed', gateway_status: 'failed', failure_reason: String(reason || 'payment failed').slice(0, 255) },
    { where: { id: tip.id, status: 'pending' } },
  );
  if (n) await audit({ tip_id: tip.id, actor_id: actorId || null, action: 'payment_failed', from_status: 'pending', to_status: 'failed', reason: `${source}${paymentId ? ` ${paymentId}` : ''}: ${reason || 'payment failed'}`.slice(0, 1000) });
  return !!n;
}

exports.failTipByOrderId = async (orderId, paymentEntity) => {
  const tip = await Tip.findOne({ where: { gateway_order_id: orderId } });
  if (!tip) return false;
  await markTipFailed(tip, {
    paymentId: paymentEntity?.id, source: 'webhook',
    reason: paymentEntity?.error_description || paymentEntity?.error_reason || paymentEntity?.error_code,
  });
  return true;
};

exports.failTip = async (req, res) => {
  try {
    const orderId = req.body.razorpay_order_id || req.body.order_id || req.body?.error?.metadata?.order_id || '';
    const tip = await Tip.findOne({ where: { gateway_order_id: orderId } });
    if (!tip) return res.status(404).json({ success: false, message: 'Tip not found' });
    if (tip.customer_id !== req.user.id) return res.status(403).json({ success: false, message: 'Not yours' });
    if (tip.status === 'successful') return res.status(409).json({ success: false, message: 'Tip already completed' });
    const err = req.body.error || {};
    const reason = req.body.error_description || err.description || req.body.error_reason || err.reason || req.body.error_code || err.code || 'payment failed';
    const moved = await markTipFailed(tip, { paymentId: req.body.razorpay_payment_id || err?.metadata?.payment_id, reason, actorId: req.user.id, source: 'client' });
    res.json({ success: true, message: moved ? 'Tip marked failed — no money was taken' : 'Already closed', data: { tip_id: tip.id, status: moved ? 'failed' : tip.status } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Customer: status of one of their tips (poll after checkout if the verify
// call was interrupted — the webhook may already have credited it).
exports.getMyTip = async (req, res) => {
  try {
    const tip = await Tip.findByPk(req.params.id);
    if (!tip || tip.customer_id !== req.user.id) return res.status(404).json({ success: false, message: 'Tip not found' });
    res.json({ success: true, data: publicTip(tip) });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Booking list/detail decoration: { [booking_id]: { tip_status, tip_amount,
// tip_amount_paise, tip_id, tip_reference } }. tip_status: 'successful' |
// 'under_review' | 'refunded' | 'pending' | null (null = no tip yet).
const TIP_STATUS_RANK = { successful: 4, under_review: 3, refunded: 2, pending: 1 };
exports.tipStatusForBookings = async (bookingIds) => {
  const ids = [...new Set((bookingIds || []).map(Number).filter(Boolean))];
  const out = {};
  for (const id of ids) out[id] = { tip_status: null, tip_amount: null, tip_amount_paise: null, tip_id: null, tip_reference: null };
  if (!ids.length) return out;
  const rows = await Tip.findAll({
    where: { booking_id: { [Op.in]: ids }, status: { [Op.in]: ['successful', 'refunded', 'pending'] } },
    attributes: ['id', 'booking_id', 'status', 'needs_review', 'amount_paise', 'gateway_payment_id'],
  });
  for (const t of rows) {
    const st = t.status === 'pending' && t.needs_review ? 'under_review' : t.status;
    const cur = out[t.booking_id];
    if ((TIP_STATUS_RANK[st] || 0) <= (TIP_STATUS_RANK[cur.tip_status] || 0)) continue;
    out[t.booking_id] = {
      tip_status: st, tip_amount: (t.amount_paise || 0) / 100, tip_amount_paise: t.amount_paise, tip_id: t.id,
      tip_reference: st === 'successful' || st === 'refunded' ? t.gateway_payment_id : null,
    };
  }
  return out;
};

// ── Abandoned checkouts (cron) ───────────────────────────────────────────────
// A pending attempt older than pending_expiry_minutes is first checked with
// Razorpay (a missed webhook is credited now); otherwise it is closed as
// 'cancelled' with audit action 'expired'. A payment that still lands later
// revives it through the normal late-capture path.
exports.expireStaleTips = async () => {
  const cfg = await getTipConfig();
  const cutoff = new Date(Date.now() - cfg.pending_expiry_minutes * 60000);
  const stale = await Tip.findAll({ where: { status: 'pending', needs_review: false, created_at: { [Op.lt]: cutoff } }, limit: 200 });
  let expired = 0, recovered = 0;
  for (const tip of stale) {
    try {
      let captured = null;
      if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && tip.gateway_order_id) {
        try {
          const r = await razorpay().orders.fetchPayments(tip.gateway_order_id);
          captured = (r?.items || []).find((p) => p.status === 'captured') || null;
        } catch (e) { /* gateway unreachable — expire; a late webhook still credits */ }
      }
      if (captured) {
        await fulfillTip(tip, captured.id, null, gatewayFacts(captured));
        recovered++;
        continue;
      }
      const [n] = await Tip.update({ status: 'cancelled', failure_reason: 'expired: checkout abandoned' }, { where: { id: tip.id, status: 'pending', needs_review: false } });
      if (n) {
        expired++;
        await audit({ tip_id: tip.id, action: 'expired', from_status: 'pending', to_status: 'cancelled', reason: `no payment within ${cfg.pending_expiry_minutes} min` });
      }
    } catch (e) { console.error(`[tips] expiry of tip ${tip.id} failed:`, e.message); }
  }
  return { expired, recovered };
};

// Razorpay refund webhooks (refund.created / refund.processed / refund.failed).
exports.onRefundEvent = async (event, refund) => {
  if (!refund) return false;
  const tip = (refund.id && await Tip.findOne({ where: { refund_id: refund.id } }))
    || (refund.payment_id && refund.notes?.kind === 'tip' && await Tip.findOne({ where: { gateway_payment_id: refund.payment_id } }));
  if (!tip) return false;
  const status = event === 'refund.failed' ? 'failed' : event === 'refund.processed' ? 'processed' : (refund.status || 'pending');
  if (tip.refund_status === status) return true;
  await tip.update({ refund_id: tip.refund_id || refund.id, refund_status: status, ...(status === 'failed' ? { needs_review: true, review_reason: 'refund_failed: retry the refund from the admin panel' } : {}) });
  await audit({ tip_id: tip.id, action: `refund_${status}`, from_status: tip.status, to_status: tip.status, reason: `gateway ${event} ${refund.id || ''}`.trim() });
  return true;
};

// ── IST window helpers (Today / This Month per Asia/Kolkata) ─────────────────
function istWindows() {
  const ist = new Date(Date.now() + IST_MIN * 60000);
  const dayStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_MIN * 60000);
  const monthStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_MIN * 60000);
  return { dayStart, monthStart };
}

// ── 3) GARDENER — own tips only, read-only ───────────────────────────────────
exports.myTipSummary = async (req, res) => {
  try {
    const gid = req.user.id;
    const { dayStart, monthStart } = istWindows();
    const ok = { gardener_id: gid, status: 'successful' };
    const [today, month, allTime, paidRow] = await Promise.all([
      Tip.sum('amount_paise', { where: { ...ok, verified_at: { [Op.gte]: dayStart } } }),
      Tip.sum('amount_paise', { where: { ...ok, verified_at: { [Op.gte]: monthStart } } }),
      Tip.sum('amount_paise', { where: ok }),
      sequelize.query(
        `SELECT COALESCE(SUM(t.amount_paise), 0) AS paid FROM tips t
         JOIN tip_payouts p ON p.id = t.payout_id
         WHERE t.gardener_id = :gid AND t.status = 'successful' AND p.status = 'paid'`,
        { replacements: { gid }, type: sequelize.QueryTypes.SELECT },
      ),
    ]);
    const paidOut = Number(paidRow?.[0]?.paid) || 0;
    const received = Number(allTime) || 0;
    res.json({
      success: true,
      data: {
        today_paise: Number(today) || 0,
        this_month_paise: Number(month) || 0,
        all_time_paise: received,
        received_paise: received,
        paid_out_paise: paidOut,
        pending_payout_paise: Math.max(0, received - paidOut),
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.myTips = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, parseInt(req.query.limit) || 20);
    const { count, rows } = await Tip.findAndCountAll({
      where: { gardener_id: req.user.id, status: { [Op.in]: ['successful', 'refunded'] } },
      include: [
        { model: Booking, as: 'booking', attributes: ['booking_number', 'scheduled_date'] },
        { model: TipPayout, as: 'payout', attributes: ['status', 'payout_reference', 'paid_at'] },
      ],
      order: [['verified_at', 'DESC']],
      limit, offset: (page - 1) * limit,
    });
    const onStatement = await require('../services/gardenerTips.service').statementInfo(rows.map((t) => t.id));
    res.json({
      success: true,
      data: {
        items: rows.map((t) => ({
          id: t.id, amount_paise: t.amount_paise, status: t.status,
          verified_at: t.verified_at, booking_number: t.booking?.booking_number,
          payout_status: t.payout ? t.payout.status : 'pending',
          payout_reference: t.payout?.status === 'paid' ? t.payout.payout_reference : null,
          // Decision 9: the monthly statement the tip is paid with.
          statement_period: onStatement[t.id]?.period || null,
          statement_id: onStatement[t.id]?.statement_id || null,
          statement_status: onStatement[t.id]?.statement_status || null,
        })),
        total: count, page, pages: Math.max(1, Math.ceil(count / limit)),
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.myPayouts = async (req, res) => {
  try {
    const rows = await TipPayout.findAll({
      where: { gardener_id: req.user.id, status: { [Op.in]: ['approved', 'processing', 'paid'] } },
      include: [{ model: Tip, as: 'allocations', attributes: ['id', 'amount_paise'] }],
      order: [['created_at', 'DESC']], limit: 100,
    });
    res.json({
      success: true,
      data: rows.map((p) => ({
        id: p.id, amount_paise: p.amount_paise, status: p.status,
        payout_reference: p.payout_reference, paid_at: p.paid_at,
        tips_count: p.allocations?.length || 0, created_at: p.created_at,
      })),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── 4) ADMIN — tip management ────────────────────────────────────────────────
// Summary cards. Accepts the same filters as GET /admin/tips and
// /admin/reports/tips, so cards and rows always reconcile.
exports.adminSummary = async (req, res) => {
  try {
    res.json({ success: true, data: await summaryFor(req.query) });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.adminListTips = async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    // Filters (see buildTipQuery): date range (IST), city / zone, visit,
    // gardener, customer, status, payout status, needs_review, reference.
    const { where, include } = buildTipQuery(req.query);
    const { count, rows } = await Tip.findAndCountAll({
      where, include, order: [['created_at', 'DESC']],
      limit: Math.min(100, parseInt(limit)), offset: (parseInt(page) - 1) * parseInt(limit), distinct: true,
    });
    const onStatement = await require('../services/gardenerTips.service').statementInfo(rows.map((t) => t.id));
    const items = rows.map((t) => ({
      ...t.toJSON(),
      statement_period: onStatement[t.id]?.period || null,
      statement_id: onStatement[t.id]?.statement_id || null,
      statement_status: onStatement[t.id]?.statement_status || null,
    }));
    res.json({ success: true, data: { items, total: count, page: parseInt(page), pages: Math.max(1, Math.ceil(count / parseInt(limit))) } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Detail view (§4): tip ID, customer, gardener, visit, amount, gateway
// order/payment reference + reconciliation, verification status, timestamps,
// payout allocation, refund record and the full audit trail (audit_events).
exports.adminTipDetail = async (req, res) => {
  try {
    const tip = await Tip.findByPk(req.params.id, {
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'email'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date', 'status', 'geofence_id'] },
        { model: Geofence, as: 'geofence', attributes: ['id', 'name', 'city'] },
        { model: TipPayout, as: 'payout' },
        { model: TipAudit, as: 'audits', include: [{ model: User, as: 'actor', attributes: ['id', 'name', 'role'] }] },
      ],
      order: [[{ model: TipAudit, as: 'audits' }, 'id', 'ASC']],
    });
    if (!tip) return res.status(404).json({ success: false, message: 'Tip not found' });
    const data = tip.toJSON();
    const eligibility = await refundEligibility(tip);
    const ledger = tipLedger();
    let statement = null;
    if (ledger?.statementInfo) { try { statement = (await ledger.statementInfo([tip.id]))[tip.id] || null; } catch (_) { /* optional */ } }
    res.json({
      success: true,
      data: {
        ...data,
        tip_id: tip.id,
        visit_id: tip.booking_id,
        payment: {
          gateway: tip.payment_gateway, order_id: tip.gateway_order_id, payment_id: tip.gateway_payment_id,
          gateway_status: tip.gateway_status, method: tip.gateway_method,
          expected_amount_paise: tip.amount_paise, captured_amount_paise: tip.captured_amount_paise,
          fee_paise: tip.gateway_fee_paise, tax_paise: tip.gateway_tax_paise,
          mismatch: mismatchOf(tip),
        },
        verification: {
          status: tip.status === 'successful' || tip.status === 'refunded' ? 'verified' : tip.needs_review ? 'under_review' : 'not_verified',
          verified_at: tip.verified_at, failure_reason: tip.failure_reason,
          needs_review: !!tip.needs_review, review_reason: tip.review_reason,
        },
        payout_status: payoutStatusOf(tip),
        payout_allocation: tip.payout ? {
          payout_id: tip.payout.id, status: tip.payout.status, amount_paise: tip.amount_paise,
          payout_amount_paise: tip.payout.amount_paise, payment_method: tip.payout.payment_method,
          payout_reference: tip.payout.payout_reference, paid_at: tip.payout.paid_at,
        } : null,
        statement,
        refund: {
          refund_id: tip.refund_id, status: tip.refund_status, amount_paise: tip.refund_amount_paise, refunded_at: tip.refunded_at,
        },
        can_refund: eligibility.ok,
        refund_block_reason: eligibility.ok ? null : eligibility.message,
        audit_events: (data.audits || []).map((a) => ({
          id: a.id, action: a.action, from_status: a.from_status, to_status: a.to_status, reason: a.reason,
          actor_id: a.actor_id, actor_name: a.actor?.name || (a.actor_id ? null : 'system / gateway'), actor_role: a.actor?.role || null,
          at: a.createdAt || a.created_at, at_ist: istText(a.createdAt || a.created_at),
        })),
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Reversal / refund — preserves the original row. Decision 9b: allowed only
// BEFORE the tip is paid out; once it is in a PAID payout or on a PAID
// gardener statement it is refused. A refund before payout also reverses the
// tip's earnings-ledger entry ('tip_reversal').
exports.adminReverseTip = async (req, res) => {
  try {
    const tip = await Tip.findByPk(req.params.id, { include: [{ model: TipPayout, as: 'payout' }] });
    if (!tip) return res.status(404).json({ success: false, message: 'Tip not found' });
    if (tip.status !== 'successful') return res.status(400).json({ success: false, message: `Only successful tips can be reversed (this one is '${tip.status}')` });
    if (tip.payout && tip.payout.status === 'paid') {
      return res.status(409).json({ success: false, code: 'TIP_ALREADY_PAID_OUT', message: 'This tip has already been paid out to the gardener — it can no longer be refunded' });
    }
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'A reason is required for a reversal' });
    let ledger;
    try {
      ledger = await require('../services/gardenerTips.service').reverseForRefund(tip, req.user, reason);
    } catch (e) {
      if (e.status === 409) return res.status(409).json({ success: false, code: 'TIP_ALREADY_PAID_OUT', message: e.message });
      throw e;
    }
    if (!ledger.ok) return res.status(ledger.code).json({ success: false, code: 'TIP_ALREADY_PAID_OUT', message: ledger.message });
    await tip.update({ status: 'refunded', payout_id: null });
    await audit({ tip_id: tip.id, actor_id: req.user.id, action: 'reversed', from_status: 'successful', to_status: 'refunded', reason });
    res.json({
      success: true,
      message: ledger.reversed ? 'Tip reversed — removed from the gardener\'s statement' : 'Tip reversed — totals recalculate from the ledger',
      data: { ledger_reversed: !!ledger.reversed, statement_id: ledger.statement_id || null },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── 5) PAYOUTS ───────────────────────────────────────────────────────────────
// Create: atomically claim the listed tips (payout_id set only where it is
// still NULL and the tip is successful + belongs to the gardener). If any tip
// was already claimed, nothing is written.
exports.adminCreatePayout = async (req, res) => {
  try {
    const gardener_id = parseInt(req.body?.gardener_id);
    const tip_ids = (req.body?.tip_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!gardener_id || !tip_ids.length) {
      return res.status(400).json({ success: false, message: 'gardener_id and tip_ids are required' });
    }
    const result = await sequelize.transaction(async (t) => {
      const payout = await TipPayout.create({ gardener_id, status: 'draft', initiated_by: req.user.id }, { transaction: t });
      // Decision 9: tips are paid with the monthly gardener statement. A tip
      // already on the earnings ledger can't go into an ad-hoc batch too.
      const onLedger = await sequelize.query(
        "SELECT source_id FROM gardener_earnings WHERE entry_type = 'tip' AND source_type = 'tip' AND source_id IN (:ids)",
        { replacements: { ids: tip_ids }, transaction: t, type: sequelize.QueryTypes.SELECT },
      );
      if (onLedger.length) {
        throw Object.assign(new Error(`Tip(s) ${onLedger.map((r) => `#${r.source_id}`).join(', ')} are paid with the gardener's monthly statement — ad-hoc tip payouts are no longer used for them`), { httpStatus: 409 });
      }
      const [, meta] = await sequelize.query(
        `UPDATE tips SET payout_id = :pid
         WHERE id IN (:ids) AND gardener_id = :gid AND status = 'successful' AND payout_id IS NULL`,
        { replacements: { pid: payout.id, ids: tip_ids, gid: gardener_id }, transaction: t },
      );
      // sqlite returns the statement object; mysql2 an OkPacket (affectedRows).
      const claimed = Number(meta?.affectedRows ?? meta?.changes ?? meta) || 0;
      if (claimed !== tip_ids.length) {
        throw Object.assign(new Error('One or more tips are not eligible (already allocated, not successful, or not this gardener\'s)'), { httpStatus: 409 });
      }
      const [sum] = await sequelize.query(
        'SELECT COALESCE(SUM(amount_paise), 0) AS total FROM tips WHERE payout_id = :pid',
        { replacements: { pid: payout.id }, transaction: t, type: sequelize.QueryTypes.SELECT },
      );
      await payout.update({ amount_paise: Number(sum.total) || 0 }, { transaction: t });
      return payout;
    });
    await audit({ payout_id: result.id, actor_id: req.user.id, action: 'payout_created', to_status: 'draft', reason: `${tip_ids.length} tip(s)` });
    res.json({ success: true, message: `Payout draft created for ₹${(result.amount_paise / 100).toLocaleString('en-IN')}`, data: result });
  } catch (err) { res.status(err.httpStatus || 500).json({ success: false, message: err.message }); }
};

exports.adminListPayouts = async (req, res) => {
  try {
    const where = {};
    if (req.query.status) where.status = req.query.status;
    if (req.query.gardener_id) where.gardener_id = parseInt(req.query.gardener_id);
    const rows = await TipPayout.findAll({
      where,
      include: [
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        { model: Tip, as: 'allocations', attributes: ['id', 'amount_paise'] },
      ],
      order: [['created_at', 'DESC']], limit: 200,
    });
    res.json({ success: true, data: rows });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

const payoutTransition = (allowedFrom, to, extra) => async (req, res) => {
  try {
    const payout = await TipPayout.findByPk(req.params.id);
    if (!payout) return res.status(404).json({ success: false, message: 'Payout not found' });
    if (!allowedFrom.includes(payout.status)) {
      return res.status(400).json({ success: false, message: `Cannot move a '${payout.status}' payout to '${to}'` });
    }
    const patch = { status: to, ...(extra ? extra(req) : {}) };
    if (to === 'paid' && !String(patch.payout_reference || payout.payout_reference || '').trim()) {
      return res.status(400).json({ success: false, message: 'A bank/UPI payout reference is required to mark Paid' });
    }
    await payout.update(patch);
    // Freed tips become payable again when a payout dies.
    if (to === 'cancelled' || to === 'failed') {
      await sequelize.query('UPDATE tips SET payout_id = NULL WHERE payout_id = :pid', { replacements: { pid: payout.id } });
    }
    await audit({ payout_id: payout.id, actor_id: req.user.id, action: `payout_${to}`, to_status: to, reason: req.body?.reason || req.body?.failure_reason || null });
    res.json({ success: true, message: `Payout ${to}`, data: payout });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.adminApprovePayout = payoutTransition(['draft'], 'approved', (req) => ({ approved_by: req.user.id, approved_at: new Date() }));
exports.adminConfirmPayoutPaid = payoutTransition(['approved', 'processing'], 'paid', (req) => ({
  paid_at: new Date(),
  payout_reference: String(req.body?.payout_reference || '').trim(),
  payment_method: String(req.body?.payment_method || 'bank_transfer').trim(),
  notes: req.body?.notes || null,
}));
exports.adminCancelPayout = payoutTransition(['draft', 'approved'], 'cancelled');
exports.adminFailPayout = payoutTransition(['approved', 'processing'], 'failed', (req) => ({ failure_reason: String(req.body?.failure_reason || 'not specified') }));

// ═════════════════════════════════════════════════════════════════════════════
// 6) ADMIN — filters, refunds (decision 9b), reports & exports (§4, §7, §8)
// ═════════════════════════════════════════════════════════════════════════════
const moment = require('moment');
const TIP_STATUSES = ['pending', 'successful', 'failed', 'cancelled', 'refunded'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const listParam = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
const intParam = (v) => { const n = parseInt(v); return Number.isInteger(n) && n > 0 ? n : null; };

// Timestamps → IST text. Handles Date objects and the zone-less IST strings
// MySQL returns with dateStrings.
function istText(v) {
  if (!v) return '';
  if (v instanceof Date) return moment(v).utcOffset(330).format('YYYY-MM-DD HH:mm:ss');
  const s = String(v);
  const m = /[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? moment(new Date(s.replace(' ', 'T').replace(' ', ''))).utcOffset(330) : moment(s.replace(' ', 'T')).utcOffset(330, true);
  return m.isValid() ? m.format('YYYY-MM-DD HH:mm:ss') : s;
}

// Shared filter builder for the tip list, summary cards, report and exports.
//   from_date / to_date   YYYY-MM-DD, inclusive, Asia/Kolkata
//   date_field            created (default) | verified
//   status                pending,successful,failed,cancelled,refunded (comma list)
//   payout_status         pending (verified, not yet allocated) | in_payout | paid
//   gardener_id, customer_id, booking_id|visit_id, booking_number,
//   geofence_id|zone_id, city, needs_review=1, unallocated=1,
//   search (customer name/phone), reference (gateway order/payment/refund id)
function buildTipQuery(q = {}) {
  const where = {};
  const and = [];
  const statuses = listParam(q.status).filter((x) => TIP_STATUSES.includes(x));
  if (statuses.length) where.status = statuses.length === 1 ? statuses[0] : { [Op.in]: statuses };
  if (intParam(q.gardener_id)) where.gardener_id = intParam(q.gardener_id);
  if (intParam(q.customer_id)) where.customer_id = intParam(q.customer_id);
  const visit = intParam(q.booking_id) || intParam(q.visit_id);
  if (visit) where.booking_id = visit;
  const zone = intParam(q.geofence_id) || intParam(q.zone_id);
  if (zone) where.geofence_id = zone;
  if (q.needs_review === '1' || q.needs_review === 'true') where.needs_review = true;
  if (q.unallocated === '1') { where.status = 'successful'; where.payout_id = null; }
  const dateCol = q.date_field === 'verified' ? 'verified_at' : 'created_at';
  if (DATE_RE.test(String(q.from_date || ''))) where[dateCol] = { ...(where[dateCol] || {}), [Op.gte]: new Date(`${q.from_date}T00:00:00+05:30`) };
  if (DATE_RE.test(String(q.to_date || ''))) where[dateCol] = { ...(where[dateCol] || {}), [Op.lte]: new Date(`${q.to_date}T23:59:59.999+05:30`) };
  const ref = String(q.reference || '').trim();
  if (ref) and.push({ [Op.or]: [{ gateway_order_id: ref }, { gateway_payment_id: ref }, { refund_id: ref }] });

  let payoutWhere = null;
  if (q.payout_status === 'pending') { and.push({ status: 'successful' }); where.payout_id = null; }
  else if (q.payout_status === 'in_payout') { and.push({ status: 'successful' }); payoutWhere = { status: { [Op.in]: ['draft', 'approved', 'processing'] } }; }
  else if (q.payout_status === 'paid') { payoutWhere = { status: 'paid' }; }
  if (and.length) where[Op.and] = and;

  const search = String(q.search || '').trim();
  const include = [
    { model: User, as: 'customer', attributes: ['id', 'name', 'phone'], ...(search ? { where: { [Op.or]: [{ name: { [Op.like]: `%${search}%` } }, { phone: { [Op.like]: `%${search}%` } }] } } : {}) },
    { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
    { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date'], ...(q.booking_number ? { where: { booking_number: String(q.booking_number).trim() } } : {}) },
    { model: TipPayout, as: 'payout', attributes: ['id', 'status', 'payout_reference', 'payment_method', 'paid_at', 'approved_at'], ...(payoutWhere ? { where: payoutWhere, required: true } : {}) },
    { model: Geofence, as: 'geofence', attributes: ['id', 'name', 'city'], ...(q.city ? { where: { city: String(q.city).trim() }, required: true } : {}) },
  ];
  return { where, include };
}

// pending = verified, not yet in any payout; in_payout = in a draft/approved/
// processing batch; paid = in a PAID payout (ad-hoc batch or, after the pay
// branch, the monthly statement's TipPayout row).
function payoutStatusOf(t) {
  if (t.status === 'refunded') return 'refunded';
  if (t.status !== 'successful') return 'not_applicable';
  const ps = t.payout?.status;
  if (ps === 'paid') return 'paid';
  if (['draft', 'approved', 'processing'].includes(ps)) return 'in_payout';
  return 'pending';
}

function mismatchOf(t) {
  const reasons = [];
  if (t.captured_amount_paise != null && t.captured_amount_paise !== t.amount_paise) reasons.push(`captured ${t.captured_amount_paise} ≠ expected ${t.amount_paise}`);
  if (t.status === 'successful' && !t.gateway_payment_id) reasons.push('no gateway payment id');
  if (t.status === 'successful' && t.captured_amount_paise == null) reasons.push('captured amount not confirmed by gateway yet');
  if (t.needs_review && t.review_reason) reasons.push(t.review_reason);
  if (t.refund_status === 'failed') reasons.push('refund failed');
  return { flag: reasons.length > 0 && !(reasons.length === 1 && reasons[0].startsWith('captured amount not confirmed')), reasons };
}

async function summaryFor(q) {
  const { where, include } = buildTipQuery(q);
  const rows = await Tip.findAll({
    where, include: include.map((i) => ({ ...i, attributes: i.as === 'payout' ? ['id', 'status'] : ['id'] })),
    attributes: ['id', 'status', 'amount_paise', 'captured_amount_paise', 'gateway_fee_paise', 'gateway_tax_paise', 'needs_review', 'failure_reason', 'verified_at', 'payout_id', 'gateway_payment_id', 'review_reason', 'refund_status', 'refund_amount_paise'],
  });
  const s = {
    successful_count: 0, successful_paise: 0, refunded_count: 0, refunded_paise: 0, gross_verified_paise: 0,
    pending_attempts: 0, failed_count: 0, cancelled_count: 0, expired_count: 0,
    needs_review_count: 0, needs_review_paise: 0, mismatch_count: 0,
    pending_payout_paise: 0, in_payout_paise: 0, paid_out_paise: 0,
    gateway_fee_paise: 0, gateway_tax_paise: 0, total_rows: rows.length,
  };
  for (const t of rows) {
    const amt = t.amount_paise || 0;
    if (t.status === 'successful') { s.successful_count++; s.successful_paise += amt; s.gross_verified_paise += amt; s.gateway_fee_paise += t.gateway_fee_paise || 0; s.gateway_tax_paise += t.gateway_tax_paise || 0; }
    if (t.status === 'refunded') { s.refunded_count++; s.refunded_paise += t.refund_amount_paise || amt; if (t.verified_at) s.gross_verified_paise += amt; }
    if (t.status === 'pending' && !t.needs_review) s.pending_attempts++;
    if (t.status === 'failed') s.failed_count++;
    if (t.status === 'cancelled') { s.cancelled_count++; if (String(t.failure_reason || '').startsWith('expired')) s.expired_count++; }
    if (t.needs_review) { s.needs_review_count++; s.needs_review_paise += t.captured_amount_paise || amt; }
    if (mismatchOf(t).flag) s.mismatch_count++;
    const ps = payoutStatusOf(t);
    if (ps === 'pending') s.pending_payout_paise += amt;
    if (ps === 'in_payout') s.in_payout_paise += amt;
    if (ps === 'paid') s.paid_out_paise += amt;
  }
  // Legacy keys the admin cards already read.
  s.in_flight_paise = s.in_payout_paise;
  s.unallocated_paise = s.pending_payout_paise;
  s.net_successful_paise = s.successful_paise; // refunds already left 'successful'
  return s;
}

function reportRow(t, statementInfo) {
  const st = statementInfo?.[t.id] || null;
  return {
    tip_id: t.id, status: t.status, amount_paise: t.amount_paise, currency: t.currency || 'INR',
    created_at: t.createdAt || t.created_at, verified_at: t.verified_at,
    created_at_ist: istText(t.createdAt || t.created_at), verified_at_ist: istText(t.verified_at),
    customer: t.customer ? { id: t.customer.id, name: t.customer.name, phone: t.customer.phone } : { id: t.customer_id },
    gardener: t.gardener ? { id: t.gardener.id, name: t.gardener.name, phone: t.gardener.phone } : { id: t.gardener_id },
    visit: { id: t.booking_id, booking_number: t.booking?.booking_number || null, scheduled_date: t.booking?.scheduled_date || null },
    zone: t.geofence ? { id: t.geofence.id, name: t.geofence.name, city: t.geofence.city } : null,
    gateway: t.payment_gateway, gateway_order_id: t.gateway_order_id, gateway_payment_id: t.gateway_payment_id,
    gateway_status: t.gateway_status, gateway_method: t.gateway_method,
    captured_amount_paise: t.captured_amount_paise, gateway_fee_paise: t.gateway_fee_paise, gateway_tax_paise: t.gateway_tax_paise,
    payout_status: payoutStatusOf(t), payout_id: t.payout_id, payout_reference: t.payout?.status === 'paid' ? t.payout.payout_reference : null,
    payout_paid_at: t.payout?.paid_at || null,
    statement_period: st?.period || null, statement_id: st?.statement_id || null, statement_status: st?.statement_status || null,
    refund_id: t.refund_id, refund_status: t.refund_status, refund_amount_paise: t.refund_amount_paise, refunded_at: t.refunded_at,
    needs_review: !!t.needs_review, review_reason: t.review_reason, failure_reason: t.failure_reason,
    mismatch: mismatchOf(t),
  };
}

async function statementInfoFor(rows) {
  const ledger = tipLedger();
  if (!ledger?.statementInfo || !rows.length) return {};
  try { return await ledger.statementInfo(rows.map((t) => t.id)); } catch (_) { return {}; }
}

// GET /admin/reports/tips — filtered rows + summary under the SAME filters.
exports.adminTipReport = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const { where, include } = buildTipQuery(req.query);
    const [summary, { count, rows }] = await Promise.all([
      summaryFor(req.query),
      Tip.findAndCountAll({ where, include, order: [['created_at', 'DESC'], ['id', 'DESC']], limit, offset: (page - 1) * limit, distinct: true }),
    ]);
    const st = await statementInfoFor(rows);
    res.json({ success: true, data: { summary, items: rows.map((t) => reportRow(t, st)), total: count, page, pages: Math.max(1, Math.ceil(count / limit)) } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── CSV exports ──────────────────────────────────────────────────────────────
const rupeeText = (p) => (p == null || p === '' ? '' : (Number(p) / 100).toFixed(2));
function sendCsv(res, filename, headers, rows) {
  const cell = (v) => `"${(v === null || v === undefined ? '' : String(v)).replace(/"/g, '""')}"`;
  const lines = [headers.map(([, label]) => cell(label)).join(',')];
  for (const r of rows) lines.push(headers.map(([key]) => cell(typeof key === 'function' ? key(r) : r[key])).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}_${moment().utcOffset(330).format('YYYY-MM-DD')}.csv"`);
  res.send('\uFEFF' + lines.join('\r\n')); // BOM so Excel shows ₹ / names correctly
}

const REGISTER_COLS = [
  ['tip_id', 'Tip ID'], ['created_at_ist', 'Created (IST)'], ['verified_at_ist', 'Verified (IST)'], ['status', 'Status'],
  [(r) => rupeeText(r.amount_paise), 'Amount (INR)'], ['amount_paise', 'Amount (paise)'],
  [(r) => r.customer.id, 'Customer ID'], [(r) => r.customer.name, 'Customer'], [(r) => r.customer.phone, 'Customer phone'],
  [(r) => r.gardener.id, 'Gardener ID'], [(r) => r.gardener.name, 'Gardener'], [(r) => r.gardener.phone, 'Gardener phone'],
  [(r) => r.visit.id, 'Visit ID'], [(r) => r.visit.booking_number, 'Booking number'], [(r) => r.visit.scheduled_date, 'Visit date'],
  [(r) => r.zone?.name, 'Zone'], [(r) => r.zone?.city, 'City'],
  ['gateway', 'Gateway'], ['gateway_order_id', 'Gateway order ID'], ['gateway_payment_id', 'Gateway payment ID'],
  ['payout_status', 'Payout status'], ['payout_id', 'Payout ID'], ['payout_reference', 'Payout reference'], [(r) => istText(r.payout_paid_at), 'Paid out (IST)'],
  ['statement_period', 'Statement period'], ['statement_id', 'Statement ID'],
  ['refund_id', 'Refund ID'], ['refund_status', 'Refund status'], [(r) => istText(r.refunded_at), 'Refunded (IST)'],
  [(r) => (r.needs_review ? 'Y' : 'N'), 'Needs review'], ['review_reason', 'Review reason'], ['failure_reason', 'Failure reason'],
];
const RECON_COLS = [
  ['tip_id', 'Tip ID'], ['created_at_ist', 'Created (IST)'], ['verified_at_ist', 'Verified (IST)'],
  ['gateway', 'Gateway'], ['gateway_order_id', 'Gateway order ID'], ['gateway_payment_id', 'Gateway payment ID'],
  ['gateway_status', 'Gateway status'], ['gateway_method', 'Method'], ['status', 'Tip status'],
  [(r) => rupeeText(r.amount_paise), 'Expected (INR)'], [(r) => rupeeText(r.captured_amount_paise), 'Captured (INR)'],
  [(r) => rupeeText(r.gateway_fee_paise), 'Gateway fee (INR)'], [(r) => rupeeText(r.gateway_tax_paise), 'GST on fee (INR)'],
  [(r) => (r.captured_amount_paise == null ? '' : rupeeText(r.captured_amount_paise - (r.gateway_fee_paise || 0) - (r.gateway_tax_paise || 0))), 'Net to settle (INR)'],
  [() => '', 'Settlement reference'],
  ['refund_id', 'Refund ID'], ['refund_status', 'Refund status'], [(r) => rupeeText(r.refund_amount_paise), 'Refunded (INR)'],
  [(r) => (r.mismatch.flag ? 'Y' : 'N'), 'Mismatch flag'], [(r) => r.mismatch.reasons.join('; '), 'Mismatch reason'],
];

// GET /admin/reports/tips/export?type=register|reconciliation|gardeners|payouts
// Same filters as the report. Behind the analytics:export permission (the RBAC
// guard treats /reports/ paths as exports) and audit-logged by the guard.
exports.adminTipExport = async (req, res) => {
  try {
    const type = String(req.query.type || 'register');
    if (type === 'payouts') return exportPayoutRegister(req, res);
    const { where, include } = buildTipQuery(req.query);
    const tips = await Tip.findAll({ where, include, order: [['created_at', 'ASC'], ['id', 'ASC']], limit: 50000 });
    const rows = tips.map((t) => reportRow(t, null));
    if (type === 'register') {
      const st = await statementInfoFor(tips);
      return sendCsv(res, 'tip_register', REGISTER_COLS, tips.map((t) => reportRow(t, st)));
    }
    if (type === 'reconciliation') return sendCsv(res, 'tip_payment_reconciliation', RECON_COLS, rows);
    if (type === 'gardeners') {
      const by = new Map();
      for (const r of rows) {
        const g = by.get(r.gardener.id) || {
          gardener_id: r.gardener.id, name: r.gardener.name, phone: r.gardener.phone, zones: new Set(), cities: new Set(),
          verified_count: 0, verified_paise: 0, refunded_paise: 0, pending_paise: 0, in_payout_paise: 0, paid_paise: 0, last_paid: null,
        };
        if (r.zone?.name) g.zones.add(r.zone.name);
        if (r.zone?.city) g.cities.add(r.zone.city);
        if (r.status === 'successful') { g.verified_count++; g.verified_paise += r.amount_paise || 0; }
        if (r.status === 'refunded') g.refunded_paise += r.refund_amount_paise || r.amount_paise || 0;
        if (r.payout_status === 'pending') g.pending_paise += r.amount_paise || 0;
        if (r.payout_status === 'in_payout') g.in_payout_paise += r.amount_paise || 0;
        if (r.payout_status === 'paid') {
          g.paid_paise += r.amount_paise || 0;
          const at = istText(r.payout_paid_at);
          if (at && (!g.last_paid || at > g.last_paid)) g.last_paid = at;
        }
        by.set(r.gardener.id, g);
      }
      return sendCsv(res, 'tip_gardener_report', [
        ['gardener_id', 'Gardener ID'], ['name', 'Gardener'], ['phone', 'Phone'],
        [(g) => [...g.cities].join(' / '), 'City'], [(g) => [...g.zones].join(' / '), 'Zone(s)'],
        ['verified_count', 'Verified tips (count)'], [(g) => rupeeText(g.verified_paise), 'Verified tips (INR)'],
        [(g) => rupeeText(g.refunded_paise), 'Refunded (INR)'], [(g) => rupeeText(g.pending_paise), 'Pending payout (INR)'],
        [(g) => rupeeText(g.in_payout_paise), 'In payout (INR)'], [(g) => rupeeText(g.paid_paise), 'Paid total (INR)'],
        ['last_paid', 'Last payout (IST)'],
      ], [...by.values()]);
    }
    res.status(400).json({ success: false, message: 'type must be register, reconciliation, gardeners or payouts' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Payout register (§8): payout ID, gardener, amount, status, approval/paid
// dates, reference and the included tip allocations. Filters: gardener_id,
// from_date/to_date (payout created, IST), payout_status (payout record status).
async function exportPayoutRegister(req, res) {
  const q = req.query;
  const where = {};
  if (intParam(q.gardener_id)) where.gardener_id = intParam(q.gardener_id);
  const ps = listParam(q.payout_status).filter((x) => ['draft', 'approved', 'processing', 'paid', 'failed', 'cancelled'].includes(x));
  if (ps.length) where.status = { [Op.in]: ps };
  if (DATE_RE.test(String(q.from_date || ''))) where.created_at = { ...(where.created_at || {}), [Op.gte]: new Date(`${q.from_date}T00:00:00+05:30`) };
  if (DATE_RE.test(String(q.to_date || ''))) where.created_at = { ...(where.created_at || {}), [Op.lte]: new Date(`${q.to_date}T23:59:59.999+05:30`) };
  const payouts = await TipPayout.findAll({
    where,
    include: [
      { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
      { model: Tip, as: 'allocations', attributes: ['id', 'amount_paise'] },
    ],
    order: [['created_at', 'ASC'], ['id', 'ASC']], limit: 20000,
  });
  return sendCsv(res, 'tip_payout_register', [
    ['id', 'Payout ID'], [(p) => p.gardener_id, 'Gardener ID'], [(p) => p.gardener?.name, 'Gardener'],
    [(p) => rupeeText(p.amount_paise), 'Amount (INR)'], ['amount_paise', 'Amount (paise)'], ['status', 'Status'],
    ['payment_method', 'Method'], ['payout_reference', 'Payment reference'],
    [(p) => istText(p.createdAt || p.created_at), 'Created (IST)'], [(p) => istText(p.approved_at), 'Approved (IST)'], [(p) => istText(p.paid_at), 'Paid (IST)'],
    ['initiated_by', 'Initiated by'], ['approved_by', 'Approved by'], ['failure_reason', 'Failure reason'],
    [(p) => (p.allocations || []).length, 'Tips (count)'],
    [(p) => (p.allocations || []).map((t) => `#${t.id}:${rupeeText(t.amount_paise)}`).join(' '), 'Tip allocations'],
  ], payouts);
}

// ── Refund (decision 9b) ─────────────────────────────────────────────────────
// Refundable: a successful tip not yet paid out (not in a PAID or PROCESSING
// payout, not on a PAID gardener statement); a captured payment held for
// review (never credited); or a refund that failed at the gateway (retry).
async function refundEligibility(tip) {
  const payout = tip.payout !== undefined ? tip.payout : (tip.payout_id ? await TipPayout.findByPk(tip.payout_id) : null);
  const retry = tip.status === 'refunded' && tip.refund_status === 'failed';
  const review = tip.status === 'pending' && tip.needs_review && !!tip.gateway_payment_id;
  if (!(tip.status === 'successful' || review || retry)) {
    return { ok: false, code: 400, err: 'TIP_NOT_REFUNDABLE', message: tip.status === 'refunded' ? 'This tip has already been refunded' : `Only a successful tip can be refunded (this one is '${tip.status}')` };
  }
  if (!tip.gateway_payment_id) return { ok: false, code: 400, err: 'TIP_NOT_REFUNDABLE', message: 'No gateway payment to refund' };
  if (payout?.status === 'paid') return { ok: false, code: 409, err: 'TIP_ALREADY_PAID_OUT', message: 'This tip has already been paid out to the gardener — it can no longer be refunded' };
  if (payout?.status === 'processing') return { ok: false, code: 409, err: 'TIP_PAYOUT_IN_PROGRESS', message: 'This tip is in a payout that is being processed — cancel or fail that payout first' };
  const ledger = tipLedger();
  if (ledger?.statementInfo && tip.status === 'successful') {
    const st = (await ledger.statementInfo([tip.id]))[tip.id];
    if (st?.statement_status === 'paid') return { ok: false, code: 409, err: 'TIP_ALREADY_PAID_OUT', message: `This tip was paid out with the ${st.period} statement — it can no longer be refunded` };
  }
  return { ok: true, kind: retry ? 'retry' : review ? 'review' : 'successful', payout };
}

// POST /admin/tips/:id/refund  (also mounted on /admin/tips/:id/reverse)
// Body: { reason (required), skip_gateway?: true, refund_reference? }
// Default: issues a real Razorpay refund of the full captured amount.
// skip_gateway + refund_reference records a refund already made in the
// Razorpay dashboard. The original row is kept; status → 'refunded'.
exports.adminRefundTip = async (req, res) => {
  try {
    const tip = await Tip.findByPk(req.params.id, { include: [{ model: TipPayout, as: 'payout' }] });
    if (!tip) return res.status(404).json({ success: false, message: 'Tip not found' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'A reason is required for a refund' });
    const el = await refundEligibility(tip);
    if (!el.ok) return res.status(el.code).json({ success: false, code: el.err, message: el.message });

    const skipGateway = req.body?.skip_gateway === true || req.body?.skip_gateway === 'true';
    const manualRef = String(req.body?.refund_reference || '').trim().slice(0, 64);
    if (skipGateway && !manualRef) return res.status(400).json({ success: false, message: 'refund_reference is required when recording a refund made outside the panel' });

    // Claim the refund so a double click can't refund twice.
    const [claimed] = await Tip.update({ refund_status: 'requested' }, {
      where: { id: tip.id, [Op.or]: [{ refund_status: null }, { refund_status: 'failed' }] },
    });
    if (!claimed) return res.status(409).json({ success: false, code: 'TIP_REFUND_IN_PROGRESS', message: 'A refund for this tip is already in progress' });

    const fromStatus = tip.status;
    const refundPaise = tip.captured_amount_paise || tip.amount_paise;
    let refund;
    if (skipGateway) {
      refund = { id: manualRef, status: 'processed', amount: refundPaise };
    } else {
      try {
        refund = await razorpay().payments.refund(tip.gateway_payment_id, {
          amount: refundPaise, speed: 'normal', receipt: `TIPREF-${tip.id}`,
          notes: { kind: 'tip', tip_id: String(tip.id), booking_id: String(tip.booking_id) },
        });
      } catch (e) {
        const msg = e?.error?.description || e?.message || 'gateway error';
        await Tip.update({ refund_status: 'failed' }, { where: { id: tip.id } });
        await audit({ tip_id: tip.id, actor_id: req.user.id, action: 'refund_failed', from_status: fromStatus, to_status: fromStatus, reason: `${reason} — gateway: ${msg}` });
        return res.status(502).json({ success: false, code: 'TIP_REFUND_GATEWAY_ERROR', message: `Razorpay refused the refund: ${msg}` });
      }
    }

    // Money is on its way back — reverse the gardener ledger (pay branch) and
    // free the tip from any not-yet-paid ad-hoc batch.
    let ledger = null, warning = null;
    if (fromStatus === 'successful') {
      const svc = tipLedger();
      if (svc?.reverseForRefund) {
        try {
          ledger = await svc.reverseForRefund(tip, req.user, reason);
          if (ledger && !ledger.ok) warning = ledger.message;
        } catch (e) { warning = e.message; }
      }
    }
    const detachFrom = el.payout && ['draft', 'approved'].includes(el.payout.status) ? el.payout : null;
    await tip.reload(); // a fast refund.processed webhook may already have landed
    await tip.update({
      status: 'refunded',
      refund_id: refund?.id || tip.refund_id || null,
      refund_status: refund?.status === 'processed' || tip.refund_status === 'processed' ? 'processed' : (refund?.status || 'pending'),
      refund_amount_paise: refund?.amount != null ? Number(refund.amount) : refundPaise,
      refunded_at: new Date(),
      ...(detachFrom ? { payout_id: null } : {}),
      ...(warning ? { needs_review: true, review_reason: `refunded_after_payout: ${warning}`.slice(0, 255) } : {}),
    });
    if (detachFrom) {
      const total = await Tip.sum('amount_paise', { where: { payout_id: detachFrom.id } });
      await detachFrom.update({ amount_paise: Number(total) || 0 });
      await audit({ payout_id: detachFrom.id, actor_id: req.user.id, action: 'payout_tip_removed', to_status: detachFrom.status, reason: `tip #${tip.id} refunded` });
    }
    await audit({ tip_id: tip.id, actor_id: req.user.id, action: skipGateway ? 'refund_recorded' : 'refunded', from_status: fromStatus, to_status: 'refunded', reason: `${reason} — refund ${refund?.id || '?'} (${rupeeText(refundPaise)} INR)` });
    res.json({
      success: true,
      message: `Refund of ₹${rupeeText(refundPaise)} ${skipGateway ? 'recorded' : 'issued'} — the tip no longer counts toward the gardener's payout`,
      data: {
        tip_id: tip.id, status: 'refunded', refund_id: tip.refund_id, refund_status: tip.refund_status, refund_amount_paise: tip.refund_amount_paise,
        ledger_reversed: !!ledger?.reversed, statement_id: ledger?.statement_id || null, removed_from_payout_id: detachFrom?.id || null,
        warning,
      },
    });
  } catch (err) { res.status(err.httpStatus || 500).json({ success: false, message: err.message }); }
};
