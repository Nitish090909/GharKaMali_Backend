// ─── WAVE DISPATCH — HTTP layer ───────────────────────────────────────────────
// Gardener offer feed + accept/decline/cancel, and the ops monitor.
const { Op } = require('sequelize');
const { Booking, DispatchOffer, User } = require('../models');
const dispatchService = require('../services/dispatch.service');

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
    const r = await dispatchService.cancelAccepted(req.user.id, req.params.bookingId, req.body?.reason);
    if (!r.ok) return res.status(r.code || 400).json({ success: false, message: r.message });
    res.json({
      success: true,
      message: 'Job cancelled. No fee was deducted, but repeated cancellations lead to an ops review.',
      data: { cancellations_this_month: r.cancellations_this_month }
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
        'plant_count', 'total_amount', 'dispatch_state', 'dispatch_started_at', 'gardener_id'],
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
        {
          model: DispatchOffer, as: 'dispatchOffers',
          attributes: ['id', 'gardener_id', 'round', 'wave', 'status', 'offered_at', 'expires_at', 'responded_at', 'distance_km', 'score'],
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
    await dispatchService.startDispatch(booking.id, { round });
    res.json({ success: true, message: `Dispatch restarted (round ${round})` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
