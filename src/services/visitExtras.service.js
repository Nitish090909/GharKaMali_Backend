// ─── VISIT EXTRAS (founder request, 16 Dec 2026) ─────────────────────────────
// During a ONE-TIME (ondemand) visit the customer can buy extra plants and/or
// extra time, paid then and there; the gardener can also ask for them and the
// customer approves by paying (or declines). Subscription / monthly-plan
// visits never offer this.
//
//   • Nothing touches the booking until the money is real. fulfill() applies
//     a paid extra exactly once (conditional status flip, like fulfillEntity
//     does for bookings): booking extra_plants / extra_amount /
//     extra_time_minutes / extra_time_amount / total_amount, the extra-plants
//     invoice line on pricing_snapshot.lines (v2 bookings), a paid + accepted
//     BookingTimeAddon row (invoice, dispatch job window, gardener timer),
//     a BookingLog event and the pushes.
//   • Extra plants: slab(base + paid extras + n) − slab(base + paid extras),
//     from the slab table frozen on the booking (pricing_snapshot v2), else the
//     zone's current table; GST on top at the booking's service-line rate.
//     Past the last range the last price holds and ops are alerted to quote.
//   • Extra time: blocks of the zone's time_addon_minutes at time_addon_price
//     (GST-inclusive, the treatment the invoice already uses for time add-ons).
//     max_time_blocks keeps the extended visit + travel buffer clear of the
//     gardener's next active job (dispatchEligibility), hard cap 8 per request.
//   • An unpaid extra expires after 30 minutes; a gardener's request also when
//     the visit closes. A payment already under way may still finish within its
//     30 minutes — fulfilment applies it (and tells ops if it had closed).
//
// Amount fields on an extra: plants_amount and time_amount are PRE-GST,
// gst_amount is the GST on both, total_amount = plants + time + GST (what the
// customer pays). booking.extra_amount gets the pre-GST plants amount (as the
// old completion logic did); booking.extra_time_amount and the
// BookingTimeAddon row get the GST-inclusive time price (as before).
const { Op } = require('sequelize');
const {
  Booking, BookingExtra, BookingTimeAddon, BookingLog, Geofence, Payment, sequelize,
} = require('../models');
const pricingEngine = require('./oneTimePricing');
const elig = require('./dispatchEligibility');

const EXPIRY_MINUTES = 30;
const MAX_BLOCKS_PER_REQUEST = 8;
const MAX_PLANTS_PER_REQUEST = 500;
const LIVE_STATUSES = ['arrived', 'in_progress'];
const OPEN_STATUSES = ['requested', 'pending_payment'];
const CLOSED_BOOKING_STATUSES = ['cancelled', 'failed', 'customer_no_show'];
const DEFAULT_SAC = '998597';
const IST_MS = 330 * 60000;

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const num = (v) => Number(v) || 0;

function httpError(status, code, message, body) {
  const e = new Error(message);
  e.httpStatus = status;
  e.body = { ...(code ? { code } : {}), ...(body || {}) };
  return e;
}

// A DATE column as epoch ms: Date objects (sqlite / typecast) or zone-less IST
// wall-clock strings (prod MySQL with dateStrings).
function instantMs(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.getTime();
  const s = String(v);
  const t = /[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? Date.parse(s) : Date.parse(`${s.replace(' ', 'T')}+05:30`);
  return Number.isFinite(t) ? t : null;
}
const iso = (v) => { const t = instantMs(v); return t == null ? null : new Date(t).toISOString(); };
const hhmmIST = (ms) => new Date(ms + IST_MS).toISOString().slice(11, 16);

// ── Eligibility ──────────────────────────────────────────────────────────────

// Why extras can't be added on this booking right now, or null.
function notAllowedReason(booking) {
  if (booking.booking_type !== 'ondemand') return 'Extra plants and time can be added only on one-time visits.';
  if (!booking.gardener_id) return 'A gardener has not been assigned to this visit yet.';
  if (!LIVE_STATUSES.includes(booking.status)) return 'Extras can be added only while the gardener is at the visit.';
  return null;
}
function assertAllowed(booking) {
  const reason = notAllowedReason(booking);
  if (reason) throw httpError(400, 'EXTRAS_NOT_ALLOWED', reason);
}

// ── Pricing ──────────────────────────────────────────────────────────────────

// Everything pricing needs for one booking: the frozen slab table (v2) or the
// zone's current one, the service line's GST rate + SAC, the time block config.
async function pricingContext(booking) {
  const snap = pricingEngine.parseJson(booking.pricing_snapshot);
  const v2 = !!booking.coupon_pre_tax && !!snap && snap.version === 2;
  const zone = await Geofence.findByPk(booking.geofence_id || booking.zone_id);
  const rates = v2 && Array.isArray(snap.slabs) && snap.slabs.length
    ? pricingEngine.zonePricing({ id: snap.zone_id, plant_price_slabs: snap.slabs })
    : pricingEngine.zonePricing(zone || {});
  const svc = v2 ? ((snap.lines || []).find((l) => l.kind === 'service') || {}) : {};
  return {
    snap, v2, zone, rates,
    gstRate: svc.gst_rate != null ? Number(svc.gst_rate) : 18,
    hsn: svc.hsn || DEFAULT_SAC,
    blockMinutes: parseInt(zone?.time_addon_minutes) || 30,
    blockPrice: parseFloat(zone?.time_addon_price) || 0,
  };
}

// Slab difference for n more plants on top of the booked + already-paid ones.
// Shared with nothing else on purpose: the old completion path no longer charges.
function extraPlantsCharge(booking, ctx, n) {
  const charge = (q) => pricingEngine.serviceCharge(q, ctx.rates, { extendBeyondMax: true });
  const booked = Math.max(pricingEngine.MIN_PLANTS, parseInt(booking.plant_count) || 0);
  const from = booked + (parseInt(booking.extra_plants) || 0);
  const to = from + n;
  const before = charge(from);
  const after = charge(to);
  return {
    amount: round2(Math.max(0, after.amount - before.amount)),
    from, to, booked, beyond_max: !!after.beyond_max, max_plants: after.max_plants,
  };
}

// Invoice-style lines + totals for a selection.
function priceSelection(booking, ctx, { extra_plants: n = 0, time_blocks: blocks = 0 }) {
  const lines = [];
  let plantsAmount = 0, timeAmount = 0, gst = 0, total = 0, beyondMax = false, maxPlants = null;
  if (n > 0) {
    const c = extraPlantsCharge(booking, ctx, n);
    const lineGst = Math.round(c.amount * ctx.gstRate) / 100;
    beyondMax = c.beyond_max;
    maxPlants = c.max_plants;
    plantsAmount = c.amount;
    gst += lineGst;
    const line = {
      kind: 'extra_plants', ref: n,
      description: `Extra plants added during the visit (${c.from} → ${c.to} plants)`,
      hsn: ctx.hsn, unit: 'Nos', qty: 1, unit_price: c.amount, gross: c.amount,
      discount: 0, taxable: c.amount, gst_rate: ctx.gstRate, gst: lineGst, total: round2(c.amount + lineGst),
      plants: n, plants_from: c.from, plants_to: c.to,
    };
    total += line.total;
    lines.push(line);
  }
  const minutes = blocks * ctx.blockMinutes;
  if (blocks > 0) {
    // Block price is GST-inclusive: back the tax out, as the invoice does.
    const inclusive = round2(blocks * ctx.blockPrice);
    const taxable = round2(inclusive / (1 + ctx.gstRate / 100));
    const lineGst = round2(inclusive - taxable);
    timeAmount = taxable;
    gst += lineGst;
    total += inclusive;
    lines.push({
      kind: 'extra_time', ref: minutes,
      description: `Extra visit time (${minutes} min)`,
      hsn: ctx.hsn, unit: 'Nos', qty: blocks, unit_price: round2(ctx.blockPrice / (1 + ctx.gstRate / 100)),
      gross: taxable, discount: 0, taxable, gst_rate: ctx.gstRate, gst: lineGst, total: inclusive,
      gst_inclusive: true, block_minutes: ctx.blockMinutes, block_price: ctx.blockPrice, blocks,
    });
  }
  return {
    lines,
    plants_amount: round2(plantsAmount), time_amount: round2(timeAmount),
    gst_amount: round2(gst), total_amount: round2(total),
    minutes, beyond_max: beyondMax, max_plants: maxPlants,
  };
}

// ── Visit duration / end time / time cap ─────────────────────────────────────

// When the visit is planned to end: from the actual start once the OTP started
// it, else from the scheduled start (or now, if the gardener is already there
// and the slot has passed), plus visit_minutes + paid extra minutes.
function plannedEndMs(booking, visitMinutesTotal) {
  let start = instantMs(booking.started_at);
  if (start == null) {
    start = elig.startMs(booking);
    if (booking.status === 'arrived') start = Math.max(start, Date.now());
  }
  return start + visitMinutesTotal * 60000;
}

// visit_minutes_total + planned_end_at for a booking (same duration figure the
// dispatch job window and the gardener-app timer use).
async function visitTiming(booking) {
  const win = await elig.jobWindow(booking);
  const end = plannedEndMs(booking, win.duration);
  return { visit_minutes_total: win.duration, planned_end_at: new Date(end).toISOString(), win, endMs: end };
}

// How many more time blocks fit before the gardener's next active job that day
// (job window + travel buffer, dispatchEligibility). Hard cap 8.
async function timeCap(booking, ctx, timing) {
  if (!(ctx.blockPrice > 0)) return { max: 0, reason: 'Extra time is not set up for this area yet.' };
  if (!booking.gardener_id) return { max: 0, reason: 'A gardener has not been assigned to this visit yet.' };
  const t = timing || await visitTiming(booking);
  const date = String(booking.scheduled_date || '').slice(0, 10);
  const dayStart = Date.parse(`${date}T00:00:00+05:30`);
  const endMin = Math.max(t.win.end, Math.ceil((t.endMs - dayStart) / 60000));
  const cfg = await require('./gardenerPolicy.service').getPolicy();
  const day = await elig.loadDayContext(date, [booking.gardener_id], { excludeBookingId: booking.id, withOffers: false });
  let room = Infinity, next = null;
  for (const j of day.jobs[booking.gardener_id] || []) {
    if (j.start < t.win.start) continue; // only jobs that follow this one
    const limit = j.start - elig.bufferMinutes(t.win, j, cfg.dispatch || {});
    if (limit - endMin < room) { room = limit - endMin; next = j; }
  }
  const max = room === Infinity ? MAX_BLOCKS_PER_REQUEST
    : Math.max(0, Math.min(MAX_BLOCKS_PER_REQUEST, Math.floor(room / ctx.blockMinutes)));
  return {
    max,
    reason: max > 0 ? null : `The gardener's next visit starts at ${elig.fmtMin(next.start % 1440)}, so this visit can't be extended.`,
    next_job_starts_at: next ? elig.fmtMin(next.start % 1440) : null,
  };
}

// ── Selection parsing ────────────────────────────────────────────────────────

function parseSelection(body = {}) {
  const intOf = (v, name) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw httpError(400, 'INVALID_EXTRA', `${name} must be a whole number of 0 or more`);
    return n;
  };
  const extra_plants = intOf(body.extra_plants, 'extra_plants');
  const time_blocks = intOf(body.time_blocks, 'time_blocks');
  if (!extra_plants && !time_blocks) throw httpError(400, 'NOTHING_SELECTED', 'Choose extra plants or extra time');
  if (extra_plants > MAX_PLANTS_PER_REQUEST) throw httpError(400, 'INVALID_EXTRA', `At most ${MAX_PLANTS_PER_REQUEST} extra plants can be added at once`);
  return { extra_plants, time_blocks };
}

// Prices a selection for a live booking, enforcing the time cap.
async function priceFor(booking, body) {
  assertAllowed(booking);
  const sel = parseSelection(body);
  const ctx = await pricingContext(booking);
  const timing = await visitTiming(booking);
  if (sel.time_blocks > 0) {
    const cap = await timeCap(booking, ctx, timing);
    if (sel.time_blocks > cap.max) {
      throw httpError(409, 'TIME_NOT_AVAILABLE',
        cap.max > 0 ? `Up to ${cap.max} extra time block${cap.max > 1 ? 's' : ''} can be added to this visit.` : cap.reason,
        { max_time_blocks: cap.max, data: { max_time_blocks: cap.max, time_reason: cap.reason } });
    }
  }
  const price = priceSelection(booking, ctx, sel);
  return {
    sel, ctx, timing, price,
    new_planned_end_at: new Date(timing.endMs + price.minutes * 60000).toISOString(),
  };
}

// ── Public shapes ────────────────────────────────────────────────────────────

function publicExtra(e) {
  const r = e.get ? e.get({ plain: true }) : { ...e };
  return {
    id: r.id, booking_id: r.booking_id,
    requested_by: r.requested_by, requested_by_role: r.requested_by_role,
    extra_plants: num(r.extra_plants), time_blocks: num(r.time_blocks), minutes: num(r.minutes),
    plants_amount: num(r.plants_amount), time_amount: num(r.time_amount),
    gst_amount: num(r.gst_amount), total_amount: num(r.total_amount),
    lines: pricingEngine.parseJson(r.lines) || [],
    note: r.note || null, status: r.status,
    wallet_amount: num(r.wallet_amount), razorpay_order_id: r.razorpay_order_id || null,
    payment_id: r.payment_id || null,
    paid_at: iso(r.paid_at), expires_at: iso(r.expires_at),
    created_at: iso(r.created_at || r.createdAt), updated_at: iso(r.updated_at || r.updatedAt),
  };
}

// Paid extras as the gardener sees them, in order.
function gardenerExtra(e) {
  const p = publicExtra(e);
  return {
    id: p.id, extra_plants: p.extra_plants, minutes: p.minutes, time_blocks: p.time_blocks,
    paid_at: p.paid_at, note: p.note, requested_by_role: p.requested_by_role, total_amount: p.total_amount,
  };
}

// extras[] + visit_minutes_total + planned_end_at for booking detail / jobs.
// `all` (staff): every extra with full detail; otherwise paid ones only.
async function detailFieldsMany(bookings, { all = false } = {}) {
  const out = {};
  if (!bookings.length) return out;
  const ids = bookings.map((b) => b.id);
  const rows = await BookingExtra.findAll({
    where: { booking_id: { [Op.in]: ids }, ...(all ? {} : { status: 'paid' }) },
    order: all ? [['created_at', 'ASC'], ['id', 'ASC']] : [['paid_at', 'ASC'], ['id', 'ASC']],
  });
  for (const b of bookings) {
    const t = await visitTiming(b);
    out[b.id] = {
      extras: rows.filter((r) => r.booking_id === b.id).map(all ? publicExtra : gardenerExtra),
      visit_minutes_total: t.visit_minutes_total,
      planned_end_at: t.planned_end_at,
    };
  }
  return out;
}
async function detailFields(booking, opts) {
  return (await detailFieldsMany([booking], opts))[booking.id];
}

// ── Options / quote ──────────────────────────────────────────────────────────

async function options(booking) {
  await expireStale({ bookingId: booking.id });
  const ctx = await pricingContext(booking);
  const timing = await visitTiming(booking);
  const reason = notAllowedReason(booking);
  let cap = { max: 0, reason };
  if (!reason) cap = await timeCap(booking, ctx, timing);
  return {
    allowed: !reason,
    reason,
    plant_count_booked: Math.max(pricingEngine.MIN_PLANTS, parseInt(booking.plant_count) || 0),
    plants_paid_extra: parseInt(booking.extra_plants) || 0,
    max_extra_plants: MAX_PLANTS_PER_REQUEST,
    time_block_minutes: ctx.blockMinutes,
    time_block_price: ctx.blockPrice,
    max_time_blocks: cap.max,
    time_reason: cap.reason || null,
    gst_rate: ctx.gstRate,
    slabs: ctx.rates.slabs,
    visit_minutes_total: timing.visit_minutes_total,
    planned_end_at: timing.planned_end_at,
  };
}

async function quote(booking, body) {
  const q = await priceFor(booking, body);
  return {
    lines: q.price.lines,
    plants_amount: q.price.plants_amount, time_amount: q.price.time_amount,
    gst_amount: q.price.gst_amount, total_amount: q.price.total_amount,
    minutes: q.price.minutes, new_planned_end_at: q.new_planned_end_at,
    beyond_max: q.price.beyond_max,
  };
}

// ── Create / request ─────────────────────────────────────────────────────────

const log = (booking_id, actor_id, actor_role, meta, description, transaction) =>
  BookingLog.create({ booking_id, event_type: 'visit_extra', actor_id, actor_role, meta, description }, transaction ? { transaction } : {})
    .catch((e) => console.error('[extras] BookingLog error:', e.message));

function describe(n, minutes) {
  return [n > 0 ? `${n} plant${n > 1 ? 's' : ''}` : null, minutes > 0 ? `${minutes} min` : null].filter(Boolean).join(' and ');
}

async function createExtra(booking, user, role, body) {
  await expireStale({ bookingId: booking.id });
  const q = await priceFor(booking, body);
  const status = role === 'gardener' ? 'requested' : 'pending_payment';
  // A double tap reuses the customer's identical open extra.
  if (role === 'customer') {
    const same = await BookingExtra.findOne({
      where: {
        booking_id: booking.id, requested_by_role: 'customer', status: 'pending_payment',
        extra_plants: q.sel.extra_plants, time_blocks: q.sel.time_blocks,
        expires_at: { [Op.gt]: new Date() }, total_amount: q.price.total_amount,
      },
      order: [['id', 'DESC']],
    });
    if (same) return same;
  }
  const extra = await BookingExtra.create({
    booking_id: booking.id, requested_by: user.id, requested_by_role: role,
    extra_plants: q.sel.extra_plants, time_blocks: q.sel.time_blocks, minutes: q.price.minutes,
    plants_amount: q.price.plants_amount, time_amount: q.price.time_amount,
    gst_amount: q.price.gst_amount, total_amount: q.price.total_amount,
    lines: q.price.lines,
    note: body.note ? String(body.note).trim().slice(0, 300) || null : null,
    status, expires_at: new Date(Date.now() + EXPIRY_MINUTES * 60000),
  });
  await log(booking.id, user.id, role, {
    action: role === 'gardener' ? 'requested' : 'created', extra_id: extra.id,
    extra_plants: extra.extra_plants, minutes: extra.minutes, total_amount: q.price.total_amount,
  }, `${role === 'gardener' ? 'Gardener asked for' : 'Customer chose'} ${describe(extra.extra_plants, extra.minutes)} extra (₹${q.price.total_amount})`);

  if (role === 'gardener') {
    await require('./notification.service').notifyUserEverywhere(booking.customer_id, {
      title: `Your gardener asks for ${describe(extra.extra_plants, extra.minutes)} more`,
      body: `${extra.note ? `"${extra.note}" ` : ''}Pay ₹${q.price.total_amount} to add it to your visit, or decline.`,
      type: 'info',
      data: {
        type: 'visit_extra_request', screen: 'booking', booking_id: booking.id, extra_id: extra.id,
        extra_plants: extra.extra_plants, minutes: extra.minutes, total_amount: q.price.total_amount, note: extra.note || '',
      },
    }).catch((e) => console.error('[extras] request push failed:', e.message));
  }
  return extra;
}

// ── Payment ──────────────────────────────────────────────────────────────────

// Loads an extra the customer is about to pay. A gardener's `requested` extra
// moves to pending_payment here. Throws the contract's errors.
async function payableExtra(extraId, booking, userId) {
  const extra = await BookingExtra.findByPk(extraId);
  if (!extra || (booking && extra.booking_id !== booking.id)) throw httpError(404, 'EXTRA_NOT_FOUND', 'Extra not found');
  const b = booking || await Booking.findByPk(extra.booking_id);
  if (!b || b.customer_id !== userId) throw httpError(404, 'EXTRA_NOT_FOUND', 'Extra not found');
  await expireStale({ bookingId: b.id });
  await extra.reload();
  if (extra.status === 'paid') throw httpError(409, 'EXTRA_ALREADY_PAID', 'This extra has already been paid');
  if (extra.status === 'expired') throw httpError(409, 'EXTRA_EXPIRED', 'This extra has expired. Please add it again.');
  if (!OPEN_STATUSES.includes(extra.status)) throw httpError(409, 'EXTRA_EXPIRED', `This extra is no longer open (${extra.status}).`);
  if (extra.status === 'requested') {
    // Accepting a gardener's request: re-check that the time still fits, and
    // leave at least 10 minutes to finish paying.
    if (extra.time_blocks > 0) {
      const ctx = await pricingContext(b);
      const cap = await timeCap(b, ctx);
      if (extra.time_blocks > cap.max) {
        throw httpError(409, 'TIME_NOT_AVAILABLE', cap.max > 0 ? `Only ${cap.max} extra time block${cap.max > 1 ? 's' : ''} still fit${cap.max > 1 ? '' : 's'} before the gardener's next visit.` : cap.reason,
          { max_time_blocks: cap.max, data: { max_time_blocks: cap.max, time_reason: cap.reason } });
      }
    }
    const minExpiry = Date.now() + 10 * 60000;
    const [moved] = await BookingExtra.update(
      { status: 'pending_payment', ...(instantMs(extra.expires_at) < minExpiry ? { expires_at: new Date(minExpiry) } : {}) },
      { where: { id: extra.id, status: 'requested' } });
    if (!moved) return payableExtra(extraId, b, userId); // raced: re-evaluate
    await extra.reload();
    await log(b.id, userId, 'customer', { action: 'accepted', extra_id: extra.id }, `Customer accepted the gardener's request (₹${num(extra.total_amount)})`);
  }
  return { extra, booking: b };
}

// Wallet share the way checkout computes it: credits still valid 2h out, and
// Razorpay needs at least ₹1 — shave the wallet share rather than fail.
async function walletShare(userId, amount) {
  const walletService = require('./wallet.service');
  const balPaise = await walletService.balancePaise(userId, { bufferMs: 2 * 60 * 60 * 1000 });
  let share = Math.min(balPaise / 100, amount);
  if (share < amount && amount - share < 1) share = Math.max(0, amount - 1);
  return Math.floor(share * 100) / 100;
}

// After create / accept: pay now from the wallet if it covers everything (or
// the extra is free), else report what Razorpay will charge.
async function settleOrQuote(extra, booking, userId, useWallet) {
  const amount = num(extra.total_amount);
  if (amount <= 0) {
    await fulfill(extra.id, { source: 'free' });
    await extra.reload();
    return { extra: publicExtra(extra), amount_due: 0, paid: extra.status === 'paid' };
  }
  if (!useWallet) return { extra: publicExtra(extra), amount_due: amount, paid: false };
  const share = await walletShare(userId, amount);
  if (share >= amount) {
    const walletService = require('./wallet.service');
    await walletService.debit(userId, Math.round(amount * 100), {
      purposeType: 'booking_extra', purposeId: extra.id, note: `Paid towards visit extra ${extra.id} (booking ${booking.booking_number})`,
    }); // throws 400 if the balance changed underneath
    const payment = await Payment.create({
      user_id: userId, booking_id: booking.id, geofence_id: booking.geofence_id || null,
      amount, wallet_applied: amount, type: 'booking_extra', status: 'success', payment_method: 'wallet',
      transaction_id: `WALLET-${Date.now()}-${userId}`, payment_for: `Visit extra ${extra.id}`, notes: `booking_extra:${extra.id}`,
    });
    await fulfill(extra.id, { paymentRef: payment.transaction_id, walletAmount: amount, source: 'wallet' });
    await extra.reload();
    return { extra: publicExtra(extra), amount_due: 0, paid: extra.status === 'paid' };
  }
  return { extra: publicExtra(extra), amount_due: round2(amount - share), paid: false };
}

// ── Fulfilment (idempotent) ──────────────────────────────────────────────────

async function fulfill(extraId, { paymentRef = null, walletAmount = null, source = null } = {}) {
  const extra = await BookingExtra.findByPk(extraId);
  if (!extra) return { applied: false, missing: true };
  const prevStatus = extra.status;
  let booking = null, applied = false, beyond = null;
  await sequelize.transaction(async (t) => {
    // Conditional flip: the verify call, the webhook and a retry can all land;
    // only the one that flips it applies it.
    const [flipped] = await BookingExtra.update({
      status: 'paid', paid_at: new Date(),
      ...(paymentRef ? { payment_id: String(paymentRef).slice(0, 100) } : {}),
      ...(walletAmount != null ? { wallet_amount: round2(walletAmount) } : {}),
    }, { where: { id: extraId, status: { [Op.ne]: 'paid' } }, transaction: t });
    if (!flipped) return;
    applied = true;
    booking = await Booking.findByPk(extra.booking_id, { transaction: t, lock: t.LOCK.UPDATE });
    const lines = pricingEngine.parseJson(extra.lines) || [];
    const plantLine = lines.find((l) => l.kind === 'extra_plants');
    const timeLine = lines.find((l) => l.kind === 'extra_time');
    const timeGross = timeLine ? num(timeLine.total) : 0;
    const updates = {
      extra_plants: (parseInt(booking.extra_plants) || 0) + num(extra.extra_plants),
      extra_amount: round2(num(booking.extra_amount) + num(extra.plants_amount)),
      extra_time_minutes: (parseInt(booking.extra_time_minutes) || 0) + num(extra.minutes),
      extra_time_amount: round2(num(booking.extra_time_amount) + timeGross),
      total_amount: round2(num(booking.total_amount) + num(extra.total_amount)),
    };
    const snap = pricingEngine.parseJson(booking.pricing_snapshot);
    if (plantLine && num(plantLine.total) > 0 && booking.coupon_pre_tax && snap && snap.version === 2) {
      const { plants, plants_from, plants_to, ...invoiceLine } = plantLine;
      updates.pricing_snapshot = { ...snap, lines: [...(snap.lines || []), { ...invoiceLine, ref: extra.id, extra_id: extra.id }] };
    }
    await booking.update(updates, { transaction: t });
    if (num(extra.minutes) > 0) {
      await BookingTimeAddon.create({
        booking_id: booking.id, minutes: num(extra.minutes), amount: timeGross,
        requested_by: extra.requested_by, status: 'accepted', payment_status: 'paid',
      }, { transaction: t });
    }
    await log(booking.id, null, 'system', {
      action: 'paid', extra_id: extra.id, extra_plants: num(extra.extra_plants), minutes: num(extra.minutes),
      total_amount: num(extra.total_amount), payment_ref: paymentRef, source, previous_status: prevStatus,
    }, `Visit extra paid: ${describe(num(extra.extra_plants), num(extra.minutes))} (₹${num(extra.total_amount)})`, t);
    if (plantLine) beyond = { to: updates.extra_plants + Math.max(pricingEngine.MIN_PLANTS, parseInt(booking.plant_count) || 0) };
  });
  if (!applied) return { applied: false, already: true };
  if (beyond) {
    const max = (await pricingContext(booking)).rates.max_plants;
    beyond = beyond.to > max ? { ...beyond, max } : null;
  }

  // Side effects after commit — best-effort, never undo the payment.
  try {
    await extra.reload();
    const fresh = await Booking.findByPk(booking.id);
    const timing = await visitTiming(fresh);
    const n = num(extra.extra_plants), minutes = num(extra.minutes);
    const notifications = require('./notification.service');
    if (fresh.gardener_id) {
      await notifications.notifyUserEverywhere(fresh.gardener_id, {
        title: `Customer added ${describe(n, minutes)}`,
        body: `Paid ₹${num(extra.total_amount)}.${n > 0 ? ` Care for ${n} more plant${n > 1 ? 's' : ''}.` : ''} Visit now ends at ${hhmmIST(timing.endMs)}.`,
        type: 'success',
        data: {
          type: 'visit_extra_paid', screen: 'job', booking_id: fresh.id, extra_id: extra.id,
          extra_plants: n, minutes, new_planned_end_at: timing.planned_end_at,
        },
      }).catch((e) => console.error('[extras] gardener push failed:', e.message));
    }
    await notifications.notifyUserEverywhere(fresh.customer_id, {
      title: 'Payment received',
      body: `₹${num(extra.total_amount)} paid for ${describe(n, minutes)} extra on booking ${fresh.booking_number}.`,
      type: 'success',
      data: { type: 'visit_extra_paid', screen: 'booking', booking_id: fresh.id, extra_id: extra.id },
    }).catch((e) => console.error('[extras] receipt failed:', e.message));
    if (beyond) {
      notifications.notifyAdmins({
        title: 'Extra plants beyond the price table',
        body: `Booking ${fresh.booking_number}: ${beyond.to} plants after a paid extra — above the ${beyond.max}-plant table. Quote the difference manually.`,
        type: 'warning', data: { booking_id: fresh.id, extra_id: extra.id },
      }).catch(() => {});
    }
    if (!OPEN_STATUSES.includes(prevStatus)) {
      notifications.notifyAdmins({
        title: 'Visit extra paid after it closed',
        body: `Booking ${fresh.booking_number}: extra #${extra.id} (₹${num(extra.total_amount)}) was paid after it was ${prevStatus}. It has been applied — check with the customer and gardener.`,
        type: 'warning', data: { booking_id: fresh.id, extra_id: extra.id },
      }).catch(() => {});
    }
    if (fresh.status === 'completed') {
      require('./gardenerEarnings.service').accrueForPaidExtra(fresh.id, extra.id)
        .catch((e) => console.error('[extras] late earnings accrual failed:', e.message));
    }
  } catch (e) { console.error('[extras] post-payment effects failed:', e.message); }
  return { applied: true };
}

// ── Decline / cancel / expiry ────────────────────────────────────────────────

async function closeExtra(extra, status, { actorId = null, actorRole = 'system', why = '' } = {}) {
  const [flipped] = await BookingExtra.update({ status }, { where: { id: extra.id, status: { [Op.in]: OPEN_STATUSES } } });
  if (!flipped) return false;
  await log(extra.booking_id, actorId, actorRole, { action: status, extra_id: extra.id, why: why || undefined },
    `Visit extra #${extra.id} ${status}${why ? ` (${why})` : ''}`);
  if (extra.requested_by_role === 'gardener' && (status === 'declined' || status === 'expired')) {
    const b = await Booking.findByPk(extra.booking_id, { attributes: ['id', 'gardener_id', 'booking_number'] });
    const gid = b?.gardener_id || extra.requested_by;
    if (gid) {
      require('./notification.service').notifyUserEverywhere(gid, {
        title: status === 'declined' ? 'Customer declined your request' : 'Your extra request expired',
        body: `${describe(num(extra.extra_plants), num(extra.minutes))} on booking ${b?.booking_number || extra.booking_id} ${status === 'declined' ? 'was declined' : 'was not paid in time'}.`,
        type: 'info',
        data: { type: status === 'declined' ? 'visit_extra_declined' : 'visit_extra_expired', screen: 'job', booking_id: extra.booking_id, extra_id: extra.id },
      }).catch((e) => console.error('[extras] close push failed:', e.message));
    }
  }
  return true;
}

// The customer dismissed Razorpay Checkout for this extra's order. Their own
// extra is cancelled; a gardener's request goes back to `requested` so the
// customer can still pay or decline it. Only while that order is the extra's
// current one. (A late capture of the order is still fulfilled.)
async function onCheckoutDismissed(extraId, orderId) {
  const extra = await BookingExtra.findByPk(extraId);
  if (!extra || extra.status !== 'pending_payment' || extra.razorpay_order_id !== orderId) return null;
  const back = extra.requested_by_role === 'gardener' ? 'requested' : 'cancelled';
  const [moved] = await BookingExtra.update(
    { status: back, razorpay_order_id: null, wallet_amount: 0 },
    { where: { id: extra.id, status: 'pending_payment', razorpay_order_id: orderId } });
  if (!moved) return null;
  await log(extra.booking_id, null, 'customer', { action: back === 'requested' ? 'payment_dismissed' : 'cancelled', extra_id: extra.id, order_id: orderId },
    back === 'requested' ? `Customer closed the payment for the gardener's request #${extra.id} (still open)` : `Visit extra #${extra.id} cancelled (payment closed)`);
  return back;
}

async function decline(booking, extraId, user) {
  const extra = await BookingExtra.findOne({ where: { id: extraId, booking_id: booking.id } });
  if (!extra) throw httpError(404, 'EXTRA_NOT_FOUND', 'Extra not found');
  if (extra.requested_by_role !== 'gardener') throw httpError(400, 'NOT_A_REQUEST', 'Only a gardener\'s request can be declined. Use cancel for your own extra.');
  await expireStale({ bookingId: booking.id });
  await extra.reload();
  if (extra.status === 'expired') throw httpError(409, 'EXTRA_EXPIRED', 'This request has already expired.');
  if (extra.status !== 'requested') throw httpError(409, 'EXTRA_NOT_OPEN', `This request is ${extra.status.replace('_', ' ')} and can't be declined.`);
  if (!await closeExtra(extra, 'declined', { actorId: user.id, actorRole: 'customer' })) {
    throw httpError(409, 'EXTRA_NOT_OPEN', 'This request has just changed. Please refresh.');
  }
  await extra.reload();
  return extra;
}

async function cancel(booking, extraId, user) {
  const extra = await BookingExtra.findOne({ where: { id: extraId, booking_id: booking.id } });
  if (!extra) throw httpError(404, 'EXTRA_NOT_FOUND', 'Extra not found');
  if (extra.requested_by_role !== 'customer') throw httpError(400, 'NOT_YOUR_EXTRA', 'Decline a gardener\'s request instead of cancelling it.');
  await expireStale({ bookingId: booking.id });
  await extra.reload();
  if (extra.status === 'expired') throw httpError(409, 'EXTRA_EXPIRED', 'This extra has already expired.');
  if (extra.status !== 'pending_payment') throw httpError(409, 'EXTRA_NOT_OPEN', `This extra is ${extra.status} and can't be cancelled.`);
  if (!await closeExtra(extra, 'cancelled', { actorId: user.id, actorRole: 'customer' })) {
    throw httpError(409, 'EXTRA_NOT_OPEN', 'This extra has just changed. Please refresh.');
  }
  await extra.reload();
  return extra;
}

// Expire unpaid extras: past expires_at; a gardener's request once the visit
// is no longer live; anything open on a cancelled / failed / no-show visit.
// A customer's pending_payment extra survives completion until its own
// 30 minutes are up (the payment may still be finishing). Cheap: open extras
// are few. Called by the cron every minute and lazily on reads.
async function expireStale({ bookingId = null } = {}) {
  const rows = await BookingExtra.findAll({
    where: { status: { [Op.in]: OPEN_STATUSES }, ...(bookingId ? { booking_id: bookingId } : {}) },
    include: [{ model: Booking, as: 'booking', attributes: ['id', 'status'] }],
  });
  let n = 0;
  const now = Date.now();
  for (const e of rows) {
    const bs = e.booking?.status;
    let why = null;
    if (instantMs(e.expires_at) != null && instantMs(e.expires_at) <= now) why = 'not paid within 30 minutes';
    else if (CLOSED_BOOKING_STATUSES.includes(bs)) why = `visit ${String(bs).replace(/_/g, ' ')}`;
    else if (e.status === 'requested' && !LIVE_STATUSES.includes(bs)) why = `visit ${String(bs || 'closed').replace(/_/g, ' ')}`;
    if (why && await closeExtra(e, 'expired', { why })) n++;
  }
  return n;
}

module.exports = {
  EXPIRY_MINUTES, MAX_BLOCKS_PER_REQUEST, OPEN_STATUSES,
  httpError, notAllowedReason, pricingContext, extraPlantsCharge, priceSelection,
  visitTiming, timeCap, options, quote, createExtra, payableExtra, walletShare, settleOrQuote,
  fulfill, decline, cancel, onCheckoutDismissed, expireStale, publicExtra, gardenerExtra, detailFields, detailFieldsMany,
};
