const { User, Booking, Payment, Subscription, ServicePlan, Order } = require('../models');
const crypto = require('crypto');
const { dateRangeWhere } = require('../utils/dateRange');

// Get my payments
exports.getMyPayments = async (req, res) => {
  try {
    const payments = await Payment.findAll({
      where: { user_id: req.user.id },
      order: [['created_at', 'DESC']]
    });
    res.json({ success: true, data: payments });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Check payment status
exports.checkPaymentStatus = async (req, res) => {
  try {
    const { txnid } = req.params;
    const payment = await Payment.findOne({ where: { transaction_id: txnid } });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
    res.json({ success: true, data: payment });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Reschedule a booking (customer). Dispatch spec §14: the job re-enters
// dispatch; the gardener keeps it only if the new time still fits their
// schedule (and may then release it with no warning). With no gardener kept,
// the new slot must have a free eligible gardener (One-Time §4) or it is
// refused with alternatives.
exports.rescheduleBooking = async (req, res) => {
  try {
    const { booking_id, new_time } = req.body;
    // The validator may have turned the ISO date into a Date — normalise.
    const new_date = req.body.new_date instanceof Date ? req.body.new_date.toISOString().slice(0, 10) : String(req.body.new_date || '').slice(0, 10);
    const booking = await Booking.findOne({ where: { id: booking_id, customer_id: req.user.id } });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!['pending', 'assigned'].includes(booking.status)) {
      return res.status(400).json({ success: false, message: 'This visit can no longer be rescheduled. Please contact support.' });
    }
    if (new_date < require('../utils/time').todayIST()) {
      return res.status(400).json({ success: false, message: 'Please choose a date from today onwards' });
    }

    // Admin-blocked day: rescheduling onto it is closed too.
    const blockedDates = require('../services/blockedDates.service');
    const blockedDay = await blockedDates.isDateBlocked(new_date);
    if (blockedDay) {
      return res.status(400).json({ success: false, message: blockedDates.blockedMessage(blockedDay) });
    }

    const elig = require('../services/dispatchEligibility');
    const cfg = await require('../services/gardenerPolicy.service').getPolicy();
    const time = new_time ? `${String(new_time).slice(0, 5)}:00` : (booking.scheduled_time || '09:00:00');
    const probe = { ...booking.get({ plain: true }), scheduled_date: new_date, scheduled_time: time };
    const keeps = booking.gardener_id && !(await elig.checkGardener(booking.gardener_id, probe, cfg, 'accept'));
    if (!keeps) {
      const slot = await elig.slotOpen(probe, cfg);
      if (!slot.open) {
        return res.status(409).json({
          success: false, code: 'SLOT_UNAVAILABLE',
          message: 'No gardener is free at this time. Please choose another slot.',
          data: { alternatives: await elig.slotAlternatives(probe, cfg) },
        });
      }
    }

    const previous = { date: booking.scheduled_date, time: booking.scheduled_time };
    await booking.update({ scheduled_date: new_date, scheduled_time: time, dispatch_alerts: null });
    await require('../models').BookingLog.create({
      booking_id: booking.id, event_type: 'rescheduled', actor_id: req.user.id, actor_role: 'customer',
      meta: { previous, new: { date: new_date, time } }, description: `Rescheduled by customer to ${new_date} ${time.slice(0, 5)}`,
    }).catch(() => {});
    const outcome = await require('../services/dispatch.service').onRescheduled(booking, { previous });
    res.json({ success: true, message: 'Booking rescheduled successfully', data: { scheduled_date: new_date, scheduled_time: time, ...outcome } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Slot recheck right before payment (One-Time §4/§7): an unpaid one-time
// booking with no gardener must still have a free eligible gardener.
async function slotStillOpen(bookingId) {
  const b = await Booking.findByPk(bookingId);
  if (!b || b.booking_type !== 'ondemand' || b.gardener_id || b.payment_status === 'paid' || b.status !== 'pending') return { open: true };
  const elig = require('../services/dispatchEligibility');
  const cfg = await require('../services/gardenerPolicy.service').getPolicy();
  const slot = await elig.slotOpen(b, cfg);
  if (slot.open) return { open: true };
  return { open: false, booking: b, alternatives: await elig.slotAlternatives(b, cfg) };
}

// Check serviceability
exports.checkServiceability = async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat || req.query.latitude);
    const lng = parseFloat(req.query.lng || req.query.longitude);
    if (isNaN(lat) || isNaN(lng)) return res.status(400).json({ success: false, message: 'Latitude and longitude are required' });

    const { resolveGeofence } = require('../utils/geo');
    const zone = await resolveGeofence(lat, lng);

    if (!zone) {
      return res.json({ success: true, data: { serviceable: false, zone: null, zones: [] } });
    }

    res.json({ success: true, data: { serviceable: true, zone, zones: [zone] } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get all payments (Admin)
exports.getAllPayments = async (req, res) => {
  try {
    const { page = 1, limit = 20, status, search } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    if (status) where.status = status;
    if (search) {
      const { Op } = require('sequelize');
      where[Op.or] = ['txn_id', 'transaction_id', '$user.name$', '$user.phone$'].map((c) => ({ [c]: { [Op.like]: `%${search}%` } }));
    }

    const { count, rows } = await Payment.findAndCountAll({
      where,
      include: [{ model: User, as: 'user', attributes: ['id', 'name', 'phone'] }],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit
    });

    res.json({
      success: true,
      data: {
        items: rows,
        total: count,
        page: parseInt(page),
        pages: Math.ceil(count / limit)
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Wallet topup initiate
exports.walletTopup = async (req, res) => {
  try {
    const { amount, geofence_id } = req.body;
    if (!amount || amount < 1) return res.status(400).json({ success: false, message: 'Minimum topup is ₹1' });
    req.body.type = 'wallet_topup';
    req.body.amount = amount;
    req.body.geofence_id = geofence_id;
    return exports.createRazorpayOrder(req, res);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ─── RAZORPAY ─────────────────────────────────────────────────────────────────

function getRazorpay() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error('Razorpay is not configured (set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET).');
  }
  const Razorpay = require('razorpay');
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
}

// Authoritative amount for an entity (so the client can't tamper with totals).
async function entityAmount(type, id) {
  if (type === 'booking') { const b = await Booking.findByPk(id); return b ? parseFloat(b.total_amount) || 0 : 0; }
  if (type === 'subscription') {
    const s = await Subscription.findByPk(id, { include: [{ model: ServicePlan, as: 'plan' }] });
    return s ? parseFloat(s.amount_paid || (s.plan && s.plan.price)) || 0 : 0;
  }
  if (type === 'order') { const o = await Order.findByPk(id); return o ? parseFloat(o.total_amount) || 0 : 0; }
  if (type === 'booking_extra') {
    const e = await require('../models').BookingExtra.findByPk(id);
    return e ? parseFloat(e.total_amount) || 0 : 0;
  }
  return 0;
}

// Mark a single entity paid/active.
async function fulfillEntity(type, id, opts = {}) {
  if (type === 'booking_extra') {
    // Visit extra: applied to its booking exactly once (conditional flip in the
    // service). No invoice number of its own — the lines land on the booking's
    // invoice — and no separate finance mail / cashback.
    await require('../services/visitExtras.service').fulfill(id, opts);
    return;
  }
  if (type === 'booking') {
    // Conditional flip so the verify call and the webhook (which can both
    // land) announce the booking exactly once.
    const [flipped] = await Booking.update({ payment_status: 'paid' }, { where: { id, payment_status: { [require('sequelize').Op.ne]: 'paid' } } });
    // Store products bought with the visit: take them from stock now that the
    // money is real (idempotent per line; a short line alerts ops, never refuses).
    try { await require('../services/bookingPricing.service').commitBookingProducts(id); }
    catch (e) { console.error('[booking] product stock commit failed:', e.message); }
    if (flipped > 0) {
      // Booking confirmed / gardener alerts are held until the money is real.
      require('./booking.controller').announceBooking(id)
        .catch((e) => console.error('[booking] announce at fulfilment failed:', e.message));
    }
    // Paid on-demand bookings without a gardener enter wave dispatch now (the
    // engine itself no-ops for assigned/subscription/closed bookings).
    try { await require('../services/dispatch.service').startDispatch(id); }
    catch (e) { console.error('[dispatch] start at fulfilment failed:', e.message); }
  }
  else if (type === 'subscription') {
    await Subscription.update({ status: 'active' }, { where: { id } });
    // Matrix subscriptions carry their generated first-month dates — create
    // the visit bookings now that the money is real (idempotent, best-effort).
    try { await require('../services/monthlyPlans.service').scheduleSubscriptionVisits(id); }
    catch (e) { console.error('[monthlyPlans] visit scheduling at fulfilment failed:', e.message); }
  }
  else if (type === 'order') await Order.update({ payment_status: 'paid', status: 'processing' }, { where: { id } });

  // Mint the GST invoice number NOW that the money is real. Online entities are
  // created unpaid and deliberately skip mint-at-creation, so the sequence
  // number is only ever consumed by a successful payment. Best-effort: the
  // guarded download path re-mints if this hiccups.
  try { await require('../services/invoiceNumber.service').getOrCreateInvoiceIssue(type, id); }
  catch (e) { console.error(`[invoiceNumber] mint at fulfilment failed (${type} ${id}):`, e.message); }

  // Report the confirmed payment to finance (best-effort, never blocks fulfilment).
  notifyFinanceOfEntity(type, id);
  // Tiered wallet cashback on the entity's full value (idempotent, best-effort).
  awardEntityCashback(type, id);
}

exports.fulfillEntity = fulfillEntity;

// Wallet cashback for a now-paid entity — tier picked from the entity's own
// total, so the offer is per order/booking/subscription. Never throws.
async function awardEntityCashback(type, id) {
  try {
    const walletService = require('../services/wallet.service');
    let customerId = null, total = 0;
    if (type === 'booking') {
      const b = await Booking.findByPk(id, { attributes: ['customer_id', 'total_amount'] });
      if (b) { customerId = b.customer_id; total = parseFloat(b.total_amount) || 0; }
    } else if (type === 'subscription') {
      const s = await Subscription.findByPk(id, { include: [{ model: ServicePlan, as: 'plan' }] });
      if (s) { customerId = s.customer_id; total = parseFloat(s.amount_paid || (s.plan && s.plan.price)) || 0; }
    } else if (type === 'order') {
      const o = await Order.findByPk(id, { attributes: ['customer_id', 'total_amount'] });
      if (o) { customerId = o.customer_id; total = parseFloat(o.total_amount) || 0; }
    }
    if (customerId && total > 0) await walletService.awardCashback(customerId, total, type, id);
  } catch (e) { console.error('[wallet] entity cashback failed:', e.message); }
}

// Build + send the finance notification for a now-paid entity. Fire-and-forget.
async function notifyFinanceOfEntity(type, id) {
  try {
    const financeMail = require('../services/financeMail');
    if (type === 'booking')           await financeMail.notifyBooking(id, 'Razorpay (online)');
    else if (type === 'subscription') await financeMail.notifySubscription(id, 'Razorpay (online)');
    else if (type === 'order')        await financeMail.notifyOrder(id, 'Razorpay (online)');
  } catch (err) {
    console.error('[finance-email] notify failed:', err.message);
  }
}

// Reverse a still-unpaid entity: cancel it and undo any side-effects taken at
// creation time (product stock, coupon redemption). Guarded so it NEVER voids an
// entity that has already been paid/activated (race with a late webhook).
async function cancelEntity(type, id) {
  // Hand back the coupon redemption claimed at creation (bookings/subs/orders).
  const releaseCoupon = async (code) => {
    if (!code) return;
    const { sequelize } = require('../models');
    await sequelize.query(
      'UPDATE coupons SET usage_count = GREATEST(usage_count - 1, 0) WHERE code = :code',
      { replacements: { code } }
    );
  };
  if (type === 'booking') {
    // Only cancel while still unpaid; a paid booking is untouched.
    const b = await Booking.findByPk(id, { attributes: ['id', 'coupon_code'] });
    const [affected] = await Booking.update({ status: 'cancelled' }, { where: { id, payment_status: 'pending' } });
    if (affected) {
      await releaseCoupon(b?.coupon_code);
      await require('../services/bookingPricing.service').releaseBookingProducts(id).catch(() => {});
      notifyBookingVoided(id); // fire-and-forget
    }
  } else if (type === 'subscription') {
    // Online subs start 'pending'; only those get cancelled.
    const s = await Subscription.findByPk(id, { attributes: ['id', 'coupon_code'] });
    const [affected] = await Subscription.update({ status: 'cancelled' }, { where: { id, status: 'pending' } });
    if (affected) await releaseCoupon(s?.coupon_code);
  } else if (type === 'order') {
    const { Order: O, OrderItem, Product } = require('../models');
    const order = await O.findByPk(id);
    if (!order || order.payment_status === 'paid') return; // don't void a paid order
    // Restock everything this order had reserved.
    const items = await OrderItem.findAll({ where: { order_id: id } });
    for (const it of items) {
      await Product.increment('stock_quantity', { by: it.quantity, where: { id: it.product_id } });
    }
    await releaseCoupon(order.coupon_code);
    await order.update({ status: 'cancelled', payment_status: 'failed' });
  }
}

// Cancellation notifications for a booking voided by a failed/abandoned payment.
// Best-effort and fire-and-forget — never blocks or fails the void path.
async function notifyBookingVoided(bookingId) {
  try {
    const booking = await Booking.findByPk(bookingId);
    if (!booking || booking.status !== 'cancelled') return;
    const { notify } = require('../services/push.service');
    const notificationService = require('../services/notification.service');
    const reasonText = 'Payment was not completed';

    if (booking.gardener_id) {
      const gardener = await User.findByPk(booking.gardener_id, { attributes: ['id', 'fcm_token'] });
      if (gardener?.fcm_token) {
        await notify.jobCancelled(gardener.fcm_token, booking.booking_number, reasonText);
      }
      await notificationService.notifyUser(booking.gardener_id, {
        title: '❌ Job Cancelled',
        body: `Booking ${booking.booking_number} has been cancelled. Reason: ${reasonText}.`,
        type: 'warning',
        data: { booking_id: booking.id, booking_number: booking.booking_number, reason: reasonText }
      });
    }

    const customer = await User.findByPk(booking.customer_id, { attributes: ['id', 'fcm_token'] });
    if (customer?.fcm_token) {
      await notify.bookingCancelled(customer.fcm_token, booking.booking_number);
    }
    await notificationService.notifyUser(booking.customer_id, {
      title: 'Booking Cancelled',
      body: `Your booking ${booking.booking_number} was cancelled because the payment was not completed.`,
      type: 'info',
      data: { booking_id: booking.id, booking_number: booking.booking_number, reason: reasonText }
    });
  } catch (e) { console.error('[payment] cancel notify failed:', e.message); }
}

// Mark a pending payment paid and fulfill everything it covers. A combined-cart
// payment stores a JSON {fulfill:[{type,id},…]} list in `notes`. Idempotent —
// safe to call from both the verify endpoint and the webhook.
async function fulfillPayment(payment, gatewayResponse) {
  if (payment.status === 'success') return; // already fulfilled
  // Conditional flip: the verify call and the webhook can land together; only
  // the caller that flips the row fulfils (no double wallet debit).
  const [flipped] = await Payment.update({
    status: 'success',
    txn_id: gatewayResponse?.razorpay_payment_id || payment.txn_id,
    gateway_response: gatewayResponse || null
  }, { where: { id: payment.id, status: { [require('sequelize').Op.ne]: 'success' } } });
  if (!flipped) return;
  payment.status = 'success';

  const walletService = require('../services/wallet.service');

  // Visit extra (extra plants / time during a one-time visit): debit the
  // wallet share quoted at order time, then apply the extra to its booking.
  if (payment.type === 'booking_extra') {
    const extraId = parseInt(String(payment.notes || '').split(':')[1], 10);
    const walletApplied = Number(payment.wallet_applied) || 0;
    if (walletApplied > 0) {
      try {
        await walletService.debit(payment.user_id, Math.round(walletApplied * 100), {
          purposeType: 'booking_extra', purposeId: extraId || payment.id,
          note: `Paid towards ${payment.payment_for || 'visit extra'}`, allowPartial: true,
        });
      } catch (e) { console.error('[wallet] visit-extra split debit failed:', e.message); }
    }
    if (extraId) {
      await fulfillEntity('booking_extra', extraId, {
        paymentRef: gatewayResponse?.razorpay_payment_id || payment.transaction_id,
        walletAmount: walletApplied, source: gatewayResponse?.source || 'razorpay',
      });
    }
    return;
  }

  if (payment.type === 'wallet_topup') {
    // Ledger credit (never expires). Idempotent: unique on (type, source) so a
    // verify+webhook race can't credit twice.
    try {
      await walletService.credit(payment.user_id, {
        type: 'topup',
        amountPaise: Math.round(Number(payment.amount) * 100),
        sourceType: 'payment', sourceId: payment.id,
        note: `Wallet top-up of ₹${payment.amount}`,
      });
    } catch (e) {
      if (e?.name !== 'SequelizeUniqueConstraintError') throw e;
    }
    // A recharge may be what an overdue plan renewal was waiting for.
    require('../services/subscriptionRenewal.service').onWalletTopup(payment.user_id)
      .catch((e) => console.error('[renewal] top-up hook failed:', e.message));
    return;
  }

  // Monthly-plan renewal charged on autopay: renew the plan, nothing else.
  let renewalId = null;
  try { renewalId = payment.notes && JSON.parse(payment.notes).renewal_id; } catch (_) { /* not JSON */ }
  if (renewalId) {
    await require('../services/subscriptionRenewal.service').fulfillRenewal(renewalId, payment.id, 'autopay');
    return;
  }

  // Split payment: the wallet share quoted at checkout is debited now, at the
  // moment the gateway payment is confirmed (never on a failed payment).
  const walletApplied = Number(payment.wallet_applied) || 0;
  if (walletApplied > 0) {
    try {
      await walletService.debit(payment.user_id, Math.round(walletApplied * 100), {
        purposeType: payment.type === 'order' ? 'order' : payment.type,
        purposeId: payment.booking_id || payment.subscription_id || payment.id,
        note: `Paid towards ${payment.payment_for || 'order'}`,
        allowPartial: true, // expiry mid-checkout: debit what's left, never block fulfillment
      });
    } catch (e) { console.error('[wallet] split-payment debit failed:', e.message); }
  }

  // Combined cart: fulfill the whole list.
  let fulfillList = null;
  try { const p = payment.notes && JSON.parse(payment.notes); if (p && Array.isArray(p.fulfill)) fulfillList = p.fulfill; } catch (_) { /* not JSON */ }
  if (fulfillList) {
    for (const e of fulfillList) { if (e && e.type && e.id) await fulfillEntity(e.type, e.id); }
    return;
  }

  // Single-entity payment.
  if (payment.booking_id) await fulfillEntity('booking', payment.booking_id);
  if (payment.subscription_id) await fulfillEntity('subscription', payment.subscription_id);
  if (payment.type === 'order' && payment.notes && String(payment.notes).startsWith('order:')) {
    const oid = parseInt(String(payment.notes).split(':')[1]);
    if (oid) await fulfillEntity('order', oid);
  }
}

// 1) Create a Razorpay order; returns the data the client needs to open checkout.
// Accepts either a single entity (type + booking_id/subscription_id/order_id)
// or a combined `fulfill` list (whole cart) — amounts are always summed
// server-side so the total can't be tampered with.
exports.createRazorpayOrder = async (req, res) => {
  try {
    const { type, booking_id, subscription_id, order_id, geofence_id, fulfill } = req.body;
    const booking_extra_id = parseInt(req.body.booking_extra_id, 10) || null;
    let extraBookingId = null; // visit extra: the booking it belongs to
    let amount = 0;
    let productinfo = 'GharKaMali';
    let notes = null;
    const combined = Array.isArray(fulfill) && fulfill.length > 0;
    // A visit extra is paid on its own (ownership + expiry are checked below);
    // never as a cart line, never as a free-amount payment.
    if (combined && fulfill.some((e) => e && e.type === 'booking_extra')) {
      return res.status(400).json({ success: false, message: 'Pay a visit extra on its own (type booking_extra)' });
    }
    if (!combined && type === 'booking_extra' && !booking_extra_id) {
      return res.status(400).json({ success: false, message: 'booking_extra_id is required' });
    }

    // A booking whose price was revised by ops (booking-specific surcharge)
    // can't be paid until the customer accepts the new total.
    const bookingIds = combined ? fulfill.filter((e) => e && e.type === 'booking').map((e) => e.id) : (type === 'booking' && booking_id ? [booking_id] : []);
    for (const bid of bookingIds) await require('../services/bookingPricing.service').assertBookingPayable(bid);

    if (combined) {
      // Combined cart — sum the authoritative amount of every entity.
      for (const e of fulfill) {
        if (e && e.type && e.id) amount += await entityAmount(e.type, e.id);
      }
      productinfo = `Cart (${fulfill.length} item${fulfill.length > 1 ? 's' : ''})`;
      notes = JSON.stringify({ fulfill });
    } else if (type === 'booking' && booking_id) {
      amount = await entityAmount('booking', booking_id); productinfo = `Booking ${booking_id}`;
    } else if (type === 'subscription' && subscription_id) {
      amount = await entityAmount('subscription', subscription_id); productinfo = `Subscription ${subscription_id}`;
    } else if (type === 'booking_extra') {
      const { extra } = await require('../services/visitExtras.service').payableExtra(booking_extra_id, null, req.user.id);
      amount = parseFloat(extra.total_amount) || 0; productinfo = `Visit extra ${extra.id}`; notes = `booking_extra:${extra.id}`;
      extraBookingId = extra.booking_id;
    } else if (type === 'order' && order_id) {
      amount = await entityAmount('order', order_id); productinfo = `Order ${order_id}`; notes = `order:${order_id}`;
    } else {
      amount = parseFloat(req.body.amount) || 0; // wallet_topup
    }
    if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Invalid payment amount' });

    // Revalidate the slot of every booking being paid for.
    for (const bid of bookingIds.filter(Boolean)) {
      const chk = await slotStillOpen(bid);
      if (!chk.open) {
        return res.status(409).json({
          success: false, code: 'SLOT_UNAVAILABLE',
          message: `The slot for booking ${chk.booking.booking_number} is no longer available. Please reschedule it to another slot before paying.`,
          data: { booking_id: chk.booking.id, alternatives: chk.alternatives },
        });
      }
    }

    const user = await User.findByPk(req.user.id);

    // Wallet at checkout: `use_wallet: true` pays as much as the wallet covers;
    // Razorpay only charges the remainder. The wallet share is computed from
    // credits still valid 2h out (so nothing expires mid-checkout) and is
    // debited only at fulfillment — a failed/abandoned payment costs nothing.
    const useWallet = (req.body.use_wallet === true || req.body.use_wallet === 'true' || req.body.use_wallet === 1)
      && (combined ? 'cart' : type) !== 'wallet_topup';
    let walletApplied = 0;
    if (useWallet) {
      const walletService = require('../services/wallet.service');
      const balPaise = await walletService.balancePaise(req.user.id, { bufferMs: 2 * 60 * 60 * 1000 });
      walletApplied = Math.min(balPaise / 100, amount);
      // Razorpay needs at least ₹1 — shave the wallet share rather than fail.
      if (walletApplied < amount && amount - walletApplied < 1) walletApplied = Math.max(0, amount - 1);
      walletApplied = Math.floor(walletApplied * 100) / 100;
    }

    // Wallet covers everything → no gateway at all. Debit strictly (throws 400
    // if the balance changed underneath), record a successful wallet Payment
    // and fulfill immediately. The client skips Checkout on `wallet_paid`.
    if (walletApplied >= amount) {
      const walletService = require('../services/wallet.service');
      const purposeType = combined ? 'cart' : (type === 'order' ? 'order' : type);
      const purposeId = (type === 'booking_extra' ? booking_extra_id : null) || booking_id || subscription_id || order_id || null;
      try {
        await walletService.debit(req.user.id, Math.round(amount * 100), {
          purposeType, purposeId, note: `Paid towards ${productinfo}`,
        });
      } catch (e) {
        if (e.httpStatus) return res.status(e.httpStatus).json({ success: false, message: e.message });
        throw e;
      }
      const payment = await Payment.create({
        user_id: req.user.id,
        booking_id: (!combined && (extraBookingId || booking_id)) || null,
        subscription_id: (!combined && subscription_id) || null,
        geofence_id: geofence_id || null,
        amount,
        wallet_applied: amount,
        type: combined ? 'order' : (type || 'order'),
        status: 'success',
        payment_method: 'wallet',
        transaction_id: `WALLET-${Date.now()}-${req.user.id}`,
        payment_for: productinfo,
        notes
      });
      // Fulfill everything this payment covers (same shapes as fulfillPayment).
      if (combined) {
        for (const e of fulfill) { if (e && e.type && e.id) await fulfillEntity(e.type, e.id); }
      } else if (type === 'booking' && booking_id) await fulfillEntity('booking', booking_id);
      else if (type === 'subscription' && subscription_id) await fulfillEntity('subscription', subscription_id);
      else if (type === 'order' && order_id) await fulfillEntity('order', order_id);
      else if (type === 'booking_extra') await fulfillEntity('booking_extra', booking_extra_id, { paymentRef: payment.transaction_id, walletAmount: amount, source: 'wallet' });
      return res.json({
        success: true,
        data: { wallet_paid: true, wallet_applied: amount, amount: 0, payment_id: payment.id, description: productinfo }
      });
    }

    const instance = getRazorpay();
    const rzpOrder = await instance.orders.create({
      amount: Math.round((amount - walletApplied) * 100), // paise — gateway charges the post-wallet remainder
      currency: 'INR',
      receipt: `GKM-${Date.now()}`,
      notes: { user_id: String(req.user.id), type: combined ? 'cart' : (type || 'order') }
    });

    await Payment.create({
      user_id: req.user.id,
      booking_id: (!combined && (extraBookingId || booking_id)) || null,
      subscription_id: (!combined && subscription_id) || null,
      geofence_id: geofence_id || null,
      amount,
      wallet_applied: walletApplied,
      type: combined ? 'order' : (type || 'order'),
      status: 'pending',
      payment_method: 'razorpay',
      transaction_id: rzpOrder.id, // Razorpay order id — our lookup key on verify/webhook
      payment_for: productinfo,
      notes
    });
    if (type === 'booking_extra' && !combined) {
      await require('../models').BookingExtra.update(
        { razorpay_order_id: rzpOrder.id, wallet_amount: walletApplied },
        { where: { id: booking_extra_id, status: 'pending_payment' } });
    }

    res.json({
      success: true,
      data: {
        key_id: process.env.RAZORPAY_KEY_ID,
        order_id: rzpOrder.id,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency,
        wallet_applied: walletApplied,
        name: 'GharKaMali',
        description: productinfo,
        prefill: { name: user?.name || '', email: user?.email || '', contact: user?.phone || '' }
      }
    });
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, message: err.message, ...(err.body || {}) });
    res.status(500).json({ success: false, message: err.message });
  }
};

// 2) Verify the signature returned by Razorpay Checkout, then fulfill.
exports.verifyRazorpayPayment = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }
    const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
      .update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    if (expected !== razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Payment signature verification failed' });
    }
    const payment = await Payment.findOne({ where: { transaction_id: razorpay_order_id } });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment record not found' });
    if (payment.user_id !== req.user.id) return res.status(403).json({ success: false, message: 'This payment does not belong to you' });

    await fulfillPayment(payment, { razorpay_order_id, razorpay_payment_id, razorpay_signature });
    res.json({ success: true, message: 'Payment verified', data: { payment_id: razorpay_payment_id, type: payment.type } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// 2b) Cancel a still-pending payment (user dismissed Checkout) and void every
// entity it covers, so an unpaid order/booking/subscription is never left
// lingering in "pending". Idempotent and ownership-checked. A genuinely paid
// payment is refused (409) and a late webhook can still fulfill normally.
exports.cancelRazorpayPayment = async (req, res) => {
  try {
    const lookupId = req.body.razorpay_order_id || req.body.order_id;
    if (!lookupId) return res.status(400).json({ success: false, message: 'Missing razorpay_order_id' });
    const payment = await Payment.findOne({ where: { transaction_id: lookupId } });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
    if (payment.user_id !== req.user.id) return res.status(403).json({ success: false, message: 'This payment does not belong to you' });
    if (payment.status === 'success') return res.status(409).json({ success: false, message: 'Payment already completed — cannot cancel' });
    if (payment.status === 'failed') return res.json({ success: true, message: 'Already cancelled' }); // idempotent

    await payment.update({ status: 'failed' });

    // A visit extra's checkout was dismissed: the VISIT is untouched (never
    // cancelEntity('booking') here). The customer's own extra is cancelled; a
    // gardener's request goes back to `requested`.
    if (payment.type === 'booking_extra') {
      const extraId = parseInt(String(payment.notes || '').split(':')[1], 10);
      if (extraId) await require('../services/visitExtras.service').onCheckoutDismissed(extraId, lookupId);
      return res.json({ success: true, message: 'Payment cancelled' });
    }

    // Void everything this payment covered — same shape as fulfillPayment.
    let fulfillList = null;
    try { const p = payment.notes && JSON.parse(payment.notes); if (p && Array.isArray(p.fulfill)) fulfillList = p.fulfill; } catch (_) { /* not JSON */ }
    if (fulfillList) {
      for (const e of fulfillList) { if (e && e.type && e.id) await cancelEntity(e.type, e.id); }
    } else {
      if (payment.booking_id) await cancelEntity('booking', payment.booking_id);
      if (payment.subscription_id) await cancelEntity('subscription', payment.subscription_id);
      if (payment.type === 'order' && payment.notes && String(payment.notes).startsWith('order:')) {
        const oid = parseInt(String(payment.notes).split(':')[1]);
        if (oid) await cancelEntity('order', oid);
      }
    }
    res.json({ success: true, message: 'Payment cancelled' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// 3) Webhook — Razorpay's authoritative server-to-server confirmation (reliable
// even if the user closes the tab). Signature-verified against the raw body.
exports.razorpayWebhook = async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) return res.status(500).json({ success: false, message: 'Webhook secret not configured' });
    const signature = req.headers['x-razorpay-signature'];
    const raw = req.rawBody || Buffer.from(JSON.stringify(req.body));
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (expected !== signature) return res.status(400).json({ success: false, message: 'Invalid webhook signature' });

    const event = req.body.event;
    const entity = req.body.payload && req.body.payload.payment && req.body.payload.payment.entity;

    // Autopay mandate lifecycle (UPI tokens confirm asynchronously).
    if (event && event.startsWith('token.')) {
      const token = req.body.payload?.token?.entity;
      try { await require('../services/autopay.service').onTokenEvent(event, token); }
      catch (e) { console.error('[webhook] token event failed:', e.message); }
      return res.json({ success: true });
    }
    // A recurring renewal charge was declined.
    if (event === 'payment.failed' && entity && entity.order_id) {
      try {
        await require('../services/subscriptionRenewal.service')
          .onRecurringPaymentFailed(entity.order_id, entity.error_description || entity.error_reason);
      } catch (e) { console.error('[webhook] renewal failure handling failed:', e.message); }
      // …or a gardener TIP attempt failed (no-op for any other order).
      try { await require('./tip.controller').failTipByOrderId(entity.order_id, entity); }
      catch (e) { console.error('[webhook] tip failure handling failed:', e.message); }
      return res.json({ success: true });
    }
    // Refund lifecycle — only tips issue gateway refunds today.
    if (event && event.startsWith('refund.')) {
      try { await require('./tip.controller').onRefundEvent(event, req.body.payload?.refund?.entity); }
      catch (e) { console.error('[webhook] refund event failed:', e.message); }
      return res.json({ success: true });
    }

    if ((event === 'payment.captured' || event === 'order.paid') && entity && entity.order_id) {
      const payment = await Payment.findOne({ where: { transaction_id: entity.order_id } });
      const autopaySetup = !payment
        && await require('../services/autopay.service').onSetupPaymentCaptured(entity.order_id, entity.id).catch(() => false);
      if (payment) {
        await fulfillPayment(payment, { razorpay_order_id: entity.order_id, razorpay_payment_id: entity.id, source: 'webhook' });
      } else if (autopaySetup) {
        // ₹1 autopay authorisation — handled above.
      } else {
        // Not a Payment order — may be a gardener TIP (separate ledger).
        try {
          await require('./tip.controller').fulfillTipByOrderId(entity.order_id, entity.id, entity);
        } catch (e) { console.error('[webhook] tip fulfillment failed:', e.message); }
      }
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
