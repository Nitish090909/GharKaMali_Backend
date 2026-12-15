// ─── WAVE DISPATCH ENGINE ─────────────────────────────────────────────────────
// Offers unassigned visits (one-time bookings, subscription / monthly-plan
// visits, admin bookings) to gardeners in ranked waves. Founder rulings:
//   • waves of policy.dispatch.wave_size (5): wave 1 = top 5, wave 2 = next 5,
//     wave 3 = ALL remaining eligible, with the radius widened from radius_km
//     (5) to expanded_radius_km (8) — policy 5.5 steps 2–3 folded into the
//     last wave; then ops escalation ('unassigned'). No 4th wave.
//   • 20-min accept window for jobs > 24 h away, 10 min within 24 h.
//   • first accept wins atomically; accept re-checks eligibility.
//   • ranking (decision 6 / policy 5.4): strict order — nearest first in 1-km
//     bands, then higher rating (new gardeners rank as 4.0), then longest wait
//     since their last job. Straight-line distance; live location if < 15 min
//     old, else the home pin.
//
// WHEN a visit enters dispatch:
//   • one-time (ondemand) bookings: as soon as they are paid (wallet at
//     creation, online from fulfillEntity) — the booking flow promises a
//     gardener for a slot the customer just paid for.
//   • subscription / monthly-plan / admin visits without a preferred gardener:
//     when the visit comes within policy.dispatch.lead_days (3) of its date —
//     the tick sweeps them in. Monthly visits are generated a month ahead;
//     offering them that early would ask gardeners to commit before leave and
//     day choices are known, while 3 days still leaves room for all 3 waves
//     (≤ 1 h at the 20-min window), ops escalation and a reschedule.
//
// Rounds: a booking normally lives in round 1. Re-dispatch (gardener cancels,
// no-show, customer reschedule, ops restart) starts round N+1: everyone may be
// offered again EXCEPT gardeners holding a 'cancelled' offer on this booking.
//
// Every eligibility rule lives in dispatchEligibility.js.
const { Op } = require('sequelize');
const {
  Booking, User, GardenerProfile, DispatchOffer, BookingLog, Subscription, BookingAddOn, AddOnService, sequelize
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST, todayIST } = require('../utils/time');
const elig = require('./dispatchEligibility');

const ACTIVE_JOB_STATUSES = elig.ACTIVE_JOB_STATUSES;

const log = (booking_id, meta, description) =>
  BookingLog.create({ booking_id, event_type: 'dispatched', actor_role: 'system', meta, description })
    .catch(e => console.error('[dispatch] log failed:', e.message));

const notifications = () => require('./notification.service');

// Customer message: in-app inbox + push. data.type routes the tap in the app.
function tellCustomer(booking, type, title, body, extra = {}) {
  return notifications().notifyUserEverywhere(booking.customer_id, {
    title, body, type: 'info',
    data: { type, booking_id: booking.id, booking_number: booking.booking_number, ...extra }
  }).catch(e => console.error('[dispatch] customer notify failed:', e.message));
}
function alertOps(title, body, data = {}) {
  return notifications().notifyAdmins({ title, body, type: 'warning', data }).catch(() => {});
}

// One-shot alert markers on booking.dispatch_alerts.
function alerts(b) {
  let a = b.dispatch_alerts;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
  return a && typeof a === 'object' ? a : {};
}
async function markAlert(b, key) {
  const a = alerts(b);
  if (a[key]) return false;
  await b.update({ dispatch_alerts: { ...a, [key]: new Date().toISOString() } });
  return true;
}

// ─── Small helpers ───────────────────────────────────────────────────────────
function inWorkingHours(cfg) {
  const hhmm = nowIST().format('HH:mm');
  return hhmm >= (cfg.day?.shift_start || '09:00') && hhmm < (cfg.day?.shift_end || '18:00');
}

// Offer window in minutes: near jobs get the short window, far jobs the long one.
function windowMinutes(booking, d) {
  const hoursAway = (elig.startMs(booking) - Date.now()) / 36e5;
  return hoursAway > d.near_threshold_hours ? d.window_minutes_far : d.window_minutes_near;
}

// First comma segment of an address is usually the house/flat — mask it so the
// full address is only revealed after acceptance (spec 12c).
function maskAddress(address) {
  if (!address) return 'Your area';
  const parts = String(address).split(',').map(s => s.trim()).filter(Boolean);
  return (parts.length > 2 ? parts.slice(1) : parts).join(', ');
}

const SERVICE_LABELS = { ondemand: 'One-time plant care', subscription: 'Monthly plan visit' };
const timeLabel = (t) => String(t || '09:00').slice(0, 5);

// ─── Ranking (policy 5.4, strict order) ──────────────────────────────────────
async function rankedCandidates(booking, cfg, radiusKm, excludeIds) {
  const d = cfg.dispatch;
  const { list } = await elig.eligibleGardeners(booking, cfg, { radiusKm, excludeIds, mode: 'offer' });
  if (!list.length) return [];

  const ids = list.map(c => c.user.id);
  const lastJobs = await Booking.findAll({
    where: { gardener_id: { [Op.in]: ids }, assigned_at: { [Op.ne]: null } },
    attributes: ['gardener_id', [sequelize.fn('MAX', sequelize.col('assigned_at')), 'last_at']],
    group: ['gardener_id'], raw: true
  });
  const lastAt = Object.fromEntries(lastJobs.map(r => [r.gardener_id, new Date(r.last_at).getTime()]));
  const band = Number(d.distance_band_km) || 1;

  for (const c of list) {
    c.band = c.distanceKm == null ? Number.POSITIVE_INFINITY : Math.floor(c.distanceKm / band);
    c.rating = c.profile.total_jobs > 0
      ? (parseFloat(c.profile.rating) || d.new_gardener_rating) : d.new_gardener_rating;
    c.lastAt = lastAt[c.user.id] || 0; // never had a job = waited longest
  }
  list.sort((a, b) => (a.band - b.band) || (b.rating - a.rating) || (a.lastAt - b.lastAt) || (a.user.id - b.user.id));
  list.forEach((c, i) => { c.rank = i + 1; });
  return list;
}

// ─── Offer notification (push, logged; WhatsApp fallback) ────────────────────
async function pushOffer(offer, c, booking, minutes, service) {
  const { notify } = require('./push.service');
  const area = maskAddress(booking.service_address);
  const km = c.distanceKm == null ? null : Math.round(c.distanceKm * 10) / 10;
  let res = { success: false, reason: 'no_token' };
  if (c.user.fcm_token) {
    try {
      res = await notify.newJobOffer(c.user.fcm_token, booking.booking_number, area,
        booking.scheduled_date, timeLabel(booking.scheduled_time), km, minutes,
        { offer_id: offer.id, booking_id: booking.id, service_type: booking.booking_type, service_label: service, expires_at: offer.expires_at?.toISOString?.() || '' });
    } catch (e) { res = { success: false, error: e.message }; }
  }
  const updates = {
    push_status: res.success ? 'sent' : (res.reason === 'no_token' ? 'no_token' : 'failed'),
    push_error: res.success ? null : String(res.error || res.reason || 'unknown').slice(0, 255),
  };
  // SMS/WhatsApp is the fallback for offers (policy 12g.1, dispatch spec §6).
  if (!res.success && c.user.phone) {
    try {
      const { sendWhatsApp } = require('./otp.service');
      const w = await sendWhatsApp(c.user.phone,
        `🌿 *GharKaMali* New job near you: ${service}, ${booking.scheduled_date} ${timeLabel(booking.scheduled_time)}, ${area}${km != null ? ` (~${km} km)` : ''}. Open the Gardener App to accept within ${minutes} min.`);
      updates.fallback_status = w?.success ? 'whatsapp_sent' : 'whatsapp_failed';
    } catch { updates.fallback_status = 'whatsapp_failed'; }
  }
  await offer.update(updates).catch(() => {});
}

// ─── Wave emission ───────────────────────────────────────────────────────────
// Create and push the offers of (round, wave). Returns how many went out.
async function sendWave(booking, cfg, round, wave, { priorityId } = {}) {
  const d = cfg.dispatch;
  const lastWave = d.waves || 3;
  const final = wave >= lastWave;
  const radiusKm = final ? d.expanded_radius_km : d.radius_km;

  const prior = await DispatchOffer.findAll({
    where: { booking_id: booking.id }, attributes: ['gardener_id', 'round', 'status'], raw: true
  });
  const excluded = new Set();
  for (const o of prior) {
    if (o.round === round || o.status === 'cancelled') excluded.add(o.gardener_id);
  }

  const ranked = await rankedCandidates(booking, cfg, radiusKm, [...excluded]);
  if (priorityId && wave === 1) {
    const i = ranked.findIndex(c => c.user.id === priorityId);
    if (i > 0) ranked.unshift(ranked.splice(i, 1)[0]);
  }
  // Final wave: everyone still eligible in the widened radius.
  const picked = final ? ranked : ranked.slice(0, d.wave_size || 5);
  if (!picked.length) return 0;

  const minutes = windowMinutes(booking, d);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + minutes * 60000);

  const offers = await DispatchOffer.bulkCreate(picked.map(c => ({
    booking_id: booking.id, gardener_id: c.user.id, round, wave,
    status: 'offered', offered_at: now, expires_at: expiresAt,
    distance_km: c.distanceKm == null ? null : Math.round(c.distanceKm * 100) / 100,
    score: c.rank,
    policy_version: cfg.version
  })));
  // bulkCreate ids are not reliable on every dialect — re-read this wave's rows.
  const rows = await DispatchOffer.findAll({ where: { booking_id: booking.id, round, wave } });
  const byGardener = Object.fromEntries(rows.map(r => [r.gardener_id, r]));

  const service = SERVICE_LABELS[booking.booking_type] || 'Plant care visit';
  for (const c of picked) {
    const offer = byGardener[c.user.id];
    if (offer) await pushOffer(offer, c, booking, minutes, service);
  }

  await log(booking.id, {
    round, wave, radius_km: radiusKm, final_wave: final, window_minutes: minutes,
    offered: picked.map(c => ({ gardener_id: c.user.id, rank: c.rank, km: c.distanceKm == null ? null : Math.round(c.distanceKm * 100) / 100 })),
  }, `Dispatch wave ${wave} (round ${round}): offered to ${picked.length} gardener(s)${final ? ` within ${radiusKm} km` : ''}`);
  return offers.length;
}

// All waves exhausted — escalate to ops and tell the customer (12c.7 / 5.5.4).
async function finalizeUnassigned(booking) {
  await booking.update({ dispatch_state: 'unassigned' });
  await log(booking.id, { reason: 'waves_exhausted' }, 'Dispatch exhausted all waves — needs manual assignment');
  alertOps('🚨 Unassigned Booking',
    `No gardener accepted booking ${booking.booking_number} (${booking.scheduled_date} ${timeLabel(booking.scheduled_time)}). Assign manually, reschedule with the customer's consent, or cancel with a full refund.`,
    { booking_id: booking.id, reason: 'waves_exhausted' });
  tellCustomer(booking, 'dispatch_unassigned', 'No gardener available',
    'No gardener available. We will contact you to reschedule or refund.');
}

async function currentRound(bookingId) {
  return (await DispatchOffer.max('round', { where: { booking_id: bookingId } })) || 0;
}

// Ops alert after N failed (declined/expired) offers in the current round.
async function checkFailedOffers(booking, cfg, round) {
  const limit = cfg.dispatch.failed_offers_alert || 3;
  if (booking.dispatch_alerted_at) return;
  const failed = await DispatchOffer.count({ where: { booking_id: booking.id, round, status: { [Op.in]: ['declined', 'expired'] } } });
  if (failed < limit) return;
  await booking.update({ dispatch_alerted_at: new Date() });
  alertOps('⏳ Dispatch Struggling',
    `Booking ${booking.booking_number} (${booking.scheduled_date} ${timeLabel(booking.scheduled_time)}): ${failed} offers declined or expired, no acceptance yet.`,
    { booking_id: booking.id, reason: 'failed_offers', failed });
}

// Advance a booking whose current wave has fully resolved (expired/declined).
async function advance(booking, cfg) {
  const open = await DispatchOffer.count({ where: { booking_id: booking.id, status: 'offered' } });
  if (open > 0) return;
  const round = await currentRound(booking.id) || 1;
  await checkFailedOffers(booking, cfg, round);
  const lastWave = (await DispatchOffer.max('wave', { where: { booking_id: booking.id, round } })) || 0;
  for (let wave = lastWave + 1; wave <= (cfg.dispatch.waves || 3); wave++) {
    if (await sendWave(booking, cfg, round, wave) > 0) return;
  }
  await finalizeUnassigned(booking);
}

// May this booking be dispatched at all? One-time bookings must be paid;
// subscription visits need their subscription active. `force` = ops override.
async function dispatchable(booking, { force } = {}) {
  if (booking.status !== 'pending' || booking.gardener_id) return false;
  if (force) return true;
  if (booking.booking_type === 'subscription') {
    if (!booking.subscription_id) return booking.payment_status === 'paid';
    const sub = await Subscription.findByPk(booking.subscription_id, { attributes: ['id', 'status'] });
    return sub?.status === 'active';
  }
  return booking.payment_status === 'paid';
}

function withinLead(booking, cfg) {
  if (booking.booking_type === 'ondemand') return true;
  const lead = Math.max(0, Number(cfg.dispatch.lead_days ?? 3));
  const limit = nowIST().add(lead, 'days').format('YYYY-MM-DD');
  return String(booking.scheduled_date).slice(0, 10) <= limit;
}

// ─── Public API ──────────────────────────────────────────────────────────────

// Kick off (or re-kick) dispatch for a booking. Safe to call repeatedly.
// opts: round (new round number), force (ops override of paid/lead checks),
// priorityGardenerId (put first in wave 1 — the customer's previous gardener
// after a reschedule).
async function startDispatch(bookingId, { round, force, priorityGardenerId } = {}) {
  const booking = await Booking.findByPk(bookingId);
  if (!booking) return;
  if (!(await dispatchable(booking, { force }))) return;
  const cfg = await getPolicy();
  if (!force && !withinLead(booking, cfg)) return; // the tick sweeps it in later
  if (String(booking.scheduled_date).slice(0, 10) < todayIST()) {
    // The visit date passed while it was still searching — hand it to ops.
    if (booking.dispatch_state && booking.dispatch_state !== 'unassigned') await finalizeUnassigned(booking);
    return;
  }

  const firstEver = !booking.dispatch_started_at;
  if (firstEver) {
    // 12c.7 "Created": the customer hears this once, when the search begins.
    tellCustomer(booking, 'dispatch_searching', 'Finding a gardener', 'Finding a gardener near you.');
  }

  if (!inWorkingHours(cfg)) {
    if (booking.dispatch_state !== 'queued') {
      await booking.update({ dispatch_state: 'queued', dispatch_started_at: booking.dispatch_started_at || new Date() });
      await log(booking.id, { reason: 'outside_working_hours' }, 'Dispatch queued until working hours');
    }
    await urgentCheck(booking, cfg);
    return;
  }

  const open = await DispatchOffer.count({ where: { booking_id: booking.id, status: 'offered' } });
  if (open > 0) return;

  const r = round || (await currentRound(booking.id)) + 1;
  const a = alerts(booking);
  delete a.customer_30m; delete a.ops_urgent;
  await booking.update({
    dispatch_state: 'offering', dispatch_started_at: booking.dispatch_started_at || new Date(),
    dispatch_alerted_at: null, dispatch_alerts: a
  });
  await urgentCheck(booking, cfg);

  for (let wave = 1; wave <= (cfg.dispatch.waves || 3); wave++) {
    if (await sendWave(booking, cfg, r, wave, { priorityId: priorityGardenerId }) > 0) return;
  }
  await finalizeUnassigned(booking);
}

// 5.5.1: alert ops at once when a job starting within N hours has no gardener.
async function urgentCheck(booking, cfg) {
  const hours = Number(cfg.dispatch.urgent_alert_hours ?? 2);
  const msAway = elig.startMs(booking) - Date.now();
  if (msAway > hours * 36e5 || booking.gardener_id) return;
  if (await markAlert(booking, 'ops_urgent')) {
    alertOps('🚨 Job Starting Soon — No Gardener',
      `Booking ${booking.booking_number} starts ${booking.scheduled_date} ${timeLabel(booking.scheduled_time)} (in ${Math.max(0, Math.round(msAway / 60000))} min) and has no gardener yet.`,
      { booking_id: booking.id, reason: 'starts_soon' });
  }
}

// Gardener accepts an offer. First accept wins — atomic under row locks, and
// only if the gardener is still eligible (12c.5): active, not suspended or
// paused, not on leave, within hours/model rules, no overlapping job.
async function accept(gardenerId, offerId) {
  const cfg = await getPolicy();
  const pre = await DispatchOffer.findOne({ where: { id: offerId, gardener_id: gardenerId } });
  const preBooking = pre ? await Booking.findByPk(pre.booking_id) : null;
  if (preBooking) await elig.jobWindow(preBooking); // warm zone cache outside the lock

  const result = await sequelize.transaction(async (t) => {
    const offer = await DispatchOffer.findOne({
      where: { id: offerId, gardener_id: gardenerId }, transaction: t, lock: t.LOCK.UPDATE
    });
    if (!offer || offer.status !== 'offered') return { ok: false, code: 410, message: 'Job no longer available' };
    if (offer.expires_at && offer.expires_at < new Date()) {
      await offer.update({ status: 'expired', responded_at: new Date() }, { transaction: t });
      return { ok: false, code: 410, message: 'This offer has expired' };
    }
    const booking = await Booking.findOne({ where: { id: offer.booking_id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!booking || booking.status !== 'pending' || booking.gardener_id) {
      await offer.update({ status: 'revoked', responded_at: new Date() }, { transaction: t });
      return { ok: false, code: 410, message: 'Job no longer available' };
    }
    // Serialise this gardener's accepts so two overlapping jobs can't both land.
    await GardenerProfile.findOne({ where: { user_id: gardenerId }, transaction: t, lock: t.LOCK.UPDATE });
    const reason = await elig.checkGardener(gardenerId, booking, cfg, 'accept', { transaction: t });
    if (reason) {
      await offer.update({ status: 'revoked', responded_at: new Date() }, { transaction: t });
      return { ok: false, code: 409, reason, message: INELIGIBLE_MESSAGES[reason] || 'You are no longer eligible for this job' };
    }

    await offer.update({ status: 'accepted', responded_at: new Date() }, { transaction: t });
    await DispatchOffer.update(
      { status: 'revoked', responded_at: new Date() },
      { where: { booking_id: booking.id, status: 'offered', id: { [Op.ne]: offer.id } }, transaction: t }
    );
    await booking.update({
      gardener_id: gardenerId, status: 'assigned', assigned_at: new Date(), dispatch_state: 'assigned'
    }, { transaction: t });
    return { ok: true, booking, offer };
  });

  if (!result.ok && result.reason) {
    await log(pre?.booking_id, { gardener_id: gardenerId, offer_id: offerId, reason: result.reason }, 'Accept refused — gardener no longer eligible');
  }
  if (result.ok) {
    const { booking, offer } = result;
    await log(booking.id, { gardener_id: gardenerId, round: offer.round, wave: offer.wave, offer_id: offer.id },
      'Gardener accepted dispatch offer');
    await revokeOverlappingOffers(gardenerId, booking, cfg);
    try {
      const gardener = await User.findByPk(gardenerId, { attributes: ['id', 'name'] });
      tellCustomer(booking, 'gardener_assigned', 'Gardener assigned',
        `${gardener?.name || 'Your gardener'} will visit on ${booking.scheduled_date}, ${timeLabel(booking.scheduled_time)}.`,
        { gardener_name: gardener?.name || null });
    } catch (e) { console.error('[dispatch] accept notify failed:', e.message); }
  }
  return result;
}

const INELIGIBLE_MESSAGES = {
  overlapping_job: 'You already have a job at this time (including travel time).',
  on_leave: 'You are on approved leave that day.',
  offers_paused: 'Your job offers are paused pending an ops review.',
  daily_capacity_full: 'You have reached the maximum jobs for that day.',
  not_a_chosen_day: 'That day is not one of your chosen work days.',
  ends_after_shift: 'This job would end after your shift.',
  outside_working_hours: 'This job is outside working hours.',
  status_suspended: 'Your account is suspended.',
  status_exited: 'Your account is no longer active.',
  status_pending: 'Your account is not active yet.',
  inactive: 'Your account is not active.',
};

// After an accept, the gardener's other open offers that now clash are pulled.
async function revokeOverlappingOffers(gardenerId, booking, cfg) {
  try {
    const win = await elig.jobWindow(booking);
    const open = await DispatchOffer.findAll({
      where: { gardener_id: gardenerId, status: 'offered' },
      include: [{ model: Booking, as: 'booking', required: true, where: { scheduled_date: booking.scheduled_date } }]
    });
    for (const o of open) {
      const w = await elig.jobWindow(o.booking);
      if (elig.overlaps(win, w, elig.bufferMinutes(win, w, cfg.dispatch))) {
        await o.update({ status: 'revoked', responded_at: new Date() });
        await log(o.booking_id, { gardener_id: gardenerId, offer_id: o.id, reason: 'accepted_overlapping_job' }, 'Offer revoked — gardener took an overlapping job');
      }
    }
  } catch (e) { console.error('[dispatch] overlap revoke failed:', e.message); }
}

// Gardener declines an offer; advances the wave early if everyone responded.
async function decline(gardenerId, offerId, reason) {
  const offer = await DispatchOffer.findOne({ where: { id: offerId, gardener_id: gardenerId } });
  if (!offer || offer.status !== 'offered') return { ok: false, code: 410, message: 'Offer not open' };
  await offer.update({ status: 'declined', responded_at: new Date() });
  await log(offer.booking_id, { gardener_id: gardenerId, offer_id: offer.id, reason: reason || null }, 'Gardener declined dispatch offer');

  const booking = await Booking.findByPk(offer.booking_id);
  if (booking && booking.status === 'pending' && !booking.gardener_id && booking.dispatch_state === 'offering') {
    await advance(booking, await getPolicy());
  }
  return { ok: true };
}

// Take a job off its gardener and put it back into dispatch (new round).
// offerStatus: 'cancelled' excludes the gardener from every later round (their
// own cancellation / no-show); 'revoked' lets them be offered again (customer
// reschedule). Creates the offer record when the job was assigned directly.
async function releaseAndRedispatch(booking, gardenerId, { offerStatus = 'cancelled', cancelReason = null, exempt = false, emergency = false, priorityGardenerId = null } = {}) {
  const now = new Date();
  const updates = { status: offerStatus, responded_at: now, cancel_reason: cancelReason ? String(cancelReason).slice(0, 300) : null, cancel_exempt: !!exempt };
  if (emergency) updates.emergency_status = 'claimed';
  const [n] = await DispatchOffer.update(updates, { where: { booking_id: booking.id, gardener_id: gardenerId, status: 'accepted' } });
  let offer = null;
  if (n === 0) {
    offer = await DispatchOffer.create({
      booking_id: booking.id, gardener_id: gardenerId, round: Math.max(1, await currentRound(booking.id)), wave: 0,
      offered_at: booking.assigned_at || now, ...updates
    });
  } else {
    offer = await DispatchOffer.findOne({ where: { booking_id: booking.id, gardener_id: gardenerId, status: offerStatus }, order: [['id', 'DESC']] });
  }
  await booking.update({
    gardener_id: null, status: 'pending', assigned_at: null, en_route_at: null, gardener_arrived_at: null,
    dispatch_state: null
  });
  const round = (await currentRound(booking.id)) + 1;
  await startDispatch(booking.id, { round, force: true, priorityGardenerId });
  return offer;
}

// Revoke any open offers (ops assigned manually / customer cancelled).
async function revokeOpenOffers(bookingId, { manual } = {}) {
  const [n] = await DispatchOffer.update(
    { status: 'revoked', responded_at: new Date() },
    { where: { booking_id: bookingId, status: 'offered' } }
  );
  if (n > 0 || manual) {
    const booking = await Booking.findByPk(bookingId);
    if (booking && ['queued', 'offering', 'unassigned'].includes(booking.dispatch_state)) {
      await booking.update({ dispatch_state: manual ? 'manual' : booking.dispatch_state === 'queued' ? null : booking.dispatch_state });
    }
    if (n > 0) await log(bookingId, { revoked: n, manual: !!manual }, `Revoked ${n} open offer(s)`);
  }
  return n;
}

// Revoke every open offer a gardener holds (suspension, exit, model change,
// offers paused — policy 12h). Affected bookings advance on the next tick.
async function revokeGardenerOffers(gardenerId, reason) {
  const open = await DispatchOffer.findAll({ where: { gardener_id: gardenerId, status: 'offered' }, attributes: ['id', 'booking_id'] });
  if (!open.length) return 0;
  await DispatchOffer.update({ status: 'revoked', responded_at: new Date() }, { where: { id: { [Op.in]: open.map(o => o.id) } } });
  for (const o of open) await log(o.booking_id, { gardener_id: gardenerId, offer_id: o.id, reason }, `Offer revoked — ${reason}`);
  return open.length;
}

// ─── Customer reschedule (Dispatch spec §14) ─────────────────────────────────
// Called AFTER the booking row has the new date/time. If the assigned gardener
// is still eligible at the new time, they keep the job and may release it with
// no warning ("no obligation if the new time does not suit"). Otherwise the
// job is released, they are told, and it re-enters dispatch. Unassigned
// bookings already in dispatch restart with the new time.
async function onRescheduled(booking, { previous } = {}) {
  const cfg = await getPolicy();
  const out = { gardener_kept: false, released_gardener_id: null, redispatched: false };
  const gid = booking.gardener_id;
  if (gid && ['assigned'].includes(booking.status)) {
    const reason = await elig.checkGardener(gid, booking, cfg, 'accept');
    const gardener = await User.findByPk(gid, { attributes: ['id', 'fcm_token', 'name'] });
    if (!reason) {
      out.gardener_kept = true;
      await log(booking.id, { gardener_id: gid, previous }, 'Rescheduled — gardener still available, kept');
      notifications().notifyUserEverywhere(gid, {
        title: '📅 Job Rescheduled',
        body: `Booking ${booking.booking_number} moved to ${booking.scheduled_date}, ${timeLabel(booking.scheduled_time)}. If the new time doesn't suit you, release it from My Jobs — it won't count as a cancellation.`,
        type: 'info', data: { type: 'job_rescheduled', booking_id: booking.id, booking_number: booking.booking_number, release_free: true }
      }).catch(() => {});
      return out;
    }
    out.released_gardener_id = gid;
    await log(booking.id, { gardener_id: gid, reason, previous }, 'Rescheduled — gardener not available at the new time, released');
    notifications().notifyUserEverywhere(gid, {
      title: '📅 Job Released',
      body: `The customer moved booking ${booking.booking_number} to ${booking.scheduled_date}, ${timeLabel(booking.scheduled_time)}, which doesn't fit your schedule. It has been removed from your jobs — no action needed.`,
      type: 'info', data: { type: 'job_released_reschedule', booking_id: booking.id, booking_number: booking.booking_number }
    }).catch(() => {});
    await releaseAndRedispatch(booking, gid, { offerStatus: 'revoked', cancelReason: 'customer_rescheduled', exempt: true });
    out.redispatched = true;
    tellCustomer(booking, 'dispatch_reassigning', 'Assigning a gardener', 'We are assigning another gardener.');
    return out;
  }
  if (!gid && booking.status === 'pending' && booking.dispatch_state) {
    await revokeOpenOffers(booking.id);
    await booking.update({ dispatch_state: null });
    const round = (await currentRound(booking.id)) + 1;
    await startDispatch(booking.id, { round });
    out.redispatched = true;
  }
  return out;
}

// ─── The tick — cron every minute + lazy on gardener reads ───────────────────
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const cfg = await getPolicy();
    const d = cfg.dispatch;
    const now = new Date();

    // 1. Expire overdue offers (logged per booking, 12c.6).
    const overdue = await DispatchOffer.findAll({ where: { status: 'offered', expires_at: { [Op.lt]: now } }, attributes: ['id', 'booking_id', 'gardener_id'] });
    if (overdue.length) {
      await DispatchOffer.update({ status: 'expired', responded_at: now }, { where: { id: { [Op.in]: overdue.map(o => o.id) } } });
      const byBooking = {};
      overdue.forEach(o => { (byBooking[o.booking_id] = byBooking[o.booking_id] || []).push(o.gardener_id); });
      for (const [bid, gids] of Object.entries(byBooking)) await log(Number(bid), { expired: gids }, `${gids.length} offer(s) expired`);
    }

    // 2. Halfway reminders on still-open offers.
    if (d.halfway_reminder) {
      const open = await DispatchOffer.findAll({
        where: { status: 'offered', reminded_at: null },
        include: [
          { model: User, as: 'gardener', attributes: ['fcm_token'] },
          { model: Booking, as: 'booking', attributes: ['booking_number'] }
        ]
      });
      for (const o of open) {
        if (!o.offered_at || !o.expires_at) continue;
        const half = (o.offered_at.getTime() + o.expires_at.getTime()) / 2;
        if (now.getTime() >= half) {
          await o.update({ reminded_at: now });
          if (o.gardener?.fcm_token) {
            const minsLeft = Math.max(1, Math.round((o.expires_at.getTime() - now.getTime()) / 60000));
            require('./push.service').notify
              .offerExpiring(o.gardener.fcm_token, o.booking?.booking_number || '', minsLeft).catch(() => {});
          }
        }
      }
    }

    // 3. Safety net: clean offers whose booking got assigned/cancelled around us.
    const strays = await DispatchOffer.findAll({
      where: { status: 'offered' },
      include: [{ model: Booking, as: 'booking', attributes: ['id', 'status', 'gardener_id'] }]
    });
    for (const o of strays) {
      if (!o.booking || o.booking.status !== 'pending' || o.booking.gardener_id) {
        await o.update({ status: 'revoked', responded_at: now });
      }
    }

    const inHours = inWorkingHours(cfg);

    // 4. Sweep in visits that never entered dispatch: subscription / admin
    // visits reaching the lead window, and any paid one-time booking missed.
    const leadLimit = nowIST().add(Math.max(0, Number(d.lead_days ?? 3)), 'days').format('YYYY-MM-DD');
    const fresh = await Booking.findAll({
      where: {
        status: 'pending', gardener_id: null, dispatch_state: null,
        scheduled_date: { [Op.gte]: todayIST(), [Op.lte]: leadLimit },
        [Op.or]: [{ booking_type: 'subscription' }, { payment_status: 'paid' }]
      },
      attributes: ['id'], limit: 200
    });
    for (const b of fresh) {
      try { await startDispatch(b.id); } catch (e) { console.error(`[dispatch] sweep start failed for ${b.id}:`, e.message); }
    }

    // 5. Advance 'offering' bookings with no open offers; start 'queued' ones.
    const active = await Booking.findAll({
      where: { dispatch_state: { [Op.in]: ['offering', 'queued'] }, status: 'pending', gardener_id: null }
    });
    for (const b of active) {
      try {
        if (b.dispatch_state === 'queued') {
          if (inHours) await startDispatch(b.id);
        } else if (inHours) {
          await advance(b, cfg);
        }
      } catch (e) { console.error(`[dispatch] tick advance failed for booking ${b.id}:`, e.message); }
    }

    // 6. Searching too long (30 min): ops alert (unless the failed-offers alert
    // already went) + the customer's "still searching" message (12c.7).
    const alertMs = (d.alert_after_minutes || 30) * 60000;
    const stuck = await Booking.findAll({
      where: {
        dispatch_state: { [Op.in]: ['offering', 'queued'] }, status: 'pending', gardener_id: null,
        dispatch_started_at: { [Op.lt]: new Date(now.getTime() - alertMs) }
      }
    });
    for (const b of stuck) {
      if (!b.dispatch_alerted_at) {
        await b.update({ dispatch_alerted_at: now });
        alertOps('⏳ Dispatch Taking Long',
          `Booking ${b.booking_number} has had no acceptance for ${d.alert_after_minutes} minutes.`,
          { booking_id: b.id, reason: 'slow' });
      }
      if (await markAlert(b, 'customer_30m')) {
        tellCustomer(b, 'dispatch_still_searching', 'Still searching', 'Still searching. We will update you.');
      }
    }

    // 7. Jobs starting within the urgent window with no gardener.
    const urgentLimit = nowIST().add(Number(d.urgent_alert_hours ?? 2), 'hours');
    const soon = await Booking.findAll({
      where: {
        status: 'pending', gardener_id: null, dispatch_state: { [Op.ne]: null },
        scheduled_date: { [Op.in]: [todayIST(), urgentLimit.format('YYYY-MM-DD')] }
      }
    });
    for (const b of soon) await urgentCheck(b, cfg);

    // 8. Assigned-job alerts: 1-hour prompt, no-travel ops alert, gardener
    // no-show, customer wait over, visit stuck after arrival.
    await require('./dispatchConduct.service').jobAlerts(cfg).catch(e => console.error('[dispatch] job alerts failed:', e.message));

    // 9. Stale states whose gardener got set elsewhere → tidy.
    await Booking.update({ dispatch_state: 'assigned' }, {
      where: { dispatch_state: { [Op.in]: ['offering', 'queued', 'unassigned'] }, gardener_id: { [Op.ne]: null } }
    });
  } catch (e) {
    console.error('[dispatch] tick failed:', e.message);
  } finally {
    ticking = false;
  }
}

// Open offers for one gardener, app-ready (lazy-expires their stale ones first).
// Offer cards show service, area, slot, distance, earning and customer notes —
// never the full address or the customer's phone (shown only after accepting).
async function openOffersFor(gardenerId) {
  const now = new Date();
  await DispatchOffer.update(
    { status: 'expired', responded_at: now },
    { where: { gardener_id: gardenerId, status: 'offered', expires_at: { [Op.lt]: now } } }
  );
  const offers = await DispatchOffer.findAll({
    where: { gardener_id: gardenerId, status: 'offered' },
    include: [{
      model: Booking, as: 'booking',
      attributes: ['id', 'booking_number', 'booking_type', 'scheduled_date', 'scheduled_time', 'plant_count', 'service_address',
        'base_amount', 'status', 'gardener_id', 'customer_notes', 'vermicompost_kg', 'geofence_id', 'zone_id', 'extra_time_minutes'],
      include: [{ model: BookingAddOn, as: 'addons', attributes: ['quantity'], include: [{ model: AddOnService, as: 'addon', attributes: ['name'] }] }]
    }],
    order: [['expires_at', 'ASC']]
  });

  const profile = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  let sharePct = null;
  if (profile?.engagement_status === 'ACTIVE' && profile.engagement_model === 'COMMISSION') {
    const cfg = await getPolicy();
    sharePct = cfg.commission?.job_share_pct ?? null;
  }

  const out = [];
  for (const o of offers) {
    const b = o.booking;
    if (!b || b.status !== 'pending' || b.gardener_id) continue;
    const win = await elig.jobWindow(b);
    out.push({
      id: o.id,
      booking_id: b.id,
      booking_number: b.booking_number,
      service_type: b.booking_type,
      service_label: SERVICE_LABELS[b.booking_type] || 'Plant care visit',
      addons: (b.addons || []).map(a => ({ name: a.addon?.name || 'Add-on', quantity: a.quantity })),
      vermicompost_kg: b.vermicompost_kg || null,
      customer_notes: b.customer_notes || null,
      scheduled_date: b.scheduled_date,
      scheduled_time: b.scheduled_time,
      duration_minutes: win.duration,
      plant_count: b.plant_count,
      area: maskAddress(b.service_address),
      distance_km: o.distance_km == null ? null : parseFloat(o.distance_km),
      wave: o.wave,
      offered_at: o.offered_at,
      expires_at: o.expires_at,
      earning_estimate: sharePct != null
        ? Math.round((parseFloat(b.base_amount) || 0) * sharePct) / 100
        : null
    });
  }
  return out;
}

module.exports = {
  startDispatch, tick, accept, decline, revokeOpenOffers, revokeGardenerOffers, openOffersFor,
  releaseAndRedispatch, onRescheduled, currentRound, tellCustomer, alertOps, markAlert, alerts, log,
  maskAddress, timeLabel, INELIGIBLE_MESSAGES,
  // Kept for existing callers; implemented in dispatchConduct.service.
  cancelAccepted: (...a) => require('./dispatchConduct.service').cancelAccepted(...a),
};
