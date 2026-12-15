// ─── VISIT REPORT (spec: checklist responses, digital proof of service) ───────
// Builds on the existing field-service MVP (VisitPhoto, PlantHealthReport,
// VisitMaterial, ChecklistTemplate): per-visit checklist responses (with
// version history), the customer/admin-facing full report, completion rules,
// report lock / reopen, customer confirmation, follow-ups, the
// customer-request workflow (with lead/task conversion) and the admin visits
// monitor.
const { Op } = require('sequelize');
const {
  Booking, User, VisitPhoto, PlantHealthReport, VisitMaterial, VisitChecklistResponse,
  CustomerRequest, VisitReport, VisitChecklistVersion, sequelize
} = require('../models');
const Q = require('../services/visitQuality.service');
const { createTask } = require('../services/opsTasks.service');

const pestControl = require('../services/pestControl.service');

const fail = (res, code, message, extra) => res.status(code).json({ success: false, message, ...(extra || {}) });
// done = Yes/Done; no = not done; not_required; recommended (pest control).
const CHECK_STATUSES = ['done', 'not_required', 'no', 'recommended'];
const REQUEST_CATEGORIES = ['flowers', 'pots_planters', 'plant_stands', 'new_plants', 'soil_compost',
  'repotting', 'pest_control', 'garden_lawn_work', 'balcony_terrace_setup', 'other'];
const REQUEST_STATUSES = ['requested', 'acknowledged', 'quoted', 'approved', 'completed', 'rejected'];
const RATING_TAGS = ['quality', 'punctuality', 'behaviour', 'cleanliness', 'work_not_completed', 'other'];
const STAFF = ['admin', 'supervisor', 'business'];
const str = (v, max) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

const field = () => require('./field.controller');

// Travel KM for a visit (en_route → arrival only; in-service movement excluded).
async function travelKm(bookingId) {
  const booking = await Booking.findByPk(bookingId);
  if (!booking) return null;
  const { report } = await Q.computeAndStore(booking);
  return report.travel_km != null ? Number(report.travel_km) : null;
}
exports.travelKm = travelKm;

// Spec §15 status workflow, derived. Staff also see needs_review.
function reportStatus(booking, report, hasChecklist, staff) {
  switch (booking.status) {
    case 'cancelled': return 'cancelled';
    case 'failed': return 'failed';
    case 'pending': return 'scheduled';
    case 'assigned': return 'gardener_assigned';
    case 'en_route': return 'gardener_en_route';
    case 'arrived': return 'gardener_arrived';
    case 'in_progress': return hasChecklist ? 'checklist_in_progress' : 'visit_started';
    case 'completed':
      if (staff && report?.needs_review) return 'needs_review';
      if (report?.follow_up_required) return 'follow_up_required';
      if (report?.customer_viewed_at) return 'customer_viewed';
      return 'completed';
    default: return booking.status;
  }
}
exports.reportStatus = reportStatus;

// Summary block of the VisitReport row for API output.
function summaryOf(report, staff) {
  if (!report) return null;
  const r = report.toJSON ? report.toJSON() : report;
  const out = {
    plant_health_category: r.plant_health_category || null,
    plant_health_label: r.plant_health_category ? Q.PLANT_HEALTH_LABELS[r.plant_health_category] : null,
    plant_health_note: r.plant_health_note || null,
    follow_up_required: !!r.follow_up_required,
    follow_up_reason: r.follow_up_reason || null,
    follow_up_date: r.follow_up_date || null,
    customer_viewed_at: r.customer_viewed_at || null,
    customer_confirmation: r.customer_confirmation || null,
    customer_confirmation_note: r.customer_confirmation_note || null,
    customer_confirmed_at: r.customer_confirmed_at || null
  };
  if (staff) {
    Object.assign(out, {
      gardener_notes_draft: r.gardener_notes || null,
      needs_review: !!r.needs_review, review_reasons: r.review_reasons || [],
      reviewed_by: r.reviewed_by || null, reviewed_at: r.reviewed_at || null, review_note: r.review_note || null,
      flags: r.flags || [], gps_status: r.gps_status || null, gps_events: r.gps_events || [],
      start_latitude: r.start_latitude, start_longitude: r.start_longitude,
      start_accuracy_m: r.start_accuracy_m, end_accuracy_m: r.end_accuracy_m,
      service_km: r.service_km != null ? Number(r.service_km) : null,
      reopened_at: r.reopened_at || null, relocked_at: r.relocked_at || null
    });
  }
  return out;
}

// The complete visit report (spec §18). Shared by gardener, customer and admin
// endpoints — the caller has already checked access. viewer: customer |
// gardener | staff (staff see hidden photos, GPS flags and review state).
async function buildFullReport(bookingId, { viewer = 'staff' } = {}) {
  const booking = await Booking.findByPk(bookingId, {
    include: [
      { model: User, as: 'customer', attributes: ['id', 'name'] },
      { model: User, as: 'gardener', attributes: ['id', 'name', 'profile_image'] }
    ]
  });
  if (!booking) return null;
  const staff = viewer === 'staff';
  const photoWhere = { booking_id: bookingId, ...(staff ? {} : { hidden: false }) };
  const [photos, health, materials, checklist, requests] = await Promise.all([
    VisitPhoto.findAll({ where: photoWhere, order: [['created_at', 'ASC']] }),
    PlantHealthReport.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'DESC']] }),
    VisitMaterial.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] }),
    VisitChecklistResponse.findOne({ where: { booking_id: bookingId } }),
    CustomerRequest.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] })
  ]);
  let report = await VisitReport.findOne({ where: { booking_id: bookingId } });
  if (!(booking.status === 'completed' && report?.computed_at)) {
    report = (await Q.computeAndStore(booking)).report;
  }
  const duration = Q.durationMinutes(booking);
  const gNotes = parseGardenerNotes(booking.gardener_notes);
  const notesText = gNotes.notes || report?.gardener_notes || null;
  const treatments = materials.filter(m => ['compost', 'vermicompost', 'manure', 'fertilizer', 'pest_control'].includes(m.material_type));
  return {
    gardener_note_text: notesText,
    completed_tasks: gNotes.tasks,
    booking: {
      id: booking.id, booking_number: booking.booking_number, status: booking.status,
      scheduled_date: booking.scheduled_date, scheduled_time: booking.scheduled_time,
      service_address: booking.service_address, plant_count: booking.plant_count,
      started_at: booking.started_at, completed_at: booking.completed_at,
      customer: booking.customer, gardener: booking.gardener,
      gardener_notes: booking.gardener_notes, customer_notes: booking.customer_notes,
      gardener_note_text: notesText, completed_tasks: gNotes.tasks,
      rating: booking.rating, review: booking.review, rating_tags: booking.rating_tags
    },
    report_status: reportStatus(booking, report, !!checklist, staff),
    locked: Q.isLocked(booking, report),
    duration_minutes: duration,
    travel_km: report?.travel_km != null ? Number(report.travel_km) : null,
    overall_plant_health: report?.plant_health_category || null,
    summary: summaryOf(report, staff),
    checklist: checklist || null,
    plant_health: health,
    materials,
    treatments,
    photos: {
      before: photos.filter(p => p.type === 'before'),
      after: photos.filter(p => p.type === 'after'),
      other: photos.filter(p => !['before', 'after'].includes(p.type))
    },
    customer_requests: requests,
    next_action: checklist ? { note: checklist.next_action, date: checklist.next_action_date } : null,
    // Ruling D4: inspection every visit, treatment only when paid for.
    pest_control: pestControl.reportSection(await pestControl.pestContext(booking), checklist, health)
  };
}
exports.buildFullReport = buildFullReport;

// Completion stores gardener_notes as JSON {tasks, notes}; failed visits and
// older rows hold plain text. Returns { notes: string|null, tasks: string[] }.
function parseGardenerNotes(raw) {
  if (raw == null || raw === '') return { notes: null, tasks: [] };
  const s = String(raw).trim();
  if (s.startsWith('{')) {
    try {
      const o = JSON.parse(s);
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        const tasks = Array.isArray(o.tasks) ? o.tasks.map((t) => (typeof t === 'string' ? t : (t && (t.title || t.name || t.label)) || '')).filter(Boolean) : [];
        const notes = typeof o.notes === 'string' && o.notes.trim() ? o.notes.trim() : null;
        return { notes, tasks };
      }
    } catch (_) { /* plain text that starts with '{' */ }
  }
  return { notes: s, tasks: [] };
}
exports.parseGardenerNotes = parseGardenerNotes;

// ── Checklist write (gardener or admin) ───────────────────────────────────────
// Validates items, links "if Done" details to a VisitMaterial history record,
// upserts the response and appends a version. Returns { row } or { error }.
async function writeChecklist(booking, body, actor, reason) {
  const { items, next_action, next_action_date } = body || {};
  if (!Array.isArray(items) || !items.length) return { error: 'items must be a non-empty array' };
  const { items: templateItems } = await field().getTemplate(booking.booking_type === 'subscription' ? 'subscription' : 'ondemand');
  const tpl = Object.fromEntries((templateItems || []).map(t => [t.key, t]));
  const clean = [];
  for (const it of items) {
    if (!it || typeof it.key !== 'string' || !it.key.trim()) return { error: 'Every item needs a key' };
    if (!CHECK_STATUSES.includes(it.status)) return { error: `item status must be one of: ${CHECK_STATUSES.join(', ')}` };
    const out = {
      key: it.key.trim().slice(0, 60),
      label: typeof it.label === 'string' ? it.label.slice(0, 120) : (tpl[it.key.trim()]?.label || undefined),
      status: it.status,
      note: typeof it.note === 'string' && it.note.trim() ? it.note.trim().slice(0, 500) : undefined
    };
    const d = it.details && typeof it.details === 'object' ? it.details : null;
    if (d) {
      out.details = {
        material: str(d.material ?? d.item ?? d.treatment, 100),
        quantity: str(d.quantity, 50), unit: str(d.unit, 20),
        material_type: field().MATERIAL_TYPES.includes(d.material_type) ? d.material_type : (tpl[out.key]?.material_type || null),
        area_treated: str(d.area_treated ?? d.plants_treated, 255),
        next_due_date: isDate(d.next_due_date) ? d.next_due_date : null,
        note: str(d.note, 500)
      };
    }
    clean.push(out);
  }

  const t = await sequelize.transaction();
  try {
    // "If Done" details → one linked material history row per checklist key.
    const now = new Date();
    for (const it of clean) {
      const existingMat = await VisitMaterial.findOne({ where: { booking_id: booking.id, checklist_key: it.key }, transaction: t });
      if (it.status === 'done' && it.details?.material) {
        const vals = {
          ...field().materialValues({ item: it.details.material, ...it.details }),
          checklist_key: it.key
        };
        const mat = existingMat
          ? await existingMat.update(vals, { transaction: t })
          : await VisitMaterial.create({ booking_id: booking.id, gardener_id: booking.gardener_id || actor.id, applied_at: now, ...vals }, { transaction: t });
        it.material_id = mat.id;
        it.details.applied_at = (mat.applied_at || now);
      } else if (existingMat) {
        await existingMat.destroy({ transaction: t });
      }
    }
    const existing = await VisitChecklistResponse.findOne({ where: { booking_id: booking.id }, transaction: t });
    // An omitted next_action / next_action_date keeps the saved value.
    const values = {
      items: clean,
      next_action: next_action === undefined ? (existing?.next_action ?? null) : (next_action ? String(next_action).slice(0, 255) : null),
      next_action_date: next_action_date === undefined ? (existing?.next_action_date ?? null) : (isDate(next_action_date) ? next_action_date : null),
      submitted_at: new Date(),
      gardener_id: booking.gardener_id || actor.id
    };
    if (existing && String(existing.next_action_date || '') !== String(values.next_action_date || '')) values.reminder_sent_at = null;
    const before = existing ? existing.toJSON() : null;
    const row = existing ? await existing.update(values, { transaction: t })
      : await VisitChecklistResponse.create({ booking_id: booking.id, ...values }, { transaction: t });
    const version = (await VisitChecklistVersion.count({ where: { booking_id: booking.id }, transaction: t })) + 1;
    await VisitChecklistVersion.create({
      booking_id: booking.id, version, items: clean, next_action: values.next_action,
      next_action_date: values.next_action_date, saved_by: actor.id, saved_role: actor.role, reason: reason || null
    }, { transaction: t });
    await t.commit();
    return { row, before, version };
  } catch (e) {
    await t.rollback();
    throw e;
  }
}
exports.writeChecklist = writeChecklist;

// ── GARDENER: submit/update the visit checklist ───────────────────────────────
// PUT /gardener/visits/:bookingId/checklist { items, next_action?, next_action_date? }
//   item: { key, label?, status: done|no|not_required|recommended, note?,
//           details?: { material, quantity?, unit?, material_type?, area_treated?, next_due_date?, note? } }
exports.saveChecklist = async (req, res) => {
  try {
    const booking = await Booking.findOne({ where: { id: req.params.bookingId, gardener_id: req.user.id } });
    if (!booking) return fail(res, 404, 'Booking not found');
    if (['cancelled', 'failed'].includes(booking.status)) return fail(res, 400, 'This visit is closed');

    const existing = await VisitChecklistResponse.findOne({ where: { booking_id: booking.id } });
    const report = await VisitReport.findOne({ where: { booking_id: booking.id } });
    if (existing?.locked || Q.isLocked(booking, report)) return fail(res, 403, 'This report is locked. Ask your supervisor to reopen it.');

    const r = await writeChecklist(booking, req.body, req.user);
    if (r.error) return fail(res, 400, r.error);
    res.json({ success: true, message: 'Checklist saved', data: r.row, version: r.version });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Completion rules (spec §3/§7/§14) ─────────────────────────────────────────
// Called by PUT /bookings/status before a visit is completed. Every rule has an
// admin exception switch (see visitQuality.service SETTING_DEFAULTS).
// Returns { error } or { notes, report }.
async function checkCompletion(booking, body = {}, files = null) {
  const settings = await Q.getSettings();
  const photoCount = async (type) => VisitPhoto.count({ where: { booking_id: booking.id, type, hidden: false } });
  if (Q.isOn(settings, 'visit_photos_required')) {
    const hasAfter = (await photoCount('after')) > 0 || !!booking.after_image || !!(files && files.after_image);
    if (!hasAfter) return { error: 'After photo is required to complete the visit' };
    if (Q.isOn(settings, 'visit_before_photo_required')) {
      const hasBefore = (await photoCount('before')) > 0 || !!booking.before_image || !!(files && files.before_image);
      if (!hasBefore) return { error: 'Before photo is required to complete the visit' };
    }
  }

  // Overall plant health may arrive with the completion request itself.
  const cat = body.plant_health_category ?? body.overall_category;
  if (cat) {
    if (!Q.PLANT_HEALTH_CATEGORIES.includes(cat)) {
      return { error: `plant_health_category must be one of: ${Q.PLANT_HEALTH_CATEGORIES.join(', ')}` };
    }
    await field().setOverallHealth(booking.id, booking.gardener_id, cat, body.plant_health_note);
  }
  const report = await Q.ensureReport(booking.id);

  const notes = str(body.gardener_notes, 5000) || report.gardener_notes || parseGardenerNotes(booking.gardener_notes).notes;
  if (Q.isOn(settings, 'visit_notes_required') && !notes) {
    return { error: 'Visit notes are required — add a short note about the visit before completing it' };
  }
  if (Q.isOn(settings, 'visit_plant_health_required') && !report.plant_health_category) {
    return { error: 'Select the overall plant health (Excellent / Good / Needs Attention / Pest-Disease Suspected / Critical / Not Assessable) before completing the visit' };
  }
  if (Q.isOn(settings, 'visit_checklist_required')) {
    const cl = await VisitChecklistResponse.findOne({ where: { booking_id: booking.id } });
    if (!cl) return { error: 'Complete the visit checklist before finishing the visit' };
    const { items: tpl } = await field().getTemplate(booking.booking_type === 'subscription' ? 'subscription' : 'ondemand');
    const answered = new Set((cl.items || []).filter(i => CHECK_STATUSES.includes(i.status)).map(i => i.key));
    const missing = (tpl || []).filter(t => t.required && !answered.has(t.key));
    if (missing.length) {
      return { error: `Complete the visit checklist — answer: ${missing.map(m => m.label || m.key).join(', ')}`, missing: missing.map(m => m.key) };
    }
  }
  return { notes, report };
}
exports.checkCompletion = checkCompletion;

// After a visit is completed: lock the report, store end-GPS accuracy, compute
// KM + quality flags, notify the customer that the report is ready, alert ops
// about review flags and raise any follow-up. Best-effort, never throws.
async function afterCompletion(booking, body = {}) {
  try {
    await VisitChecklistResponse.update({ locked: true }, { where: { booking_id: booking.id } });
    const report = await Q.ensureReport(booking.id);
    const acc = parseFloat(body.accuracy_m ?? body.accuracy);
    const upd = { relocked_at: report.reopened_at ? new Date() : report.relocked_at };
    if (Number.isFinite(acc)) upd.end_accuracy_m = acc;
    await report.update(upd);
    const fresh = await Booking.findByPk(booking.id);
    const { report: r } = await Q.computeAndStore(fresh);

    const notify = require('../services/notification.service');
    await notify.notifyUserEverywhere(booking.customer_id, {
      title: '📋 Visit Report Ready',
      body: `Your visit report for ${booking.booking_number} is ready — photos, work done and plant health inside.`,
      type: 'info',
      data: { type: 'visit_report', screen: 'visit_report', booking_id: String(booking.id), report: 'true' }
    }).catch(() => {});
    if (r.needs_review) {
      await notify.notifyAdmins({
        title: '🔎 Visit Needs Review',
        body: `Booking ${booking.booking_number}: ${(r.review_reasons || []).join(', ')}.`,
        type: 'warning', data: { type: 'visit_review', booking_id: booking.id }
      }).catch(() => {});
    }
    if (r.follow_up_required) await raiseFollowUp(fresh, r, booking.gardener_id);
  } catch (e) { console.error('[visit] after-completion failed:', e.message); }
}
exports.afterCompletion = afterCompletion;

// Follow-up required (spec §13/§15): ops task + customer notification once the
// visit is completed. Idempotent per visit.
async function raiseFollowUp(booking, report, actorId) {
  const task = await createTask({
    type: 'follow_up',
    title: `Follow-up for visit ${booking.booking_number}${report.follow_up_date ? ` by ${report.follow_up_date}` : ''}`,
    description: report.follow_up_reason || null,
    booking_id: booking.id, customer_id: booking.customer_id, gardener_id: booking.gardener_id,
    due_date: report.follow_up_date || null, created_by: actorId || null,
    source_key: `follow_up:${booking.id}`
  });
  if (booking.status === 'completed' && task && !(task.description || '').includes('[customer notified]')) {
    await require('../services/notification.service').notifyUserEverywhere(booking.customer_id, {
      title: '🌱 Follow-up Needed',
      body: `Your gardener flagged a follow-up after visit ${booking.booking_number}${report.follow_up_reason ? `: ${report.follow_up_reason}` : ''}. Our team will contact you.`,
      type: 'info', data: { type: 'visit_follow_up', screen: 'visit_report', booking_id: String(booking.id) }
    }).catch(() => {});
    await task.update({ description: `${task.description || ''} [customer notified]`.trim() }).catch(() => {});
  }
  return task;
}
exports.raiseFollowUp = raiseFollowUp;

// ── Full report, access-checked per role ──────────────────────────────────────
// GET /visits/:bookingId/report (customer owns it, gardener assigned, or staff)
exports.getReport = async (req, res) => {
  try {
    const booking = await Booking.findByPk(req.params.bookingId);
    if (!booking) return fail(res, 404, 'Booking not found');
    const u = req.user;
    const staff = STAFF.includes(u.role);
    const isCustomer = booking.customer_id === u.id;
    const allowed = staff || isCustomer || booking.gardener_id === u.id;
    if (!allowed) return fail(res, 403, 'Not your booking');
    // Spec §15 "Customer Viewed": first open of a completed report by the customer.
    if (isCustomer && booking.status === 'completed') {
      const report = await Q.ensureReport(booking.id);
      if (!report.customer_viewed_at) await report.update({ customer_viewed_at: new Date() });
    }
    const viewer = staff ? 'staff' : isCustomer ? 'customer' : 'gardener';
    res.json({ success: true, data: await buildFullReport(booking.id, { viewer }) });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /visits/:bookingId/confirmation { action: 'confirm' | 'dispute', note? }
// Customer acknowledges the visit happened as reported, or disputes it
// (spec §9 customer_confirmation, §12 "work not done as expected").
exports.customerConfirmation = async (req, res) => {
  try {
    const booking = await Booking.findOne({ where: { id: req.params.bookingId, customer_id: req.user.id } });
    if (!booking) return fail(res, 404, 'Booking not found');
    if (booking.status !== 'completed') return fail(res, 400, 'You can confirm a visit only after it is completed');
    const action = req.body?.action;
    if (!['confirm', 'dispute'].includes(action)) return fail(res, 400, "action must be 'confirm' or 'dispute'");
    const note = str(req.body?.note, 2000);
    if (action === 'dispute' && !note) return fail(res, 400, 'Tell us what went wrong');
    const report = await Q.ensureReport(booking.id);
    await report.update({
      customer_confirmation: action === 'confirm' ? 'confirmed' : 'disputed',
      customer_confirmation_note: note, customer_confirmed_at: new Date(),
      customer_viewed_at: report.customer_viewed_at || new Date()
    });
    if (action === 'dispute') {
      await Q.computeAndStore(booking);
      await createTask({
        type: 'visit_dispute',
        title: `Customer disputed visit ${booking.booking_number}`,
        description: note, booking_id: booking.id, customer_id: booking.customer_id,
        gardener_id: booking.gardener_id, created_by: req.user.id, source_key: `dispute:${booking.id}`
      });
    }
    res.json({
      success: true,
      message: action === 'confirm' ? 'Thanks for confirming your visit' : 'Sorry about that — our team will contact you shortly',
      data: summaryOf(await VisitReport.findOne({ where: { booking_id: booking.id } }), false)
    });
  } catch (err) { fail(res, 500, err.message); }
};

// ── ADMIN: visits monitor ─────────────────────────────────────────────────────
// GET /admin/visits?date_from&date_to&gardener_id&customer_id&q&locality&status
//   &missing=photos|checklist&abnormal=duration|km|gps|any&needs_review=1&follow_up=1
async function listVisits(query, { limit = 500 } = {}) {
  const where = {};
  const { date_from, date_to, gardener_id, customer_id, status, locality } = query;
  if (date_from || date_to) {
    where.scheduled_date = {
      ...(date_from ? { [Op.gte]: date_from } : {}), ...(date_to ? { [Op.lte]: date_to } : {})
    };
  }
  if (gardener_id) where.gardener_id = gardener_id;
  if (customer_id) where.customer_id = customer_id;
  if (status) where.status = status;
  if (locality) where.service_address = { [Op.like]: `%${String(locality).slice(0, 100)}%` };
  const customerWhere = query.q
    ? { [Op.or]: [{ name: { [Op.like]: `%${String(query.q).slice(0, 60)}%` } }, { phone: { [Op.like]: `%${String(query.q).slice(0, 15)}%` } }] }
    : undefined;

  const bookings = await Booking.findAll({
    where,
    attributes: ['id', 'booking_number', 'status', 'booking_type', 'scheduled_date', 'scheduled_time', 'service_address',
      'plant_count', 'started_at', 'completed_at', 'en_route_at', 'gardener_arrived_at', 'rating', 'rating_tags',
      'gardener_id', 'customer_id', 'before_image', 'after_image',
      'checkin_latitude', 'checkin_longitude', 'checkout_latitude', 'checkout_longitude'],
    include: [
      { model: User, as: 'customer', attributes: ['id', 'name', 'phone'], ...(customerWhere ? { where: customerWhere, required: true } : {}) },
      { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
      { model: VisitChecklistResponse, as: 'checklistResponse', attributes: ['id', 'submitted_at', 'locked', 'items'] },
      { model: VisitReport, as: 'visitReport', required: false }
    ],
    order: [['scheduled_date', 'DESC'], ['id', 'DESC']],
    limit
  });

  const ids = bookings.map(b => b.id);
  const photoCounts = ids.length ? await VisitPhoto.findAll({
    where: { booking_id: { [Op.in]: ids }, hidden: false },
    attributes: ['booking_id', 'type', [sequelize.fn('COUNT', sequelize.col('id')), 'n']],
    group: ['booking_id', 'type'], raw: true
  }) : [];
  const photosBy = {};
  for (const r of photoCounts) {
    photosBy[r.booking_id] = photosBy[r.booking_id] || {};
    photosBy[r.booking_id][r.type] = Number(r.n);
  }

  const settings = await Q.getSettings();
  const kmLimit = Q.num(settings, 'visit_km_abnormal_threshold');
  const durMin = Q.num(settings, 'visit_duration_min_minutes'), durMax = Q.num(settings, 'visit_duration_max_minutes');
  const tplCache = {};
  const templateFor = async (type) => {
    const k = type === 'subscription' ? 'subscription' : 'ondemand';
    if (!tplCache[k]) tplCache[k] = (await field().getTemplate(k)).items || [];
    return tplCache[k];
  };

  // Completed visits never analysed (older rows): compute and persist, bounded per call.
  let healed = 0;
  const rows = [];
  for (const b of bookings) {
    let vr = b.visitReport;
    if (b.status === 'completed' && !vr?.computed_at && healed < 100) {
      healed++;
      vr = (await Q.computeAndStore(b, { settings })).report;
    }
    const p = photosBy[b.id] || {};
    const duration = Q.durationMinutes(b);
    const tpl = await templateFor(b.booking_type);
    const answered = new Set(((b.checklistResponse?.items) || []).filter(i => CHECK_STATUSES.includes(i.status)).map(i => i.key));
    const required = tpl.filter(t => t.required);
    const km = vr?.travel_km != null ? Number(vr.travel_km) : null;
    const vflags = vr?.flags || [];
    const json = b.toJSON();
    delete json.visitReport;
    if (json.checklistResponse) delete json.checklistResponse.items;
    rows.push({
      ...json,
      duration_minutes: duration,
      travel_km: km,
      photos: { before: p.before || 0, after: p.after || 0, other: (p.problem || 0) + (p.health || 0) },
      has_checklist: !!b.checklistResponse,
      checklist: {
        answered: answered.size,
        required: required.length,
        required_missing: required.filter(t => !answered.has(t.key)).map(t => t.key)
      },
      plant_health_category: vr?.plant_health_category || null,
      needs_review: !!vr?.needs_review,
      review_reasons: vr?.review_reasons || [],
      follow_up_required: !!vr?.follow_up_required,
      customer_viewed_at: vr?.customer_viewed_at || null,
      customer_confirmation: vr?.customer_confirmation || null,
      gps_status: vr?.gps_status || null,
      report_status: reportStatus(b, vr, !!b.checklistResponse, true),
      flags: {
        missing_photos: b.status === 'completed' && (!(p.before || b.before_image) || !(p.after || b.after_image)),
        missing_checklist: b.status === 'completed' && !b.checklistResponse,
        missing_required_items: b.status === 'completed' && !!b.checklistResponse && required.some(t => !answered.has(t.key)),
        abnormal_duration: duration != null && (duration < durMin || duration > durMax),
        abnormal_km: km != null && km > kmLimit,
        gps_unavailable: vflags.includes('gps_unavailable'),
        gps_issue: vflags.some(f => ['high_speed', 'gps_stale', 'long_idle', 'mock_location', 'gps_off'].includes(f)),
        gps: vflags
      }
    });
  }
  let out = rows;
  const { missing, abnormal } = query;
  if (missing === 'photos') out = out.filter(r => r.flags.missing_photos);
  if (missing === 'checklist') out = out.filter(r => r.flags.missing_checklist || r.flags.missing_required_items);
  if (abnormal === 'duration') out = out.filter(r => r.flags.abnormal_duration);
  if (abnormal === 'km') out = out.filter(r => r.flags.abnormal_km);
  if (abnormal === 'gps') out = out.filter(r => r.flags.gps_unavailable || r.flags.gps_issue);
  if (abnormal === 'any') out = out.filter(r => r.flags.abnormal_duration || r.flags.abnormal_km || r.flags.gps_unavailable || r.flags.gps_issue);
  if (query.needs_review === '1') out = out.filter(r => r.needs_review);
  if (query.follow_up === '1') out = out.filter(r => r.follow_up_required);
  return { rows: out, km_threshold: kmLimit, duration_limits: { min: durMin, max: durMax } };
}
exports.listVisits = listVisits;

exports.adminVisits = async (req, res) => {
  try {
    const { rows, km_threshold, duration_limits } = await listVisits(req.query);
    res.json({ success: true, data: rows, meta: { km_threshold, duration_limits } });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/visits/:bookingId/reopen-checklist { reason? } — unlock the report
// (checklist, photos, plant health, materials) for gardener edits.
exports.reopenChecklist = async (req, res) => {
  try {
    const booking = await Booking.findByPk(req.params.bookingId);
    if (!booking) return fail(res, 404, 'Booking not found');
    const row = await VisitChecklistResponse.findOne({ where: { booking_id: booking.id } });
    if (row) await row.update({ locked: false });
    const report = await Q.ensureReport(booking.id);
    await report.update({ reopened_at: new Date(), reopened_by: req.user.id });
    const { BookingLog } = require('../models');
    await BookingLog.create({
      booking_id: booking.id, event_type: 'dispatched', actor_id: req.user.id, actor_role: req.user.role,
      meta: { action: 'checklist_reopened' }, description: 'Admin reopened the visit report for edits'
    }).catch(() => {});
    await Q.audit(req, booking.id, 'report', report.id, 'reopen', null, { reopened_at: report.reopened_at }, req.body?.reason);
    res.json({ success: true, message: 'Visit report reopened for gardener edits' });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/visits/:bookingId/lock { reason? } — lock a reopened report again.
exports.relockReport = async (req, res) => {
  try {
    const booking = await Booking.findByPk(req.params.bookingId);
    if (!booking) return fail(res, 404, 'Booking not found');
    if (booking.status !== 'completed') return fail(res, 400, 'Only completed visits are locked');
    await VisitChecklistResponse.update({ locked: true }, { where: { booking_id: booking.id } });
    const report = await Q.ensureReport(booking.id);
    await report.update({ relocked_at: new Date() });
    await Q.audit(req, booking.id, 'report', report.id, 'lock', null, { relocked_at: report.relocked_at }, req.body?.reason);
    res.json({ success: true, message: 'Visit report locked' });
  } catch (err) { fail(res, 500, err.message); }
};

// ── CUSTOMER REQUESTS (spec §6 workflow) ──────────────────────────────────────
const pushHistory = (row, status, by) =>
  [...(row?.status_history || []), { status, at: new Date().toISOString(), by }];

// POST /customer-requests { category, details, booking_id? }  (customer)
// POST /gardener/visits/:bookingId/requests { category, details }  (gardener, on the customer's behalf)
exports.createRequest = async (req, res) => {
  try {
    const isGardener = req.user.role === 'gardener';
    let customerId = req.user.id, bookingId = req.body?.booking_id || null;
    if (isGardener) {
      const booking = await Booking.findOne({ where: { id: req.params.bookingId, gardener_id: req.user.id } });
      if (!booking) return fail(res, 404, 'Booking not found');
      customerId = booking.customer_id;
      bookingId = booking.id;
    } else if (bookingId) {
      const booking = await Booking.findOne({ where: { id: bookingId, customer_id: req.user.id } });
      if (!booking) return fail(res, 404, 'Booking not found');
    }
    const { category, details } = req.body || {};
    if (!REQUEST_CATEGORIES.includes(category)) {
      return fail(res, 400, `category must be one of: ${REQUEST_CATEGORIES.join(', ')}`);
    }
    const row = await CustomerRequest.create({
      customer_id: customerId, booking_id: bookingId, category,
      details: details ? String(details).slice(0, 2000) : null,
      created_role: isGardener ? 'gardener' : 'customer', created_by: req.user.id,
      status_history: [{ status: 'requested', at: new Date().toISOString(), by: req.user.id }]
    });
    require('../services/notification.service').notifyAdmins({
      title: '🛒 New Customer Request',
      body: `${category.replace(/_/g, ' ')} request${bookingId ? ` on booking #${bookingId}` : ''} — review and respond.`,
      type: 'info', data: { customer_request_id: row.id }
    }).catch(() => {});
    res.json({ success: true, message: 'Request recorded. Our team will get back to you.', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /customer-requests — the customer's own requests.
exports.myRequests = async (req, res) => {
  try {
    const rows = await CustomerRequest.findAll({
      where: { customer_id: req.user.id }, order: [['created_at', 'DESC']], limit: 100
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /customer-requests/:id/respond { action: 'approve' | 'reject' } — a
// quoted request needs the customer's go-ahead before work becomes billable.
exports.respondToQuote = async (req, res) => {
  try {
    const row = await CustomerRequest.findOne({ where: { id: req.params.id, customer_id: req.user.id } });
    if (!row) return fail(res, 404, 'Request not found');
    if (row.status !== 'quoted') return fail(res, 400, 'Only quoted requests can be approved or rejected');
    const action = req.body?.action;
    if (!['approve', 'reject'].includes(action)) return fail(res, 400, "action must be 'approve' or 'reject'");
    const status = action === 'approve' ? 'approved' : 'rejected';
    await row.update({ status, status_history: pushHistory(row, status, req.user.id) });
    require('../services/notification.service').notifyAdmins({
      title: action === 'approve' ? '✅ Request Quote Approved' : '❌ Request Quote Rejected',
      body: `Customer ${status} the ₹${((row.quote_amount_paise || 0) / 100).toFixed(0)} quote on request #${row.id} (${row.category}).`,
      type: 'info', data: { customer_request_id: row.id }
    }).catch(() => {});
    res.json({ success: true, message: `Quote ${status}`, data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/customer-requests?status=&category=
exports.adminListRequests = async (req, res) => {
  try {
    const where = {};
    if (REQUEST_STATUSES.includes(req.query.status)) where.status = req.query.status;
    if (REQUEST_CATEGORIES.includes(req.query.category)) where.category = req.query.category;
    const rows = await CustomerRequest.findAll({
      where,
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date'] }
      ],
      order: [['created_at', 'DESC']], limit: 500
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/customer-requests/:id { status, quote_amount_paise?, admin_notes? }
exports.adminUpdateRequest = async (req, res) => {
  try {
    const row = await CustomerRequest.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Request not found');
    const { status, quote_amount_paise, admin_notes } = req.body || {};
    const updates = {};
    if (status !== undefined) {
      if (!REQUEST_STATUSES.includes(status)) return fail(res, 400, `status must be one of: ${REQUEST_STATUSES.join(', ')}`);
      if (status === 'quoted' && !(Number(quote_amount_paise) > 0) && !(row.quote_amount_paise > 0)) {
        return fail(res, 400, 'A quote needs quote_amount_paise');
      }
      updates.status = status;
      updates.status_history = pushHistory(row, status, req.user.id);
      updates.handled_by = req.user.id;
    }
    if (quote_amount_paise !== undefined) updates.quote_amount_paise = Math.round(Number(quote_amount_paise)) || null;
    if (admin_notes !== undefined) updates.admin_notes = admin_notes ? String(admin_notes).slice(0, 2000) : null;
    await row.update(updates);

    if (updates.status) {
      const bodyByStatus = {
        acknowledged: 'We received your request and are working on it.',
        quoted: `Quote ready: ₹${((row.quote_amount_paise || 0) / 100).toFixed(0)}. Open the app to approve it.`,
        approved: 'Your request is confirmed. We will schedule the work.',
        completed: 'Your request has been completed. Thank you!',
        rejected: 'Your request could not be taken up. Contact support for details.'
      };
      if (bodyByStatus[updates.status]) {
        require('../services/notification.service').notifyUserEverywhere(row.customer_id, {
          title: '🛒 Request Update',
          body: bodyByStatus[updates.status],
          type: 'info', data: { type: 'customer_request', screen: 'requests', customer_request_id: row.id }
        }).catch(() => {});
      }
    }
    res.json({ success: true, message: 'Request updated', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/customer-requests/:id/convert { to: 'lead' | 'task', note?, due_date?, assigned_to_name? }
// Turns a customer add-on request into a sales lead (Leads module) or an ops
// follow-up task, and links it back on the request (spec §11).
exports.convertRequest = async (req, res) => {
  try {
    const row = await CustomerRequest.findByPk(req.params.id, {
      include: [{ model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'city', 'email'] }]
    });
    if (!row) return fail(res, 404, 'Request not found');
    const to = req.body?.to;
    if (!['lead', 'task'].includes(to)) return fail(res, 400, "to must be 'lead' or 'task'");
    const label = row.category.replace(/_/g, ' ');
    const note = str(req.body?.note, 2000);
    if (to === 'lead') {
      if (row.lead_id) return fail(res, 409, `Already converted to lead #${row.lead_id}`);
      const { Lead } = require('../models');
      const phone = String(row.customer?.phone || '').replace(/\D/g, '').slice(-10) || null;
      const [lead] = await Lead.findOrCreate({
        where: { sheet_key: `cr:${row.id}` },
        defaults: {
          sheet_key: `cr:${row.id}`,
          name: row.customer?.name || null, phone, email: row.customer?.email || null,
          city: row.customer?.city || null,
          service: `Customer request: ${label}`.slice(0, 200),
          source: 'Customer request (app)',
          sheet_date: new Date(),
          raw: JSON.stringify({ customer_request_id: row.id, booking_id: row.booking_id, category: row.category, details: row.details }),
          status: 'new',
          notes: [row.details, note].filter(Boolean).join('\n') || null,
          ...(req.body?.assigned_to_name ? { assigned_to_name: String(req.body.assigned_to_name).slice(0, 100), assigned_at: new Date(), assigned_by_name: req.user.name || null, assigned_via: 'manual' } : {})
        }
      });
      if (!lead.assigned_to_name) require('../services/leads.service').assignUnassigned().catch(() => {});
      await row.update({ lead_id: lead.id, converted_to: row.task_id ? 'lead+task' : 'lead', converted_at: new Date(), converted_by: req.user.id });
      return res.json({ success: true, message: `Converted to lead #${lead.id}`, data: { request: row, lead } });
    }
    if (row.task_id) return fail(res, 409, `Already converted to task #${row.task_id}`);
    const task = await createTask({
      type: 'customer_request',
      title: `Customer request: ${label}${row.customer?.name ? ` — ${row.customer.name}` : ''}`,
      description: [row.details, note].filter(Boolean).join('\n') || null,
      booking_id: row.booking_id, customer_id: row.customer_id, customer_request_id: row.id,
      due_date: isDate(req.body?.due_date) ? req.body.due_date : null,
      created_by: req.user.id, source_key: `customer_request:${row.id}`
    }, { notify: false });
    if (!task) return fail(res, 500, 'Could not create the task');
    await row.update({ task_id: task.id, converted_to: row.lead_id ? 'lead+task' : 'task', converted_at: new Date(), converted_by: req.user.id });
    res.json({ success: true, message: `Converted to task #${task.id}`, data: { request: row, task } });
  } catch (err) { fail(res, 500, err.message); }
};

exports.RATING_TAGS = RATING_TAGS;
exports.CHECK_STATUSES = CHECK_STATUSES;
