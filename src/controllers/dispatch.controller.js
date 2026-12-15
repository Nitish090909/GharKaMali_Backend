// ─── WAVE DISPATCH — HTTP layer ───────────────────────────────────────────────
// Gardener offer feed + accept/decline/cancel, and the ops monitor.
const { Op } = require('sequelize');
const { Booking, DispatchOffer, User } = require('../models');
const dispatchService = require('../services/dispatch.service');
const conduct = require('../services/dispatchConduct.service');

// GET /gardener/offers — open offers for the logged-in gardener.
exports.myOffers = async (req, res) => {
  try {
    const offers = await dispatchService.openOffersFor(req.user.id);
    res.json({ success: true, data: offers });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// POST /gardener/offers/:id/accept — first accept wins.
exports.acceptOffer = async (req, res) => {
  try {
    const r = await dispatchService.accept(req.user.id, req.params.id);
    if (!r.ok) return res.status(r.code || 400).json({ success: false, message: r.message });
    res.json({
      success: true, message: 'Job is yours! Check My Jobs for the full address.',
      data: { booking_id: r.booking.id, booking_number: r.booking.booking_number }
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// POST /gardener/offers/:id/decline
exports.declineOffer = async (req, res) => {
  try {
    const r = await dispatchService.decline(req.user.id, req.params.id, req.body?.reason);
    if (!r.ok) return res.status(r.code || 400).json({ success: false, message: r.message });
    res.json({ success: true, message: 'Offer declined' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// POST /gardener/jobs/:bookingId/cancel { reason } — cancel an accepted job.
// Ruled policy: no fee deducted; job re-dispatched excluding this gardener;
// warnings count monthly, ops review on the 3rd.
exports.cancelJob = async (req, res) => {
  try {
    const emergency = req.body?.emergency === true || req.body?.emergency === 'true' || req.body?.emergency === 1;
    const r = await conduct.cancelAccepted(req.user.id, req.params.bookingId, req.body?.reason, { emergency });
    if (!r.ok) return res.status(r.code || 400).json({ success: false, message: r.message });
    res.json({
      success: true,
      message: !r.counted
        ? 'Job released. The customer changed the time, so this does not count as a cancellation.'
        : r.offers_paused
          ? 'Job cancelled. No fee was deducted. Your job offers are paused until ops completes a review.'
          : 'Job cancelled. No fee was deducted, but repeated cancellations lead to an ops review.',
      data: { cancellations_this_month: r.cancellations_this_month, counted: r.counted, offers_paused: r.offers_paused, emergency_claimed: emergency }
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// GET /admin/dispatch — live ops monitor: every booking currently in (or stuck
// after) dispatch, with its offer trail.
exports.monitor = async (req, res) => {
  try {
    const bookings = await Booking.findAll({
      where: {
        [Op.or]: [
          { dispatch_state: { [Op.in]: ['queued', 'offering', 'unassigned'] }, status: 'pending' },
          // recently resolved ones, for context
          {
            dispatch_state: { [Op.in]: ['assigned', 'manual'] },
            assigned_at: { [Op.gte]: new Date(Date.now() - 24 * 3600 * 1000) }
          }
        ]
      },
      attributes: ['id', 'booking_number', 'scheduled_date', 'scheduled_time', 'status', 'service_address',
        'plant_count', 'total_amount', 'dispatch_state', 'dispatch_started_at', 'dispatch_alerted_at', 'dispatch_alerts', 'gardener_id', 'booking_type'],
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        {
          model: DispatchOffer, as: 'dispatchOffers',
          attributes: ['id', 'gardener_id', 'round', 'wave', 'status', 'offered_at', 'expires_at', 'responded_at', 'distance_km', 'score',
            'push_status', 'push_error', 'fallback_status', 'cancel_reason', 'emergency_status', 'cancel_exempt'],
          include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }]
        }
      ],
      order: [['dispatch_started_at', 'DESC']]
    });
    res.json({ success: true, data: bookings });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// POST /admin/dispatch/:bookingId/restart — ops re-runs dispatch (new round).
exports.restart = async (req, res) => {
  try {
    const booking = await Booking.findByPk(req.params.bookingId);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.status !== 'pending' || booking.gardener_id) {
      return res.status(400).json({ success: false, message: 'Only unassigned pending bookings can be re-dispatched' });
    }
    await dispatchService.revokeOpenOffers(booking.id);
    const round = ((await DispatchOffer.max('round', { where: { booking_id: booking.id } })) || 0) + 1;
    await booking.update({ dispatch_state: null });
    await dispatchService.startDispatch(booking.id, { round, force: true });
    res.json({ success: true, message: `Dispatch restarted (round ${round})` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

const send = (res, r, okMessage) => {
  if (!r.ok) return res.status(r.code || 400).json({ success: false, message: r.message, data: r.data });
  return res.json({ success: true, message: okMessage, data: r.data });
};
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ── Gardener: customer contact attempts + customer no-show (policy 4.4) ──────
// POST /gardener/jobs/:bookingId/contact-attempt { channel, note? }
exports.logContactAttempt = wrap(async (req, res) => {
  send(res, await conduct.logContactAttempt(req.user.id, req.params.bookingId, req.body || {}), 'Contact attempt logged');
});
// GET /gardener/jobs/:bookingId/contact-attempts
exports.contactAttempts = wrap(async (req, res) => {
  const booking = await Booking.findOne({ where: { id: req.params.bookingId, gardener_id: req.user.id } });
  if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
  res.json({ success: true, data: await conduct.contactStatus(booking) });
});
// POST /gardener/jobs/:bookingId/customer-no-show { note? }
exports.customerNoShow = wrap(async (req, res) => {
  send(res, await conduct.markCustomerNoShow(req.user.id, req.params.bookingId, req.body || {}), 'Visit closed as customer not available');
});

// ── Admin: cancellations, emergencies, offer pauses ──────────────────────────
// GET /admin/dispatch/cancellations?month=YYYY-MM
exports.listCancellations = wrap(async (req, res) => {
  res.json({ success: true, data: await conduct.listCancellations({ month: req.query.month }) });
});
// POST /admin/dispatch/cancellations/:offerId/emergency { verified: bool, note? }
exports.reviewEmergency = wrap(async (req, res) => {
  const verified = req.body?.verified === true || req.body?.verified === 'true';
  send(res, await conduct.reviewEmergency(req.params.offerId, { verified, note: req.body?.note, adminId: req.user.id }),
    verified ? 'Emergency verified — this cancellation no longer counts' : 'Emergency rejected — the cancellation counts');
});
// POST /admin/gardeners/:id/offers-pause { reason }
exports.pauseOffers = wrap(async (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ success: false, message: 'A reason is required' });
  const ok = await conduct.pauseOffers(Number(req.params.id), `ops: ${reason}`);
  if (!ok) return res.status(404).json({ success: false, message: 'Gardener profile not found' });
  res.json({ success: true, message: 'Job offers paused' });
});
// POST /admin/gardeners/:id/offers-pause/clear { note? }
exports.clearOffersPause = wrap(async (req, res) => {
  send(res, await conduct.clearPause(Number(req.params.id), { adminId: req.user.id, note: req.body?.note }), 'Offers resumed');
});

// ── Admin: gardener no-shows (decision 7) ────────────────────────────────────
// GET /admin/dispatch/no-shows?gardener_id=&status=counted|excused
exports.listNoShows = wrap(async (req, res) => {
  res.json({ success: true, data: await conduct.listNoShows(req.query) });
});
// POST /admin/bookings/:bookingId/gardener-no-show { note? } — ops marks one.
exports.markGardenerNoShow = wrap(async (req, res) => {
  const booking = await Booking.findByPk(req.params.bookingId);
  if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
  send(res, await conduct.recordGardenerNoShow(booking, { by: 'ops', note: req.body?.note, adminId: req.user.id }), 'No-show recorded; job re-dispatched');
});
// POST /admin/dispatch/no-shows/:id/excuse { note? }
exports.excuseNoShow = wrap(async (req, res) => {
  send(res, await conduct.excuseNoShow(req.params.id, { adminId: req.user.id, note: req.body?.note }), 'No-show excused — it no longer counts');
});
// POST /admin/gardeners/:id/hearing { outcome: 'reinstate'|'terminate', note? }
exports.recordHearing = wrap(async (req, res) => {
  send(res, await conduct.recordHearing(Number(req.params.id), { outcome: req.body?.outcome, note: req.body?.note, adminId: req.user.id }), 'Hearing outcome recorded');
});
