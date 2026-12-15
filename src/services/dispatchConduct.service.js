// ─── DISPATCH CONDUCT: cancellations, pauses, no-shows, visit alerts ─────────
// Gardener Policy v1.1 §4.4, §5.7 and founder rulings/decisions:
//   • cancellation after acceptance: reason required, NO money deducted, job
//     re-dispatched excluding the gardener. Per calendar month (IST): 1st =
//     warning, 3rd = offers paused until ops review clears it. Verified
//     emergencies and releases after a customer reschedule never count.
//   • gardener no-show (decision 7): accepted job, travel not started and not
//     arrived by start + grace (or marked by ops) → re-dispatched at once, ops
//     alerted, customer told, conduct record. Rolling 90 days: 1st written
//     warning, 2nd offers paused (ops review), 3rd SUSPENDED pending a hearing.
//     No money is deducted.
//   • customer no-show (4.4 + dispatch spec §8): after arriving the gardener
//     waits the policy wait (15 min) and logs the required contact attempts
//     (3); only then may they close the visit as customer_no_show.
//   • visit alerts (dispatch spec §14): 1-hour prompt to the gardener, ops
//     alert if travel hasn't started 15 min before, ops alert when a visit
//     sits 'arrived' without starting (replaces the old 45-min auto-fail).
const { Op } = require('sequelize');
const {
  Booking, User, GardenerProfile, DispatchOffer, BookingLog, ContactAttempt, GardenerNoShow
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST, todayIST } = require('../utils/time');
const elig = require('./dispatchEligibility');

const dispatch = () => require('./dispatch.service');
// Policy number with a default; 0 is a valid configured value.
const num = (v, def) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? def : Number(v));
const notifications = () => require('./notification.service');

const notifyGardener = (gid, title, body, data = {}) =>
  notifications().notifyUserEverywhere(gid, { title, body, type: 'warning', data }).catch(() => {});

const bookingLog = (booking_id, event_type, actor_id, actor_role, meta, description) =>
  BookingLog.create({ booking_id, event_type, actor_id, actor_role, meta, description })
    .catch(e => console.error('[conduct] log failed:', e.message));

// ─── Offer pause (policy 5.7 ops review) ─────────────────────────────────────
async function pauseOffers(gardenerId, reason) {
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!p) return false;
  if (!p.offers_paused_at) await p.update({ offers_paused_at: new Date(), offers_paused_reason: String(reason).slice(0, 255) });
  await dispatch().revokeGardenerOffers(gardenerId, 'offers paused for ops review');
  return true;
}

async function clearPause(gardenerId, { adminId, note } = {}) {
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!p) return { ok: false, code: 404, message: 'Gardener profile not found' };
  if (!p.offers_paused_at) return { ok: false, code: 400, message: 'Offers are not paused for this gardener' };
  const was = { paused_at: p.offers_paused_at, reason: p.offers_paused_reason };
  await p.update({ offers_paused_at: null, offers_paused_reason: null });
  console.log(`[conduct] offers pause cleared for gardener ${gardenerId} by ${adminId}: ${note || ''}`);
  notifyGardener(gardenerId, '✅ Job Offers Resumed', 'Ops has completed the review. You will receive job offers again.',
    { type: 'offers_resumed' });
  return { ok: true, cleared: was };
}

// ─── Cancellation after acceptance ───────────────────────────────────────────
function monthStartIST() { return nowIST().startOf('month').toDate(); }

// Cancellations that count as warnings this month: not exempt (customer moved
// the visit / no-show handled separately) and not a verified emergency.
function countCancellations(gardenerId, since = monthStartIST()) {
  return DispatchOffer.count({
    where: {
      gardener_id: gardenerId, status: 'cancelled', responded_at: { [Op.gte]: since }, cancel_exempt: false,
      emergency_status: { [Op.or]: [{ [Op.is]: null }, { [Op.ne]: 'verified' }] }
    }
  });
}

async function cancelAccepted(gardenerId, bookingId, reason, { emergency = false } = {}) {
  const booking = await Booking.findOne({ where: { id: bookingId, gardener_id: gardenerId } });
  if (!booking) return { ok: false, code: 404, message: 'Booking not found' };
  if (!['assigned', 'en_route'].includes(booking.status)) {
    return { ok: false, code: 400, message: 'This job can no longer be cancelled from the app. Contact support.' };
  }
  if (!reason || !String(reason).trim()) return { ok: false, code: 400, message: 'A cancellation reason is required' };
  const text = String(reason).trim();

  // Customer moved the visit after this gardener took it → free release.
  const moved = booking.assigned_at ? await BookingLog.count({
    where: { booking_id: booking.id, event_type: 'rescheduled', created_at: { [Op.gt]: booking.assigned_at } }
  }) : 0;
  const exempt = moved > 0;

  await bookingLog(booking.id, 'reassigned', gardenerId, 'gardener',
    { gardener_id: gardenerId, reason: text, emergency: !!emergency, exempt }, 'Gardener cancelled accepted job');
  const ds = dispatch();
  await ds.releaseAndRedispatch(booking, gardenerId, {
    offerStatus: 'cancelled', cancelReason: text, exempt, emergency: !!emergency
  });

  const count = await countCancellations(gardenerId);
  let paused = false;
  if (!exempt) {
    if (count >= 3) {
      paused = await pauseOffers(gardenerId, `cancellation_review: ${count} cancellations in ${nowIST().format('MMM YYYY')}`);
      ds.alertOps('🚨 Gardener Cancellation Review',
        `Gardener #${gardenerId} has cancelled ${count} accepted jobs this month (latest: ${booking.booking_number}). Offers are paused until you clear the review.`,
        { gardener_id: gardenerId, booking_id: booking.id, reason: 'cancellation_review' });
    }
    notifyGardener(gardenerId,
      count <= 1 ? '⚠️ Cancellation Warning' : '⚠️ Repeated Cancellations',
      count <= 1
        ? 'You cancelled an accepted job. No fee was deducted, but repeated cancellations lead to an ops review.'
        : `You have cancelled ${count} accepted jobs this month. ${count >= 3 ? 'Your job offers are paused until ops completes a review.' : 'A 3rd cancellation pauses your offers for an ops review.'}`,
      { type: 'cancellation_warning', booking_id: booking.id, cancellations_this_month: count, offers_paused: count >= 3 });
  }
  if (emergency) {
    ds.alertOps('🩺 Emergency Cancellation to Verify',
      `Gardener #${gardenerId} cancelled ${booking.booking_number} citing an emergency: "${text}". Verify it so it doesn't count as a warning.`,
      { gardener_id: gardenerId, booking_id: booking.id, reason: 'emergency_claim' });
  }
  ds.tellCustomer(booking, 'dispatch_reassigning', 'Assigning a gardener', 'We are assigning another gardener.');
  const prof = await GardenerProfile.findOne({ where: { user_id: gardenerId }, attributes: ['offers_paused_at'] });
  return { ok: true, cancellations_this_month: count, offers_paused: paused || !!prof?.offers_paused_at, counted: !exempt };
}

// Ops verifies (or rejects) an emergency on a cancelled offer.
async function reviewEmergency(offerId, { verified, note, adminId }) {
  const offer = await DispatchOffer.findByPk(offerId);
  if (!offer || offer.status !== 'cancelled') return { ok: false, code: 404, message: 'Cancellation not found' };
  await offer.update({
    emergency_status: verified ? 'verified' : 'rejected', emergency_note: note ? String(note).slice(0, 300) : null,
    emergency_reviewed_by: adminId || null, emergency_reviewed_at: new Date()
  });
  await bookingLog(offer.booking_id, 'reassigned', adminId, 'admin',
    { offer_id: offer.id, gardener_id: offer.gardener_id, emergency_verified: !!verified, note: note || null },
    `Ops ${verified ? 'verified' : 'rejected'} the gardener's emergency cancellation`);
  const count = await countCancellations(offer.gardener_id);
  return { ok: true, data: { offer_id: offer.id, emergency_status: offer.emergency_status, cancellations_this_month: count } };
}

async function listCancellations({ month } = {}) {
  const start = month && /^\d{4}-\d{2}$/.test(month) ? nowIST().year(+month.slice(0, 4)).month(+month.slice(5, 7) - 1).startOf('month') : nowIST().startOf('month');
  const end = start.clone().add(1, 'month');
  const rows = await DispatchOffer.findAll({
    where: { status: 'cancelled', responded_at: { [Op.gte]: start.toDate(), [Op.lt]: end.toDate() } },
    include: [
      { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
      { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date', 'scheduled_time'] }
    ],
    order: [['responded_at', 'DESC']]
  });
  const paused = await GardenerProfile.findAll({
    where: { offers_paused_at: { [Op.ne]: null } },
    attributes: ['user_id', 'offers_paused_at', 'offers_paused_reason'],
    include: [{ model: User, as: 'user', attributes: ['id', 'name', 'phone'] }]
  });
  return {
    month: start.format('YYYY-MM'),
    cancellations: rows.map(o => ({
      offer_id: o.id, gardener: o.gardener, booking: o.booking, reason: o.cancel_reason, cancelled_at: o.responded_at,
      emergency_status: o.emergency_status, emergency_note: o.emergency_note,
      counts: !o.cancel_exempt && o.emergency_status !== 'verified', exempt: !!o.cancel_exempt
    })),
    paused_gardeners: paused.map(p => ({ gardener_id: p.user_id, name: p.user?.name, phone: p.user?.phone, paused_at: p.offers_paused_at, reason: p.offers_paused_reason }))
  };
}

// ─── Gardener no-show (decision 7) ───────────────────────────────────────────
async function countNoShows(gardenerId, cfg) {
  const days = num(cfg.dispatch.no_show_window_days, 90);
  return GardenerNoShow.count({
    where: { gardener_id: gardenerId, status: 'counted', created_at: { [Op.gte]: new Date(Date.now() - days * 864e5) } }
  });
}

// Record a no-show on the booking's current gardener, re-dispatch the job and
// apply the escalation step. by: 'system' | 'ops'.
async function recordGardenerNoShow(booking, { by = 'system', note = null, adminId = null } = {}) {
  const cfg = await getPolicy();
  const gid = booking.gardener_id;
  if (!gid) return { ok: false, code: 400, message: 'This booking has no gardener' };
  if (!['assigned', 'en_route'].includes(booking.status)) {
    return { ok: false, code: 400, message: 'Only a job the gardener has not arrived at can be marked a no-show' };
  }
  const [row, created] = await GardenerNoShow.findOrCreate({
    where: { booking_id: booking.id, gardener_id: gid },
    defaults: { detected_by: by, scheduled_start: new Date(elig.startMs(booking)), note: note ? String(note).slice(0, 300) : null, reviewed_by: by === 'ops' ? adminId : null }
  });
  if (!created) return { ok: false, code: 409, message: 'This no-show is already recorded' };

  const ds = dispatch();
  await bookingLog(booking.id, 'reassigned', adminId, by === 'ops' ? 'admin' : 'system',
    { gardener_id: gid, no_show: true, detected_by: by, note }, 'Gardener no-show — job re-dispatched');
  await ds.releaseAndRedispatch(booking, gid, { offerStatus: 'cancelled', cancelReason: 'no_show', exempt: true });
  ds.alertOps('🚨 Gardener No-Show',
    `Gardener #${gid} did not show for ${booking.booking_number} (${booking.scheduled_date} ${ds.timeLabel(booking.scheduled_time)}). The job has been re-dispatched.`,
    { booking_id: booking.id, gardener_id: gid, reason: 'gardener_no_show' });
  ds.tellCustomer(booking, 'dispatch_reassigning', 'Assigning a gardener', 'We are assigning another gardener.');

  const n = await countNoShows(gid, cfg);
  const days = num(cfg.dispatch.no_show_window_days, 90);
  let action = 'warning';
  if (n >= 3) {
    action = 'suspended';
    const p = await GardenerProfile.findOne({ where: { user_id: gid } });
    await row.update({ prior_engagement_status: p?.engagement_status || 'LEGACY' });
    if (p) await p.update({ engagement_status: 'SUSPENDED' });
    await ds.revokeGardenerOffers(gid, 'suspended after 3 no-shows');
    notifyGardener(gid, '⛔ Account Suspended',
      `You missed ${n} accepted jobs in ${days} days (latest ${booking.booking_number}). Your account is suspended until a hearing with ops.`,
      { type: 'no_show_suspended', booking_id: booking.id, no_shows: n });
    ds.alertOps('⛔ Gardener Suspended — Hearing Needed',
      `Gardener #${gid} has ${n} no-shows in ${days} days and is suspended. Record the hearing outcome (reinstate or terminate).`,
      { gardener_id: gid, reason: 'no_show_hearing' });
  } else if (n === 2) {
    action = 'offers_paused';
    await pauseOffers(gid, `no_show_review: ${n} no-shows in ${days} days`);
    notifyGardener(gid, '⚠️ Job Offers Paused',
      `You missed ${n} accepted jobs in ${days} days (latest ${booking.booking_number}). Job offers are paused until ops reviews it. A 3rd no-show leads to suspension.`,
      { type: 'no_show_offers_paused', booking_id: booking.id, no_shows: n });
  } else {
    notifyGardener(gid, '⚠️ Written Warning: Missed Job',
      `You did not arrive for job ${booking.booking_number} (${booking.scheduled_date} ${ds.timeLabel(booking.scheduled_time)}) and did not tell us. This is a conduct breach. No money is deducted, but a 2nd no-show in ${days} days pauses your offers and a 3rd suspends your account.`,
      { type: 'no_show_warning', booking_id: booking.id, no_shows: n });
  }
  await row.update({ action });
  return { ok: true, data: { no_show_id: row.id, no_shows_in_window: n, action } };
}

async function excuseNoShow(id, { adminId, note }) {
  const row = await GardenerNoShow.findByPk(id);
  if (!row) return { ok: false, code: 404, message: 'No-show not found' };
  await row.update({ status: 'excused', reviewed_by: adminId || null, reviewed_at: new Date(), review_note: note ? String(note).slice(0, 300) : null });
  const cfg = await getPolicy();
  return { ok: true, data: { id: row.id, status: row.status, no_shows_in_window: await countNoShows(row.gardener_id, cfg) } };
}

async function listNoShows({ gardener_id, status } = {}) {
  const where = {};
  if (gardener_id) where.gardener_id = gardener_id;
  if (status) where.status = status;
  return GardenerNoShow.findAll({
    where,
    include: [
      { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
      { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date', 'scheduled_time'] }
    ],
    order: [['created_at', 'DESC']], limit: 500
  });
}

// Hearing outcome for a gardener suspended after no-shows.
async function recordHearing(gardenerId, { outcome, note, adminId }) {
  if (!['reinstate', 'terminate'].includes(outcome)) return { ok: false, code: 400, message: "outcome must be 'reinstate' or 'terminate'" };
  const p = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!p) return { ok: false, code: 404, message: 'Gardener profile not found' };
  if (p.engagement_status !== 'SUSPENDED') return { ok: false, code: 400, message: 'This gardener is not suspended' };
  const row = await GardenerNoShow.findOne({ where: { gardener_id: gardenerId, action: 'suspended', hearing_outcome: null }, order: [['created_at', 'DESC']] });
  if (outcome === 'reinstate') {
    const prior = row?.prior_engagement_status;
    await p.update({ engagement_status: prior && prior !== 'LEGACY' && prior !== 'SUSPENDED' ? prior : (prior === 'LEGACY' ? null : 'ACTIVE'), offers_paused_at: null, offers_paused_reason: null });
    notifyGardener(gardenerId, '✅ Account Reinstated', 'Following your hearing, your account is active again and you will receive job offers.', { type: 'hearing_reinstated' });
  } else {
    await p.update({ engagement_status: 'EXITED' });
    await dispatch().revokeGardenerOffers(gardenerId, 'terminated after hearing');
    notifyGardener(gardenerId, 'Account Closed', 'Following your hearing, your engagement with GharKaMali has ended. Final dues follow the policy timelines.', { type: 'hearing_terminated' });
  }
  if (row) await row.update({ hearing_outcome: outcome === 'reinstate' ? 'reinstated' : 'terminated', hearing_note: note ? String(note).slice(0, 500) : null, hearing_by: adminId || null, hearing_at: new Date() });
  return { ok: true, data: { gardener_id: gardenerId, engagement_status: p.engagement_status, hearing_outcome: outcome } };
}

// ─── Customer no-show ────────────────────────────────────────────────────────
async function contactStatus(booking, cfg) {
  cfg = cfg || await getPolicy();
  const d = cfg.dispatch;
  const required = num(d.customer_contact_attempts, 3);
  const arrivedAt = booking.gardener_arrived_at ? new Date(booking.gardener_arrived_at).getTime() : null;
  const attempts = await ContactAttempt.findAll({
    where: {
      booking_id: booking.id, gardener_id: booking.gardener_id,
      ...(arrivedAt ? { created_at: { [Op.gte]: new Date(arrivedAt) } } : {})
    },
    order: [['created_at', 'ASC']]
  });
  const from = Math.max(arrivedAt || 0, elig.startMs(booking));
  const waitUntil = arrivedAt ? new Date(from + num(d.customer_wait_minutes, 15) * 60000) : null;
  return {
    attempts: attempts.map(a => ({ id: a.id, channel: a.channel, note: a.note, at: a.created_at })),
    attempts_logged: attempts.length,
    attempts_required: required,
    wait_minutes: num(d.customer_wait_minutes, 15),
    wait_until: waitUntil,
    can_mark_no_show: booking.status === 'arrived' && !booking.otp_verified && !!waitUntil &&
      Date.now() >= waitUntil.getTime() && attempts.length >= required,
  };
}

const CHANNELS = ['call', 'whatsapp', 'sms', 'doorbell', 'in_app'];

async function logContactAttempt(gardenerId, bookingId, { channel, note } = {}) {
  const booking = await Booking.findOne({ where: { id: bookingId, gardener_id: gardenerId } });
  if (!booking) return { ok: false, code: 404, message: 'Booking not found' };
  if (booking.status !== 'arrived') return { ok: false, code: 409, message: 'Mark yourself arrived at the address before logging contact attempts' };
  const ch = String(channel || '').toLowerCase();
  if (!CHANNELS.includes(ch)) return { ok: false, code: 400, message: `channel must be one of: ${CHANNELS.join(', ')}` };
  await ContactAttempt.create({ booking_id: booking.id, gardener_id: gardenerId, channel: ch, note: note ? String(note).slice(0, 300) : null });
  return { ok: true, data: await contactStatus(booking) };
}

async function markCustomerNoShow(gardenerId, bookingId, { note } = {}) {
  const booking = await Booking.findOne({ where: { id: bookingId, gardener_id: gardenerId } });
  if (!booking) return { ok: false, code: 404, message: 'Booking not found' };
  if (booking.status !== 'arrived' || booking.otp_verified) {
    return { ok: false, code: 409, message: 'A customer no-show can only be marked after you have arrived and before the visit starts' };
  }
  const st = await contactStatus(booking);
  if (Date.now() < st.wait_until.getTime()) {
    const mins = Math.ceil((st.wait_until.getTime() - Date.now()) / 60000);
    return { ok: false, code: 409, message: `Please wait ${mins} more minute(s) at the address before marking the customer not available.`, data: st };
  }
  if (st.attempts_logged < st.attempts_required) {
    return { ok: false, code: 409, message: `Log ${st.attempts_required - st.attempts_logged} more contact attempt(s) (call / WhatsApp / doorbell) first.`, data: st };
  }
  await booking.update({ status: 'customer_no_show', gardener_notes: note ? String(note).slice(0, 1000) : (booking.gardener_notes || 'Customer not available') });
  await bookingLog(booking.id, 'failed', gardenerId, 'gardener',
    { customer_no_show: true, attempts: st.attempts_logged, waited_until: st.wait_until, note: note || null },
    'Customer no-show: gardener waited and could not reach the customer');

  const customer = await User.findByPk(booking.customer_id, { attributes: ['id', 'phone', 'name'] });
  const ds = dispatch();
  ds.tellCustomer(booking, 'customer_no_show', 'We missed you',
    `Your gardener arrived for ${booking.booking_number}, waited and tried to reach you ${st.attempts_logged} times. The visit was marked as customer not available. Contact support to reschedule.`);
  if (customer?.phone) {
    require('./otp.service').sendWhatsApp(customer.phone,
      `⚠️ *GharKaMali*\nYour gardener arrived for booking ${booking.booking_number}, waited and tried to reach you ${st.attempts_logged} times. The visit has been marked as customer not available. Please contact support to reschedule.`).catch(() => {});
  }
  ds.alertOps('🚪 Customer No-Show', `Booking ${booking.booking_number}: customer not available after the wait and ${st.attempts_logged} contact attempts.`,
    { booking_id: booking.id, reason: 'customer_no_show' });
  return { ok: true, data: { booking_id: booking.id, status: 'customer_no_show' } };
}

// ─── Visit alerts (run from the dispatch tick) ───────────────────────────────
async function jobAlerts(cfg) {
  const d = cfg.dispatch;
  const ds = dispatch();
  const today = todayIST();
  const tomorrow = nowIST().add(1, 'day').format('YYYY-MM-DD');
  const rows = await Booking.findAll({
    where: { status: { [Op.in]: ['assigned', 'en_route', 'arrived'] }, gardener_id: { [Op.ne]: null }, scheduled_date: { [Op.in]: [today, tomorrow] } }
  });
  const now = Date.now();
  for (const b of rows) {
    try {
      const start = elig.startMs(b);
      const toStart = start - now;
      if (b.status === 'assigned') {
        // Gardener no-show: neither travelling nor arrived by start + grace.
        if (String(b.scheduled_date).slice(0, 10) === today && today >= String(d.no_show_auto_from || '0000-00-00') && now >= start + num(d.no_show_grace_minutes, 15) * 60000) {
          await recordGardenerNoShow(b, { by: 'system' });
          continue;
        }
        if (toStart > 0 && toStart <= num(d.gardener_prompt_minutes, 60) * 60000 && await ds.markAlert(b, 'gardener_1h')) {
          notifications().notifyUserEverywhere(b.gardener_id, {
            title: '⏰ Job Starting Soon',
            body: `Job ${b.booking_number} starts at ${ds.timeLabel(b.scheduled_time)} in ${ds.maskAddress(b.service_address)}. Tap Start travel when you leave.`,
            type: 'info', data: { type: 'job_starting_soon', booking_id: b.id, booking_number: b.booking_number }
          }).catch(() => {});
        }
        if (toStart <= num(d.no_travel_alert_minutes, 15) * 60000 && await ds.markAlert(b, 'ops_no_travel')) {
          ds.alertOps('🛵 Travel Not Started',
            `Gardener #${b.gardener_id} has not started travel for ${b.booking_number}, starting ${ds.timeLabel(b.scheduled_time)}.`,
            { booking_id: b.id, gardener_id: b.gardener_id, reason: 'no_travel' });
        }
      } else if (b.status === 'arrived' && !b.otp_verified && b.gardener_arrived_at) {
        const arrived = new Date(b.gardener_arrived_at).getTime();
        const waitOver = Math.max(arrived, start) + num(d.customer_wait_minutes, 15) * 60000;
        if (now >= waitOver && await ds.markAlert(b, 'gardener_wait_over')) {
          notifications().notifyUserEverywhere(b.gardener_id, {
            title: 'Customer not responding?',
            body: `If you still can't reach the customer for ${b.booking_number}, log ${num(d.customer_contact_attempts, 3)} contact attempts, then mark Customer not available.`,
            type: 'info', data: { type: 'customer_wait_over', booking_id: b.id, booking_number: b.booking_number }
          }).catch(() => {});
        }
        if (now >= arrived + num(d.arrived_stuck_minutes, 45) * 60000 && await ds.markAlert(b, 'ops_arrived_stuck')) {
          ds.alertOps('⏳ Visit Not Started',
            `Gardener arrived for ${b.booking_number} over ${num(d.arrived_stuck_minutes, 45)} min ago but the visit hasn't started (no OTP, no customer no-show). Please check.`,
            { booking_id: b.id, gardener_id: b.gardener_id, reason: 'arrived_stuck' });
        }
      }
    } catch (e) { console.error(`[conduct] job alert failed for booking ${b.id}:`, e.message); }
  }
}

module.exports = {
  cancelAccepted, reviewEmergency, listCancellations, countCancellations, pauseOffers, clearPause,
  recordGardenerNoShow, excuseNoShow, listNoShows, recordHearing, countNoShows,
  logContactAttempt, contactStatus, markCustomerNoShow, jobAlerts,
};
