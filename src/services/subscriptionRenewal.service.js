// ─────────────────────────────────────────────────────────────────────────────
// Monthly plan renewal — wallet first, autopay as backup.
//
// Timeline for a plan whose current period ends on E (next period starts E+1):
//   E+1 − NOTICE_DAYS  prepare: next month's dates generated from the saved
//                      plants/visits/weekday(s) at the CURRENT matrix price,
//                      availability-checked (busy days moved to the nearest
//                      open day). Customer is told the amount and whether the
//                      wallet covers it; if not, a recharge reminder goes to
//                      the app (push + inbox) and website (notification bell).
//   E+1 − CHARGE_DAYS  charge: wallet if the balance covers the full amount,
//                      otherwise the customer's autopay mandate. No wallet, no
//                      autopay → daily recharge reminder and retry.
//   up to E+1+GRACE    retries continue daily.
//   after grace        renewal expires; the plan ends and the customer is told.
//
// Renewals are only for matrix plans (plan_snapshot set) with auto_renew on.
// Every step is idempotent: one row per (subscription, period_start), and a
// row is attempted at most once a day unless forced (customer "Pay now").
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const {
  Subscription, SubscriptionRenewal, Payment, User, IssuedInvoice, sequelize,
} = require('../models');
const monthly = require('./monthlyPlans.service');
const walletService = require('./wallet.service');
const autopay = require('./autopay.service');
const { todayIST } = require('../utils/time');
const { addDays, tomorrowIST } = require('./availability.service');

const NOTICE_DAYS = 5;
const CHARGE_DAYS = 2;
const GRACE_DAYS = 3;

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const fmtDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const ymd = (d) => String(d).slice(0, 10);

const notify = (userId, payload) =>
  require('./notification.service').notifyUserEverywhere(userId, payload).catch((e) => console.error('[renewal] notify failed:', e.message));
const notifyOps = (payload) =>
  require('./notification.service').notifyAdmins(payload).catch(() => {});

const isRenewable = (sub) => sub && sub.status === 'active' && sub.auto_renew && sub.plan_snapshot
  && Array.isArray(sub.preferred_weekdays) && sub.preferred_weekdays.length;

// Next-month quote with busy days swapped for their nearest open alternative.
async function buildNextQuote(sub, periodStart) {
  const snap = sub.plan_snapshot || {};
  const base = {
    plants: snap.plants || sub.plant_count,
    visits: snap.visits || sub.visits_total,
    weekdays: sub.preferred_weekdays,
    start_date: periodStart,
    geofence_id: sub.geofence_id || sub.zone_id,
    service_latitude: sub.service_latitude,
    service_longitude: sub.service_longitude,
  };
  let q = await monthly.quote(base);
  const unavailable = [];
  if (q.availability?.checked && !q.availability.all_available) {
    const overrides = {};
    const used = new Set(q.visit_dates);
    for (const d of q.availability.dates) {
      if (d.available) continue;
      const alt = (d.alternatives || []).find((a) => !used.has(a));
      if (alt) { overrides[d.date] = alt; used.add(alt); } else unavailable.push(d.date);
    }
    if (Object.keys(overrides).length) q = await monthly.quote({ ...base, date_overrides: overrides });
  }
  return { q, unavailable };
}

async function walletSummary(userId, amount) {
  const balance = (await walletService.balancePaise(userId)) / 100;
  const mandate = await autopay.activeMandate(userId);
  return { balance, shortfall: Math.max(0, Math.round((amount - balance) * 100) / 100), mandate };
}

function rechargeMessage(row, { balance, shortfall, mandate }, chargeDate) {
  if (shortfall <= 0) {
    return {
      title: '🌿 Your monthly plan renews soon',
      body: `${rupees(row.amount)} will be paid from your wallet on ${fmtDate(chargeDate)} for visits from ${fmtDate(row.period_start)}.`,
      type: 'info',
      data: { type: 'subscription_renewal', screen: 'subscriptions', subscription_id: row.subscription_id },
    };
  }
  if (mandate) {
    return {
      title: '💳 Recharge your wallet',
      body: `Your plan renews for ${rupees(row.amount)}; your wallet has ${rupees(balance)}. Recharge by ${fmtDate(chargeDate)}, or we'll charge your ${mandate.method === 'card' ? 'card' : 'UPI'} autopay.`,
      type: 'warning',
      data: { type: 'wallet_recharge', screen: 'wallet', subscription_id: row.subscription_id, amount_needed: shortfall },
    };
  }
  return {
    title: '💳 Recharge your wallet to keep your visits',
    body: `Your monthly plan renews for ${rupees(row.amount)} but your wallet has ${rupees(balance)}. Add at least ${rupees(shortfall)} by ${fmtDate(chargeDate)} — or turn on autopay.`,
    type: 'warning',
    data: { type: 'wallet_recharge', screen: 'wallet', subscription_id: row.subscription_id, amount_needed: shortfall },
  };
}

// ── 1. Prepare upcoming renewals ─────────────────────────────────────────────
async function prepareUpcoming(today = todayIST()) {
  const horizon = addDays(today, NOTICE_DAYS - 1);
  const subs = await Subscription.findAll({
    where: { status: 'active', auto_renew: true, end_date: { [Op.between]: [addDays(today, -GRACE_DAYS), horizon] } },
  });
  let created = 0;
  for (const sub of subs) {
    if (!isRenewable(sub)) continue;
    const periodStart = addDays(ymd(sub.end_date), 1);
    if (await SubscriptionRenewal.findOne({ where: { subscription_id: sub.id, period_start: periodStart } })) continue;
    try {
      const { q, unavailable } = await buildNextQuote(sub, periodStart);
      const row = await SubscriptionRenewal.create({
        subscription_id: sub.id,
        customer_id: sub.customer_id,
        period_start: periodStart,
        period_end: monthly.periodEnd(periodStart),
        visit_dates: q.visit_dates,
        unavailable_dates: unavailable.length ? unavailable : null,
        amount: q.total,
        quote: {
          matrix_version: q.matrix_version, plants: q.plants, visits: q.visits, compost_kg: q.compost_kg,
          base_price: q.base_price, weekend_surcharge: q.weekend_surcharge,
          weekend_surcharge_per_visit: q.weekend_surcharge_per_visit, gst_rate: q.gst_rate, gst: q.gst, total: q.total,
          weekdays: q.weekdays,
        },
        status: 'scheduled',
      });
      created++;
      if (unavailable.length) {
        notifyOps({
          title: '⚠️ Renewal visit with no gardener capacity',
          body: `Subscription #${sub.id}: no gardener free on ${unavailable.join(', ')} (or nearby). Visit kept — please arrange cover.`,
          type: 'warning', data: { subscription_id: sub.id, renewal_id: row.id },
        });
      }
      const chargeDate = addDays(periodStart, -CHARGE_DAYS);
      const w = await walletSummary(sub.customer_id, q.total);
      await notify(sub.customer_id, rechargeMessage(row, w, chargeDate < today ? today : chargeDate));
      await row.update({ notice_sent_at: new Date(), reminder_sent_on: w.shortfall > 0 ? today : null });
    } catch (e) {
      if (e.name === 'SequelizeUniqueConstraintError') continue;
      console.error(`[renewal] prepare failed for subscription ${sub.id}:`, e.message);
      notifyOps({
        title: '⚠️ Monthly plan could not be renewed',
        body: `Subscription #${sub.id}: ${e.message}`, type: 'warning', data: { subscription_id: sub.id },
      });
    }
  }
  return { created };
}

// ── 2. Charge ────────────────────────────────────────────────────────────────
async function attempt(row, { force = false, today = todayIST() } = {}) {
  if (['paid', 'charging', 'expired', 'cancelled'].includes(row.status)) return { status: row.status };
  if (!force && row.last_attempt_at && ymd(new Date(new Date(row.last_attempt_at).getTime() + 330 * 60000).toISOString()) === today) {
    return { status: row.status, skipped: 'already tried today' };
  }
  const sub = await Subscription.findByPk(row.subscription_id);
  if (!sub || !sub.auto_renew || ['cancelled', 'paused'].includes(sub.status)) {
    await row.update({ status: 'cancelled', last_error: 'Plan cancelled or auto-renew turned off' });
    return { status: 'cancelled' };
  }
  const amount = Number(row.amount);
  const amountPaise = Math.round(amount * 100);
  const w = await walletSummary(row.customer_id, amount);
  await row.update({ attempts: (row.attempts || 0) + 1, last_attempt_at: new Date() });

  // a) Wallet covers it in full.
  if (w.shortfall <= 0) {
    let payment;
    try {
      payment = await sequelize.transaction(async (t) => {
        await walletService.debit(row.customer_id, amountPaise, {
          purposeType: 'subscription_renewal', purposeId: row.id,
          note: `Monthly plan renewal from ${row.period_start}`, transaction: t,
        });
        return Payment.create({
          user_id: row.customer_id, subscription_id: row.subscription_id, geofence_id: sub.geofence_id || null,
          amount, wallet_applied: amount, type: 'subscription', status: 'success', payment_method: 'wallet',
          transaction_id: `WALLET-RNW-${row.id}-${Date.now()}`, payment_for: `Renewal ${row.id} (subscription ${row.subscription_id})`,
          notes: JSON.stringify({ renewal_id: row.id }),
        }, { transaction: t });
      });
    } catch (e) {
      await row.update({ status: 'failed', last_error: e.message.slice(0, 250) });
      return { status: 'failed', error: e.message };
    }
    await fulfillRenewal(row.id, payment.id, 'wallet');
    return { status: 'paid', method: 'wallet' };
  }

  // b) Autopay mandate.
  if (w.mandate && amountPaise <= (w.mandate.max_amount_paise || autopay.maxAmountPaise())) {
    const user = await User.findByPk(row.customer_id);
    const notes = { purpose: 'subscription_renewal', renewal_id: String(row.id), subscription_id: String(row.subscription_id) };
    try {
      const r = await autopay.chargeRecurring({
        mandate: w.mandate, user, amountPaise,
        description: `GharKaMali monthly plan renewal (${fmtDate(row.period_start)})`, notes,
      });
      const payment = await Payment.create({
        user_id: row.customer_id, subscription_id: row.subscription_id, geofence_id: sub.geofence_id || null,
        amount, wallet_applied: 0, type: 'subscription', status: 'pending', payment_method: 'autopay',
        transaction_id: r.order_id, txn_id: r.razorpay_payment_id,
        payment_for: `Renewal ${row.id} (subscription ${row.subscription_id})`,
        notes: JSON.stringify({ renewal_id: row.id }),
      });
      await row.update({ status: 'charging', method: 'autopay', payment_id: payment.id, last_error: null });
      return { status: 'charging', method: 'autopay' };
    } catch (e) {
      await row.update({ status: 'failed', method: 'autopay', last_error: `Autopay: ${e.message}`.slice(0, 250) });
      await remind(row, w, today, true);
      return { status: 'failed', error: e.message };
    }
  }

  // c) Neither — remind and retry tomorrow.
  await row.update({
    status: 'failed',
    last_error: w.mandate ? 'Amount above autopay limit and wallet short' : 'Wallet balance short and no autopay',
  });
  await remind(row, w, today);
  return { status: 'failed', error: row.last_error };
}

async function remind(row, w, today, autopayFailed = false) {
  // A declined autopay charge is news in itself; plain reminders are one a day.
  if (!autopayFailed && ymd(row.reminder_sent_on || '') === today) return;
  const lastDay = addDays(ymd(row.period_start), GRACE_DAYS);
  const msg = autopayFailed
    ? {
      title: '⚠️ Autopay didn\'t go through',
      body: `We couldn't charge ${rupees(row.amount)} for your monthly plan. Recharge your wallet by ${fmtDate(lastDay)} to keep your visits.`,
      type: 'warning',
      data: { type: 'wallet_recharge', screen: 'wallet', subscription_id: row.subscription_id, amount_needed: w.shortfall },
    }
    : rechargeMessage(row, { ...w, mandate: null }, today > addDays(ymd(row.period_start), -CHARGE_DAYS) ? lastDay : addDays(ymd(row.period_start), -CHARGE_DAYS));
  await notify(row.customer_id, msg);
  await row.update({ reminder_sent_on: today });
}

async function chargeDue(today = todayIST()) {
  // A recurring charge Razorpay never confirmed within 3 days counts as failed.
  const stale = await SubscriptionRenewal.findAll({
    where: { status: 'charging', last_attempt_at: { [Op.lt]: new Date(Date.now() - 3 * 86400000) } },
  });
  for (const r of stale) await r.update({ status: 'failed', last_error: 'Autopay not confirmed in time' });

  const rows = await SubscriptionRenewal.findAll({
    where: {
      status: { [Op.in]: ['scheduled', 'failed'] },
      period_start: { [Op.between]: [addDays(today, -GRACE_DAYS), addDays(today, CHARGE_DAYS)] },
    },
    order: [['period_start', 'ASC']],
  });
  const results = [];
  for (const row of rows) {
    try { results.push({ id: row.id, ...(await attempt(row, { today })) }); }
    catch (e) { console.error(`[renewal] attempt ${row.id} failed:`, e.message); }
  }
  return results;
}

// ── 3. Expire overdue ────────────────────────────────────────────────────────
async function expireOverdue(today = todayIST()) {
  const rows = await SubscriptionRenewal.findAll({
    where: { status: { [Op.in]: ['scheduled', 'failed'] }, period_start: { [Op.lt]: addDays(today, -GRACE_DAYS) } },
  });
  for (const row of rows) {
    await row.update({ status: 'expired' });
    const sub = await Subscription.findByPk(row.subscription_id);
    if (sub && sub.status === 'active' && ymd(sub.end_date) < today) {
      await sub.update({ status: 'expired' });
      await notify(row.customer_id, {
        title: 'Your monthly plan has ended',
        body: 'We couldn\'t collect this month\'s payment, so the plan has stopped. Recharge your wallet and book again any time.',
        type: 'warning', data: { type: 'subscription_expired', screen: 'subscriptions', subscription_id: sub.id },
      });
      notifyOps({
        title: 'Monthly plan lapsed (unpaid renewal)',
        body: `Subscription #${sub.id} expired after the renewal grace period.`, type: 'info', data: { subscription_id: sub.id },
      });
    }
  }
  return { expired: rows.length };
}

// Paid late in the grace period: re-plan from tomorrow so no visit is in the
// past, with the same availability adjustment as a normal renewal.
async function replanFromTomorrow(row) {
  const sub = await Subscription.findByPk(row.subscription_id);
  const snap = row.quote || {};
  const weekdays = snap.weekdays || sub?.preferred_weekdays;
  const minDate = tomorrowIST();
  let dates = monthly.generateVisitDates({ visits: snap.visits, weekdays, start_date: minDate }).dates;
  const unavailable = [];
  try {
    const check = await require('./availability.service').checkSchedule({
      location: { geofence_id: sub.geofence_id || sub.zone_id, lat: sub.service_latitude, lng: sub.service_longitude },
      dates,
    });
    const used = new Set(dates);
    dates = dates.map((d) => {
      const r = check.dates.find((x) => x.date === d);
      if (!r || r.available) return d;
      const alt = (r.alternatives || []).find((a) => !used.has(a) && a >= minDate);
      if (alt) { used.add(alt); return alt; }
      unavailable.push(d);
      return d;
    }).sort();
  } catch (e) { console.error('[renewal] late re-plan availability check failed:', e.message); }
  return { dates, unavailable };
}

// ── Fulfilment ───────────────────────────────────────────────────────────────
async function fulfillRenewal(renewalId, paymentId, method) {
  const pre = await SubscriptionRenewal.findByPk(renewalId);
  if (!pre || pre.status === 'paid') return false;
  const minDate = tomorrowIST();
  const replan = (pre.visit_dates || []).some((d) => d < minDate) ? await replanFromTomorrow(pre) : null;

  const outcome = await sequelize.transaction(async (t) => {
    const row = await SubscriptionRenewal.findByPk(renewalId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!row || row.status === 'paid') return null;
    const sub = await Subscription.findByPk(row.subscription_id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!sub) return null;

    const dates = replan ? replan.dates : (Array.isArray(row.visit_dates) ? row.visit_dates : []);
    const lastDate = dates[dates.length - 1];
    const periodEnd = lastDate > ymd(row.period_end) ? lastDate : ymd(row.period_end);

    // Freeze what the subscription billed for the period being replaced — its
    // tax invoice was already issued and must keep printing these figures.
    const priorPeriod = {
      start_date: sub.start_date, end_date: sub.end_date,
      amount_paid: sub.amount_paid, coupon_code: sub.coupon_code, discount_amount: sub.discount_amount,
      plant_count: sub.plant_count, visits_total: sub.visits_total, plan_snapshot: sub.plan_snapshot,
    };

    await sub.update({
      status: 'active',
      start_date: row.period_start,
      end_date: periodEnd,
      planned_dates: dates,
      visits_total: dates.length,
      visits_used: 0,
      amount_paid: row.amount,
      coupon_code: null,
      discount_amount: 0,
      weekend_surcharge: row.quote?.weekend_surcharge || 0,
      plan_snapshot: row.quote,
      payment_id: paymentId ? String(paymentId) : sub.payment_id,
    }, { transaction: t });
    await row.update({
      status: 'paid', paid_at: new Date(), method, payment_id: paymentId || row.payment_id,
      visit_dates: dates, period_end: periodEnd, last_error: null, prior_period: priorPeriod,
      ...(replan ? { unavailable_dates: replan.unavailable.length ? replan.unavailable : null } : {}),
    }, { transaction: t });
    return { row, sub, dates };
  });
  if (!outcome) return false;
  // Money is in: mint this renewal's own GST invoice number (ONL series).
  try { await require('./invoiceNumber.service').getOrCreateInvoiceIssue('renewal', outcome.row.id); }
  catch (e) { console.error(`[renewal] invoice number for renewal ${outcome.row.id} failed:`, e.message); }
  if (replan?.unavailable.length) {
    notifyOps({
      title: '⚠️ Renewal visit with no gardener capacity',
      body: `Subscription #${outcome.sub.id} (paid late): no gardener free on ${replan.unavailable.join(', ')} (or nearby). Visit kept — please arrange cover.`,
      type: 'warning', data: { subscription_id: outcome.sub.id, renewal_id: outcome.row.id },
    });
  }

  try { await monthly.scheduleSubscriptionVisits(outcome.sub.id); }
  catch (e) { console.error('[renewal] visit scheduling failed:', e.message); }

  await notify(outcome.row.customer_id, {
    title: '✅ Monthly plan renewed',
    body: `${rupees(outcome.row.amount)} paid ${method === 'wallet' ? 'from your wallet' : 'by autopay'}. Next visits: ${outcome.dates.map(fmtDate).join(', ')}.`,
    type: 'success', data: { type: 'subscription_renewal', screen: 'subscriptions', subscription_id: outcome.sub.id },
  });
  try { require('./financeMail').notifySubscription(outcome.sub.id, method === 'wallet' ? 'Wallet (auto-renewal)' : 'Autopay (auto-renewal)'); } catch { /* best-effort */ }
  walletService.awardCashback(outcome.row.customer_id, Number(outcome.row.amount), 'subscription_renewal', outcome.row.id);
  return true;
}

// Razorpay reported the recurring charge failed.
async function onRecurringPaymentFailed(orderId, reason) {
  const payment = await Payment.findOne({ where: { transaction_id: orderId } });
  if (!payment || payment.status === 'success') return false;
  let renewalId = null;
  try { renewalId = JSON.parse(payment.notes || '{}').renewal_id; } catch { /* not ours */ }
  if (!renewalId) return false;
  await payment.update({ status: 'failed' });
  const row = await SubscriptionRenewal.findByPk(renewalId);
  if (!row || row.status === 'paid') return true;
  await row.update({ status: 'failed', last_error: `Autopay failed: ${reason || 'declined'}`.slice(0, 250) });
  const w = await walletSummary(row.customer_id, Number(row.amount));
  await remind(row, w, todayIST(), true);
  return true;
}

// Customer just recharged: settle any renewal already in its charge window.
async function onWalletTopup(userId) {
  const today = todayIST();
  const rows = await SubscriptionRenewal.findAll({
    where: {
      customer_id: userId, status: { [Op.in]: ['scheduled', 'failed'] },
      period_start: { [Op.between]: [addDays(today, -GRACE_DAYS), addDays(today, CHARGE_DAYS)] },
    },
  });
  for (const row of rows) {
    const w = await walletSummary(userId, Number(row.amount));
    if (w.shortfall <= 0) {
      try { await attempt(row, { force: true, today }); } catch (e) { console.error('[renewal] top-up attempt failed:', e.message); }
    }
  }
}

async function runDaily(today = todayIST()) {
  const prepared = await prepareUpcoming(today);
  const charged = await chargeDue(today);
  const expired = await expireOverdue(today);
  return { prepared, charged, expired };
}

// Upcoming / current renewal for a subscription, for the customer screens.
async function renewalStatus(sub) {
  const row = await SubscriptionRenewal.findOne({
    where: { subscription_id: sub.id, status: { [Op.in]: ['scheduled', 'charging', 'failed'] } },
    order: [['period_start', 'DESC']],
  });
  const amount = row ? Number(row.amount) : Number(sub.plan_snapshot?.total || sub.amount_paid || 0);
  const w = await walletSummary(sub.customer_id, amount);
  const shownMandate = w.mandate || await autopay.awaitingMandate(sub.customer_id);
  const history = await paidRenewals(sub.id);
  return {
    auto_renew: !!sub.auto_renew,
    renews_on: addDays(ymd(sub.end_date), 1),
    charge_on: addDays(addDays(ymd(sub.end_date), 1), -CHARGE_DAYS),
    amount,
    renewal: row ? {
      id: row.id, status: row.status, period_start: row.period_start, period_end: row.period_end,
      visit_dates: row.visit_dates, amount: Number(row.amount), method: row.method,
      last_error: autopay.customerSafe(row.last_error), attempts: row.attempts,
    } : null,
    wallet_balance: w.balance,
    shortfall: w.shortfall,
    autopay: autopay.publicView(shownMandate),
    // Paid renewals, newest first — each has its own tax invoice
    // (GET /renewals/:id/invoice).
    history,
  };
}

async function paidRenewals(subscriptionId, limit = 24) {
  const rows = await SubscriptionRenewal.findAll({
    where: { subscription_id: subscriptionId, status: 'paid' },
    order: [['period_start', 'DESC']], limit,
  });
  if (!rows.length) return [];
  const issued = await IssuedInvoice.findAll({
    where: { entity_type: 'renewal', entity_id: rows.map((r) => r.id) },
    attributes: ['entity_id', 'invoice_number'],
  });
  const numberOf = Object.fromEntries(issued.map((i) => [i.entity_id, i.invoice_number]));
  return rows.map((r) => ({
    id: r.id, period_start: r.period_start, period_end: r.period_end,
    amount: Number(r.amount), method: r.method, paid_at: r.paid_at,
    invoice_number: numberOf[r.id] || null,
    invoice_path: `/renewals/${r.id}/invoice`,
  }));
}

module.exports = {
  NOTICE_DAYS, CHARGE_DAYS, GRACE_DAYS,
  prepareUpcoming, chargeDue, expireOverdue, attempt, fulfillRenewal, onRecurringPaymentFailed, onWalletTopup,
  runDaily, renewalStatus, isRenewable, paidRenewals,
};
