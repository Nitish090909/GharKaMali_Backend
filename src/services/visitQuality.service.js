// ─────────────────────────────────────────────────────────────────────────────
// Visit report quality layer (Visit Report spec §3/§7/§8/§11/§14/§15):
//   • admin-editable visit settings (SystemSetting keys, with defaults)
//   • GPS trail analysis: travel KM (en_route → arrival only), service KM,
//     abnormal-data flags (high speed, stale GPS, long idle, mock location,
//     GPS unavailable), abnormal KM / duration
//   • the per-visit VisitReport row (plant health, review/follow-up state)
//   • report lock state (locks at completion; admin reopen unlocks)
//   • admin audit trail writer
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const {
  SystemSetting, VisitReport, VisitReportAudit, BookingTracking, VisitPhoto, User
} = require('../models');

// ── Settings ──────────────────────────────────────────────────────────────────
// Values are strings like every SystemSetting. Boolean switches are "on" unless
// set to 0/false/off/no, so the defaults below decide the out-of-the-box rule.
const SETTING_DEFAULTS = {
  // Completion rules (exception switches).
  visit_photos_required: '1',          // master photo rule (after photo; before photo too unless the next is 0)
  visit_before_photo_required: '1',    // the gardener app already enforces a Before photo
  visit_checklist_required: '0',       // checklist + required items answered (off until the app sends the full checklist)
  visit_notes_required: '0',           // installed app sends notes only when typed → off by default
  visit_plant_health_required: '0',    // installed app has no overall category yet → off by default
  // Monitor thresholds.
  visit_km_abnormal_threshold: '25',   // travel KM above this = abnormal
  visit_duration_min_minutes: '10',
  visit_duration_max_minutes: '300',
  visit_gps_max_speed_kmh: '100',      // faster between two fixes = high-speed jump
  visit_gps_stale_minutes: '10',       // gap between fixes while travelling
  visit_gps_idle_minutes: '20',        // stationary while "en route"
  visit_gps_weak_accuracy_m: '100',    // fixes less accurate than this are ignored for KM
  // Reminders / follow-ups.
  visit_due_reminder_days: '3',        // compost / next-action due-soon reminder lead time
  low_rating_threshold: '3',           // rating ≤ this creates an ops follow-up task
  // Field attendance (policy 12d / 12h).
  attendance_checkin_geo_required: '1',  // app already sends coordinates on check-in
  attendance_checkout_geo_required: '0', // installed app sends no body on checkout → flag instead of reject
  attendance_block_mocked: '0',          // 1 = reject mock-location check-ins (default: flag for ops)
  // Assets (spec §20.10).
  asset_high_value_paise: '1000000'      // ₹10,000+: photo + supervisor/admin approval on issue (0 = off)
};

const OFF = new Set(['0', 'false', 'off', 'no']);

async function getSettings() {
  const rows = await SystemSetting.findAll({ where: { key: { [Op.in]: Object.keys(SETTING_DEFAULTS) } }, raw: true });
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) if (r.value != null && r.value !== '') out[r.key] = String(r.value);
  return out;
}
const isOn = (settings, key) => !OFF.has(String(settings[key] ?? SETTING_DEFAULTS[key]).trim().toLowerCase());
const num = (settings, key) => {
  const n = Number(settings[key]);
  return Number.isFinite(n) ? n : Number(SETTING_DEFAULTS[key]);
};

// ── Plant health categories (spec §4) ─────────────────────────────────────────
const PLANT_HEALTH_CATEGORIES = ['excellent', 'good', 'needs_attention', 'pest_disease_suspected', 'critical', 'not_assessable'];
const PLANT_HEALTH_LABELS = {
  excellent: 'Excellent', good: 'Good', needs_attention: 'Needs Attention',
  pest_disease_suspected: 'Pest/Disease Suspected', critical: 'Critical', not_assessable: 'Not Assessable'
};
// Categories that count as an "issue" for repeat-issue history.
const ISSUE_CATEGORIES = ['needs_attention', 'pest_disease_suspected', 'critical'];

// Flags that put a visit in the ops review queue.
const REVIEW_FLAGS = ['high_speed', 'mock_location', 'gps_unavailable', 'gps_off', 'abnormal_km',
  'abnormal_duration', 'customer_disputed', 'gallery_photo'];

// ── Geometry ──────────────────────────────────────────────────────────────────
function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180, R = 6371;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const validCoord = (lat, lng) => {
  const a = parseFloat(lat), b = parseFloat(lng);
  return Number.isFinite(a) && Number.isFinite(b) && !(a === 0 && b === 0) && Math.abs(a) <= 90 && Math.abs(b) <= 180;
};
const round2 = (n) => Math.round(n * 100) / 100;

// Which leg of the visit a tracking point belongs to. New points carry the
// booking status they were recorded under; older ones are placed by time
// against the en_route / arrival / start timestamps (server clock).
function phaseOf(p, booking) {
  const s = p.status;
  if (s === 'en_route') return 'travel';
  if (s === 'arrived') return 'arrived';
  if (s === 'in_progress') return 'service';
  if (s === 'assigned' || s === 'pending') return 'before';
  if (s === 'completed') return 'after';
  const t = new Date(p.createdAt || p.created_at).getTime();
  const enRoute = booking.en_route_at ? new Date(booking.en_route_at).getTime() : null;
  const arrival = booking.gardener_arrived_at ? new Date(booking.gardener_arrived_at).getTime()
    : booking.started_at ? new Date(booking.started_at).getTime() : null;
  const started = booking.started_at ? new Date(booking.started_at).getTime() : null;
  const done = booking.completed_at ? new Date(booking.completed_at).getTime() : null;
  if (done && t > done) return 'after';
  if (started && t >= started) return 'service';
  if (arrival && t >= arrival) return 'arrived';
  if (enRoute && t < enRoute) return 'before';
  return 'travel';
}

// Time of a fix: device time when it is plausible (offline syncs arrive in a
// burst), else server time.
function fixTime(p) {
  const server = new Date(p.createdAt || p.created_at).getTime();
  if (p.recorded_at) {
    const dev = new Date(p.recorded_at).getTime();
    if (Number.isFinite(dev) && Math.abs(dev - server) < 24 * 3600 * 1000) return dev;
  }
  return server;
}

// Analyse a visit's trail. Pure function over the tracking rows.
function analyseTrail(points, booking, settings) {
  const weakM = num(settings, 'visit_gps_weak_accuracy_m');
  const maxKmh = num(settings, 'visit_gps_max_speed_kmh');
  const staleMin = num(settings, 'visit_gps_stale_minutes');
  const idleMin = num(settings, 'visit_gps_idle_minutes');

  const pts = points
    .map((p) => (p && typeof p.get === 'function' ? p.get({ plain: true }) : p))
    .filter((p) => validCoord(p.latitude, p.longitude))
    .map((p) => ({ ...p, lat: +p.latitude, lng: +p.longitude, t: fixTime(p), phase: phaseOf(p, booking) }))
    .sort((a, b) => a.t - b.t);
  const flags = new Set();
  if (pts.some((p) => p.is_mocked === true || p.is_mocked === 1)) flags.add('mock_location');

  const legKm = (leg) => {
    const usable = pts.filter((p) => p.phase === leg && !(p.accuracy_m != null && +p.accuracy_m > weakM));
    if (usable.length < 2) return { km: usable.length ? 0 : null, usable };
    let km = 0;
    for (let i = 1; i < usable.length; i++) {
      const d = haversineKm(usable[i - 1].lat, usable[i - 1].lng, usable[i].lat, usable[i].lng);
      if (d > 0.01) km += d; // ignore jitter under 10 m
    }
    return { km: round2(km), usable };
  };
  const travel = legKm('travel');
  const service = legKm('service');

  // Abnormal travel data (spec §8): high-speed jumps, stale GPS, long idle.
  const tp = travel.usable;
  let maxSpeed = 0;
  for (let i = 1; i < tp.length; i++) {
    const d = haversineKm(tp[i - 1].lat, tp[i - 1].lng, tp[i].lat, tp[i].lng);
    const hours = (tp[i].t - tp[i - 1].t) / 3600000;
    if ((tp[i].t - tp[i - 1].t) / 60000 > staleMin) flags.add('gps_stale');
    if (d > 0.2 && hours > 0) {
      const kmh = d / hours;
      if (kmh > maxSpeed) maxSpeed = kmh;
      if (kmh > maxKmh) flags.add('high_speed');
    } else if (d > 0.2 && hours <= 0) flags.add('high_speed');
  }
  // Long idle: stays within 100 m of an anchor point for idleMin while travelling.
  for (let i = 0, j = 0; i < tp.length; i = Math.max(i + 1, j)) {
    j = i + 1;
    while (j < tp.length && haversineKm(tp[i].lat, tp[i].lng, tp[j].lat, tp[j].lng) <= 0.1) j++;
    if ((tp[j - 1].t - tp[i].t) / 60000 >= idleMin) { flags.add('long_idle'); break; }
  }
  // Travel window with no fixes at all for longer than the stale limit.
  const enRoute = booking.en_route_at ? new Date(booking.en_route_at).getTime() : null;
  const arrival = booking.gardener_arrived_at ? new Date(booking.gardener_arrived_at).getTime() : null;
  if (enRoute && arrival && (arrival - enRoute) / 60000 > staleMin && tp.length === 0) flags.add('gps_stale');

  return {
    travel_km: travel.km,
    service_km: service.km,
    max_speed_kmh: maxSpeed ? Math.round(maxSpeed) : null,
    flags: [...flags],
    points: pts
  };
}

// ── VisitReport row ───────────────────────────────────────────────────────────
async function ensureReport(bookingId) {
  const [row] = await VisitReport.findOrCreate({ where: { booking_id: bookingId }, defaults: { booking_id: bookingId } });
  return row;
}

// Report lock (spec §14): locked once completed unless an admin reopened it
// (and did not lock it again). Cancelled / failed visits are closed too.
function isLocked(booking, report) {
  if (['cancelled', 'failed'].includes(booking.status)) return true;
  if (booking.status !== 'completed') return false;
  if (!report?.reopened_at) return true;
  return !!(report.relocked_at && new Date(report.relocked_at) >= new Date(report.reopened_at));
}

const durationMinutes = (b) => (b.started_at && b.completed_at
  ? Math.round((new Date(b.completed_at) - new Date(b.started_at)) / 60000) : null);

// Recompute GPS/KM and quality flags for a visit and store them on its
// VisitReport. New review-worthy flags put the visit in the review queue;
// flags an admin already reviewed do not re-raise it.
async function computeAndStore(booking, { settings } = {}) {
  settings = settings || await getSettings();
  const report = await ensureReport(booking.id);
  const points = await BookingTracking.findAll({
    where: { booking_id: booking.id }, order: [['created_at', 'ASC'], ['id', 'ASC']]
  });
  const trail = analyseTrail(points, booking, settings);
  const flags = new Set(trail.flags);

  // GPS availability (spec §8: never silently null — mark for manual review).
  const hasStart = validCoord(report.start_latitude, report.start_longitude);
  const hasArrival = validCoord(booking.checkin_latitude, booking.checkin_longitude);
  const hasEnd = validCoord(booking.checkout_latitude, booking.checkout_longitude);
  const hasTrail = trail.points.length > 0;
  let gpsStatus = 'ok';
  if (!hasStart && !hasArrival && !hasEnd && !hasTrail) gpsStatus = 'unavailable';
  else if (!hasTrail || !(hasArrival || hasStart) || !hasEnd) gpsStatus = 'partial';
  if (gpsStatus === 'unavailable' && booking.status === 'completed') flags.add('gps_unavailable');
  if ((report.gps_events || []).some((e) => e && (e.status === 'off' || e.status === 'denied'))) flags.add('gps_off');

  if (trail.travel_km != null && trail.travel_km > num(settings, 'visit_km_abnormal_threshold')) flags.add('abnormal_km');
  const dur = durationMinutes(booking);
  if (dur != null && (dur < num(settings, 'visit_duration_min_minutes') || dur > num(settings, 'visit_duration_max_minutes'))) {
    flags.add('abnormal_duration');
  }
  if (report.customer_confirmation === 'disputed') flags.add('customer_disputed');
  const gallery = await VisitPhoto.count({ where: { booking_id: booking.id, capture_source: 'gallery', hidden: false } });
  if (gallery) flags.add('gallery_photo');

  const prev = new Set(report.flags || []);
  const fresh = [...flags].filter((f) => REVIEW_FLAGS.includes(f) && !prev.has(f));
  const updates = {
    travel_km: trail.travel_km, service_km: trail.service_km, gps_status: gpsStatus,
    flags: [...flags], computed_at: new Date()
  };
  if (fresh.length) {
    updates.needs_review = true;
    updates.review_reasons = [...new Set([...(report.review_reasons || []), ...fresh])];
  }
  await report.update(updates);
  return { report, trail, duration_minutes: dur };
}

// ── Audit trail ───────────────────────────────────────────────────────────────
const plain = (v) => (v && typeof v.toJSON === 'function' ? v.toJSON() : v ?? null);
async function audit(req, bookingId, entity, entityId, action, before, after, reason) {
  try {
    let name = req.user?.name;
    if (!name && req.user?.id) name = (await User.findByPk(req.user.id, { attributes: ['name'] }))?.name;
    return await VisitReportAudit.create({
      booking_id: bookingId, entity, entity_id: entityId || null, action,
      before_value: plain(before), after_value: plain(after),
      reason: reason ? String(reason).slice(0, 2000) : null,
      actor_id: req.user?.id || null, actor_name: name || null, actor_role: req.user?.role || 'system'
    });
  } catch (e) { console.error('[visit-audit] write failed:', e.message); return null; }
}

module.exports = {
  SETTING_DEFAULTS, getSettings, isOn, num,
  PLANT_HEALTH_CATEGORIES, PLANT_HEALTH_LABELS, ISSUE_CATEGORIES, REVIEW_FLAGS,
  haversineKm, validCoord, analyseTrail, phaseOf,
  ensureReport, isLocked, computeAndStore, durationMinutes, audit
};
