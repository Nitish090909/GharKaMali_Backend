// ─────────────────────────────────────────────────────────────────────────────
// Field-service MVP — gardener app visit documentation (photos, plant health,
// materials), upsell leads, escalations, attendance and leave, plus the
// admin/supervisor review endpoints for all of it.
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const {
  Booking, User, GardenerProfile,
  VisitPhoto, PlantHealthReport, ServiceLead, VisitMaterial,
  Attendance, LeaveRequest, Escalation, ChecklistTemplate
} = require('../models');
const notificationService = require('../services/notification.service');
const { notify, sendMulticast } = require('../services/push.service');
const { todayIST } = require('../utils/time');

const BASE_URL = () => process.env.BASE_URL || 'http://localhost:3000';

const PHOTO_TYPES = ['before', 'after', 'problem', 'health'];
const MAX_PHOTOS_PER_TYPE = 10;

const HEALTH_CONDITIONS = [
  'healthy', 'needs_attention', 'pest_attack', 'overwatering', 'underwatering',
  'yellow_leaves', 'root_problem', 'fungus', 'plant_dying', 'repotting_required'
];

const LEAD_TYPES = [
  'repotting', 'new_plants', 'pots', 'vermicompost', 'pest_control',
  'lawn_service', 'balcony_makeover', 'terrace_garden', 'plant_replacement', 'other'
];

const ESCALATION_TYPES = [
  'customer_unavailable', 'access_problem', 'plant_emergency', 'accident_damage',
  'material_required', 'customer_complaint', 'need_assistance',
  // Safety (Onboarding Pack Terms §14): the gardener may leave and report at once.
  'unsafe_situation', 'harassment', 'customer_misbehaviour'
];
const SAFETY_ESCALATIONS = ['unsafe_situation', 'harassment', 'customer_misbehaviour'];

// The garden visit checklist (Visit Report spec §3), seeded on first read;
// admin can edit per service type via /admin/checklist-templates.
//   required → must be ANSWERED before completion when the checklist gate
//              (SystemSetting visit_checklist_required) is on — "Not Required"
//              is a valid answer.
//   options  → the answers the app should offer (hint; any valid status is accepted).
//   details  → when answered 'done', the app should collect material/quantity;
//              the server links them to a VisitMaterial history record.
const DEFAULT_CHECKLIST_ITEMS = [
  { key: 'pruning', label: 'Pruning Done', required: true, options: ['done', 'no', 'not_required'] },
  { key: 'weed_removal', label: 'Weed Removal', required: true, options: ['done', 'not_required'] },
  { key: 'soil_loosening', label: 'Soil Loosening', required: true, options: ['done', 'not_required'] },
  { key: 'fertiliser_application', label: 'Composting / Fertilizer', required: true, options: ['done', 'not_required'], details: true, material_type: 'compost' },
  { key: 'removing_dry_leaves', label: 'Dead Leaves Removal', required: true, options: ['done', 'not_required'] },
  { key: 'pest_control_treatment', label: 'Pest Control', required: true, options: ['not_required', 'recommended', 'done'], details: true, material_type: 'pest_control' },
  { key: 'watering', label: 'Watering', required: false },
  { key: 'cleaning_leaves', label: 'Cleaning Leaves', required: false },
  { key: 'repotting', label: 'Repotting', required: false },
  { key: 'plant_positioning', label: 'Plant Positioning', required: false },
  { key: 'balcony_terrace_cleaning', label: 'Balcony/Terrace Cleaning', required: false },
];
// The original 10-task seed. A stored template still identical to it (never
// edited by an admin) is upgraded to the spec checklist above on next read.
const LEGACY_CHECKLIST_KEYS = 'watering|soil_loosening|pruning|cleaning_leaves|removing_dry_leaves|fertiliser_application|pest_control_treatment|repotting|plant_positioning|balcony_terrace_cleaning';
const isLegacyDefault = (items) => Array.isArray(items) && items.length === 10
  && items.map(i => i && i.key).join('|') === LEGACY_CHECKLIST_KEYS
  && items.every(i => i.required === false);

// Template for a service type (seeded / upgraded as needed).
async function getTemplate(serviceType) {
  const [template] = await ChecklistTemplate.findOrCreate({
    where: { service_type: serviceType },
    defaults: { items: DEFAULT_CHECKLIST_ITEMS }
  });
  let items = template.items;
  if (typeof items === 'string') { try { items = JSON.parse(items); } catch (_) { items = []; } }
  if (isLegacyDefault(items)) {
    await template.update({ items: DEFAULT_CHECKLIST_ITEMS });
    items = DEFAULT_CHECKLIST_ITEMS;
  }
  return { template, items: items || [] };
}
exports.getTemplate = getTemplate;

const MATERIAL_TYPES = ['compost', 'vermicompost', 'manure', 'fertilizer', 'pest_control', 'other'];
const CAPTURE_SOURCES = ['camera', 'gallery', 'unknown'];
const quality = () => require('../services/visitQuality.service');
const { VisitReport } = require('../models');

// Visit + report lock state for gardener writes. Returns { booking, error }.
async function writableVisit(bookingId, gardenerId) {
  const booking = await findOwnBooking(bookingId, gardenerId);
  if (!booking) return { error: [404, 'Booking not found'] };
  const report = await VisitReport.findOne({ where: { booking_id: booking.id } });
  if (quality().isLocked(booking, report)) {
    return { error: [403, 'This visit report is locked. Ask your supervisor to reopen it.'] };
  }
  return { booking, report };
}
const str = (v, max) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const toBool = (v) => v === true || v === 1 || ['true', '1', 'yes'].includes(String(v).toLowerCase());
const toNum = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

// ── Helpers ───────────────────────────────────────────────────────────────────

// Booking owned by the requesting gardener (or null).
const findOwnBooking = async (bookingId, gardenerId) => {
  const booking = await Booking.findByPk(bookingId);
  if (!booking || booking.gardener_id !== gardenerId) return null;
  return booking;
};

// The supervisor User assigned to a gardener (or null).
const getSupervisorOf = async (gardenerId) => {
  const profile = await GardenerProfile.findOne({ where: { user_id: gardenerId } });
  if (!profile?.supervisor_id) return null;
  return User.findByPk(profile.supervisor_id);
};

// FCM tokens of all active admins (for pushes that must reach the office).
const getAdminFcmTokens = async () => {
  const admins = await User.findAll({
    where: { role: 'admin', is_active: true, fcm_token: { [Op.not]: null } },
    attributes: ['fcm_token']
  });
  return admins.map(a => a.fcm_token).filter(Boolean);
};

// Everything recorded on a visit — shared by the gardener report endpoint and
// the admin booking-detail report.
const buildVisitReport = async (bookingId) => {
  const [photos, healthReports, materials, lead, summary, booking] = await Promise.all([
    VisitPhoto.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] }),
    PlantHealthReport.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'DESC']] }),
    VisitMaterial.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] }),
    ServiceLead.findOne({ where: { booking_id: bookingId }, order: [['created_at', 'DESC']] }),
    require('../models').VisitReport.findOne({ where: { booking_id: bookingId } }),
    Booking.findByPk(bookingId, { attributes: ['id', 'status'] }),
  ]);
  return {
    photos, health_reports: healthReports, materials, lead,
    plant_health_category: summary?.plant_health_category || null,
    summary: summary || null,
    locked: booking ? require('../services/visitQuality.service').isLocked(booking, summary) : false
  };
};

// ── GARDENER: CHECKLIST ───────────────────────────────────────────────────────
exports.getChecklist = async (req, res) => {
  try {
    const service_type = String(req.query.service_type || 'ondemand');
    if (!['ondemand', 'subscription'].includes(service_type)) {
      return res.status(400).json({ success: false, message: 'service_type must be ondemand or subscription' });
    }
    const { template, items } = await getTemplate(service_type);
    // Pest control (ruling D4): inspection on every visit; the paid treatment
    // item is required only on a booking that paid for it (?booking_id=).
    const pest = require('../services/pestControl.service');
    let ctx = null;
    if (req.query.booking_id) {
      const booking = await findOwnBooking(req.query.booking_id, req.user.id);
      if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
      ctx = await pest.pestContext(booking);
    }
    res.json({
      success: true,
      data: {
        service_type: template.service_type,
        items: pest.checklistItems(items, ctx),
        ...(ctx ? { pest_control: ctx } : {}),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER: VISIT PHOTOS ────────────────────────────────────────────────────
// POST /gardener/visits/:bookingId/photos (multipart 'photo')
//   { type, latitude?, longitude?, accuracy_m?, caption?, capture_source?: camera|gallery, taken_at? }
// Also used by admin/supervisor: POST /admin/visits/:bookingId/photos (uploader_role recorded).
exports.uploadVisitPhoto = async (req, res) => {
  try {
    const isStaff = req.user.role !== 'gardener';
    let booking;
    if (isStaff) {
      booking = await Booking.findByPk(req.params.bookingId);
      if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    } else {
      const w = await writableVisit(req.params.bookingId, req.user.id);
      if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
      booking = w.booking;
    }

    const { type, latitude, longitude } = req.body;
    if (!PHOTO_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: `type must be one of: ${PHOTO_TYPES.join(', ')}` });
    }
    if (!req.file) return res.status(400).json({ success: false, message: 'No photo uploaded' });

    const count = await VisitPhoto.count({ where: { booking_id: booking.id, type } });
    if (count >= MAX_PHOTOS_PER_TYPE) {
      return res.status(400).json({ success: false, message: `Maximum ${MAX_PHOTOS_PER_TYPE} '${type}' photos per visit` });
    }

    const url = `${BASE_URL()}/uploads/visits/${req.file.filename}`;
    const lat = parseFloat(latitude), lng = parseFloat(longitude);
    const source = String(req.body.capture_source || '').toLowerCase();
    const takenAt = req.body.taken_at && !isNaN(new Date(req.body.taken_at)) ? new Date(req.body.taken_at) : new Date();
    const photo = await VisitPhoto.create({
      booking_id: booking.id,
      gardener_id: booking.gardener_id || req.user.id,
      type,
      url,
      latitude: isNaN(lat) ? null : lat,
      longitude: isNaN(lng) ? null : lng,
      taken_at: takenAt,
      caption: str(req.body.caption, 300),
      uploader_role: ['admin', 'supervisor', 'gardener'].includes(req.user.role) ? req.user.role : 'admin',
      uploaded_by: req.user.id,
      // The installed gardener app opens the camera only; it sends no source.
      capture_source: CAPTURE_SOURCES.includes(source) ? source : (isStaff ? 'unknown' : 'camera'),
      accuracy_m: toNum(req.body.accuracy_m ?? req.body.accuracy)
    });

    // Keep the legacy single-image columns in sync so existing admin/customer
    // displays (before/after strip) keep working.
    if (type === 'before' && !booking.before_image) await booking.update({ before_image: url });
    if (type === 'after' && !booking.after_image) await booking.update({ after_image: url });

    if (isStaff) {
      await quality().audit(req, booking.id, 'photo', photo.id, 'create', null, photo, req.body.reason);
    }
    res.json({ success: true, message: 'Photo uploaded', data: photo });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /gardener/visits/:bookingId/photos/:photoId { caption } — before the report locks.
exports.updateVisitPhoto = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const photo = await VisitPhoto.findOne({ where: { id: req.params.photoId, booking_id: w.booking.id } });
    if (!photo) return res.status(404).json({ success: false, message: 'Photo not found' });
    if (req.body?.caption !== undefined) await photo.update({ caption: str(req.body.caption, 300) });
    res.json({ success: true, message: 'Photo updated', data: photo });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// DELETE /gardener/visits/:bookingId/photos/:photoId — before the report locks.
exports.deleteVisitPhoto = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const photo = await VisitPhoto.findOne({ where: { id: req.params.photoId, booking_id: w.booking.id } });
    if (!photo) return res.status(404).json({ success: false, message: 'Photo not found' });
    await photo.destroy();
    // Re-point the legacy column at the next remaining photo of that type.
    if (['before', 'after'].includes(photo.type) && w.booking[`${photo.type}_image`] === photo.url) {
      const next = await VisitPhoto.findOne({ where: { booking_id: w.booking.id, type: photo.type }, order: [['created_at', 'ASC']] });
      await w.booking.update({ [`${photo.type}_image`]: next ? next.url : null });
    }
    res.json({ success: true, message: 'Photo removed' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── GARDENER: VISIT REPORT (aggregate) ────────────────────────────────────────
exports.getVisitReport = async (req, res) => {
  try {
    const booking = await findOwnBooking(req.params.bookingId, req.user.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    const report = await buildVisitReport(booking.id);
    res.json({ success: true, data: report });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER: PLANT HEALTH ────────────────────────────────────────────────────
// Overall plant-health category (spec §4) — stored once per visit on its
// VisitReport. Returns an error string or null.
async function setOverallHealth(bookingId, userId, category, note) {
  const Q = quality();
  if (!Q.PLANT_HEALTH_CATEGORIES.includes(category)) {
    return `overall_category must be one of: ${Q.PLANT_HEALTH_CATEGORIES.join(', ')}`;
  }
  const report = await Q.ensureReport(bookingId);
  await report.update({
    plant_health_category: category,
    ...(note !== undefined ? { plant_health_note: str(note, 2000) } : {}),
    plant_health_set_by: userId, plant_health_set_at: new Date()
  });
  return null;
}
exports.setOverallHealth = setOverallHealth;

// POST /gardener/visits/:bookingId/health
//   { overall_category?, overall_note?, conditions?: [...], remarks?, photo_url? }
// overall_category is the one required visit-level category; conditions are
// optional symptom detail (at least one of the two must be sent).
exports.createHealthReport = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const booking = w.booking;

    const { conditions, remarks, photo_url } = req.body;
    const overall = req.body.overall_category ?? req.body.plant_health_category;
    const hasConditions = Array.isArray(conditions) && conditions.length > 0;
    if (!hasConditions && !overall) {
      return res.status(400).json({ success: false, message: 'Send overall_category and/or a non-empty conditions array' });
    }
    if (conditions !== undefined && !Array.isArray(conditions)) {
      return res.status(400).json({ success: false, message: 'conditions must be an array' });
    }
    const invalid = (conditions || []).filter(c => !HEALTH_CONDITIONS.includes(c));
    if (invalid.length) {
      return res.status(400).json({ success: false, message: `Invalid condition(s): ${invalid.join(', ')}` });
    }
    if (overall) {
      const e = await setOverallHealth(booking.id, req.user.id, overall, req.body.overall_note);
      if (e) return res.status(400).json({ success: false, message: e });
    }

    let report = null;
    if (hasConditions || remarks || photo_url) {
      report = await PlantHealthReport.create({
        booking_id: booking.id,
        gardener_id: req.user.id,
        conditions: conditions || [],
        remarks: remarks || null,
        photo_url: photo_url || null
      });
    }
    res.json({ success: true, message: 'Health report saved', data: report, overall_category: overall || null });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /gardener/visits/:bookingId/health/:id { conditions?, remarks?, photo_url? } — before lock.
exports.updateHealthReport = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const row = await PlantHealthReport.findOne({ where: { id: req.params.id, booking_id: w.booking.id } });
    if (!row) return res.status(404).json({ success: false, message: 'Health report not found' });
    const updates = {};
    if (req.body.conditions !== undefined) {
      if (!Array.isArray(req.body.conditions)) return res.status(400).json({ success: false, message: 'conditions must be an array' });
      const invalid = req.body.conditions.filter(c => !HEALTH_CONDITIONS.includes(c));
      if (invalid.length) return res.status(400).json({ success: false, message: `Invalid condition(s): ${invalid.join(', ')}` });
      updates.conditions = req.body.conditions;
    }
    if (req.body.remarks !== undefined) updates.remarks = str(req.body.remarks, 5000);
    if (req.body.photo_url !== undefined) updates.photo_url = str(req.body.photo_url, 500);
    await row.update(updates);
    res.json({ success: true, message: 'Health report updated', data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// DELETE /gardener/visits/:bookingId/health/:id — before lock.
exports.deleteHealthReport = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const n = await PlantHealthReport.destroy({ where: { id: req.params.id, booking_id: w.booking.id } });
    if (!n) return res.status(404).json({ success: false, message: 'Health report not found' });
    res.json({ success: true, message: 'Health report removed' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// Material row values from a request item (shared by gardener + admin + checklist link).
function materialValues(it) {
  return {
    item: String(it.item).trim().slice(0, 100),
    quantity: it.quantity != null && it.quantity !== '' ? String(it.quantity).slice(0, 50) : null,
    unit: it.unit != null && it.unit !== '' ? String(it.unit).slice(0, 20) : null,
    // Visit report spec §5: compost/fertilizer service history
    material_type: MATERIAL_TYPES.includes(it.material_type) ? it.material_type : null,
    next_due_date: /^\d{4}-\d{2}-\d{2}$/.test(String(it.next_due_date || '')) ? it.next_due_date : null,
    area_treated: str(it.area_treated ?? it.plants_treated, 255),
    note: str(it.note, 2000)
  };
}
exports.materialValues = materialValues;
exports.MATERIAL_TYPES = MATERIAL_TYPES;

// ── GARDENER: MATERIALS USED ──────────────────────────────────────────────────
// POST /gardener/visits/:bookingId/materials
//   { items: [{ item, quantity?, unit?, material_type?, next_due_date?, area_treated?, note? }] }
exports.addMaterials = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const booking = w.booking;

    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items must be a non-empty array of { item, quantity, unit? }' });
    }
    for (const it of items) {
      if (!it || typeof it.item !== 'string' || !it.item.trim()) {
        return res.status(400).json({ success: false, message: 'Every material needs an item name' });
      }
    }

    const now = new Date();
    const rows = await VisitMaterial.bulkCreate(items.map(it => ({
      booking_id: booking.id,
      gardener_id: req.user.id,
      ...materialValues(it),
      applied_at: now   // automatic application date/time (spec §5)
    })));
    res.json({ success: true, message: 'Materials recorded', data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /gardener/visits/:bookingId/materials/:id { …material fields } — before lock.
exports.updateMaterial = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const row = await VisitMaterial.findOne({ where: { id: req.params.id, booking_id: w.booking.id } });
    if (!row) return res.status(404).json({ success: false, message: 'Material not found' });
    const merged = { ...row.toJSON(), ...req.body };
    if (typeof merged.item !== 'string' || !merged.item.trim()) return res.status(400).json({ success: false, message: 'item is required' });
    await row.update(materialValues(merged));
    res.json({ success: true, message: 'Material updated', data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// DELETE /gardener/visits/:bookingId/materials/:id — before lock.
exports.deleteMaterial = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const n = await VisitMaterial.destroy({ where: { id: req.params.id, booking_id: w.booking.id } });
    if (!n) return res.status(404).json({ success: false, message: 'Material not found' });
    res.json({ success: true, message: 'Material removed' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// PUT /gardener/visits/:bookingId/summary
//   { plant_health_category?, plant_health_note?, notes?, follow_up_required?, follow_up_reason?, follow_up_date? }
// Visit-level fields the gardener fills before completing (saved progressively).
exports.saveVisitSummary = async (req, res) => {
  try {
    const w = await writableVisit(req.params.bookingId, req.user.id);
    if (w.error) return res.status(w.error[0]).json({ success: false, message: w.error[1] });
    const b = req.body || {};
    const category = b.plant_health_category ?? b.overall_category;
    if (category !== undefined && category !== null) {
      const e = await setOverallHealth(w.booking.id, req.user.id, category, b.plant_health_note);
      if (e) return res.status(400).json({ success: false, message: e });
    }
    const report = await quality().ensureReport(w.booking.id);
    const updates = {};
    if (b.notes !== undefined) updates.gardener_notes = str(b.notes, 5000);
    if (category == null && b.plant_health_note !== undefined) updates.plant_health_note = str(b.plant_health_note, 2000);
    let followUpRaised = false;
    if (b.follow_up_required !== undefined) {
      updates.follow_up_required = toBool(b.follow_up_required);
      followUpRaised = updates.follow_up_required && !report.follow_up_required;
    }
    if (b.follow_up_reason !== undefined) updates.follow_up_reason = str(b.follow_up_reason, 2000);
    if (b.follow_up_date !== undefined) updates.follow_up_date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.follow_up_date || '')) ? b.follow_up_date : null;
    await report.update(updates);
    if (followUpRaised) require('./visitReport.controller').raiseFollowUp(w.booking, report, req.user.id).catch(() => {});
    res.json({ success: true, message: 'Visit summary saved', data: report });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// POST /gardener/visits/:bookingId/gps-status { status: 'off'|'denied'|'weak'|'on', note? }
// The app reports GPS problems so the visit is marked for manual review
// instead of silently having no location (spec §8).
exports.reportGpsStatus = async (req, res) => {
  try {
    const booking = await findOwnBooking(req.params.bookingId, req.user.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    const status = String(req.body?.status || '').toLowerCase();
    if (!['off', 'denied', 'weak', 'on'].includes(status)) {
      return res.status(400).json({ success: false, message: "status must be 'off', 'denied', 'weak' or 'on'" });
    }
    const report = await quality().ensureReport(booking.id);
    const events = [...(report.gps_events || []), { at: new Date().toISOString(), status, booking_status: booking.status, note: str(req.body.note, 300) }].slice(-50);
    const updates = { gps_events: events };
    if (status === 'off' || status === 'denied') {
      updates.needs_review = true;
      updates.review_reasons = [...new Set([...(report.review_reasons || []), 'gps_off'])];
    }
    await report.update(updates);
    res.json({ success: true, message: status === 'on' ? 'GPS status recorded' : 'GPS issue recorded — this visit will be reviewed by ops' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── GARDENER: SERVICE LEADS (upsell) ──────────────────────────────────────────
exports.createLead = async (req, res) => {
  try {
    const { booking_id, type, note } = req.body;
    if (!LEAD_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: `type must be one of: ${LEAD_TYPES.join(', ')}` });
    }

    let customer_id = null;
    if (booking_id) {
      const booking = await findOwnBooking(booking_id, req.user.id);
      if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
      customer_id = booking.customer_id;
    }

    const lead = await ServiceLead.create({
      booking_id: booking_id || null,
      customer_id,
      gardener_id: req.user.id,
      type,
      note: note || null
    });

    // Notify the office: all admins (in-app) + the gardener's supervisor (in-app + push).
    const title = '🌱 New Service Lead';
    const body = `🌱 New service lead from ${req.user.name}: ${type}`;
    const data = { lead_id: lead.id, gardener_id: req.user.id, type };
    await notificationService.notifyAdmins({ title, body, type: 'service_lead', data });
    const supervisor = await getSupervisorOf(req.user.id);
    if (supervisor) {
      await notificationService.notifyUser(supervisor.id, { title, body, type: 'service_lead', data });
      if (supervisor.fcm_token) await notify.custom(supervisor.fcm_token, title, body, data);
    }

    res.json({ success: true, message: 'Lead submitted', data: lead });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getMyLeads = async (req, res) => {
  try {
    const leads = await ServiceLead.findAll({
      where: { gardener_id: req.user.id },
      order: [['created_at', 'DESC']],
      include: [{ model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date'] }]
    });
    res.json({ success: true, data: leads });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER: ESCALATIONS ─────────────────────────────────────────────────────
exports.createEscalation = async (req, res) => {
  try {
    const { booking_id, type, note } = req.body;
    if (!ESCALATION_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: `type must be one of: ${ESCALATION_TYPES.join(', ')}` });
    }

    let booking = null;
    if (booking_id) {
      booking = await findOwnBooking(booking_id, req.user.id);
      if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    const photo_url = req.file ? `${BASE_URL()}/uploads/visits/${req.file.filename}` : null;
    const escalation = await Escalation.create({
      booking_id: booking ? booking.id : null,
      gardener_id: req.user.id,
      type,
      note: note || null,
      photo_url
    });

    // Alert supervisor + admins immediately (in-app + push where tokens exist).
    const safety = SAFETY_ESCALATIONS.includes(type);
    const title = safety ? '🚨 Gardener safety report' : '⚠️ Escalation';
    const body = `${safety ? '🚨 Safety' : '⚠️ Escalation'}: ${type.replace(/_/g, ' ')} — ${req.user.name}${booking ? `, booking #${booking.booking_number || booking.id}` : ''}${safety && note ? ` — "${String(note).slice(0, 120)}"` : ''}`;
    const data = { escalation_id: escalation.id, gardener_id: req.user.id, type, booking_id: booking ? booking.id : '', urgent: safety ? '1' : '' };
    await notificationService.notifyAdmins({ title, body, type: 'escalation', data });
    const supervisor = await getSupervisorOf(req.user.id);
    if (supervisor) {
      await notificationService.notifyUser(supervisor.id, { title, body, type: 'escalation', data });
      if (supervisor.fcm_token) await notify.custom(supervisor.fcm_token, title, body, data);
    }
    const adminTokens = await getAdminFcmTokens();
    if (adminTokens.length) await sendMulticast(adminTokens, title, body, data);

    res.json({ success: true, message: 'Escalation raised', data: escalation });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER: ATTENDANCE ──────────────────────────────────────────────────────
// Geo fields from an attendance request body. Returns { lat, lng, accuracy, mocked, has }.
function readGeo(body) {
  const b = body || {};
  const lat = parseFloat(b.latitude ?? b.lat), lng = parseFloat(b.longitude ?? b.lng);
  const has = quality().validCoord(lat, lng);
  return {
    has,
    lat: has ? lat : null,
    lng: has ? lng : null,
    accuracy: toNum(b.accuracy_m ?? b.accuracy),
    mocked: b.is_mocked !== undefined || b.mocked !== undefined ? toBool(b.is_mocked ?? b.mocked) : null
  };
}

// Minutes after (shift_start + grace) for an IST check-in instant.
function lateMinutes(at, shiftStart, graceMin) {
  const t = require('moment')(at).utcOffset(330);
  const [h, mi] = String(shiftStart || '09:00').split(':').map(Number);
  const startMin = h * 60 + mi + (Number(graceMin) || 0);
  const nowMin = t.hours() * 60 + t.minutes();
  return Math.max(0, nowMin - startMin);
}

// Policy 12d.1: distance from today's first job or the gardener's start point
// (registered home location). Returns metres to the nearest, or null.
async function checkinDistance(gardenerId, lat, lng, date) {
  const { haversineMeters } = require('../utils/geo');
  const refs = [];
  const jobs = await Booking.findAll({
    where: { gardener_id: gardenerId, scheduled_date: date, status: { [Op.notIn]: ['cancelled', 'failed'] } },
    attributes: ['service_latitude', 'service_longitude'], order: [['scheduled_time', 'ASC']], limit: 10, raw: true
  });
  for (const j of jobs) if (quality().validCoord(j.service_latitude, j.service_longitude)) refs.push([+j.service_latitude, +j.service_longitude]);
  const me = await User.findByPk(gardenerId, { attributes: ['latitude', 'longitude'], raw: true });
  if (me && quality().validCoord(me.latitude, me.longitude)) refs.push([+me.latitude, +me.longitude]);
  if (!refs.length) return null;
  return Math.min(...refs.map(([a, b]) => haversineMeters(lat, lng, a, b)));
}

const attendanceSnapshot = (row) => ({
  checkin_at: row.checkin_at, checkin_lat: row.checkin_lat, checkin_lng: row.checkin_lng,
  checkout_at: row.checkout_at, checkout_lat: row.checkout_lat, checkout_lng: row.checkout_lng,
  hours: row.hours, flags: row.flags || []
});

// POST /gardener/attendance/checkin { latitude, longitude, accuracy_m?, is_mocked? }
// Policy 12d.1 / 12h: server time + geo-tag (required unless SystemSetting
// attendance_checkin_geo_required = 0); flags far (> policy
// attendance.checkin_flag_distance_m from the first job / start point), late
// (after day.shift_start + day.checkin_grace_minutes), weak GPS and mock
// location (rejected when attendance_block_mocked = 1).
exports.checkin = async (req, res) => {
  try {
    const date = todayIST();
    const existing = await Attendance.findOne({ where: { gardener_id: req.user.id, date } });
    if (existing?.checkin_at) {
      return res.status(409).json({ success: false, message: 'Already checked in today' });
    }
    const Q = quality();
    const settings = await Q.getSettings();
    const geo = readGeo(req.body);
    if (!geo.has && Q.isOn(settings, 'attendance_checkin_geo_required')) {
      return res.status(400).json({ success: false, code: 'GEO_REQUIRED', message: 'Turn on location (GPS) to check in — your check-in must be geo-tagged.' });
    }
    if (geo.mocked && Q.isOn(settings, 'attendance_block_mocked')) {
      return res.status(400).json({ success: false, code: 'MOCK_LOCATION', message: 'A mock / fake location app was detected. Turn it off to check in.' });
    }

    const policy = await require('../services/gardenerPolicy.service').getPolicy();
    const at = new Date();
    const flags = [];
    let distance = null;
    if (geo.has) {
      distance = await checkinDistance(req.user.id, geo.lat, geo.lng, date);
      if (distance != null && distance > (policy.attendance?.checkin_flag_distance_m ?? 200)) flags.push('far_checkin');
      if (geo.accuracy != null && geo.accuracy > Q.num(settings, 'visit_gps_weak_accuracy_m')) flags.push('weak_gps');
    } else flags.push('no_checkin_geo');
    if (geo.mocked) flags.push('mock_location');
    const late = lateMinutes(at, policy.day?.shift_start, policy.day?.checkin_grace_minutes);
    if (late > 0) flags.push('late');

    const values = {
      checkin_at: at,
      checkin_lat: geo.lat,
      checkin_lng: geo.lng,
      checkin_accuracy_m: geo.accuracy,
      checkin_mocked: geo.mocked,
      checkin_distance_m: distance,
      late_minutes: late || 0,
      flags,
      needs_review: flags.some(f => ['far_checkin', 'mock_location', 'no_checkin_geo'].includes(f))
    };
    const row = existing
      ? await existing.update(values)
      : await Attendance.create({ gardener_id: req.user.id, date, ...values });
    if (flags.includes('mock_location') || flags.includes('far_checkin')) {
      notificationService.notifyAdmins({
        title: flags.includes('mock_location') ? '🚩 Mock Location Check-in' : '📍 Far Check-in',
        body: `${req.user.name || 'Gardener #' + req.user.id} checked in${distance != null ? ` ${distance} m from the job/start point` : ''}${flags.includes('mock_location') ? ' with a mock location app' : ''}. Review attendance.`,
        type: 'warning', data: { type: 'attendance_flag', attendance_id: row.id, gardener_id: req.user.id }
      }).catch(() => {});
    }
    res.json({ success: true, message: 'Checked in', data: row });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /gardener/attendance/checkout { latitude?, longitude?, accuracy_m?, is_mocked? }
// Geo-tag required only when attendance_checkout_geo_required = 1 (the
// installed app sends an empty body); otherwise a missing geo-tag is flagged.
exports.checkout = async (req, res) => {
  try {
    const date = todayIST();
    const row = await Attendance.findOne({ where: { gardener_id: req.user.id, date } });
    if (!row?.checkin_at) return res.status(400).json({ success: false, message: 'Not checked in today' });
    if (row.checkout_at) return res.status(409).json({ success: false, message: 'Already checked out today' });

    const Q = quality();
    const settings = await Q.getSettings();
    const geo = readGeo(req.body);
    if (!geo.has && Q.isOn(settings, 'attendance_checkout_geo_required')) {
      return res.status(400).json({ success: false, code: 'GEO_REQUIRED', message: 'Turn on location (GPS) to check out — your check-out must be geo-tagged.' });
    }
    if (geo.mocked && Q.isOn(settings, 'attendance_block_mocked')) {
      return res.status(400).json({ success: false, code: 'MOCK_LOCATION', message: 'A mock / fake location app was detected. Turn it off to check out.' });
    }
    const flags = new Set(row.flags || []);
    if (!geo.has) flags.add('no_checkout_geo');
    if (geo.mocked) flags.add('mock_location');
    if (geo.has && geo.accuracy != null && geo.accuracy > Q.num(settings, 'visit_gps_weak_accuracy_m')) flags.add('weak_gps');

    const checkout_at = new Date();
    const hours = Math.max(0, (checkout_at - new Date(row.checkin_at)) / 3600000);
    await row.update({
      checkout_at,
      checkout_lat: geo.lat,
      checkout_lng: geo.lng,
      checkout_accuracy_m: geo.accuracy,
      checkout_mocked: geo.mocked,
      hours: hours.toFixed(2),
      flags: [...flags],
      needs_review: row.needs_review || flags.has('mock_location')
    });

    // Day-based (model C) pay accrues on checkout: full day / partial day /
    // overtime / milestone, per live policy. Idempotent, best-effort — the
    // nightly sweep re-runs it for anything missed here.
    require('../services/gardenerEarnings.service').accrueAttendanceDay(row.id)
      .catch(e => console.error('[earnings] checkout accrual failed:', e.message));

    res.json({ success: true, message: 'Checked out', data: row });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getMyAttendance = async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? req.query.month : todayIST().slice(0, 7);
    const rows = await Attendance.findAll({
      where: { gardener_id: req.user.id, date: { [Op.between]: [`${month}-01`, `${month}-31`] } },
      order: [['date', 'ASC']]
    });
    const summary = {
      days_present: rows.filter(r => r.checkin_at).length,
      total_hours: +rows.reduce((sum, r) => sum + (parseFloat(r.hours) || 0), 0).toFixed(2)
    };
    res.json({ success: true, data: { month, rows, summary } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getTodayAttendance = async (req, res) => {
  try {
    const row = await Attendance.findOne({ where: { gardener_id: req.user.id, date: todayIST() } });
    res.json({ success: true, data: row || null });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER: LEAVES ──────────────────────────────────────────────────────────
exports.createLeave = async (req, res) => {
  try {
    const { from_date, to_date, reason } = req.body;
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (!isDate(from_date) || !isDate(to_date)) {
      return res.status(400).json({ success: false, message: 'from_date and to_date are required (YYYY-MM-DD)' });
    }
    if (to_date < from_date) return res.status(400).json({ success: false, message: 'to_date must be on/after from_date' });

    const leave = await LeaveRequest.create({
      gardener_id: req.user.id,
      from_date,
      to_date,
      reason: String(reason || '').slice(0, 300)
    });

    // Let the supervisor + admins know a leave needs review.
    const title = '🗓️ Leave Request';
    const body = `${req.user.name} requested leave ${from_date} → ${to_date}`;
    const data = { leave_id: leave.id, gardener_id: req.user.id };
    await notificationService.notifyAdmins({ title, body, type: 'leave_request', data });
    const supervisor = await getSupervisorOf(req.user.id);
    if (supervisor) {
      await notificationService.notifyUser(supervisor.id, { title, body, type: 'leave_request', data });
      if (supervisor.fcm_token) await notify.custom(supervisor.fcm_token, title, body, data);
    }

    res.json({ success: true, message: 'Leave request submitted', data: leave });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getMyLeaves = async (req, res) => {
  try {
    const leaves = await LeaveRequest.findAll({ where: { gardener_id: req.user.id }, order: [['created_at', 'DESC']] });
    res.json({ success: true, data: leaves });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GARDENER: MY SUPERVISOR ───────────────────────────────────────────────────
exports.getMySupervisor = async (req, res) => {
  try {
    const supervisor = await getSupervisorOf(req.user.id);
    res.json({ success: true, data: supervisor ? { name: supervisor.name, phone: supervisor.phone } : null });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ADMIN/SUPERVISOR: LEADS ───────────────────────────────────────────────────
exports.adminGetLeads = async (req, res) => {
  try {
    const where = {};
    if (req.query.status) where.status = req.query.status;
    const leads = await ServiceLead.findAll({
      where,
      order: [['created_at', 'DESC']],
      include: [
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date', 'service_address'] }
      ]
    });
    res.json({ success: true, data: leads });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.adminReviewLead = async (req, res) => {
  try {
    const { status } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, message: 'status must be approved or rejected' });
    }
    const lead = await ServiceLead.findByPk(req.params.id);
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

    await lead.update({ status, reviewed_by: req.user.id, reviewed_at: new Date() });

    // Tell the gardener the outcome (in-app + push).
    const title = status === 'approved' ? '✅ Lead Approved' : '❌ Lead Rejected';
    const body = `Your lead was ${status}`;
    const data = { lead_id: lead.id, status };
    await notificationService.notifyUser(lead.gardener_id, { title, body, type: 'service_lead', data });
    const gardener = await User.findByPk(lead.gardener_id);
    if (gardener?.fcm_token) await notify.custom(gardener.fcm_token, title, body, data);

    res.json({ success: true, message: `Lead ${status}`, data: lead });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ADMIN/SUPERVISOR: ESCALATIONS ─────────────────────────────────────────────
exports.adminGetEscalations = async (req, res) => {
  try {
    const where = {};
    if (req.query.status) where.status = req.query.status;
    const escalations = await Escalation.findAll({
      where,
      order: [['created_at', 'DESC']],
      include: [
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date', 'service_address'] }
      ]
    });
    res.json({ success: true, data: escalations });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.adminResolveEscalation = async (req, res) => {
  try {
    const escalation = await Escalation.findByPk(req.params.id);
    if (!escalation) return res.status(404).json({ success: false, message: 'Escalation not found' });
    if (escalation.status === 'resolved') return res.status(409).json({ success: false, message: 'Escalation already resolved' });

    await escalation.update({ status: 'resolved', resolved_by: req.user.id, resolved_at: new Date() });
    await notificationService.notifyUser(escalation.gardener_id, {
      title: '✅ Escalation Resolved',
      body: `Your escalation (${escalation.type}) has been resolved.`,
      type: 'escalation',
      data: { escalation_id: escalation.id }
    });
    res.json({ success: true, message: 'Escalation resolved', data: escalation });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ADMIN/SUPERVISOR: ATTENDANCE ──────────────────────────────────────────────
exports.adminGetAttendance = async (req, res) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : todayIST();
    const where = { date };
    // Supervisors only see their own team.
    if (req.user.role === 'supervisor') {
      const team = await GardenerProfile.findAll({ where: { supervisor_id: req.user.id }, attributes: ['user_id'] });
      where.gardener_id = { [Op.in]: team.length ? team.map(p => p.user_id) : [0] };
    }
    if (req.query.needs_review === '1') where.needs_review = true;
    const rows = await Attendance.findAll({
      where,
      order: [['checkin_at', 'ASC']],
      include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone', 'profile_image'] }]
    });
    res.json({ success: true, data: { date, rows } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Parse an admin-supplied attendance time: ISO instant, or 'HH:MM' on the row's IST date.
function parseAttendanceTime(v, date) {
  if (v === null) return null;
  if (v === undefined || v === '') return undefined;
  const s = String(v).trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) return new Date(`${date}T${s}:00+05:30`);
  const d = new Date(s);
  return isNaN(d) ? 'invalid' : d;
}

// PATCH /admin/attendance/:id { checkin_at?, checkout_at?, reason, clear_review? }
// Policy 12d.3: corrections keep the original record, the editor and the reason.
exports.adminCorrectAttendance = async (req, res) => {
  try {
    const row = await Attendance.findByPk(req.params.id);
    if (!row) return res.status(404).json({ success: false, message: 'Attendance record not found' });
    if (req.user.role === 'supervisor') {
      const p = await GardenerProfile.findOne({ where: { user_id: row.gardener_id, supervisor_id: req.user.id } });
      if (!p) return res.status(403).json({ success: false, message: 'Gardener not under your supervision' });
    }
    const reason = str(req.body?.reason, 1000);
    if (!reason) return res.status(400).json({ success: false, message: 'A reason is required for an attendance correction' });
    const dateStr = String(row.date).slice(0, 10);
    const cin = parseAttendanceTime(req.body.checkin_at, dateStr);
    const cout = parseAttendanceTime(req.body.checkout_at, dateStr);
    if (cin === 'invalid' || cout === 'invalid') return res.status(400).json({ success: false, message: 'Times must be ISO date-times or HH:MM' });
    const nextIn = cin !== undefined ? cin : row.checkin_at;
    const nextOut = cout !== undefined ? cout : row.checkout_at;
    if (nextIn && nextOut && new Date(nextOut) <= new Date(nextIn)) {
      return res.status(400).json({ success: false, message: 'Check-out must be after check-in' });
    }
    const before = attendanceSnapshot(row);
    const flags = new Set(row.flags || []);
    flags.add('corrected');
    if (nextOut) flags.delete('missing_checkout');
    const updates = {
      original: row.original || before,
      checkin_at: nextIn, checkout_at: nextOut,
      hours: nextIn && nextOut ? (Math.max(0, (new Date(nextOut) - new Date(nextIn)) / 3600000)).toFixed(2) : null,
      flags: [...flags],
      corrected_by: req.user.id, corrected_at: new Date()
    };
    if (req.body.clear_review === true || req.body.clear_review === 'true') updates.needs_review = false;
    const after = { ...before, checkin_at: updates.checkin_at, checkout_at: updates.checkout_at, hours: updates.hours, flags: updates.flags };
    updates.corrections = [...(row.corrections || []), {
      at: new Date().toISOString(), by: req.user.id, by_name: req.user.name || null, by_role: req.user.role, reason, before, after
    }];
    await row.update(updates);
    // Re-run day pay for the corrected day (idempotent; overtime rules live in the earnings service).
    if (row.checkin_at && row.checkout_at) {
      require('../services/gardenerEarnings.service').accrueAttendanceDay(row.id)
        .catch(e => console.error('[earnings] correction accrual failed:', e.message));
    }
    res.json({ success: true, message: 'Attendance corrected', data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// POST /admin/attendance { gardener_id, date, checkin_at, checkout_at?, reason }
// Ops records a day the gardener could not capture (offline / phone issue).
exports.adminCreateAttendance = async (req, res) => {
  try {
    const { gardener_id, date } = req.body || {};
    const reason = str(req.body?.reason, 1000);
    if (!gardener_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      return res.status(400).json({ success: false, message: 'gardener_id and date (YYYY-MM-DD) are required' });
    }
    if (!reason) return res.status(400).json({ success: false, message: 'A reason is required' });
    const g = await User.findOne({ where: { id: gardener_id, role: 'gardener' } });
    if (!g) return res.status(404).json({ success: false, message: 'Gardener not found' });
    if (req.user.role === 'supervisor') {
      const p = await GardenerProfile.findOne({ where: { user_id: g.id, supervisor_id: req.user.id } });
      if (!p) return res.status(403).json({ success: false, message: 'Gardener not under your supervision' });
    }
    if (await Attendance.findOne({ where: { gardener_id: g.id, date } })) {
      return res.status(409).json({ success: false, message: 'A record exists for that day — correct it instead' });
    }
    const cin = parseAttendanceTime(req.body.checkin_at, date);
    const cout = parseAttendanceTime(req.body.checkout_at, date);
    if (!cin || cin === 'invalid' || cout === 'invalid') return res.status(400).json({ success: false, message: 'checkin_at is required (ISO or HH:MM)' });
    if (cout && cout <= cin) return res.status(400).json({ success: false, message: 'Check-out must be after check-in' });
    const row = await Attendance.create({
      gardener_id: g.id, date, checkin_at: cin, checkout_at: cout || null,
      hours: cout ? ((cout - cin) / 3600000).toFixed(2) : null,
      flags: ['corrected', 'manual_entry'], corrected_by: req.user.id, corrected_at: new Date(),
      original: { manual_entry: true },
      corrections: [{ at: new Date().toISOString(), by: req.user.id, by_name: req.user.name || null, by_role: req.user.role, reason, before: null, after: { checkin_at: cin, checkout_at: cout || null } }]
    });
    if (cout) {
      require('../services/gardenerEarnings.service').accrueAttendanceDay(row.id)
        .catch(e => console.error('[earnings] manual attendance accrual failed:', e.message));
    }
    res.json({ success: true, message: 'Attendance recorded', data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── GARDENER (Model C): change chosen working days (policy 4.3.1) ─────────────
// PUT /gardener/available-days { available_days: ['mon','wed',...] }
// Any day whose status would change inside the next day.change_notice_hours
// (48h) is refused, and so is dropping a day that already has assigned jobs.
exports.changeAvailableDays = async (req, res) => {
  try {
    const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const profile = await GardenerProfile.findOne({ where: { user_id: req.user.id } });
    if (!profile || profile.engagement_model !== 'DAY_BASED') {
      return res.status(400).json({ success: false, message: 'Only day-based (Model C) gardeners choose working days' });
    }
    const input = req.body?.available_days;
    if (!Array.isArray(input)) return res.status(400).json({ success: false, message: 'available_days must be an array like ["mon","thu"]' });
    const next = [...new Set(input.map(d => String(d).toLowerCase().slice(0, 3)).filter(d => DAYS.includes(d)))];
    if (!next.length) return res.status(400).json({ success: false, message: 'Choose at least one working day' });
    const current = (Array.isArray(profile.available_days) ? profile.available_days : []).map(d => String(d).toLowerCase().slice(0, 3));
    const changed = DAYS.filter(d => current.includes(d) !== next.includes(d));
    if (!changed.length) return res.json({ success: true, message: 'No change', data: { available_days: current } });

    const policy = await require('../services/gardenerPolicy.service').getPolicy();
    const noticeH = Number(policy.day?.change_notice_hours ?? 48);
    const { nowIST } = require('../utils/time');
    const now = nowIST();
    // Calendar days that start before now + notice (today included).
    const blocked = [];
    for (let i = 0; i <= Math.ceil(noticeH / 24); i++) {
      const day = now.clone().startOf('day').add(i, 'days');
      if (day.valueOf() >= now.valueOf() + noticeH * 3600000) break;
      const key = DAYS[day.day()];
      if (changed.includes(key)) blocked.push(day.format('ddd D MMM'));
    }
    if (blocked.length) {
      return res.status(400).json({
        success: false, code: 'NOTICE_REQUIRED',
        message: `Working-day changes need ${noticeH} hours' notice. These days are too close to change: ${blocked.join(', ')}.`
      });
    }
    // Dropping a day with already-assigned future jobs needs ops first.
    const dropped = current.filter(d => !next.includes(d));
    if (dropped.length) {
      const upcoming = await Booking.findAll({
        where: { gardener_id: req.user.id, scheduled_date: { [Op.gte]: todayIST() }, status: { [Op.in]: ['assigned', 'en_route', 'arrived', 'in_progress'] } },
        attributes: ['id', 'booking_number', 'scheduled_date'], raw: true
      });
      const clash = upcoming.filter(b => dropped.includes(DAYS[new Date(`${b.scheduled_date}T12:00:00+05:30`).getUTCDay()]));
      if (clash.length) {
        return res.status(409).json({
          success: false, code: 'JOBS_ON_DAY',
          message: `You have jobs on a day you are removing (${clash.map(b => `${b.booking_number} on ${b.scheduled_date}`).join(', ')}). Ask your supervisor to reassign them first.`,
          data: { bookings: clash }
        });
      }
    }
    await profile.update({ available_days: next });
    notificationService.notifyAdmins({
      title: '🗓️ Working Days Changed',
      body: `${req.user.name || 'Gardener #' + req.user.id} changed working days: ${current.join(', ') || '—'} → ${next.join(', ')}.`,
      type: 'info', data: { type: 'available_days_changed', gardener_id: req.user.id }
    }).catch(() => {});
    res.json({ success: true, message: 'Working days updated', data: { available_days: next } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── ADMIN/SUPERVISOR: LEAVES ──────────────────────────────────────────────────
exports.adminGetLeaves = async (req, res) => {
  try {
    const where = {};
    if (req.query.status) where.status = req.query.status;
    if (req.user.role === 'supervisor') {
      const team = await GardenerProfile.findAll({ where: { supervisor_id: req.user.id }, attributes: ['user_id'] });
      where.gardener_id = { [Op.in]: team.length ? team.map(p => p.user_id) : [0] };
    }
    const leaves = await LeaveRequest.findAll({
      where,
      order: [['created_at', 'DESC']],
      include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }]
    });
    res.json({ success: true, data: leaves });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.adminReviewLeave = async (req, res) => {
  try {
    const { status } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, message: 'status must be approved or rejected' });
    }
    const leave = await LeaveRequest.findByPk(req.params.id);
    if (!leave) return res.status(404).json({ success: false, message: 'Leave request not found' });

    await leave.update({ status, reviewed_by: req.user.id, reviewed_at: new Date() });

    const title = status === 'approved' ? '✅ Leave Approved' : '❌ Leave Rejected';
    const body = `Your leave request (${leave.from_date} → ${leave.to_date}) was ${status}.`;
    const data = { leave_id: leave.id, status };
    await notificationService.notifyUser(leave.gardener_id, { title, body, type: 'leave_request', data });
    const gardener = await User.findByPk(leave.gardener_id);
    if (gardener?.fcm_token) await notify.custom(gardener.fcm_token, title, body, data);

    res.json({ success: true, message: `Leave ${status}`, data: leave });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ADMIN/SUPERVISOR: CHECKLIST TEMPLATES ─────────────────────────────────────
exports.adminGetChecklistTemplates = async (req, res) => {
  try {
    const templates = await ChecklistTemplate.findAll({ order: [['service_type', 'ASC']] });
    res.json({ success: true, data: templates });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.adminUpdateChecklistTemplate = async (req, res) => {
  try {
    const { service_type } = req.params;
    if (!['ondemand', 'subscription'].includes(service_type)) {
      return res.status(400).json({ success: false, message: 'service_type must be ondemand or subscription' });
    }
    const { items } = req.body;
    const valid = Array.isArray(items) && items.length > 0 && items.every(it =>
      it && typeof it === 'object'
      && typeof it.key === 'string' && it.key.trim()
      && typeof it.label === 'string' && it.label.trim()
      && typeof it.required === 'boolean'
    );
    if (!valid) {
      return res.status(400).json({ success: false, message: 'items must be a non-empty array of { key, label, required: boolean, options?, details?, material_type? }' });
    }
    const STATUSES = ['done', 'no', 'not_required', 'recommended'];
    const clean = items.map(it => {
      const out = { key: it.key.trim(), label: it.label.trim(), required: it.required };
      if (Array.isArray(it.options)) {
        const opts = it.options.filter(o => STATUSES.includes(o));
        if (opts.length) out.options = [...new Set(opts)];
      }
      if (it.details === true) out.details = true;
      if (MATERIAL_TYPES.includes(it.material_type)) out.material_type = it.material_type;
      return out;
    });
    const [template, created] = await ChecklistTemplate.findOrCreate({
      where: { service_type },
      defaults: { items: clean }
    });
    if (!created) await template.update({ items: clean });
    res.json({ success: true, message: 'Checklist template saved', data: template });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ADMIN/SUPERVISOR: VISIT REPORT ────────────────────────────────────────────
exports.adminGetVisitReport = async (req, res) => {
  try {
    const booking = await Booking.findByPk(req.params.bookingId);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    const report = await buildVisitReport(booking.id);
    res.json({ success: true, data: report });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
