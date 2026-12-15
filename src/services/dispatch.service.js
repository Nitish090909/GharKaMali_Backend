// ─── WAVE DISPATCH ENGINE ─────────────────────────────────────────────────────
// Offers unassigned on-demand bookings to gardeners in ranked waves of N
// (policy: dispatch.wave_size, default 5). First accept wins atomically; when a
// wave expires or everyone declines, the next wave goes out. After the
// configured waves the radius widens once (escalation wave), then the booking
// is marked 'unassigned' and ops + the customer are told.
//
// Every tunable comes from gardenerPolicy.getPolicy().dispatch — editable live
// in the admin panel. Working hours come from policy.day.shift_start/end (IST):
// bookings that arrive outside them are 'queued' and dispatched at open.
//
// Rounds: a booking normally lives in round 1. When a gardener cancels an
// accepted job, re-dispatch starts round 2 (then 3, …): everyone may be offered
// again EXCEPT gardeners with a 'cancelled' offer on this booking (the ruled
// no-deduction cancellation policy: no fee, but you don't get the job back).
const { Op } = require('sequelize');
const {
  Booking, User, GardenerProfile, GardenerZone, DispatchOffer, BookingLog, sequelize
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST } = require('../utils/time');

const ACTIVE_JOB_STATUSES = ['assigned', 'en_route', 'arrived', 'in_progress'];

const log = (booking_id, meta, description) =>
  BookingLog.create({ booking_id, event_type: 'dispatched', actor_role: 'system', meta, description })
    .catch(e => console.error('[dispatch] log failed:', e.message));

// ─── Geometry / time helpers ─────────────────────────────────────────────────
function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = d => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Is the IST wall clock inside dispatch working hours (policy.day shift)?
function inWorkingHours(cfg) {
  const hhmm = nowIST().format('HH:mm');
  const start = cfg.day?.shift_start || '09:00';
  const end = cfg.day?.shift_end || '18:00';
  return hhmm >= start && hhmm < end;
}

// Offer window in minutes: near jobs get the short window, far jobs the long one.
function windowMinutes(booking, d) {
  const when = `${booking.scheduled_date}T${booking.scheduled_time || '09:00:00'}+05:30`;
  const hoursAway = (new Date(when).getTime() - Date.now()) / 36e5;
  return hoursAway > d.near_threshold_hours ? d.window_minutes_far : d.window_minutes_near;
}

// IST weekday for a YYYY-MM-DD scheduled_date, in the short form the
// engagement API stores in available_days ('mon'…'sun').
function weekdayOf(dateStr) {
  const names = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  return names[new Date(`${dateStr}T12:00:00+05:30`).getUTCDay()];
}

// First comma segment of an address is usually the house/flat — mask it so the
// full address is only revealed after acceptance (spec 12c).
function maskAddress(address) {
  if (!address) return 'Your area';
  const parts = String(address).split(',').map(s => s.trim()).filter(Boolean);
  return (parts.length > 2 ? parts.slice(1) : parts).join(', ');
}

// ─── Candidate selection + ranking ───────────────────────────────────────────
// Returns ranked [{ user, profile, distanceKm|null, score }] eligible for this
// booking within radiusKm, excluding `excludeIds`.
async function rankedCandidates(booking, cfg, radiusKm, excludeIds) {
  const d = cfg.dispatch;

  const users = await User.findAll({
    where: {
      role: 'gardener', is_active: true, is_approved: true,
      ...(excludeIds.length ? { id: { [Op.notIn]: excludeIds } } : {})
    },
    attributes: ['id', 'name', 'phone', 'fcm_token', 'latitude', 'longitude'],
    include: [{ model: GardenerProfile, as: 'gardenerProfile', required: true }]
  });

  // Zone-roster fallback: gardeners mapped to the booking's geofence count as
  // in-range even without usable coordinates (today's data has zones, not GPS).
  const zoneIds = new Set();
  if (booking.geofence_id) {
    const rows = await GardenerZone.findAll({
      where: { geofence_id: booking.geofence_id }, attributes: ['gardener_id']
    });
    rows.forEach(r => zoneIds.add(r.gardener_id));
  }

  const bLat = parseFloat(booking.service_latitude), bLng = parseFloat(booking.service_longitude);
  const hasBookingCoords = Number.isFinite(bLat) && Number.isFinite(bLng);
  const jobWeekday = weekdayOf(booking.scheduled_date);
  const freshMs = (d.live_location_fresh_minutes || 15) * 60000;

  const candidates = [];
  for (const u of users) {
    const p = u.gardenerProfile;

    // Engagement-model availability rules (15 Dec ruling: fixed 9–6 by model).
    if (!require('./gardenerOnboarding.service').isDispatchEligible(p, cfg)) continue; // ACTIVE (or legacy) + current T&C
    const model = p.engagement_status === 'ACTIVE' ? p.engagement_model : null;
    if (model === 'DAY_BASED') {
      const days = Array.isArray(p.available_days)
        ? p.available_days.map(x => String(x).toLowerCase().slice(0, 3)) : [];
      if (!days.includes(jobWeekday)) continue;
    } else if (model === 'COMMISSION') {
      if (!p.is_available) continue;
    } else if (model !== 'SALARIED') {
      // Legacy gardener (no model yet): respect their availability toggle.
      if (!p.is_available) continue;
    }

    // Position: live location if fresh, else base location.
    let gLat = null, gLng = null;
    const live = p.last_location_update && (Date.now() - new Date(p.last_location_update).getTime()) < freshMs;
    if (live && p.current_latitude != null) { gLat = parseFloat(p.current_latitude); gLng = parseFloat(p.current_longitude); }
    else if (u.latitude != null) { gLat = parseFloat(u.latitude); gLng = parseFloat(u.longitude); }

    let distanceKm = null;
    if (hasBookingCoords && Number.isFinite(gLat) && Number.isFinite(gLng)) {
      distanceKm = haversineKm(bLat, bLng, gLat, gLng);
      if (distanceKm > radiusKm) continue;
    } else if (!zoneIds.has(u.id)) {
      continue; // no usable geometry and not rostered to this zone
    }

    candidates.push({ user: u, profile: p, distanceKm });
  }
  if (!candidates.length) return [];

  const ids = candidates.map(c => c.user.id);

  // Reliability: offer response history, last 90 days (Laplace-smoothed).
  const since = new Date(Date.now() - 90 * 864e5);
  const history = await DispatchOffer.findAll({
    where: { gardener_id: { [Op.in]: ids }, created_at: { [Op.gte]: since }, status: { [Op.in]: ['accepted', 'declined', 'expired'] } },
    attributes: ['gardener_id', 'status']
  });
  const rel = {};
  for (const o of history) {
    rel[o.gardener_id] = rel[o.gardener_id] || { acc: 0, tot: 0 };
    rel[o.gardener_id].tot++;
    if (o.status === 'accepted') rel[o.gardener_id].acc++;
  }

  // Fairness: time since each candidate's last assigned job.
  const lastJobs = await Booking.findAll({
    where: { gardener_id: { [Op.in]: ids }, assigned_at: { [Op.ne]: null } },
    attributes: ['gardener_id', [sequelize.fn('MAX', sequelize.col('assigned_at')), 'last_at']],
    group: ['gardener_id'], raw: true
  });
  const lastAt = Object.fromEntries(lastJobs.map(r => [r.gardener_id, new Date(r.last_at).getTime()]));

  // Cluster: candidate already has an active job that day near this booking.
  const sameDay = hasBookingCoords ? await Booking.findAll({
    where: {
      gardener_id: { [Op.in]: ids }, scheduled_date: booking.scheduled_date,
      status: { [Op.in]: ACTIVE_JOB_STATUSES }, service_latitude: { [Op.ne]: null }
    },
    attributes: ['gardener_id', 'service_latitude', 'service_longitude'], raw: true
  }) : [];
  const clustered = new Set();
  for (const b of sameDay) {
    if (haversineKm(bLat, bLng, parseFloat(b.service_latitude), parseFloat(b.service_longitude)) <= 2) {
      clustered.add(b.gardener_id);
    }
  }

  const w = d.rank_weights || {};
  const wSum = ['proximity', 'cluster', 'quality', 'reliability', 'fairness']
    .reduce((s, k) => s + (Number(w[k]) || 0), 0) || 1;

  for (const c of candidates) {
    const proximity = c.distanceKm == null ? 0.4 : Math.max(0, 1 - c.distanceKm / radiusKm);
    const rating = c.profile.total_jobs > 0
      ? (parseFloat(c.profile.rating) || d.new_gardener_rating)
      : d.new_gardener_rating;
    const quality = Math.min(rating / 5, 1);
    const h = rel[c.user.id];
    const reliability = h ? (h.acc + 2) / (h.tot + 3) : 0.8;
    const last = lastAt[c.user.id];
    const fairness = last ? Math.min((Date.now() - last) / (7 * 864e5), 1) : 1;
    const cluster = clustered.has(c.user.id) ? 1 : 0;
    c.score = ((Number(w.proximity) || 0) * proximity + (Number(w.cluster) || 0) * cluster +
      (Number(w.quality) || 0) * quality + (Number(w.reliability) || 0) * reliability +
      (Number(w.fairness) || 0) * fairness) / wSum;
  }

  return candidates.sort((a, b) => b.score - a.score);
}

// ─── Wave emission ───────────────────────────────────────────────────────────
// Create and push the offers of (round, wave). Returns how many went out.
async function sendWave(booking, cfg, round, wave) {
  const d = cfg.dispatch;
  const escalationWave = (d.waves || 3) + 1;
  const radiusKm = wave >= escalationWave ? d.expanded_radius_km : d.radius_km;

  // Already offered this round (any status) never gets a second offer in it;
  // a gardener who cancelled an accepted offer is out for ALL rounds.
  const prior = await DispatchOffer.findAll({
    where: { booking_id: booking.id }, attributes: ['gardener_id', 'round', 'status'], raw: true
  });
  const excluded = new Set();
  for (const o of prior) {
    if (o.round === round || o.status === 'cancelled') excluded.add(o.gardener_id);
  }

  const ranked = await rankedCandidates(booking, cfg, radiusKm, [...excluded]);
  // Escalation wave blasts everyone still eligible in the widened radius.
  const picked = wave >= escalationWave ? ranked : ranked.slice(0, d.wave_size || 5);
  if (!picked.length) return 0;

  const minutes = windowMinutes(booking, d);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + minutes * 60000);

  await DispatchOffer.bulkCreate(picked.map(c => ({
    booking_id: booking.id, gardener_id: c.user.id, round, wave,
    status: 'offered', offered_at: now, expires_at: expiresAt,
    distance_km: c.distanceKm == null ? null : Math.round(c.distanceKm * 100) / 100,
    score: Math.round(c.score * 10000) / 10000,
    policy_version: cfg.version
  })));

  const { notify } = require('./push.service');
  const area = maskAddress(booking.service_address);
  for (const c of picked) {
    if (c.user.fcm_token) {
      notify.newJobOffer(c.user.fcm_token, booking.booking_number, area,
        booking.scheduled_date, booking.scheduled_time,
        c.distanceKm == null ? null : Math.round(c.distanceKm * 10) / 10, minutes)
        .catch(() => {});
    }
  }

  await log(booking.id, { round, wave, radius_km: radiusKm, offered: picked.map(c => c.user.id), window_minutes: minutes },
    `Dispatch wave ${wave} (round ${round}): offered to ${picked.length} gardener(s)`);
  return picked.length;
}

// All waves exhausted — give up and escalate to ops.
async function finalizeUnassigned(booking) {
  await booking.update({ dispatch_state: 'unassigned' });
  await log(booking.id, { reason: 'waves_exhausted' }, 'Dispatch exhausted all waves — needs manual assignment');
  const notificationService = require('./notification.service');
  notificationService.notifyAdmins({
    title: '🚨 Unassigned Booking',
    body: `No gardener accepted booking ${booking.booking_number} (${booking.scheduled_date}). Manual assignment needed.`,
    type: 'warning', data: { booking_id: booking.id }
  }).catch(() => {});
  notificationService.notifyUser(booking.customer_id, {
    title: '🌿 Finding Your Gardener',
    body: `We're arranging the best gardener for your visit on ${booking.scheduled_date}. Our team will confirm shortly.`,
    type: 'info', data: { booking_id: booking.id }
  }).catch(() => {});
}

// Current round of a booking (max round among its offers; 0 = none yet).
async function currentRound(bookingId) {
  return (await DispatchOffer.max('round', { where: { booking_id: bookingId } })) || 0;
}

// Advance a booking whose current wave has fully resolved (expired/declined).
async function advance(booking, cfg) {
  const open = await DispatchOffer.count({ where: { booking_id: booking.id, status: 'offered' } });
  if (open > 0) return;
  const round = await currentRound(booking.id) || 1;
  const lastWave = (await DispatchOffer.max('wave', { where: { booking_id: booking.id, round } })) || 0;
  const escalationWave = (cfg.dispatch.waves || 3) + 1;

  for (let wave = lastWave + 1; wave <= escalationWave; wave++) {
    if (await sendWave(booking, cfg, round, wave) > 0) return;
  }
  await finalizeUnassigned(booking);
}

// ─── Public API ──────────────────────────────────────────────────────────────

// Kick off (or re-kick) dispatch for a booking. Safe to call repeatedly: only
// pending, unassigned, paid-for on-demand bookings move; anything else no-ops.
async function startDispatch(bookingId, { round } = {}) {
  const booking = await Booking.findByPk(bookingId);
  if (!booking) return;
  if (booking.booking_type !== 'ondemand' || booking.status !== 'pending' || booking.gardener_id) return;

  const cfg = await getPolicy();
  if (!inWorkingHours(cfg)) {
    if (booking.dispatch_state !== 'queued') {
      await booking.update({ dispatch_state: 'queued', dispatch_started_at: booking.dispatch_started_at || new Date() });
      await log(booking.id, { reason: 'outside_working_hours' }, 'Dispatch queued until working hours');
    }
    return;
  }

  // Already offering? Don't double-send; the tick advances it.
  const open = await DispatchOffer.count({ where: { booking_id: booking.id, status: 'offered' } });
  if (open > 0) return;

  const r = round || (await currentRound(booking.id)) + 1;
  await booking.update({ dispatch_state: 'offering', dispatch_started_at: booking.dispatch_started_at || new Date(), dispatch_alerted_at: null });

  const escalationWave = (cfg.dispatch.waves || 3) + 1;
  for (let wave = 1; wave <= escalationWave; wave++) {
    if (await sendWave(booking, cfg, r, wave) > 0) return;
  }
  await finalizeUnassigned(booking);
}

// Gardener accepts an offer. First accept wins — atomic under row locks.
async function accept(gardenerId, offerId) {
  const result = await sequelize.transaction(async (t) => {
    const offer = await DispatchOffer.findOne({
      where: { id: offerId, gardener_id: gardenerId },
      transaction: t, lock: t.LOCK.UPDATE
    });
    if (!offer || offer.status !== 'offered') return { ok: false, code: 410, message: 'Job no longer available' };
    if (offer.expires_at && offer.expires_at < new Date()) {
      await offer.update({ status: 'expired' }, { transaction: t });
      return { ok: false, code: 410, message: 'This offer has expired' };
    }
    const booking = await Booking.findOne({ where: { id: offer.booking_id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!booking || booking.status !== 'pending' || booking.gardener_id) {
      await offer.update({ status: 'revoked', responded_at: new Date() }, { transaction: t });
      return { ok: false, code: 410, message: 'Job no longer available' };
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

  if (result.ok) {
    const { booking, offer } = result;
    await log(booking.id, { gardener_id: gardenerId, round: offer.round, wave: offer.wave, offer_id: offer.id },
      'Gardener accepted dispatch offer');
    try {
      const customer = await User.findByPk(booking.customer_id, { attributes: ['id', 'name', 'fcm_token', 'phone'] });
      const gardener = await User.findByPk(gardenerId, { attributes: ['id', 'name', 'fcm_token'] });
      const notificationService = require('./notification.service');
      const { notify } = require('./push.service');
      await notificationService.notifyUser(booking.customer_id, {
        title: '✅ Gardener Assigned',
        body: `${gardener?.name || 'A gardener'} will handle your visit on ${booking.scheduled_date}.`,
        type: 'success', data: { booking_id: booking.id }
      });
      if (customer?.fcm_token) {
        notify.custom(customer.fcm_token, '✅ Gardener Assigned',
          `${gardener?.name || 'A gardener'} accepted your booking ${booking.booking_number}.`,
          { type: 'gardener_assigned', booking_number: booking.booking_number }).catch(() => {});
      }
    } catch (e) { console.error('[dispatch] accept notify failed:', e.message); }
  }
  return result;
}

// Gardener declines an offer; advances the wave early if everyone responded.
async function decline(gardenerId, offerId, reason) {
  const offer = await DispatchOffer.findOne({ where: { id: offerId, gardener_id: gardenerId } });
  if (!offer || offer.status !== 'offered') return { ok: false, code: 410, message: 'Offer not open' };
  await offer.update({ status: 'declined', responded_at: new Date() });
  await log(offer.booking_id, { gardener_id: gardenerId, offer_id: offer.id, reason: reason || null }, 'Gardener declined dispatch offer');

  const booking = await Booking.findByPk(offer.booking_id);
  if (booking && booking.status === 'pending' && !booking.gardener_id && booking.dispatch_state === 'offering') {
    const cfg = await getPolicy();
    await advance(booking, cfg);
  }
  return { ok: true };
}

// Gardener cancels a job they had accepted. Ruled policy: no money deducted;
// reason recorded; job re-dispatched excluding them; warnings count per month
// and ops are alerted on the 3rd.
async function cancelAccepted(gardenerId, bookingId, reason) {
  const booking = await Booking.findOne({ where: { id: bookingId, gardener_id: gardenerId } });
  if (!booking) return { ok: false, code: 404, message: 'Booking not found' };
  if (!['assigned', 'en_route'].includes(booking.status)) {
    return { ok: false, code: 400, message: 'This job can no longer be cancelled from the app. Contact support.' };
  }
  if (!reason || !String(reason).trim()) return { ok: false, code: 400, message: 'A cancellation reason is required' };

  await DispatchOffer.update(
    { status: 'cancelled', responded_at: new Date() },
    { where: { booking_id: booking.id, gardener_id: gardenerId, status: 'accepted' } }
  );
  await booking.update({
    gardener_id: null, status: 'pending', assigned_at: null, en_route_at: null,
    dispatch_state: booking.booking_type === 'ondemand' ? 'offering' : null
  });
  await log(booking.id, { gardener_id: gardenerId, reason: String(reason).trim() }, 'Gardener cancelled accepted job');

  // Monthly warning count (cancelled offers this calendar month, IST).
  const monthStart = nowIST().startOf('month').toDate();
  const count = await DispatchOffer.count({
    where: { gardener_id: gardenerId, status: 'cancelled', responded_at: { [Op.gte]: monthStart } }
  });
  const notificationService = require('./notification.service');
  notificationService.notifyUser(gardenerId, {
    title: count === 1 ? '⚠️ Cancellation Warning' : '⚠️ Repeated Cancellations',
    body: count === 1
      ? 'You cancelled an accepted job. No fee was deducted, but repeated cancellations lead to an ops review.'
      : `You have cancelled ${count} accepted jobs this month. ${count >= 3 ? 'Your account is under ops review.' : 'A 3rd cancellation triggers an ops review.'}`,
    type: 'warning', data: { booking_id: booking.id }
  }).catch(() => {});
  if (count >= 3) {
    notificationService.notifyAdmins({
      title: '🚨 Gardener Cancellation Review',
      body: `Gardener #${gardenerId} has cancelled ${count} accepted jobs this month (latest: ${booking.booking_number}). Review required.`,
      type: 'warning', data: { gardener_id: gardenerId, booking_id: booking.id }
    }).catch(() => {});
  }
  notificationService.notifyUser(booking.customer_id, {
    title: '🌿 Reassigning Your Gardener',
    body: `Your gardener for ${booking.scheduled_date} had to cancel. We're assigning a new one right away.`,
    type: 'info', data: { booking_id: booking.id }
  }).catch(() => {});

  if (booking.booking_type === 'ondemand') {
    const round = (await currentRound(booking.id)) + 1;
    await startDispatch(booking.id, { round });
  } else {
    notificationService.notifyAdmins({
      title: '🚨 Subscription Visit Needs Gardener',
      body: `Gardener cancelled subscription visit ${booking.booking_number} (${booking.scheduled_date}). Assign a replacement.`,
      type: 'warning', data: { booking_id: booking.id }
    }).catch(() => {});
  }
  return { ok: true, cancellations_this_month: count };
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

// ─── The tick — cron every minute + lazy on gardener reads ───────────────────
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const cfg = await getPolicy();
    const now = new Date();

    // 1. Expire overdue offers.
    await DispatchOffer.update(
      { status: 'expired', responded_at: now },
      { where: { status: 'offered', expires_at: { [Op.lt]: now } } }
    );

    // 2. Halfway reminders on still-open offers.
    if (cfg.dispatch.halfway_reminder) {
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

    // 4. Advance 'offering' bookings with no open offers; start 'queued' ones.
    const inHours = inWorkingHours(cfg);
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

    // 5. Ops alert: dispatch running too long without an acceptance.
    const alertMs = (cfg.dispatch.alert_after_minutes || 30) * 60000;
    const stuck = await Booking.findAll({
      where: {
        dispatch_state: 'offering', status: 'pending', gardener_id: null, dispatch_alerted_at: null,
        dispatch_started_at: { [Op.lt]: new Date(now.getTime() - alertMs) }
      }
    });
    for (const b of stuck) {
      await b.update({ dispatch_alerted_at: now });
      require('./notification.service').notifyAdmins({
        title: '⏳ Dispatch Taking Long',
        body: `Booking ${b.booking_number} has had no acceptance for ${cfg.dispatch.alert_after_minutes} minutes.`,
        type: 'warning', data: { booking_id: b.id }
      }).catch(() => {});
    }

    // 6. Stale 'unassigned' / 'queued' bookings whose status changed → tidy.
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
      attributes: ['id', 'booking_number', 'scheduled_date', 'scheduled_time', 'plant_count', 'service_address', 'base_amount', 'status', 'gardener_id']
    }],
    order: [['expires_at', 'ASC']]
  });

  const profile = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  let sharePct = null;
  if (profile?.engagement_status === 'ACTIVE' && profile.engagement_model === 'COMMISSION') {
    const cfg = await getPolicy();
    sharePct = cfg.commission?.job_share_pct ?? null;
  }

  return offers
    .filter(o => o.booking && o.booking.status === 'pending' && !o.booking.gardener_id)
    .map(o => ({
      id: o.id,
      booking_number: o.booking.booking_number,
      scheduled_date: o.booking.scheduled_date,
      scheduled_time: o.booking.scheduled_time,
      plant_count: o.booking.plant_count,
      area: maskAddress(o.booking.service_address),
      distance_km: o.distance_km == null ? null : parseFloat(o.distance_km),
      wave: o.wave,
      offered_at: o.offered_at,
      expires_at: o.expires_at,
      earning_estimate: sharePct != null
        ? Math.round((parseFloat(o.booking.base_amount) || 0) * sharePct) / 100
        : null
    }));
}

module.exports = {
  startDispatch, tick, accept, decline, cancelAccepted, revokeOpenOffers, openOffersFor
};
