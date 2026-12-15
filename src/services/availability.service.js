// ─────────────────────────────────────────────────────────────────────────────
// Gardener availability for planned visit dates (Monthly Booking spec §3/§6:
// "check gardener/service capacity and service area for every generated date;
// if a requested day is unavailable, offer nearby alternatives before checkout").
//
// A date is available when it is not an admin-blocked day and the gardeners who
// serve the address still have room that day:
//   pool      = active, approved gardeners within dispatch.radius_km of the
//               address (or rostered to its zone when coordinates are missing),
//               not suspended / exited / pending
//   on duty   = by engagement model for that weekday: A (salaried) always,
//               C (day-based) only on their chosen days, B (commission) and
//               legacy gardeners count as available — their on/off toggle is
//               a real-time switch, meaningless for a date weeks away
//   capacity  = on-duty gardeners × dispatch.daily_visit_capacity
//   load      = live bookings that day already held by pool gardeners, plus
//               unassigned ones in the same zone
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const { User, GardenerProfile, GardenerZone, Booking } = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { todayIST } = require('../utils/time');

const LIVE_STATUSES = ['pending', 'assigned', 'en_route', 'arrived', 'in_progress', 'queued', 'dispatched', 'unassigned'];
const ALT_WINDOW_DAYS = 3;
const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekdayOf = (iso) => WEEKDAY_KEYS[new Date(`${iso}T12:00:00Z`).getUTCDay()];

function tomorrowIST() {
  const t = todayIST();
  return addDays(typeof t === 'string' ? t : t.format('YYYY-MM-DD'), 1);
}

// Gardeners who serve this address, with what's needed to judge each weekday.
async function servingPool({ geofence_id, lat, lng }, cfg) {
  const radius = Number(cfg.dispatch.radius_km) || 5;
  const users = await User.findAll({
    where: { role: 'gardener', is_active: true, is_approved: true },
    attributes: ['id', 'latitude', 'longitude'],
    include: [{ model: GardenerProfile, as: 'gardenerProfile', required: true }],
  });
  const roster = new Set();
  if (geofence_id) {
    (await GardenerZone.findAll({ where: { geofence_id }, attributes: ['gardener_id'] }))
      .forEach(r => roster.add(r.gardener_id));
  }
  const bLat = parseFloat(lat), bLng = parseFloat(lng);
  const hasCoords = Number.isFinite(bLat) && Number.isFinite(bLng);

  const pool = [];
  for (const u of users) {
    const p = u.gardenerProfile;
    if (['SUSPENDED', 'EXITED', 'PENDING'].includes(p.engagement_status)) continue;
    const gLat = parseFloat(u.latitude), gLng = parseFloat(u.longitude);
    let inRange;
    if (hasCoords && Number.isFinite(gLat) && Number.isFinite(gLng)) {
      inRange = haversineKm(bLat, bLng, gLat, gLng) <= radius;
    } else {
      inRange = roster.has(u.id);
    }
    if (!inRange) continue;
    const model = p.engagement_status === 'ACTIVE' ? p.engagement_model : null;
    const days = Array.isArray(p.available_days)
      ? p.available_days.map(x => String(x).toLowerCase().slice(0, 3)) : [];
    pool.push({ id: u.id, model, days });
  }
  return pool;
}

const onDuty = (g, weekday) => (g.model === 'DAY_BASED' ? g.days.includes(weekday) : true);

// Evaluate many dates in one pass. Returns Map(date → result).
async function evaluate(location, dates, cfg) {
  cfg = cfg || await getPolicy();
  const cap = Math.max(1, Math.floor(Number(cfg.dispatch.daily_visit_capacity) || 6));
  const uniq = [...new Set(dates)].sort();
  const out = new Map();
  if (!uniq.length) return out;

  const pool = await servingPool(location, cfg);
  const poolIds = pool.map(g => g.id);
  const minDate = tomorrowIST();

  const loadRows = await Booking.findAll({
    where: {
      scheduled_date: { [Op.in]: uniq },
      status: { [Op.in]: LIVE_STATUSES },
      [Op.or]: [
        ...(poolIds.length ? [{ gardener_id: { [Op.in]: poolIds } }] : []),
        ...(location.geofence_id ? [{ gardener_id: null, geofence_id: location.geofence_id }] : []),
      ].concat(poolIds.length || location.geofence_id ? [] : [{ id: -1 }]),
    },
    attributes: ['scheduled_date'],
    raw: true,
  });
  const load = {};
  for (const r of loadRows) {
    const d = String(r.scheduled_date).slice(0, 10);
    load[d] = (load[d] || 0) + 1;
  }

  let blockedSvc = null;
  try { blockedSvc = require('./blockedDates.service'); } catch { /* optional */ }

  for (const d of uniq) {
    const res = { date: d, available: false, reason: null, gardeners: 0, capacity: 0, booked: load[d] || 0 };
    if (d < minDate) { res.reason = 'Too soon — pick a date from tomorrow'; out.set(d, res); continue; }
    const blocked = blockedSvc ? await blockedSvc.isDateBlocked(d) : null;
    if (blocked) { res.reason = blockedSvc.blockedMessage(blocked); out.set(d, res); continue; }
    const wd = weekdayOf(d);
    res.gardeners = pool.filter(g => onDuty(g, wd)).length;
    res.capacity = res.gardeners * cap;
    if (!res.gardeners) res.reason = 'No gardener serves your area on this day';
    else if (res.booked >= res.capacity) res.reason = 'Fully booked on this day';
    else res.available = true;
    out.set(d, res);
  }
  return out;
}

// Check planned dates; for each unavailable one suggest up to 3 nearby open
// days (±3 days, never a day already in the plan). For single-weekday plans
// also list the other weekdays on which every generated date is open.
async function checkSchedule({ location, dates, generate, currentWeekdays }) {
  const cfg = await getPolicy();
  const nearby = [];
  for (const d of dates) {
    for (let k = 1; k <= ALT_WINDOW_DAYS; k++) nearby.push(addDays(d, -k), addDays(d, k));
  }
  const res = await evaluate(location, [...dates, ...nearby], cfg);

  const planned = new Set(dates);
  const rows = dates.map(d => {
    const r = res.get(d);
    const row = { date: d, available: r.available, reason: r.reason };
    if (!r.available) {
      const alts = [];
      for (let k = 1; k <= ALT_WINDOW_DAYS && alts.length < 3; k++) {
        for (const c of [addDays(d, -k), addDays(d, k)]) {
          if (alts.length < 3 && !planned.has(c) && res.get(c)?.available) alts.push(c);
        }
      }
      row.alternatives = alts;
    }
    return row;
  });

  let other_weekdays = [];
  if (typeof generate === 'function' && Array.isArray(currentWeekdays) && currentWeekdays.length === 1) {
    for (const wd of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
      if (wd === currentWeekdays[0]) continue;
      const alt = generate(wd);
      const altRes = await evaluate(location, alt, cfg);
      if (alt.every(x => altRes.get(x)?.available)) other_weekdays.push(wd);
    }
  }

  return {
    checked: true,
    all_available: rows.every(r => r.available),
    dates: rows,
    other_weekdays,
  };
}

module.exports = { evaluate, checkSchedule, servingPool, ALT_WINDOW_DAYS, addDays, tomorrowIST };
