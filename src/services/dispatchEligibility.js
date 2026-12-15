// ─── DISPATCH ELIGIBILITY ─────────────────────────────────────────────────────
// One rule set, used at offer time, at accept time, for the customer slot check
// (One-Time §4/§7) and for reschedules (Gardener Policy v1.1 §5.3, 12c.1, 12c.5):
//
//   • gardener active: user active + approved; engagement ACTIVE (or legacy NULL)
//   • not on approved leave that day, offers not paused by ops (5.7)
//   • engagement model: A any day, B availability on (live offers only),
//     C only on a chosen day and only for jobs that start AND end within the
//     shift (policy.day.shift_start/end) — every model must START within it
//   • no overlapping job including the travel buffer (30 min same society,
//     45 min otherwise — Dispatch spec §4), and at offer time no overlapping
//     open offer either (5.2.4)
//   • daily capacity: policy.dispatch.daily_visit_capacity jobs a day
//   • in area: straight-line distance ≤ radius from live location (< 15 min
//     old) else the home pin; zone roster when either side has no coordinates
//
// Visit duration = the zone's visit_minutes (the same figure the gardener-app
// timer counts down) + any time add-ons on the booking.
const { Op } = require('sequelize');
const { User, GardenerProfile, GardenerZone, Booking, DispatchOffer, LeaveRequest, Geofence } = require('../models');

const ACTIVE_JOB_STATUSES = ['assigned', 'en_route', 'arrived', 'in_progress'];
const CAPACITY_STATUSES = [...ACTIVE_JOB_STATUSES, 'completed'];
const DEFAULT_VISIT_MINUTES = 60;

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? (+m[1]) * 60 + (+m[2]) : null;
};
const fmtMin = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const dateStr = (d) => String(d || '').slice(0, 10);
const weekdayOf = (iso) => ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${iso}T12:00:00+05:30`).getUTCDay()];
const coords = (lat, lng) => {
  const a = parseFloat(lat), b = parseFloat(lng);
  return Number.isFinite(a) && Number.isFinite(b) && !(a === 0 && b === 0) ? { lat: a, lng: b } : null;
};

// Start instant of a booking (ms since epoch), IST wall clock.
function startMs(booking) {
  const t = String(booking.scheduled_time || '09:00:00');
  return new Date(`${dateStr(booking.scheduled_date)}T${t.length === 5 ? `${t}:00` : t}+05:30`).getTime();
}

// Zone visit minutes, cached briefly (zones change rarely).
const zoneMinutesCache = new Map();
async function zoneVisitMinutes(geofenceId) {
  if (!geofenceId) return DEFAULT_VISIT_MINUTES;
  const hit = zoneMinutesCache.get(geofenceId);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  const z = await Geofence.findByPk(geofenceId, { attributes: ['id', 'visit_minutes'] }).catch(() => null);
  const v = parseInt(z?.visit_minutes) || DEFAULT_VISIT_MINUTES;
  zoneMinutesCache.set(geofenceId, { v, at: Date.now() });
  return v;
}

// { start, end, lat, lng } in minutes since IST midnight for a booking-like object.
async function jobWindow(b) {
  const start = toMin(b.scheduled_time) ?? toMin('09:00');
  const dur = (await zoneVisitMinutes(b.geofence_id || b.zone_id)) + (parseInt(b.extra_time_minutes) || 0);
  const c = coords(b.service_latitude, b.service_longitude);
  return { start, end: start + dur, duration: dur, lat: c?.lat ?? null, lng: c?.lng ?? null };
}

function bufferMinutes(a, b, d) {
  const same = d.travel_buffer_same_society_minutes ?? 30;
  const other = d.travel_buffer_minutes ?? 45;
  if (a.lat != null && b.lat != null && haversineKm(a.lat, a.lng, b.lat, b.lng) <= (d.same_society_km ?? 0.3)) return same;
  return other;
}
const overlaps = (a, b, buf) => a.start < b.end + buf && b.start < a.end + buf;

// Everything needed to judge gardeners for jobs on ONE date, loaded in a few
// queries: their jobs that day, their open offers on other bookings that day,
// approved leave. `excludeBookingId` = the job being judged (never clashes with itself).
async function loadDayContext(date, gardenerIds, { excludeBookingId = null, withOffers = true, transaction } = {}) {
  const ctx = { date, jobs: {}, offers: {}, onLeave: new Set(), count: {} };
  if (!gardenerIds.length) return ctx;
  const notSelf = excludeBookingId ? { id: { [Op.ne]: excludeBookingId } } : {};

  const jobs = await Booking.findAll({
    where: { gardener_id: { [Op.in]: gardenerIds }, scheduled_date: date, status: { [Op.in]: CAPACITY_STATUSES }, ...notSelf },
    attributes: ['id', 'gardener_id', 'status', 'scheduled_date', 'scheduled_time', 'geofence_id', 'zone_id', 'extra_time_minutes', 'service_latitude', 'service_longitude'],
    transaction,
  });
  for (const j of jobs) {
    ctx.count[j.gardener_id] = (ctx.count[j.gardener_id] || 0) + 1;
    if (!ACTIVE_JOB_STATUSES.includes(j.status)) continue; // completed: capacity only
    (ctx.jobs[j.gardener_id] = ctx.jobs[j.gardener_id] || []).push({ id: j.id, ...(await jobWindow(j)) });
  }

  if (withOffers) {
    const offers = await DispatchOffer.findAll({
      where: { gardener_id: { [Op.in]: gardenerIds }, status: 'offered', expires_at: { [Op.gt]: new Date() } },
      include: [{
        model: Booking, as: 'booking', required: true,
        where: { scheduled_date: date, status: 'pending', gardener_id: null, ...notSelf },
        attributes: ['id', 'scheduled_date', 'scheduled_time', 'geofence_id', 'zone_id', 'extra_time_minutes', 'service_latitude', 'service_longitude'],
      }],
      transaction,
    });
    for (const o of offers) {
      (ctx.offers[o.gardener_id] = ctx.offers[o.gardener_id] || []).push({ id: o.booking.id, offer_id: o.id, ...(await jobWindow(o.booking)) });
    }
  }

  const leaves = await LeaveRequest.findAll({
    where: { gardener_id: { [Op.in]: gardenerIds }, status: 'approved', from_date: { [Op.lte]: date }, to_date: { [Op.gte]: date } },
    attributes: ['gardener_id'],
    transaction,
  });
  leaves.forEach(l => ctx.onLeave.add(l.gardener_id));
  return ctx;
}

// Why `user` (with .gardenerProfile) can't take job `win` on ctx.date — or null
// when eligible. mode: 'offer' (live offer), 'accept' (re-check on accept) or
// 'plan' (slot check for a future booking: availability toggle ignored).
function ineligibleReason(user, win, ctx, cfg, mode = 'offer') {
  const p = user.gardenerProfile;
  const d = cfg.dispatch;
  if (!p) return 'no_profile';
  if (user.is_active === false || user.is_approved === false) return 'inactive';
  if (p.engagement_status && p.engagement_status !== 'ACTIVE') return `status_${String(p.engagement_status).toLowerCase()}`;
  // Onboarding gate: current T&C (or the rollout grace) and legacy_dispatch.
  if (!require('./gardenerOnboarding.service').isDispatchEligible(p, cfg)) return 'tnc_not_accepted';
  if (p.offers_paused_at) return 'offers_paused';
  if (ctx.onLeave.has(user.id)) return 'on_leave';

  const shiftStart = toMin(cfg.day?.shift_start || '09:00');
  const shiftEnd = toMin(cfg.day?.shift_end || '18:00');
  if (win.start < shiftStart || win.start >= shiftEnd) return 'outside_working_hours';

  const model = p.engagement_status === 'ACTIVE' ? p.engagement_model : null;
  if (model === 'DAY_BASED') {
    const days = Array.isArray(p.available_days) ? p.available_days.map(x => String(x).toLowerCase().slice(0, 3)) : [];
    if (!days.includes(weekdayOf(ctx.date))) return 'not_a_chosen_day';
    if (win.end > shiftEnd) return 'ends_after_shift';
  } else if (model !== 'SALARIED' && mode === 'offer') {
    // B (and legacy): the availability toggle is a live switch — it gates live
    // offers, not plans for a later date nor an explicit accept.
    if (!p.is_available) return 'availability_off';
  }

  const cap = Math.max(1, Math.floor(Number(d.daily_visit_capacity) || 6));
  if ((ctx.count[user.id] || 0) >= cap) return 'daily_capacity_full';

  for (const j of ctx.jobs[user.id] || []) {
    if (overlaps(win, j, bufferMinutes(win, j, d))) return 'overlapping_job';
  }
  if (mode === 'offer') {
    for (const o of ctx.offers[user.id] || []) {
      if (overlaps(win, o, bufferMinutes(win, o, d))) return 'overlapping_open_offer';
    }
  }
  return null;
}

// Gardener position: live location if fresh (< live_location_fresh_minutes),
// else the home pin (policy 5.1). Future bookings (mode 'plan') use home pin.
function gardenerPosition(user, cfg, mode) {
  const p = user.gardenerProfile;
  const freshMs = (cfg.dispatch.live_location_fresh_minutes || 15) * 60000;
  if (mode !== 'plan' && p?.last_location_update && (Date.now() - new Date(p.last_location_update).getTime()) < freshMs) {
    const live = coords(p.current_latitude, p.current_longitude);
    if (live) return live;
  }
  return coords(user.latitude, user.longitude);
}

// Eligible gardeners for a booking-like object within radiusKm, excluding ids.
// Returns [{ user, profile, distanceKm|null }] (unranked) plus `win`.
async function eligibleGardeners(booking, cfg, { radiusKm, excludeIds = [], mode = 'offer', excludeBookingId = null } = {}) {
  const users = await User.findAll({
    where: {
      role: 'gardener', is_active: true, is_approved: true,
      ...(excludeIds.length ? { id: { [Op.notIn]: excludeIds } } : {}),
    },
    attributes: ['id', 'name', 'phone', 'fcm_token', 'latitude', 'longitude', 'is_active', 'is_approved'],
    include: [{ model: GardenerProfile, as: 'gardenerProfile', required: true }],
  });

  const zoneIds = new Set();
  const gid = booking.geofence_id || booking.zone_id;
  if (gid) {
    (await GardenerZone.findAll({ where: { geofence_id: gid }, attributes: ['gardener_id'] }))
      .forEach(r => zoneIds.add(r.gardener_id));
  }
  const b = coords(booking.service_latitude, booking.service_longitude);
  const radius = radiusKm ?? cfg.dispatch.radius_km;

  const inArea = [];
  for (const u of users) {
    const g = gardenerPosition(u, cfg, mode);
    let distanceKm = null;
    if (b && g) {
      distanceKm = haversineKm(b.lat, b.lng, g.lat, g.lng);
      if (distanceKm > radius) continue;
    } else if (!zoneIds.has(u.id)) {
      continue;
    }
    inArea.push({ user: u, profile: u.gardenerProfile, distanceKm });
  }
  const win = await jobWindow(booking);
  if (!inArea.length) return { list: [], win };

  const ctx = await loadDayContext(dateStr(booking.scheduled_date), inArea.map(c => c.user.id),
    { excludeBookingId: excludeBookingId ?? booking.id ?? null, withOffers: mode === 'offer' });
  const list = inArea.filter(c => !ineligibleReason(c.user, win, ctx, cfg, mode));
  return { list, win, ctx };
}

// Re-check ONE gardener for a booking (accept / reschedule keep-or-release).
async function checkGardener(gardenerId, booking, cfg, mode = 'accept', { transaction } = {}) {
  const win = await jobWindow(booking); // warms the zone cache before any lock
  const user = await User.findOne({
    where: { id: gardenerId, role: 'gardener' },
    attributes: ['id', 'name', 'latitude', 'longitude', 'is_active', 'is_approved'],
    include: [{ model: GardenerProfile, as: 'gardenerProfile', required: false }],
    transaction,
  });
  if (!user) return 'not_found';
  const ctx = await loadDayContext(dateStr(booking.scheduled_date), [user.id], { excludeBookingId: booking.id || null, withOffers: false, transaction });
  return ineligibleReason(user, win, ctx, cfg, mode);
}

// ── Slot check (One-Time §4/§7) ──────────────────────────────────────────────
// A slot is open when the gardeners free at that time outnumber the other
// unassigned bookings already competing for the same window in the area.
async function slotOpen(booking, cfg) {
  const { list, win } = await eligibleGardeners(booking, cfg, { radiusKm: cfg.dispatch.radius_km, mode: 'plan' });
  if (!list.length) return { open: false, free: 0, competing: 0 };
  const gid = booking.geofence_id || booking.zone_id;
  const competingRows = await Booking.findAll({
    where: {
      scheduled_date: dateStr(booking.scheduled_date), status: 'pending', gardener_id: null,
      ...(booking.id ? { id: { [Op.ne]: booking.id } } : {}),
      ...(gid ? { geofence_id: gid } : {}),
      [Op.or]: [{ payment_status: 'paid' }, { booking_type: 'subscription' }],
      dispatch_state: { [Op.or]: [null, { [Op.ne]: 'unassigned' }] },
    },
    attributes: ['id', 'scheduled_time', 'geofence_id', 'zone_id', 'extra_time_minutes', 'service_latitude', 'service_longitude'],
  });
  let competing = 0;
  for (const r of competingRows) {
    const w = await jobWindow(r);
    if (overlaps(win, w, 0)) competing++;
  }
  return { open: list.length > competing, free: list.length, competing };
}

// The slot grid the apps/website already offer (booking.controller history).
const STANDARD_SLOTS = ['09:00', '10:00', '11:00', '14:00', '15:00', '16:00', '17:00'];

// Open standard slots on one date for an address (used by check-availability
// and for 409 alternatives).
async function openSlots(base, date, cfg, slots = STANDARD_SLOTS) {
  const out = [];
  for (const s of slots) {
    const r = await slotOpen({ ...base, id: base.id || null, scheduled_date: date, scheduled_time: `${s}:00` }, cfg);
    if (r.open) out.push(s);
  }
  return out;
}

// Alternatives for a refused slot: other open times that day, and the next few
// dates on which the same time is open.
async function slotAlternatives(base, cfg, { days = 3 } = {}) {
  const date = dateStr(base.scheduled_date);
  const time = String(base.scheduled_time || '09:00').slice(0, 5);
  const { todayIST, nowIST } = require('../utils/time');
  const nowMin = toMin(nowIST().format('HH:mm'));
  const sameDay = (await openSlots(base, date, cfg))
    .filter(s => s !== time && (date !== todayIST() || toMin(s) > nowMin + 60));
  const other_dates = [];
  for (let k = 1; k <= days; k++) {
    const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + k);
    const iso = d.toISOString().slice(0, 10);
    const r = await slotOpen({ ...base, scheduled_date: iso, scheduled_time: `${time}:00` }, cfg);
    if (r.open) other_dates.push(iso);
  }
  return { times: sameDay, dates: other_dates };
}

module.exports = {
  ACTIVE_JOB_STATUSES, haversineKm, toMin, fmtMin, startMs, jobWindow, overlaps, bufferMinutes,
  loadDayContext, ineligibleReason, eligibleGardeners, checkGardener, slotOpen, openSlots, slotAlternatives,
  STANDARD_SLOTS, weekdayOf,
};
