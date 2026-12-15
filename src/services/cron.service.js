const cron = require('node-cron');
const { Op } = require('sequelize');
const moment = require('moment');
const {
  Subscription, Booking, GardenerProfile, RewardPenalty,
  User, ServiceZone, ServicePlan, PriceHikeSchedule, PriceHikeLog
} = require('../models');
const { sendWhatsApp, templates } = require('./otp.service');

// ── 1. Check expired subscriptions — daily at midnight ──────────────────────
cron.schedule('0 0 * * *', async () => {
  console.log('[CRON] Checking expired subscriptions...');
  try {
    const candidates = await Subscription.findAll({
      where: { status: 'active', end_date: { [Op.lt]: new Date() } }
    });
    // Auto-renewing monthly (matrix) plans are owned by the renewal engine,
    // which keeps them alive through the payment grace period.
    const { isRenewable } = require('./subscriptionRenewal.service');
    const expired = candidates.filter((s) => !isRenewable(s));
    for (const sub of expired) {
      await sub.update({ status: 'expired' });
      const customer = await User.findByPk(sub.customer_id);
      if (customer) {
        await sendWhatsApp(
          customer.phone,
          `🌿 *GharKaMali*\nHi ${customer.name}! Your subscription has expired. Renew to continue enjoying our services! 🌱`
        );
      }
    }
    console.log(`[CRON] Marked ${expired.length} subscriptions as expired`);
  } catch (err) {
    console.error('[CRON] Subscription expiry error:', err.message);
  }
});

// ── 2. (removed 16 Dec 2026) The old weekly reward/penalty job (₹100/₹75
// penalties, ₹200/₹250 bonuses on total_earnings) contradicted Gardener Policy
// v1.1: the only deduction is the rating rule (8.1), cancellations carry no
// money penalty, and pay is accrued in the earnings ledger.

// ── 3. Send tomorrow's booking reminders — daily at 8PM ─────────────────────
cron.schedule('0 20 * * *', async () => {
  console.log('[CRON] Sending tomorrow reminders...');
  try {
    const tomorrow = moment().add(1, 'day').format('YYYY-MM-DD');
    const bookings = await Booking.findAll({
      where: { scheduled_date: tomorrow, status: { [Op.in]: ['assigned', 'pending'] } },
      include: [{ model: User, as: 'customer' }, { model: User, as: 'gardener' }]
    });
    for (const b of bookings) {
      if (b.customer) {
        await sendWhatsApp(
          b.customer.phone,
          `🌿 *GharKaMali*\nReminder: Your garden visit is tomorrow (${tomorrow}). Gardener: ${b.gardener?.name || 'being assigned'}. Be available to share OTP! 🌱`
        );
      }
    }
    console.log(`[CRON] Sent ${bookings.length} reminders`);
  } catch (err) {
    console.error('[CRON] Reminder error:', err.message);
  }
});

// ── 4. Auto price-hike — check scheduled hikes every day at 2AM ─────────────
cron.schedule('0 2 * * *', async () => {
  console.log('[CRON] Checking scheduled price hikes...');
  try {
    const due = await PriceHikeSchedule.findAll({
      where: {
        is_applied: false,
        scheduled_at: { [Op.lte]: new Date() }
      }
    });

    for (const schedule of due) {
      const { percentage, reason, zone_ids, plan_ids, created_by } = schedule;
      const results = [];

      if (zone_ids && zone_ids.length > 0) {
        for (const zid of zone_ids) {
          const zone = await ServiceZone.findByPk(zid);
          if (zone) {
            const newPrice = parseFloat((zone.base_price * (1 + percentage / 100)).toFixed(2));
            await PriceHikeLog.create({
              zone_id: zid, old_price: zone.base_price, new_price: newPrice,
              hike_percentage: percentage, reason: reason || 'Scheduled auto hike',
              applied_by: created_by
            });
            await zone.update({ base_price: newPrice });
            results.push(`Zone ${zone.name}: ₹${zone.base_price} → ₹${newPrice}`);
          }
        }
      }

      if (plan_ids && plan_ids.length > 0) {
        for (const pid of plan_ids) {
          const plan = await ServicePlan.findByPk(pid);
          if (plan) {
            const newPrice = parseFloat((plan.price * (1 + percentage / 100)).toFixed(2));
            await PriceHikeLog.create({
              plan_id: pid, old_price: plan.price, new_price: newPrice,
              hike_percentage: percentage, reason: reason || 'Scheduled auto hike',
              applied_by: created_by
            });
            await plan.update({ price: newPrice });
            results.push(`Plan ${plan.name}: ₹${plan.price} → ₹${newPrice}`);
          }
        }
      }

      await schedule.update({ is_applied: true, applied_at: new Date() });
      console.log(`[CRON] Applied scheduled price hike "${schedule.name}": ${results.join(', ')}`);
    }

    if (due.length === 0) console.log('[CRON] No price hikes due today');
  } catch (err) {
    console.error('[CRON] Price hike error:', err.message);
  }
});

// ── 5. (removed 16 Dec 2026) The old 30-minute "auto-reassign orphaned
// bookings" job handed any accepted job untouched for 2h to the first available
// gardener — no zone/eligibility check, original gardener not told. Accepted
// jobs are now owned by wave dispatch (dispatch.service) and ops.

// ── 6. Mark failed visits (customer unavailable) — check every hour ──────────
cron.schedule('0 * * * *', async () => {
  try {
    const oneHourAgo = moment().subtract(60, 'minutes').toDate();
    // Bookings where gardener marked 'arrived' but OTP still not verified after 45 min
    const stuck = await Booking.findAll({
      where: {
        status: 'arrived',
        gardener_arrived_at: { [Op.lt]: moment().subtract(45, 'minutes').toDate() },
        otp_verified: false
      }
    });

    for (const booking of stuck) {
      await booking.update({ status: 'failed' });
      const customer = await User.findByPk(booking.customer_id);
      const gardener = await User.findByPk(booking.gardener_id);
      if (customer) {
        await sendWhatsApp(
          customer.phone,
          `⚠️ *GharKaMali*\nYour gardener waited at your location for ${booking.booking_number} but couldn't start the visit. Please reschedule or contact support.`
        );
      }
      if (gardener) {
        await sendWhatsApp(
          gardener.phone,
          `ℹ️ *GharKaMali*\nBooking ${booking.booking_number} has been marked as failed as OTP was not verified within 45 minutes.`
        );
      }
    }
    if (stuck.length > 0) console.log(`[CRON] Marked ${stuck.length} visits as failed (customer unavailable)`);
  } catch (err) {
    console.error('[CRON] Failed visit mark error:', err.message);
  }
});

console.log('✅ All cron jobs initialized (6 scheduled tasks)');

// ── 7. SLA breach detection — every hour ─────────────────────────────────────
cron.schedule('0 * * * *', async () => {
  try {
    const { SLABreach, SLAConfig, GardenerProfile } = require('../models');
    const config = await SLAConfig.findOne({ where: { is_active: true } }) || { max_arrival_delay_mins: 30 };
    const now = moment();

    // Breach type 1: Assigned bookings where scheduled time passed but still no en_route
    const lateStart = await Booking.findAll({
      where: {
        status: 'assigned',
        scheduled_date: { [Op.lte]: now.format('YYYY-MM-DD') },
      },
      include: [{ model: User, as: 'customer' }, { model: User, as: 'gardener' }]
    });

    for (const b of lateStart) {
      const scheduledAt = moment(`${b.scheduled_date} ${b.scheduled_time || '09:00:00'}`);
      const delayMins = now.diff(scheduledAt, 'minutes');

      if (delayMins > (config.max_arrival_delay_mins || 30)) {
        // Check not already logged
        const exists = await SLABreach.findOne({ where: { booking_id: b.id, breach_type: 'late_arrival', is_resolved: false } });
        if (!exists) {
          const breach = await SLABreach.create({
            booking_id: b.id, gardener_id: b.gardener_id,
            breach_type: 'late_arrival', expected_by: scheduledAt.toDate(),
            detected_at: new Date(), delay_minutes: delayMins
          });

          // Notify supervisor
          if (b.gardener_id) {
            const profile = await GardenerProfile.findOne({ where: { user_id: b.gardener_id } });
            if (profile?.supervisor_id) {
              const sup = await User.findByPk(profile.supervisor_id);
              if (sup) {
                await sendWhatsApp(sup.phone,
                  `🚨 *SLA Breach — GharKaMali*\nBooking ${b.booking_number} is ${delayMins} minutes late.\nGardener: ${b.gardener?.name || 'Unknown'}\nCustomer: ${b.customer?.name || 'Unknown'}\nPlease investigate immediately.`
                );
                await breach.update({ supervisor_notified: true });
              }
            }
          }
          console.log(`[SLA] Breach logged for booking ${b.booking_number}: ${delayMins} min late`);
        }
      }
    }

    // Breach type 2: in_progress bookings running over max duration
    const overtime = await Booking.findAll({
      where: { status: 'in_progress', started_at: { [Op.lt]: moment().subtract(config.max_service_duration_hrs || 3, 'hours').toDate() } },
      include: [{ model: User, as: 'customer' }, { model: User, as: 'gardener' }]
    });

    for (const b of overtime) {
      const exists = await SLABreach.findOne({ where: { booking_id: b.id, breach_type: 'service_overtime', is_resolved: false } });
      if (!exists) {
        const overMins = moment().diff(moment(b.started_at), 'minutes') - ((config.max_service_duration_hrs || 3) * 60);
        await SLABreach.create({
          booking_id: b.id, gardener_id: b.gardener_id,
          breach_type: 'service_overtime', detected_at: new Date(), delay_minutes: overMins
        });
        console.log(`[SLA] Service overtime for booking ${b.booking_number}: ${overMins} min over`);
      }
    }
  } catch (err) {
    console.error('[CRON] SLA check error:', err.message);
  }
});

// ── Wave dispatch tick — every minute ────────────────────────────────────────
// Expires overdue offers, advances waves, starts queued bookings at working
// hours, sends halfway reminders and raises ops alerts. Internally guarded
// against overlapping runs.
cron.schedule('* * * * *', async () => {
  try {
    await require('./dispatch.service').tick();
  } catch (err) {
    console.error('[CRON] Dispatch tick error:', err.message);
  }
});

// ── Gardener earnings & payout cycle (Policy v1.1) — all IST-anchored ────────
// Nightly sweep: (re)evaluate yesterday's + today's day-based days — successful
// / partial day lines, milestone, overtime claims, missing check-outs (idempotent).
cron.schedule('30 21 * * *', async () => {
  try {
    const n = await require('./gardenerEarnings.service').sweepAttendance();
    console.log(`[CRON] Attendance earnings sweep: ${n} row(s) checked`);
  } catch (err) { console.error('[CRON] Attendance sweep error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// Daily: overtime claims past the 2-working-day review window → ops alert
// (policy 4.3.6; still unpaid until approved).
cron.schedule('30 10 * * *', async () => {
  try {
    const r = await require('./gardenerClaims.service').escalateOverdueOvertime();
    if (r.escalated) console.log(`[CRON] Overtime claims overdue: ${r.escalated}`);
  } catch (err) { console.error('[CRON] Overtime escalation error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// Daily: referral month-1 / month-6 bonuses that have come due.
cron.schedule('0 8 * * *', async () => {
  try {
    const n = await require('./gardenerEarnings.service').runReferralMilestones();
    if (n) console.log(`[CRON] Referral milestones awarded: ${n}`);
  } catch (err) { console.error('[CRON] Referral milestone error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// Day 2: claims close today — remind active gardeners to raise missed items.
cron.schedule('0 9 2 * *', async () => {
  try {
    const { GardenerProfile } = require('../models');
    const notificationService = require('./notification.service');
    const active = await GardenerProfile.findAll({ where: { engagement_status: 'ACTIVE' }, attributes: ['user_id'] });
    for (const g of active) {
      await notificationService.notifyUser(g.user_id, {
        title: '🗓️ Payout Claims Close Today',
        body: 'Last month\'s earning claims close today. Check your earnings and raise any missing item with your supervisor now.',
        type: 'info', data: {}
      }).catch(() => {});
    }
    console.log(`[CRON] Claims-close reminder sent to ${active.length} gardener(s)`);
  } catch (err) { console.error('[CRON] Claims reminder error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// Day 4: issue last month's statements.
cron.schedule('0 9 4 * *', async () => {
  try {
    const r = await require('./gardenerEarnings.service').generateStatements();
    console.log(`[CRON] Statements ${r.period}: ${r.created} created, ${r.skipped} skipped, ${r.errors} errors`);
  } catch (err) { console.error('[CRON] Statement generation error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// Day 7: payment due — tell ops what is still unpaid.
cron.schedule('0 9 7 * *', async () => {
  try {
    const { GardenerStatement } = require('../models');
    const unpaid = await GardenerStatement.findAll({ where: { status: 'issued' } });
    if (!unpaid.length) return;
    const total = unpaid.reduce((s, x) => s + x.net_paise, 0);
    await require('./notification.service').notifyAdmins({
      title: '💸 Gardener Payouts Due Today',
      body: `${unpaid.length} statement(s) unpaid, total ₹${(total / 100).toFixed(0)}. Mark them paid from the Payouts page once transferred.`,
      type: 'warning', data: {}
    });
    console.log(`[CRON] Payout-due alert: ${unpaid.length} unpaid statements`);
  } catch (err) { console.error('[CRON] Payout-due alert error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Monthly plan renewals — daily 10:00 IST ─────────────────────────────────
// Prepares next month (notice + recharge reminder), charges wallet → autopay,
// retries through the grace period, then lets unpaid plans lapse.
cron.schedule('0 10 * * *', async () => {
  try {
    const r = await require('./subscriptionRenewal.service').runDaily();
    console.log(`[CRON] Renewals: prepared ${r.prepared.created}, attempted ${r.charged.length}, expired ${r.expired.expired}`);
  } catch (err) { console.error('[CRON] Renewal run error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Approved model switches due today (policy §10) — daily 00:10 IST, and
// again at 12:10 so a switch held by open jobs applies once they're done.
cron.schedule('10 0,12 * * *', async () => {
  try {
    const r = await require('./modelSwitch.service').applyDue();
    if (r.applied || r.held) console.log(`[CRON] Model switches: ${r.applied} applied, ${r.held} on hold`);
  } catch (err) { console.error('[CRON] Model switch apply error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Visit report + field attendance jobs (visitCron.service) — IST ───────────
// 09:30: compost / fertilizer / next-action "Due Soon" reminders (customer + ops).
cron.schedule('30 9 * * *', async () => {
  try {
    const r = await require('./visitCron.service').dueSoonReminders();
    if (r.materials || r.actions) console.log(`[CRON] Due-soon reminders: ${r.materials} treatment(s), ${r.actions} next action(s)`);
  } catch (err) { console.error('[CRON] Due-soon reminder error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// 18:00: check-out reminder to gardeners still checked in (policy 12d.3).
cron.schedule('0 18 * * *', async () => {
  try {
    const n = await require('./visitCron.service').checkoutReminders();
    if (n) console.log(`[CRON] Check-out reminders sent: ${n}`);
  } catch (err) { console.error('[CRON] Check-out reminder error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// 08:30: yesterday's missing check-outs → ops task + alert, no automatic overtime.
cron.schedule('30 8 * * *', async () => {
  try {
    const n = await require('./visitCron.service').reportMissingCheckouts();
    if (n) console.log(`[CRON] Missing check-outs reported: ${n}`);
  } catch (err) { console.error('[CRON] Missing check-out report error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// 19:00: evening-before reminder to gardeners of tomorrow's assigned visits.
cron.schedule('0 19 * * *', async () => {
  try {
    const n = await require('./visitCron.service').gardenerVisitReminders();
    if (n) console.log(`[CRON] Tomorrow's-visits reminders sent to ${n} gardener(s)`);
  } catch (err) { console.error('[CRON] Gardener visit reminder error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Rating appeals past their decision deadline (policy 8.3) — daily 10:30 IST
cron.schedule('30 10 * * *', async () => {
  try {
    const r = await require('./ratingAppeals.service').escalateOverdue();
    if (r.escalated) console.log(`[CRON] Rating appeals overdue: ${r.escalated} escalated`);
  } catch (err) { console.error('[CRON] Rating appeal escalation error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Online tips: close abandoned checkouts — every 5 min ─────────────────────
// Pending tip attempts older than the configured window (tip_config
// pending_expiry_minutes, default 30) are re-checked with Razorpay (a missed
// webhook is credited) and otherwise closed as 'cancelled' (audit: expired).
cron.schedule('*/5 * * * *', async () => {
  try {
    const r = await require('../controllers/tip.controller').expireStaleTips();
    if (r.expired || r.recovered) console.log(`[CRON] Tips: ${r.expired} abandoned attempt(s) expired, ${r.recovered} recovered from gateway`);
  } catch (err) { console.error('[CRON] Tip expiry error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Gardener exits due today → EXITED, offers revoked, jobs re-dispatched
// (policy §3 / 11.3) — daily 00:20 IST, again 09:05 in case of downtime.
cron.schedule('20 0 * * *', async () => {
  try {
    const r = await require('./gardenerOnboarding.service').processDueExits();
    if (r.applied) console.log(`[CRON] Gardener exits applied: ${r.applied}`);
  } catch (err) { console.error('[CRON] Gardener exit run error:', err.message); }
}, { timezone: 'Asia/Kolkata' });
cron.schedule('5 9 * * *', async () => {
  try { await require('./gardenerOnboarding.service').processDueExits(); } // idempotent catch-up
  catch (err) { console.error('[CRON] Gardener exit run error:', err.message); }
}, { timezone: 'Asia/Kolkata' });

// ── Gardener grievances past their ack/resolve deadline (Terms §19) — daily 11:00 IST
cron.schedule('0 11 * * *', async () => {
  try {
    const r = await require('./gardenerOnboarding.service').sweepOverdueGrievances();
    if (r.alerted) console.log(`[CRON] Gardener grievances overdue: ${r.alerted} alerted`);
  } catch (err) { console.error('[CRON] Grievance sweep error:', err.message); }
}, { timezone: 'Asia/Kolkata' });
