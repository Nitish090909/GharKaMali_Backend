// ─── VISIT REPORT (spec: checklist responses, digital proof of service) ───────
// Builds on the existing field-service MVP (VisitPhoto, PlantHealthReport,
// VisitMaterial, ChecklistTemplate): adds per-visit checklist responses, the
// customer/admin-facing full report, the customer-request workflow and the
// admin visits monitor.
const { Op } = require('sequelize');
const {
  Booking, User, VisitPhoto, PlantHealthReport, VisitMaterial, VisitChecklistResponse,
  CustomerRequest, BookingTracking, ChecklistTemplate, sequelize
} = require('../models');

const pestControl = require('../services/pestControl.service');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const CHECK_STATUSES = ['done', 'not_required', 'no'];
const REQUEST_CATEGORIES = ['flowers', 'pots_planters', 'plant_stands', 'new_plants', 'soil_compost',
  'repotting', 'pest_control', 'garden_lawn_work', 'balcony_terrace_setup', 'other'];
const REQUEST_STATUSES = ['requested', 'acknowledged', 'quoted', 'approved', 'completed', 'rejected'];
const RATING_TAGS = ['quality', 'punctuality', 'behaviour', 'cleanliness', 'work_not_completed', 'other'];

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180, R = 6371;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Travel km from the visit's tracking trail (consecutive points, ignoring
// jitter under 10 m); null when there is no usable trail.
async function travelKm(bookingId) {
  const pts = await BookingTracking.findAll({
    where: { booking_id: bookingId }, order: [['created_at', 'ASC']],
    attributes: ['latitude', 'longitude'], raw: true
  });
  if (pts.length < 2) return null;
  let km = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = haversineKm(+pts[i - 1].latitude, +pts[i - 1].longitude, +pts[i].latitude, +pts[i].longitude);
    if (d > 0.01) km += d;
  }
  return Math.round(km * 100) / 100;
}

// The complete visit report (spec §18). Shared by gardener, customer and admin
// endpoints — the caller has already checked access.
async function buildFullReport(bookingId) {
  const booking = await Booking.findByPk(bookingId, {
    include: [
      { model: User, as: 'customer', attributes: ['id', 'name'] },
      { model: User, as: 'gardener', attributes: ['id', 'name', 'profile_image'] }
    ]
  });
  if (!booking) return null;
  const [photos, health, materials, checklist, requests, km] = await Promise.all([
    VisitPhoto.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] }),
    PlantHealthReport.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'DESC']] }),
    VisitMaterial.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] }),
    VisitChecklistResponse.findOne({ where: { booking_id: bookingId } }),
    CustomerRequest.findAll({ where: { booking_id: bookingId }, order: [['created_at', 'ASC']] }),
    travelKm(bookingId)
  ]);
  const duration = booking.started_at && booking.completed_at
    ? Math.round((new Date(booking.completed_at) - new Date(booking.started_at)) / 60000) : null;
  const gNotes = parseGardenerNotes(booking.gardener_notes);
  return {
    gardener_note_text: gNotes.notes,
    completed_tasks: gNotes.tasks,
    booking: {
      id: booking.id, booking_number: booking.booking_number, status: booking.status,
      scheduled_date: booking.scheduled_date, scheduled_time: booking.scheduled_time,
      service_address: booking.service_address, plant_count: booking.plant_count,
      started_at: booking.started_at, completed_at: booking.completed_at,
      customer: booking.customer, gardener: booking.gardener,
      gardener_notes: booking.gardener_notes, customer_notes: booking.customer_notes,
      gardener_note_text: gNotes.notes, completed_tasks: gNotes.tasks,
      rating: booking.rating, review: booking.review, rating_tags: booking.rating_tags
    },
    duration_minutes: duration,
    travel_km: km,
    checklist: checklist || null,
    plant_health: health,
    materials,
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
  const str = String(raw).trim();
  if (str.startsWith('{')) {
    try {
      const o = JSON.parse(str);
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        const tasks = Array.isArray(o.tasks) ? o.tasks.map((t) => (typeof t === 'string' ? t : (t && (t.title || t.name || t.label)) || '')).filter(Boolean) : [];
        const notes = typeof o.notes === 'string' && o.notes.trim() ? o.notes.trim() : null;
        return { notes, tasks };
      }
    } catch (_) { /* plain text that starts with '{' */ }
  }
  return { notes: str, tasks: [] };
}
exports.parseGardenerNotes = parseGardenerNotes;

// ── GARDENER: submit/update the visit checklist ───────────────────────────────
// PUT /gardener/visits/:bookingId/checklist { items, next_action?, next_action_date? }
exports.saveChecklist = async (req, res) => {
  try {
    const booking = await Booking.findOne({ where: { id: req.params.bookingId, gardener_id: req.user.id } });
    if (!booking) return fail(res, 404, 'Booking not found');
    if (['cancelled', 'failed'].includes(booking.status)) return fail(res, 400, 'This visit is closed');

    const { items, next_action, next_action_date } = req.body || {};
    if (!Array.isArray(items) || !items.length) return fail(res, 400, 'items must be a non-empty array');
    const clean = [];
    for (const it of items) {
      if (!it || typeof it.key !== 'string' || !it.key.trim()) return fail(res, 400, 'Every item needs a key');
      if (!CHECK_STATUSES.includes(it.status)) return fail(res, 400, `item status must be one of: ${CHECK_STATUSES.join(', ')}`);
      clean.push({
        key: it.key.trim().slice(0, 60),
        label: typeof it.label === 'string' ? it.label.slice(0, 120) : undefined,
        status: it.status,
        note: typeof it.note === 'string' && it.note.trim() ? it.note.trim().slice(0, 500) : undefined
      });
    }

    const existing = await VisitChecklistResponse.findOne({ where: { booking_id: booking.id } });
    if (existing?.locked) return fail(res, 403, 'This report is locked. Ask your supervisor to reopen it.');

    const values = {
      items: clean,
      next_action: next_action ? String(next_action).slice(0, 255) : null,
      next_action_date: next_action_date || null,
      submitted_at: new Date(),
      gardener_id: req.user.id
    };
    const row = existing ? await existing.update(values)
      : await VisitChecklistResponse.create({ booking_id: booking.id, ...values });
    res.json({ success: true, message: 'Checklist saved', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Full report, access-checked per role ──────────────────────────────────────
// GET /visits/:bookingId/report (customer owns it, gardener assigned, or admin)
exports.getReport = async (req, res) => {
  try {
    const booking = await Booking.findByPk(req.params.bookingId);
    if (!booking) return fail(res, 404, 'Booking not found');
    const u = req.user;
    const allowed = ['admin', 'supervisor', 'business'].includes(u.role)
      || booking.customer_id === u.id || booking.gardener_id === u.id;
    if (!allowed) return fail(res, 403, 'Not your booking');
    res.json({ success: true, data: await buildFullReport(booking.id) });
  } catch (err) { fail(res, 500, err.message); }
};

// ── ADMIN: visits monitor ─────────────────────────────────────────────────────
// GET /admin/visits?date_from&date_to&gardener_id&status&missing=photos|checklist
exports.adminVisits = async (req, res) => {
  try {
    const where = {};
    const { date_from, date_to, gardener_id, status, missing } = req.query;
    if (date_from || date_to) {
      where.scheduled_date = {
        ...(date_from ? { [Op.gte]: date_from } : {}), ...(date_to ? { [Op.lte]: date_to } : {})
      };
    }
    if (gardener_id) where.gardener_id = gardener_id;
    if (status) where.status = status;

    const bookings = await Booking.findAll({
      where,
      attributes: ['id', 'booking_number', 'status', 'scheduled_date', 'scheduled_time', 'service_address',
        'plant_count', 'started_at', 'completed_at', 'rating', 'rating_tags', 'gardener_id', 'customer_id'],
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        { model: VisitChecklistResponse, as: 'checklistResponse', attributes: ['id', 'submitted_at', 'locked'] }
      ],
      order: [['scheduled_date', 'DESC'], ['id', 'DESC']],
      limit: 500
    });

    // Photo presence in one grouped query.
    const ids = bookings.map(b => b.id);
    const photoCounts = ids.length ? await VisitPhoto.findAll({
      where: { booking_id: { [Op.in]: ids } },
      attributes: ['booking_id', 'type', [sequelize.fn('COUNT', sequelize.col('id')), 'n']],
      group: ['booking_id', 'type'], raw: true
    }) : [];
    const photosBy = {};
    for (const r of photoCounts) {
      photosBy[r.booking_id] = photosBy[r.booking_id] || {};
      photosBy[r.booking_id][r.type] = Number(r.n);
    }

    let rows = bookings.map(b => {
      const p = photosBy[b.id] || {};
      const duration = b.started_at && b.completed_at
        ? Math.round((new Date(b.completed_at) - new Date(b.started_at)) / 60000) : null;
      return {
        ...b.toJSON(),
        duration_minutes: duration,
        photos: { before: p.before || 0, after: p.after || 0 },
        has_checklist: !!b.checklistResponse,
        flags: {
          missing_photos: b.status === 'completed' && (!p.before || !p.after),
          missing_checklist: b.status === 'completed' && !b.checklistResponse,
          abnormal_duration: duration != null && (duration < 10 || duration > 300)
        }
      };
    });
    if (missing === 'photos') rows = rows.filter(r => r.flags.missing_photos);
    if (missing === 'checklist') rows = rows.filter(r => r.flags.missing_checklist);
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/visits/:bookingId/reopen-checklist — unlock for gardener edits.
exports.reopenChecklist = async (req, res) => {
  try {
    const row = await VisitChecklistResponse.findOne({ where: { booking_id: req.params.bookingId } });
    if (!row) return fail(res, 404, 'No checklist submitted for this visit');
    await row.update({ locked: false });
    const { BookingLog } = require('../models');
    await BookingLog.create({
      booking_id: row.booking_id, event_type: 'dispatched', actor_id: req.user.id, actor_role: req.user.role,
      meta: { action: 'checklist_reopened' }, description: 'Admin reopened the visit checklist for edits'
    }).catch(() => {});
    res.json({ success: true, message: 'Checklist reopened for gardener edits' });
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

exports.RATING_TAGS = RATING_TAGS;
