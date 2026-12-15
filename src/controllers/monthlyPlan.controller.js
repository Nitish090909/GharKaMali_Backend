// ─────────────────────────────────────────────────────────────────────────────
// Monthly plant-care booking (3-step flow). Public options + quote endpoints
// power the customer app and website; subscribe creates the subscription with
// the generated schedule frozen on it; the admin endpoints edit the matrix.
// ─────────────────────────────────────────────────────────────────────────────
const { Subscription, User, Payment, sequelize } = require('../models');
const monthly = require('../services/monthlyPlans.service');
const { todayIST } = require('../utils/time');

const fail = (res, status, message) => res.status(status).json({ success: false, message });

// GET /monthly-plans/options — tiers, eligible visit options, surcharge rate.
exports.getOptions = async (req, res) => {
  try {
    const m = await monthly.getMatrix();
    res.json({
      success: true,
      data: {
        matrix_version: m.version,
        weekend_surcharge: m.weekend_surcharge,
        gst_rate: m.gst_rate,
        tiers: m.tiers.map((t) => ({
          plants: t.plants,
          compost_kg: t.compost_kg,
          // keys present = eligible visit frequencies for this quantity
          prices: t.prices,
          visit_options: Object.keys(t.prices).map(Number).sort((a, b) => a - b),
        })),
      },
    });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /monthly-plans/quote { plants, visits, weekdays[], start_date?, coupon_code? }
// Pure calculation — public so the website can price before login.
exports.quote = async (req, res) => {
  try {
    const q = await monthly.quote(req.body || {});
    res.json({ success: true, data: q });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

// POST /monthly-plans/subscribe — authenticated customer checkout.
// Recomputes the quote server-side (never trusts client totals), creates the
// subscription as pending (razorpay) or active, claims the coupon atomically
// and freezes the generated schedule on the subscription row.
exports.subscribe = async (req, res) => {
  try {
    const {
      plants, visits, weekdays, start_date, coupon_code, date_overrides,
      zone_id, geofence_id,
      service_address, service_latitude, service_longitude,
      flat_no, building, area, landmark, city, state, pincode,
      payment_method, auto_renew,
    } = req.body || {};

    // Online checkout (Razorpay, optionally split with wallet) or straight from
    // the wallet. Nothing else may activate a plan.
    if (!['razorpay', 'wallet'].includes(payment_method)) {
      return fail(res, 400, 'Choose online payment or wallet to pay for the plan');
    }
    const hasCoords = Number.isFinite(parseFloat(service_latitude)) && Number.isFinite(parseFloat(service_longitude));
    if (!hasCoords && !(geofence_id || zone_id)) {
      return fail(res, 400, 'Service address location is required to check gardener availability');
    }

    const q = await monthly.quote({
      plants, visits, weekdays, start_date, coupon_code, date_overrides,
      geofence_id, zone_id, service_latitude, service_longitude,
    });
    // Spec: no checkout until every generated visit is feasible.
    if (!q.availability?.all_available) {
      const blocked = (q.availability?.dates || []).filter((d) => !d.available);
      return res.status(409).json({
        success: false,
        code: 'DATES_UNAVAILABLE',
        message: `Gardeners aren't available on ${blocked.map((d) => d.date).join(', ')}. Pick one of the suggested dates or another weekday.`,
        data: { availability: q.availability, quote: q },
      });
    }
    const pendingPayment = payment_method === 'razorpay';
    const plan = await monthly.ensureMatrixPlan();

    // Keep the address book fresh, like the legacy subscribe flow.
    try {
      const addressCtrl = require('./address.controller');
      await addressCtrl.smartSaveAddress(req.user.id, {
        flat_no, building, area, landmark, city, state, pincode,
        latitude: service_latitude, longitude: service_longitude,
        label: building || area || 'Home',
      });
    } catch { /* address saving must never block checkout */ }

    const activeZoneId = geofence_id || zone_id || null;
    const endDate = q.period_end;

    let subscription;
    try {
      subscription = await sequelize.transaction(async (t) => {
        if (q.coupon) {
          const [updateRes] = await sequelize.query(
            'UPDATE coupons SET usage_count = usage_count + 1 WHERE id = :id AND (usage_limit IS NULL OR usage_count < usage_limit)',
            { replacements: { id: q.coupon.id }, transaction: t }
          );
          if ((updateRes?.affectedRows ?? 0) === 0) {
            const e = new Error('This coupon has just reached its usage limit. Please remove it and try again.');
            e.httpStatus = 400;
            throw e;
          }
        }
        const created = await Subscription.create({
          customer_id: req.user.id,
          plan_id: plan.id,
          zone_id: activeZoneId,
          geofence_id: activeZoneId,
          status: pendingPayment ? 'pending' : 'active',
          start_date: q.start_date || todayIST(),
          end_date: endDate,
          auto_renew: auto_renew !== false,
          visits_total: q.visits,
          visits_used: 0,
          amount_paid: q.total,
          coupon_code: q.coupon ? q.coupon.code : null,
          discount_amount: q.discount,
          service_address,
          service_latitude,
          service_longitude,
          plant_count: q.plants,
          preferred_weekdays: q.weekdays,
          planned_dates: q.visit_dates,
          weekend_surcharge: q.weekend_surcharge,
          plan_snapshot: {
            matrix_version: q.matrix_version,
            plants: q.plants,
            visits: q.visits,
            compost_kg: q.compost_kg,
            base_price: q.base_price,
            weekend_surcharge: q.weekend_surcharge,
            weekend_surcharge_per_visit: q.weekend_surcharge_per_visit,
            gst_rate: q.gst_rate,
            gst: q.gst,
            total: q.total,
          },
        }, { transaction: t });

        // Wallet checkout: the full amount leaves the wallet in this same
        // transaction (throws 400 on insufficient balance → nothing is created).
        if (!pendingPayment) {
          const walletService = require('../services/wallet.service');
          await walletService.debit(req.user.id, Math.round(q.total * 100), {
            purposeType: 'subscription', purposeId: created.id,
            note: `Monthly plan — ${q.plants} plants, ${q.visits} visits`, transaction: t,
          });
          await Payment.create({
            user_id: req.user.id, subscription_id: created.id, geofence_id: activeZoneId,
            amount: q.total, wallet_applied: q.total, type: 'subscription', status: 'success',
            payment_method: 'wallet', transaction_id: `WALLET-SUB-${created.id}-${Date.now()}`,
            payment_for: `Subscription ${created.id}`,
          }, { transaction: t });
        }
        return created;
      });
    } catch (txErr) {
      if (txErr.httpStatus) return fail(res, txErr.httpStatus, txErr.message);
      throw txErr;
    }

    // Non-online payments activate immediately → schedule visits + notify now.
    if (!pendingPayment) {
      try { await monthly.scheduleSubscriptionVisits(subscription.id); }
      catch (e) { console.error('[monthlyPlans] scheduling failed:', e.message); }
      (async () => {
        try {
          const notificationService = require('../services/notification.service');
          const customer = await User.findByPk(req.user.id);
          await notificationService.notifyUser(req.user.id, {
            title: '🎉 Monthly Plan Activated',
            body: `Your ${q.plants}-plant monthly care plan (${q.visits} visits) is active. First visit: ${q.visit_dates[0]}.`,
            type: 'success',
            data: { subscription_id: subscription.id },
          });
          await notificationService.notifyAdmins({
            title: '💎 New Monthly Plan',
            body: `${customer.name} booked ${q.plants} plants, ${q.visits} visits/month.`,
            type: 'success',
            data: { subscription_id: subscription.id },
          });
          require('../services/financeMail').notifySubscription(subscription.id, payment_method || 'Wallet');
        } catch (e) { console.error('[monthlyPlans] notify failed:', e.message); }
      })();
    }

    res.status(201).json({
      success: true,
      message: pendingPayment ? 'Plan created — complete payment to activate' : 'Monthly plan activated',
      data: { subscription, quote: q },
    });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

// ── Admin ────────────────────────────────────────────────────────────────────
exports.getMatrixAdmin = async (req, res) => {
  try { res.json({ success: true, data: await monthly.getMatrix() }); }
  catch (err) { fail(res, 500, err.message); }
};

exports.saveMatrixAdmin = async (req, res) => {
  try {
    const next = await monthly.saveMatrix(req.body || {});
    try { await monthly.syncMatrixPlanCard(); } catch (e) { console.error('[monthlyPlans] card sync failed:', e.message); }
    res.json({ success: true, message: `Matrix saved (version ${next.version})`, data: next });
  } catch (err) { fail(res, err.status || 500, err.message); }
};
