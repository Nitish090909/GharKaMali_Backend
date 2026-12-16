// ─── VISIT EXTRAS endpoints (contract: visit-extras, 16 Dec 2026) ────────────
// Customer:  GET  /bookings/:id/extras/options
//            POST /bookings/:id/extras/quote        {extra_plants, time_blocks}
//            POST /bookings/:id/extras              {extra_plants, time_blocks, use_wallet?}
//            POST /bookings/:id/extras/:extraId/pay {use_wallet?}
//            POST /bookings/:id/extras/:extraId/decline
//            POST /bookings/:id/extras/:extraId/cancel
//            GET  /bookings/:id/extras              (customer, gardener or staff)
// Gardener:  POST /gardener/jobs/:bookingId/extras/request {extra_plants?, time_blocks?, note?}
//            GET  /gardener/jobs/:bookingId/extras
// Razorpay:  POST /payments/razorpay/order {type:'booking_extra', booking_extra_id, use_wallet?}
const { Booking, BookingExtra } = require('../models');
const svc = require('../services/visitExtras.service');
const { bookingAccess } = require('./booking.controller');

const isTrue = (v) => v === true || v === 'true' || v === 1 || v === '1';

function fail(res, err) {
  if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, message: err.message, ...(err.body || {}) });
  console.error('[extras]', err);
  return res.status(500).json({ success: false, message: err.message });
}

// The booking, if the caller may read it (404 otherwise, so ids can't be probed).
async function loadBooking(req, idParam = 'id') {
  const id = parseInt(req.params[idParam], 10);
  const booking = Number.isInteger(id) ? await Booking.findByPk(id) : null;
  const access = booking ? await bookingAccess(req.user, booking) : null;
  if (!booking || !access) throw svc.httpError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
  return { booking, access };
}
async function customerBooking(req) {
  const r = await loadBooking(req);
  if (r.access !== 'customer') throw svc.httpError(403, 'NOT_YOUR_BOOKING', 'Only the customer of this visit can do this');
  return r.booking;
}
async function gardenerBooking(req) {
  const r = await loadBooking(req, 'bookingId');
  if (r.access !== 'gardener') throw svc.httpError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
  return r.booking;
}

async function listFor(booking) {
  await svc.expireStale({ bookingId: booking.id });
  const rows = await BookingExtra.findAll({ where: { booking_id: booking.id }, order: [['created_at', 'ASC'], ['id', 'ASC']] });
  return rows.map(svc.publicExtra);
}

exports.options = async (req, res) => {
  try {
    const { booking } = await loadBooking(req);
    res.json({ success: true, data: await svc.options(booking) });
  } catch (e) { fail(res, e); }
};

exports.quote = async (req, res) => {
  try {
    const { booking } = await loadBooking(req);
    res.json({ success: true, data: await svc.quote(booking, req.body || {}) });
  } catch (e) { fail(res, e); }
};

exports.create = async (req, res) => {
  try {
    const booking = await customerBooking(req);
    const extra = await svc.createExtra(booking, req.user, 'customer', req.body || {});
    const data = await svc.settleOrQuote(extra, booking, req.user.id, isTrue(req.body?.use_wallet));
    res.status(201).json({ success: true, message: data.paid ? 'Extra added and paid' : 'Extra created — complete the payment', data });
  } catch (e) { fail(res, e); }
};

exports.pay = async (req, res) => {
  try {
    const booking = await customerBooking(req);
    const { extra } = await svc.payableExtra(parseInt(req.params.extraId, 10), booking, req.user.id);
    const data = await svc.settleOrQuote(extra, booking, req.user.id, isTrue(req.body?.use_wallet));
    res.json({ success: true, message: data.paid ? 'Extra paid' : 'Complete the payment', data });
  } catch (e) { fail(res, e); }
};

exports.decline = async (req, res) => {
  try {
    const booking = await customerBooking(req);
    const extra = await svc.decline(booking, parseInt(req.params.extraId, 10), req.user);
    res.json({ success: true, message: 'Request declined', data: { extra: svc.publicExtra(extra) } });
  } catch (e) { fail(res, e); }
};

exports.cancel = async (req, res) => {
  try {
    const booking = await customerBooking(req);
    const extra = await svc.cancel(booking, parseInt(req.params.extraId, 10), req.user);
    res.json({ success: true, message: 'Extra cancelled', data: { extra: svc.publicExtra(extra) } });
  } catch (e) { fail(res, e); }
};

exports.list = async (req, res) => {
  try {
    const { booking } = await loadBooking(req);
    res.json({ success: true, data: await listFor(booking) });
  } catch (e) { fail(res, e); }
};

exports.gardenerRequest = async (req, res) => {
  try {
    const booking = await gardenerBooking(req);
    const extra = await svc.createExtra(booking, req.user, 'gardener', req.body || {});
    res.status(201).json({
      success: true,
      message: `Request sent to the customer: ₹${Number(extra.total_amount)}`,
      data: { extra: svc.publicExtra(extra), amount: Number(extra.total_amount) },
    });
  } catch (e) { fail(res, e); }
};

exports.gardenerList = async (req, res) => {
  try {
    const booking = await gardenerBooking(req);
    res.json({ success: true, data: await listFor(booking) });
  } catch (e) { fail(res, e); }
};
