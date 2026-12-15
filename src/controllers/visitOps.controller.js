// ─────────────────────────────────────────────────────────────────────────────
// Visit report — admin/ops side (Visit Report spec §11, §12, §13):
//   • edit / override a report with a full audit trail (who, when,
//     before/after, reason): checklist, notes, plant health, photos
//     (hide/unhide), materials, health reports; review queue
//   • GPS trail for a map, audit + checklist version history
//   • visit export (CSV / XLSX) for the admin reports export
//   • cross-visit history: repeat plant-health issues and treatment history
//     (admin per customer, admin across customers, customer's own)
//   • ops follow-up tasks
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const {
  Booking, User, VisitPhoto, PlantHealthReport, VisitMaterial, VisitChecklistResponse,
  VisitReport, VisitReportAudit, VisitChecklistVersion, BookingTracking, OpsTask
} = require('../models');
const Q = require('../services/visitQuality.service');
const { TASK_TYPES, TASK_STATUSES, createTask } = require('../services/opsTasks.service');
const vr = require('./visitReport.controller');
const field = require('./field.controller');

const fail = (res, code, message, extra) => res.status(code).json({ success: false, message, ...(extra || {}) });
const str = (v, max) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const toBool = (v) => v === true || v === 1 || ['true', '1', 'yes'].includes(String(v).toLowerCase());
const TREATMENT_TYPES = ['compost', 'vermicompost', 'manure', 'fertilizer', 'pest_control'];

// Every override needs a reason (spec §11: edits only with an audit trail).
const needReason = (req, res) => {
  const reason = str(req.body?.reason, 2000);
  if (!reason) { fail(res, 400, 'A reason is required for every report edit'); return null; }
  return reason;
};
async function loadBooking(req, res) {
  const booking = await Booking.findByPk(req.params.bookingId);
  if (!booking) { fail(res, 404, 'Booking not found'); return null; }
  return booking;
}

// ── Overrides ─────────────────────────────────────────────────────────────────

// PATCH /admin/visits/:bookingId/checklist { items, next_action?, next_action_date?, reason }
exports.editChecklist = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const booking = await loadBooking(req, res); if (!booking) return;
    const r = await vr.writeChecklist(booking, req.body, req.user, reason);
    if (r.error) return fail(res, 400, r.error);
    // An admin edit on a completed visit keeps it locked for the gardener.
    if (booking.status === 'completed') await r.row.update({ locked: true });
    await Q.audit(req, booking.id, 'checklist', r.row.id, 'edit', r.before, r.row, reason);
    res.json({ success: true, message: 'Checklist updated', data: r.row, version: r.version });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/visits/:bookingId/summary
//   { plant_health_category?, plant_health_note?, gardener_notes?, follow_up_required?,
//     follow_up_reason?, follow_up_date?, needs_review?, reason }
exports.editSummary = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const booking = await loadBooking(req, res); if (!booking) return;
    const b = req.body;
    const report = await Q.ensureReport(booking.id);
    const before = { ...report.toJSON(), booking_gardener_notes: booking.gardener_notes };
    const updates = {};
    if (b.plant_health_category !== undefined) {
      if (b.plant_health_category !== null && !Q.PLANT_HEALTH_CATEGORIES.includes(b.plant_health_category)) {
        return fail(res, 400, `plant_health_category must be one of: ${Q.PLANT_HEALTH_CATEGORIES.join(', ')}`);
      }
      Object.assign(updates, { plant_health_category: b.plant_health_category, plant_health_set_by: req.user.id, plant_health_set_at: new Date() });
    }
    if (b.plant_health_note !== undefined) updates.plant_health_note = str(b.plant_health_note, 2000);
    let followUpRaised = false;
    if (b.follow_up_required !== undefined) {
      updates.follow_up_required = toBool(b.follow_up_required);
      followUpRaised = updates.follow_up_required && !report.follow_up_required;
    }
    if (b.follow_up_reason !== undefined) updates.follow_up_reason = str(b.follow_up_reason, 2000);
    if (b.follow_up_date !== undefined) updates.follow_up_date = isDate(b.follow_up_date) ? b.follow_up_date : null;
    if (b.needs_review !== undefined) {
      updates.needs_review = toBool(b.needs_review);
      if (updates.needs_review) updates.review_reasons = [...new Set([...(report.review_reasons || []), 'manual'])];
    }
    await report.update(updates);
    if (b.gardener_notes !== undefined) {
      const parsed = vr.parseGardenerNotes(booking.gardener_notes);
      const notes = str(b.gardener_notes, 5000);
      await booking.update({ gardener_notes: JSON.stringify({ tasks: parsed.tasks, notes }) });
      await report.update({ gardener_notes: notes });
    }
    if (followUpRaised) await vr.raiseFollowUp(booking, report, req.user.id);
    await Q.audit(req, booking.id, 'summary', report.id, 'edit', before, { ...report.toJSON(), booking_gardener_notes: booking.gardener_notes }, reason);
    res.json({ success: true, message: 'Report updated', data: report });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/visits/:bookingId/review { note? } — clear the review flag.
exports.markReviewed = async (req, res) => {
  try {
    const booking = await loadBooking(req, res); if (!booking) return;
    const report = await Q.ensureReport(booking.id);
    const before = report.toJSON();
    await report.update({ needs_review: false, reviewed_by: req.user.id, reviewed_at: new Date(), review_note: str(req.body?.note, 2000) });
    await Q.audit(req, booking.id, 'report', report.id, 'review', before, report, req.body?.note);
    res.json({ success: true, message: 'Marked as reviewed', data: report });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/visits/:bookingId/photos/:photoId/hide|unhide { reason }
const setPhotoHidden = (hidden) => async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const photo = await VisitPhoto.findOne({ where: { id: req.params.photoId, booking_id: req.params.bookingId } });
    if (!photo) return fail(res, 404, 'Photo not found');
    const before = photo.toJSON();
    await photo.update(hidden
      ? { hidden: true, hidden_by: req.user.id, hidden_reason: reason.slice(0, 300), hidden_at: new Date() }
      : { hidden: false, hidden_by: null, hidden_reason: null, hidden_at: null });
    await Q.audit(req, photo.booking_id, 'photo', photo.id, hidden ? 'hide' : 'unhide', before, photo, reason);
    res.json({ success: true, message: hidden ? 'Photo hidden from the customer report' : 'Photo restored', data: photo });
  } catch (err) { fail(res, 500, err.message); }
};
exports.hidePhoto = setPhotoHidden(true);
exports.unhidePhoto = setPhotoHidden(false);

// POST /admin/visits/:bookingId/materials { items: [...], reason }
exports.addMaterials = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const booking = await loadBooking(req, res); if (!booking) return;
    const items = req.body.items;
    if (!Array.isArray(items) || !items.length || items.some(it => !it || typeof it.item !== 'string' || !it.item.trim())) {
      return fail(res, 400, 'items must be a non-empty array of { item, ... }');
    }
    const rows = [];
    for (const it of items) {
      const row = await VisitMaterial.create({
        booking_id: booking.id, gardener_id: booking.gardener_id || req.user.id,
        ...field.materialValues(it), applied_at: it.applied_at && !isNaN(new Date(it.applied_at)) ? new Date(it.applied_at) : new Date()
      });
      await Q.audit(req, booking.id, 'material', row.id, 'create', null, row, reason);
      rows.push(row);
    }
    res.json({ success: true, message: 'Materials added', data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/visits/:bookingId/materials/:id { …fields, reason }
exports.editMaterial = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const row = await VisitMaterial.findOne({ where: { id: req.params.id, booking_id: req.params.bookingId } });
    if (!row) return fail(res, 404, 'Material not found');
    const before = row.toJSON();
    const merged = { ...before, ...req.body };
    if (typeof merged.item !== 'string' || !merged.item.trim()) return fail(res, 400, 'item is required');
    await row.update(field.materialValues(merged));
    await Q.audit(req, row.booking_id, 'material', row.id, 'edit', before, row, reason);
    res.json({ success: true, message: 'Material updated', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// DELETE /admin/visits/:bookingId/materials/:id { reason }
exports.deleteMaterial = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const row = await VisitMaterial.findOne({ where: { id: req.params.id, booking_id: req.params.bookingId } });
    if (!row) return fail(res, 404, 'Material not found');
    const before = row.toJSON();
    await row.destroy();
    await Q.audit(req, before.booking_id, 'material', before.id, 'delete', before, null, reason);
    res.json({ success: true, message: 'Material removed' });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/visits/:bookingId/health/:id { conditions?, remarks?, reason }
exports.editHealthReport = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const row = await PlantHealthReport.findOne({ where: { id: req.params.id, booking_id: req.params.bookingId } });
    if (!row) return fail(res, 404, 'Health report not found');
    const before = row.toJSON();
    const updates = {};
    if (req.body.conditions !== undefined) {
      if (!Array.isArray(req.body.conditions)) return fail(res, 400, 'conditions must be an array');
      updates.conditions = req.body.conditions.map(String).slice(0, 20);
    }
    if (req.body.remarks !== undefined) updates.remarks = str(req.body.remarks, 5000);
    await row.update(updates);
    await Q.audit(req, row.booking_id, 'health_report', row.id, 'edit', before, row, reason);
    res.json({ success: true, message: 'Health report updated', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// DELETE /admin/visits/:bookingId/health/:id { reason }
exports.deleteHealthReport = async (req, res) => {
  try {
    const reason = needReason(req, res); if (!reason) return;
    const row = await PlantHealthReport.findOne({ where: { id: req.params.id, booking_id: req.params.bookingId } });
    if (!row) return fail(res, 404, 'Health report not found');
    const before = row.toJSON();
    await row.destroy();
    await Q.audit(req, before.booking_id, 'health_report', before.id, 'delete', before, null, reason);
    res.json({ success: true, message: 'Health report removed' });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/visits/:bookingId/audit — edit trail + checklist versions.
exports.auditTrail = async (req, res) => {
  try {
    const [audits, versions] = await Promise.all([
      VisitReportAudit.findAll({ where: { booking_id: req.params.bookingId }, order: [['id', 'DESC']] }),
      VisitChecklistVersion.findAll({ where: { booking_id: req.params.bookingId }, order: [['version', 'DESC']] })
    ]);
    res.json({ success: true, data: { audits, checklist_versions: versions } });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/visits/:bookingId/trail — GPS trail for a map.
exports.gpsTrail = async (req, res) => {
  try {
    const booking = await loadBooking(req, res); if (!booking) return;
    const settings = await Q.getSettings();
    const raw = await BookingTracking.findAll({ where: { booking_id: booking.id }, order: [['created_at', 'ASC'], ['id', 'ASC']] });
    const trail = Q.analyseTrail(raw, booking, settings);
    const { report } = await Q.computeAndStore(booking, { settings });
    const pt = (lat, lng, extra) => (Q.validCoord(lat, lng) ? { latitude: +lat, longitude: +lng, ...extra } : null);
    res.json({
      success: true,
      data: {
        booking_id: booking.id,
        travel_km: trail.travel_km, service_km: trail.service_km, max_speed_kmh: trail.max_speed_kmh,
        gps_status: report.gps_status, flags: report.flags || [], gps_events: report.gps_events || [],
        markers: {
          service_location: pt(booking.service_latitude, booking.service_longitude),
          arrival: pt(booking.checkin_latitude, booking.checkin_longitude, { at: booking.gardener_arrived_at, distance_m: booking.checkin_distance_m }),
          visit_start: pt(report.start_latitude, report.start_longitude, { at: booking.started_at, accuracy_m: report.start_accuracy_m }),
          visit_end: pt(booking.checkout_latitude, booking.checkout_longitude, { at: booking.completed_at, accuracy_m: report.end_accuracy_m })
        },
        timeline: {
          en_route_at: booking.en_route_at, arrived_at: booking.gardener_arrived_at,
          started_at: booking.started_at, completed_at: booking.completed_at
        },
        points: trail.points.map(p => ({
          latitude: p.lat, longitude: p.lng, at: new Date(p.t).toISOString(), leg: p.phase,
          accuracy_m: p.accuracy_m != null ? +p.accuracy_m : null,
          speed_mps: p.speed_mps != null ? +p.speed_mps : null,
          is_mocked: p.is_mocked == null ? null : !!p.is_mocked
        }))
      }
    });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Export (spec §11) ─────────────────────────────────────────────────────────
// Called from GET /admin/reports/export?type=visits&format=csv|xlsx&date_from&date_to&… (export permission).
exports.exportVisits = async (req, res) => {
  const { buildCsv, buildXlsx } = require('../utils/xlsx');
  const { rows } = await vr.listVisits(req.query, { limit: 5000 });
  if (!rows.length) return fail(res, 404, 'No data found');
  const headers = ['Booking ID', 'Booking No', 'Scheduled Date', 'Scheduled Time', 'Status', 'Report Status',
    'Customer', 'Customer Phone', 'Gardener', 'Address', 'Started At', 'Completed At', 'Duration (min)',
    'Travel KM', 'Abnormal KM', 'Abnormal Duration', 'Checklist Answered', 'Required Items', 'Required Missing',
    'Before Photos', 'After Photos', 'Other Photos', 'Plant Health', 'Needs Review', 'Review Reasons',
    'Follow-up', 'Customer Viewed', 'Customer Confirmation', 'GPS Status', 'GPS Flags', 'Rating'];
  const iso = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) : '');
  const data = rows.map(r => [
    r.id, r.booking_number, r.scheduled_date, r.scheduled_time || '', r.status, r.report_status,
    r.customer?.name || '', r.customer?.phone || '', r.gardener?.name || '', r.service_address || '',
    iso(r.started_at), iso(r.completed_at), r.duration_minutes ?? '',
    r.travel_km ?? '', r.flags.abnormal_km ? 'yes' : '', r.flags.abnormal_duration ? 'yes' : '',
    r.checklist.answered, r.checklist.required, r.checklist.required_missing.join(' '),
    r.photos.before, r.photos.after, r.photos.other,
    r.plant_health_category ? Q.PLANT_HEALTH_LABELS[r.plant_health_category] : '',
    r.needs_review ? 'yes' : '', (r.review_reasons || []).join(' '),
    r.follow_up_required ? 'yes' : '', r.customer_viewed_at ? iso(r.customer_viewed_at) : '',
    r.customer_confirmation || '', r.gps_status || '', (r.flags.gps || []).join(' '), r.rating ?? ''
  ]);
  const stamp = new Date().toISOString().split('T')[0];
  if (String(req.query.format).toLowerCase() === 'xlsx') {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="visits_report_${stamp}.xlsx"`);
    return res.send(buildXlsx(headers, data, 'Visits'));
  }
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="visits_report_${stamp}.csv"`);
  res.send(buildCsv(headers, data));
};

// ── Cross-visit history (spec §11, §13 service history) ───────────────────────
// Repeat plant-health issues + treatment (compost/fertilizer/pest) history for
// one customer's completed visits.
async function customerHistory(customerId, { limit = 60, staff = false } = {}) {
  const bookings = await Booking.findAll({
    where: { customer_id: customerId, status: 'completed' },
    attributes: ['id', 'booking_number', 'scheduled_date', 'completed_at', 'gardener_id'],
    include: [
      { model: User, as: 'gardener', attributes: ['id', 'name'] },
      { model: VisitReport, as: 'visitReport', required: false }
    ],
    order: [['scheduled_date', 'DESC'], ['id', 'DESC']], limit
  });
  const ids = bookings.map(b => b.id);
  const [health, materials, checklists, photoCounts] = ids.length ? await Promise.all([
    PlantHealthReport.findAll({ where: { booking_id: { [Op.in]: ids } }, raw: true }),
    VisitMaterial.findAll({ where: { booking_id: { [Op.in]: ids } }, order: [['created_at', 'DESC']] }).then(r => r.map(x => x.get({ plain: true }))),
    VisitChecklistResponse.findAll({ where: { booking_id: { [Op.in]: ids } }, raw: true }),
    VisitPhoto.findAll({
      where: { booking_id: { [Op.in]: ids }, ...(staff ? {} : { hidden: false }) },
      attributes: ['booking_id', 'type', 'url', 'caption'], raw: true
    })
  ]) : [[], [], [], []];
  const parse = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch (_) { return null; } })() : v);

  const issues = {};   // issue → { kind, booking_ids: Set, dates: [] }
  const addIssue = (key, kind, b) => {
    issues[key] = issues[key] || { issue: key, kind, booking_ids: new Set(), dates: [] };
    if (!issues[key].booking_ids.has(b.id)) { issues[key].booking_ids.add(b.id); issues[key].dates.push(b.scheduled_date); }
  };
  const treatments = [];
  const visits = bookings.map(b => {
    const rep = b.visitReport;
    const hs = health.filter(h => h.booking_id === b.id);
    const conditions = [...new Set(hs.flatMap(h => parse(h.conditions) || []))];
    for (const c of conditions) if (c !== 'healthy') addIssue(c, 'condition', b);
    if (rep?.plant_health_category && Q.ISSUE_CATEGORIES.includes(rep.plant_health_category)) addIssue(rep.plant_health_category, 'category', b);
    const mats = materials.filter(m => m.booking_id === b.id);
    for (const m of mats.filter(x => TREATMENT_TYPES.includes(x.material_type))) {
      treatments.push({
        booking_id: b.id, booking_number: b.booking_number, visit_date: b.scheduled_date,
        applied_at: m.applied_at || m.createdAt, material_type: m.material_type, item: m.item,
        quantity: m.quantity, unit: m.unit, area_treated: m.area_treated, note: m.note,
        next_due_date: m.next_due_date, checklist_key: m.checklist_key
      });
    }
    const cl = checklists.find(c => c.booking_id === b.id);
    const clItems = parse(cl?.items) || [];
    const pest = clItems.find(i => /pest/.test(i.key));
    const ph = photoCounts.filter(p => p.booking_id === b.id);
    return {
      booking_id: b.id, booking_number: b.booking_number, visit_date: b.scheduled_date, completed_at: b.completed_at,
      gardener: b.gardener ? { id: b.gardener.id, name: b.gardener.name } : null,
      plant_health_category: rep?.plant_health_category || null,
      plant_health_label: rep?.plant_health_category ? Q.PLANT_HEALTH_LABELS[rep.plant_health_category] : null,
      plant_health_note: rep?.plant_health_note || null,
      conditions, remarks: hs.map(h => h.remarks).filter(Boolean),
      pest_control: pest ? pest.status : null,
      treatments: mats.filter(x => TREATMENT_TYPES.includes(x.material_type)).length,
      photos: { before: ph.filter(p => p.type === 'before').length, after: ph.filter(p => p.type === 'after').length },
      thumbnail: (ph.find(p => p.type === 'after') || ph.find(p => p.type === 'before'))?.url || null,
      next_action: cl?.next_action || null, next_action_date: cl?.next_action_date || null
    };
  });
  const repeat = Object.values(issues)
    .filter(i => i.booking_ids.size >= 2)
    .map(i => ({
      issue: i.issue, kind: i.kind,
      label: i.kind === 'category' ? Q.PLANT_HEALTH_LABELS[i.issue] : i.issue.replace(/_/g, ' '),
      visits: i.booking_ids.size, booking_ids: [...i.booking_ids],
      first_seen: i.dates.slice().sort()[0], last_seen: i.dates.slice().sort().slice(-1)[0]
    }))
    .sort((a, b) => b.visits - a.visits);
  const today = require('../utils/time').todayIST();
  const dueSoon = [
    ...treatments.filter(t => t.next_due_date && t.next_due_date >= today)
      .map(t => ({ kind: t.material_type, label: `${t.item}${t.material_type ? ` (${t.material_type.replace(/_/g, ' ')})` : ''}`, due_date: t.next_due_date, booking_id: t.booking_id })),
    ...visits.filter(v => v.next_action_date && v.next_action_date >= today)
      .map(v => ({ kind: 'next_action', label: v.next_action || 'Recommended action', due_date: v.next_action_date, booking_id: v.booking_id }))
  ].sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));
  const lastBy = (types) => treatments.find(t => types.includes(t.material_type)) || null;
  return {
    visits,
    repeat_issues: repeat,
    treatments,
    last_compost: lastBy(['compost', 'vermicompost', 'manure']),
    last_fertilizer: lastBy(['fertilizer']),
    last_pest_control: lastBy(['pest_control']),
    due_soon: dueSoon
  };
}
exports.customerHistory = customerHistory;

// GET /admin/customers/:id/visit-history
exports.adminCustomerHistory = async (req, res) => {
  try {
    const customer = await User.findByPk(req.params.id, { attributes: ['id', 'name', 'phone', 'role'] });
    if (!customer) return fail(res, 404, 'Customer not found');
    res.json({ success: true, data: { customer, ...(await customerHistory(customer.id, { staff: true })) } });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /visits/history — the customer's own service history.
exports.myHistory = async (req, res) => {
  try {
    res.json({ success: true, data: await customerHistory(req.user.id, { staff: false }) });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/visits/repeat-issues?days=180&min=2 — customers with repeat plant-health issues.
exports.repeatIssues = async (req, res) => {
  try {
    const days = Math.min(730, Math.max(7, parseInt(req.query.days, 10) || 180));
    const min = Math.max(2, parseInt(req.query.min, 10) || 2);
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const bookings = await Booking.findAll({
      where: { status: 'completed', scheduled_date: { [Op.gte]: since } },
      attributes: ['id', 'customer_id', 'scheduled_date'],
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: VisitReport, as: 'visitReport', required: false, attributes: ['plant_health_category'] }
      ],
      limit: 10000
    });
    const ids = bookings.map(b => b.id);
    const health = ids.length ? await PlantHealthReport.findAll({ where: { booking_id: { [Op.in]: ids } }, attributes: ['booking_id', 'conditions'], raw: true }) : [];
    const parse = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch (_) { return []; } })() : v || []);
    const byCustomer = {};
    for (const b of bookings) {
      const c = byCustomer[b.customer_id] = byCustomer[b.customer_id] || { customer: b.customer, visits: 0, issues: {} };
      c.visits++;
      const keys = new Set(health.filter(h => h.booking_id === b.id).flatMap(h => parse(h.conditions)).filter(x => x !== 'healthy'));
      const cat = b.visitReport?.plant_health_category;
      if (cat && Q.ISSUE_CATEGORIES.includes(cat)) keys.add(cat);
      for (const k of keys) {
        c.issues[k] = c.issues[k] || { issue: k, visits: 0, last_seen: null };
        c.issues[k].visits++;
        if (!c.issues[k].last_seen || b.scheduled_date > c.issues[k].last_seen) c.issues[k].last_seen = b.scheduled_date;
      }
    }
    const data = Object.values(byCustomer)
      .map(c => ({ customer: c.customer, visits: c.visits, repeat_issues: Object.values(c.issues).filter(i => i.visits >= min).sort((a, b) => b.visits - a.visits) }))
      .filter(c => c.repeat_issues.length)
      .sort((a, b) => b.repeat_issues[0].visits - a.repeat_issues[0].visits);
    res.json({ success: true, data, meta: { days, min } });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Ops tasks ─────────────────────────────────────────────────────────────────
// GET /admin/ops-tasks?status=&type=&booking_id=
exports.listTasks = async (req, res) => {
  try {
    const where = {};
    if (req.query.status) {
      const s = String(req.query.status).split(',').filter(x => TASK_STATUSES.includes(x));
      if (s.length) where.status = { [Op.in]: s };
    }
    if (TASK_TYPES.includes(req.query.type)) where.type = req.query.type;
    if (req.query.booking_id) where.booking_id = req.query.booking_id;
    const rows = await OpsTask.findAll({
      where,
      include: [
        { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date'] },
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }
      ],
      order: [['id', 'DESC']], limit: 500
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/ops-tasks { type?, title, description?, booking_id?, customer_id?, gardener_id?, due_date?, assigned_to? }
exports.createTask = async (req, res) => {
  try {
    const title = str(req.body?.title, 200);
    if (!title) return fail(res, 400, 'title is required');
    const task = await createTask({
      ...req.body, title, type: TASK_TYPES.includes(req.body.type) ? req.body.type : 'other',
      due_date: isDate(req.body.due_date) ? req.body.due_date : null, created_by: req.user.id, source_key: null
    }, { notify: false });
    if (!task) return fail(res, 500, 'Could not create the task');
    res.json({ success: true, message: 'Task created', data: task });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/ops-tasks/:id { status?, assigned_to?, due_date?, resolution_note? }
exports.updateTask = async (req, res) => {
  try {
    const task = await OpsTask.findByPk(req.params.id);
    if (!task) return fail(res, 404, 'Task not found');
    const updates = {};
    if (req.body.status !== undefined) {
      if (!TASK_STATUSES.includes(req.body.status)) return fail(res, 400, `status must be one of: ${TASK_STATUSES.join(', ')}`);
      updates.status = req.body.status;
      if (['done', 'cancelled'].includes(req.body.status)) { updates.resolved_by = req.user.id; updates.resolved_at = new Date(); }
      else { updates.resolved_by = null; updates.resolved_at = null; }
    }
    if (req.body.assigned_to !== undefined) updates.assigned_to = req.body.assigned_to || null;
    if (req.body.due_date !== undefined) updates.due_date = isDate(req.body.due_date) ? req.body.due_date : null;
    if (req.body.resolution_note !== undefined) updates.resolution_note = str(req.body.resolution_note, 4000);
    await task.update(updates);
    res.json({ success: true, message: 'Task updated', data: task });
  } catch (err) { fail(res, 500, err.message); }
};
