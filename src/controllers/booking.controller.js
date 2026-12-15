const { notify } = require('../services/push.service');
const { Op, fn, col, literal } = require('sequelize');
const { Booking, User, GardenerProfile, Subscription, ServiceZone, ServicePlan, Notification, BookingTracking, Geofence, GardenerZone, BookingLog, BookingAddOn, AddOnService, BookingTimeAddon, VisitPhoto, SystemSetting, sequelize } = require('../models');
const { sendWhatsApp, templates } = require('../services/otp.service');
const { v4: uuidv4 } = require('uuid');
const moment = require('moment');

// ───────────────────────────────────────────────────────────────────────────
// Default arrival window for "Instant" on-demand bookings.
// TODO: replace with a real ETA computed from the assigned gardener's live
// distance to the customer location once on-the-ground operations are live.
// ───────────────────────────────────────────────────────────────────────────
const DEFAULT_INSTANT_ETA_MINUTES = 50;

// Visit statuses in which the assigned gardener may see the customer's phone
// (founder decision 5): after accepting, until the visit is closed.
const GARDENER_CONTACT_STATUSES = ['assigned', 'en_route', 'arrived', 'in_progress'];

// IST helpers — the server runs in UTC, so any wall-clock slot/date must be
// computed in IST to match the IST-stored booking timestamps. See utils/time.js.
const { IST_OFFSET_MINUTES, nowIST } = require('../utils/time');

// Helper: create booking log entry
const logBookingEvent = async (booking_id, event_type, actor_id, actor_role, meta, description) => {
  try {
    await BookingLog.create({ booking_id, event_type, actor_id, actor_role, meta, description });
  } catch (e) { console.error('BookingLog error:', e.message); }
};

// Get previous gardeners for a customer
exports.getPreviousGardeners = async (req, res) => {
  try {
    const customerId = req.user.id;
    const previousGardeners = await Booking.findAll({
      where: { customer_id: customerId, status: 'completed', gardener_id: { [Op.ne]: null } },
      attributes: [[fn('DISTINCT', col('gardener_id')), 'gardener_id']],
      include: [
        {
          model: User, as: 'gardener',
          attributes: ['id', 'name', 'profile_image'],
          include: [{ model: GardenerProfile, as: 'gardenerProfile', attributes: ['rating', 'total_jobs'] }]
        }
      ],
      raw: true,
      nest: true
    });

    const uniqueGardeners = previousGardeners.map(b => b.gardener).filter(g => g && g.id);
    res.json({ success: true, data: uniqueGardeners });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Internal function for availability check
const checkGardenerAvailabilityInternal = async (date, gardener_id, zone_id) => {
  const standardTimeSlots = ['09:00', '10:00', '11:00', '14:00', '15:00', '16:00', '17:00'];

  let gardenerIds = [];
  if (gardener_id) {
    gardenerIds = [parseInt(gardener_id)];
  } else if (zone_id) {
    const gzs = await GardenerZone.findAll({ where: { geofence_id: zone_id } });
    gardenerIds = gzs.map(gz => gz.gardener_id);
  } else {
    return [];
  }

  if (gardenerIds.length === 0) return [];

  const existingBookings = await Booking.findAll({
    where: {
      gardener_id: { [Op.in]: gardenerIds },
      scheduled_date: date,
      status: { [Op.notIn]: ['cancelled', 'failed'] }
    },
    attributes: ['gardener_id', 'scheduled_time']
  });

  const isFree = (gId, time) => {
    const requestedTime = moment(time, 'HH:mm');
    return !existingBookings.some(b => {
      if (b.gardener_id !== gId) return false;
      const bookingTime = moment(b.scheduled_time, 'HH:mm:ss');
      const diffMinutes = Math.abs(requestedTime.diff(bookingTime, 'minutes'));
      return diffMinutes < 120;
    });
  };

  const availabilityMap = [];
  if (gardener_id) {
    const gId = parseInt(gardener_id);
    standardTimeSlots.forEach(slot => { if (isFree(gId, slot)) availabilityMap.push(slot); });
  } else {
    standardTimeSlots.forEach(slot => {
      if (gardenerIds.some(gId => isFree(gId, slot))) availabilityMap.push(slot);
    });
  }
  return availabilityMap;
};

exports.checkGardenerAvailabilityInternal = checkGardenerAvailabilityInternal;

// Check availability based on gardener schedules
exports.checkAvailability = async (req, res) => {
  try {
    const { date, gardener_id, geofence_id } = req.query;
    if (!date) return res.status(400).json({ success: false, message: 'Date is required' });

    // Admin-blocked day: no slots, and tell the clients why. `data` is an
    // object here (normally an array) — deployed clients fall back to their
    // "no slots" state on it, updated clients read `blocked`/`message`.
    const blockedDates = require('../services/blockedDates.service');
    const blockedDay = await blockedDates.isDateBlocked(date);
    if (blockedDay) {
      return res.json({
        success: true,
        data: { slots: [], blocked: true, message: blockedDates.blockedMessage(blockedDay) },
      });
    }

    // Check if any gardeners are assigned to this zone at all
    let noGardenersInZone = false;
    if (geofence_id && !gardener_id) {
      const zoneCount = await GardenerZone.count({ where: { geofence_id } });
      if (zoneCount === 0) noGardenersInZone = true;
    }

    // Slots come from the dispatch eligibility rules (working hours, models,
    // leave, overlaps + travel buffer, daily capacity) so the website/app only
    // offer slots that createBooking will accept (One-Time spec §4).
    const lat = req.query.service_latitude ?? req.query.lat ?? req.query.latitude;
    const lng = req.query.service_longitude ?? req.query.lng ?? req.query.longitude;
    let slots;
    if (geofence_id || (lat != null && lng != null)) {
      const elig = require('../services/dispatchEligibility');
      const cfg = await require('../services/gardenerPolicy.service').getPolicy();
      const base = { id: null, geofence_id: geofence_id ? parseInt(geofence_id) : null, service_latitude: lat, service_longitude: lng, booking_type: 'ondemand' };
      if (gardener_id) {
        slots = [];
        for (const s of elig.STANDARD_SLOTS) {
          const r = await elig.checkGardener(parseInt(gardener_id), { ...base, scheduled_date: date, scheduled_time: `${s}:00` }, cfg, 'plan');
          if (!r) slots.push(s);
        }
      } else {
        slots = await elig.openSlots(base, date, cfg);
      }
    } else {
      slots = await checkGardenerAvailabilityInternal(date, gardener_id, geofence_id);
    }
    res.json({
      success: true,
      data: slots,
      no_gardeners_in_zone: noGardenersInZone,
      message: noGardenersInZone ? 'No gardeners are currently serving this area.' : undefined
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ───────────────────────────────────────────────────────────────────────────
// Check if instant on-demand booking is feasible right now in a given zone.
// Returns the configured ETA + whether any gardener is free to start "now".
// ───────────────────────────────────────────────────────────────────────────
exports.checkInstantAvailability = async (req, res) => {
  try {
    const { geofence_id } = req.query;
    if (!geofence_id) return res.status(400).json({ success: false, message: 'geofence_id is required' });

    const zone = await Geofence.findByPk(geofence_id);
    if (!zone) return res.status(404).json({ success: false, message: 'Zone not found' });

    const etaMinutes = DEFAULT_INSTANT_ETA_MINUTES;

    // Today + (now + eta) in HH:mm — the slot we'd assign. Computed in IST so it
    // matches createBooking and the IST-stored booking timestamps.
    const target = nowIST().add(etaMinutes, 'minutes');
    const targetDate = target.format('YYYY-MM-DD');
    const targetTime = target.format('HH:mm');

    const zoneAssignments = await GardenerZone.findAll({ where: { geofence_id }, attributes: ['gardener_id'] });
    const zoneGardenerIds = zoneAssignments.map(gz => gz.gardener_id);
    if (zoneGardenerIds.length === 0) {
      return res.json({ success: true, data: { available: false, reason: 'no_gardeners_in_zone', eta_minutes: etaMinutes } });
    }

    const candidates = await GardenerProfile.findAll({
      where: { user_id: { [Op.in]: zoneGardenerIds }, is_available: true },
      include: [{ model: User, as: 'user', where: { is_active: true, is_approved: true, role: 'gardener' } }]
    });

    let freeCount = 0;
    for (const c of candidates) {
      const conflicts = await Booking.findAll({
        where: {
          gardener_id: c.user_id,
          scheduled_date: targetDate,
          status: { [Op.notIn]: ['cancelled', 'failed', 'completed'] }
        },
        attributes: ['scheduled_time']
      });
      const targetM = moment(targetTime, 'HH:mm');
      const isFree = !conflicts.some(b => Math.abs(targetM.diff(moment(b.scheduled_time, 'HH:mm:ss'), 'minutes')) < 120);
      if (isFree) freeCount++;
    }

    res.json({
      success: true,
      data: {
        available: freeCount > 0,
        eta_minutes: etaMinutes,
        gardener_count: freeCount,
        reason: freeCount > 0 ? null : 'no_free_gardeners',
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Generate booking number
const genBookingNumber = () => `GKM${Date.now().toString().slice(-8)}`;

// Generate 4-digit OTP for visit
const genVisitOTP = () => Math.floor(1000 + Math.random() * 9000).toString();

// Create booking (on-demand)
exports.createBooking = async (req, res) => {
  try {
    let {
      zone_id, geofence_id, scheduled_date, scheduled_time,
      service_address, service_latitude, service_longitude,
      flat_no, building, area, landmark, city, state, pincode,
      plant_count, plan_id, customer_notes, preferred_gardener_id, payment_method,
      is_instant, coupon_code, vermicompost_kg, expected_total
    } = req.body;

    // Instant booking — server-side computes the slot. The client cannot pick
    // the time. ETA is currently a flat default; will be distance-based later.
    // NOTE: compute in IST (+05:30). The server process runs in UTC, so a bare
    // moment() would store the slot 5h30m behind wall-clock (a 14:22 IST booking
    // would show "09:42"). The DB connection already stores timestamps in IST,
    // so the slot must match.
    if (is_instant) {
      const target = nowIST().add(DEFAULT_INSTANT_ETA_MINUTES, 'minutes');
      scheduled_date = target.format('YYYY-MM-DD');
      scheduled_time = target.format('HH:mm');
    } else {
      if (!scheduled_date) {
        return res.status(400).json({ success: false, message: 'scheduled_date is required for scheduled bookings' });
      }
    }

    // Auto-save address to user profile
    const addressCtrl = require('./address.controller');
    await addressCtrl.smartSaveAddress(req.user.id, {
      flat_no, building, area, landmark, city, state, pincode,
      latitude: service_latitude, longitude: service_longitude,
      label: building || area || 'Home'
    });

    const activeZoneId = geofence_id || zone_id;
    // The service zone (resolved from the address's map location) decides the
    // price list. An unknown or switched-off zone never borrows another
    // zone's prices.
    const zone = activeZoneId ? await Geofence.findByPk(activeZoneId) : null;
    if (!zone || !zone.is_active) {
      return res.status(404).json({ success: false, code: 'ZONE_NOT_SERVICEABLE', message: "We don't serve this address yet. Please choose a supported service area or contact support." });
    }
    const surge = parseFloat(zone.surge_multiplier) || 1.0; // logged only (not a price input)

    // ── One-time service pricing (services/oneTimePricing.js) ────────────────
    // plant_count is the EXACT number of plants (minimum 10 — older clients
    // send 0 for "up to 10", which prices as 10). Zone base price covers the
    // first 10; each interval's per-plant rate applies only to the plants in
    // that interval; rounded to the nearest rupee once. Vermicompost and
    // admin surcharges are separate lines. The server is authoritative.
    const pricingEngine = require('../services/oneTimePricing');
    const zonePricing = pricingEngine.zonePricing(zone);
    const totalPlants = Math.max(pricingEngine.MIN_PLANTS, parseInt(plant_count) || 0);
    const serviceDate = scheduled_date || pricingEngine.todayIST();

    // (Wallet balance is checked authoritatively inside the transaction below,
    //  against the full GST-inclusive total with the user row locked.)

    // Admin-blocked day: refuse even if an (old) client offered the date.
    {
      const blockedDates = require('../services/blockedDates.service');
      const blockedDay = await blockedDates.isDateBlocked(req.body.scheduled_date);
      if (blockedDay) {
        return res.status(400).json({ success: false, message: blockedDates.blockedMessage(blockedDay) });
      }
    }

    // Calculate addon total before creating booking
    const { addons } = req.body;
    let addonTotal = 0;
    let resolvedAddons = [];
    if (Array.isArray(addons) && addons.length > 0) {
      const addonIds = addons.map(a => a.addon_id).filter(Boolean);
      const addonServices = await AddOnService.findAll({ where: { id: addonIds, is_active: true } });
      resolvedAddons = addonServices.map(svc => {
        const req_addon = addons.find(a => Number(a.addon_id) === Number(svc.id));
        const qty = (req_addon && req_addon.quantity) || 1;
        addonTotal += parseFloat(svc.price) * qty;
        return { addon_id: svc.id, quantity: qty, price: parseFloat(svc.price) };
      });
    }

    let quote;
    try {
      quote = pricingEngine.buildQuote({
        pricing: zonePricing,
        plantCount: totalPlants,
        vermicompostKg: vermicompost_kg,
        surcharges: await pricingEngine.getActiveSurcharges(),
        date: serviceDate,
        addonTotal,
      });
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json({ success: false, message: e.message });
      throw e;
    }
    if (!quote.ok) {
      return res.status(400).json({
        success: false,
        code: 'CUSTOM_QUOTE',
        max_plants: quote.max_plants,
        message: `For more than ${quote.max_plants} plants we prepare a custom quote — please contact us on WhatsApp at +91 96437 01701.`,
      });
    }
    const baseAmount = quote.service.amount; // gardening service charge (pre-GST)

    // GST is added on top per rate: 18% on the service + add-ons + surcharges,
    // 5% on vermicompost (HSN 3101 fertilizer). total_amount is GST-inclusive;
    // the tax invoice derives the tax split from it.
    const preGstBase = quote.subtotal;
    let grandTotal = quote.total;

    // ── Discount coupon (scope 'booking') ───────────────────────────────────
    // Validated against the pre-GST base (min-order + percentage math), then
    // subtracted from the GST-inclusive total — same as shop orders. The usage
    // slot is claimed atomically inside the transaction below.
    let discountAmount = 0;
    let appliedCoupon = null;
    if (coupon_code && String(coupon_code).trim()) {
      const { validateCoupon } = require('../utils/coupon');
      const result = await validateCoupon(coupon_code, preGstBase, 'booking');
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.reason || 'Coupon could not be applied' });
      }
      discountAmount = result.discount;
      appliedCoupon = result.coupon;
      grandTotal = Math.max(0, Math.round((grandTotal - discountAmount) * 100) / 100);
    }

    // The customer must see the final amount before paying. Current website /
    // app builds send the total they displayed; if prices changed meanwhile
    // (zone switch, new surcharge, rate update) refuse with the fresh quote so
    // they can review it. (Older builds don't send expected_total.)
    if (expected_total !== undefined && expected_total !== null && expected_total !== '' &&
        Math.abs(Number(expected_total) - grandTotal) > 1) {
      return res.status(409).json({
        success: false,
        code: 'PRICE_CHANGED',
        message: `The price for this visit has been updated to ₹${grandTotal.toFixed(0)}. Please review the new total and confirm again.`,
        data: { ...quote, discount_amount: discountAmount, total: grandTotal },
      });
    }

    // ── Gardener assignment + booking creation are done inside a single DB
    // transaction so two simultaneous bookings can't grab the same gardener for
    // an overlapping slot (double-book race). We lock each candidate gardener's
    // profile row FOR UPDATE before checking their slot, so concurrent requests
    // targeting the same gardener serialize — the second one waits for the first
    // to commit, then sees the just-created booking in its conflict check.
    // ── Server-side slot recheck (One-Time spec §4/§7) ───────────────────────
    // A preferred gardener who is free takes the job directly; otherwise at
    // least one eligible gardener must be free at that date/time (dispatch
    // eligibility + daily capacity), or the slot is refused with alternatives.
    const elig = require('../services/dispatchEligibility');
    const policyCfg = await require('../services/gardenerPolicy.service').getPolicy();
    const slotProbe = {
      id: null, booking_type: 'ondemand', scheduled_date, scheduled_time: scheduled_time ? String(scheduled_time) : null,
      geofence_id: activeZoneId, zone_id: activeZoneId, service_latitude, service_longitude, extra_time_minutes: 0,
    };
    let preferredOk = false;
    if (preferred_gardener_id) {
      const inZone = await GardenerZone.findOne({ where: { gardener_id: preferred_gardener_id, geofence_id: activeZoneId } });
      preferredOk = !!inZone && !(await elig.checkGardener(parseInt(preferred_gardener_id), slotProbe, policyCfg, 'plan'));
    }
    if (!preferredOk) {
      const slot = await elig.slotOpen(slotProbe, policyCfg);
      if (!slot.open) {
        const alternatives = await elig.slotAlternatives(slotProbe, policyCfg);
        return res.status(409).json({
          success: false,
          code: 'SLOT_UNAVAILABLE',
          message: 'No gardener is free at this time. Please choose another slot.',
          data: { alternatives },
        });
      }
    }

    let gardener_id = null;
    let booking;
    try {
      booking = await sequelize.transaction(async (t) => {
        // Helper: lock the gardener's profile row, then check they're free at the
        // requested date/time (2-hr window). The lock is what serializes racers.
        // Same rules as dispatch: overlap + travel buffer, hours, leave, capacity.
        const isGardenerFreeAtSlot = async (gId) => {
          await GardenerProfile.findOne({ where: { user_id: gId }, transaction: t, lock: t.LOCK.UPDATE });
          return !(await elig.checkGardener(parseInt(gId), slotProbe, policyCfg, 'plan', { transaction: t }));
        };

        // 1. Try preferred gardener first (must be in zone and free)
        if (preferred_gardener_id) {
          const inZone = await GardenerZone.findOne({ where: { gardener_id: preferred_gardener_id, geofence_id: activeZoneId }, transaction: t });
          const g = inZone ? await GardenerProfile.findOne({ where: { user_id: preferred_gardener_id, is_available: true }, transaction: t }) : null;
          if (g && await isGardenerFreeAtSlot(preferred_gardener_id)) gardener_id = preferred_gardener_id;
        }

        // 2. No preferred gardener (or they're busy): the booking is created
        // unassigned and the wave dispatch engine offers it to ranked gardeners
        // who accept it themselves (Dispatch Spec, 15 Dec ruling). We only
        // sanity-check that the zone has gardeners at all.
        if (!gardener_id) {
          const zoneGardenerCount = await GardenerZone.count({ where: { geofence_id: activeZoneId }, transaction: t });
          if (zoneGardenerCount === 0) {
            const e = new Error('No gardeners are available in your area. Please try again later or contact support.');
            e.httpStatus = 400;
            throw e;
          }
        }

        // Wallet payment: ensure sufficient ledger balance BEFORE creating the
        // booking (the debit below re-checks atomically under row locks).
        if (payment_method === 'wallet') {
          const walletService = require('../services/wallet.service');
          const balance = (await walletService.balancePaise(req.user.id, { transaction: t })) / 100;
          if (balance < grandTotal) {
            const e = new Error(`Insufficient wallet balance. This booking needs ₹${grandTotal.toFixed(0)} but your wallet has ₹${balance.toFixed(0)}.`);
            e.httpStatus = 400;
            throw e;
          }
        }

        // Atomically claim one coupon redemption. The conditional WHERE closes
        // the race where two concurrent bookings both pass the limit check.
        if (appliedCoupon) {
          const [updateRes] = await sequelize.query(
            'UPDATE coupons SET usage_count = usage_count + 1 WHERE id = :id AND (usage_limit IS NULL OR usage_count < usage_limit)',
            { replacements: { id: appliedCoupon.id }, transaction: t }
          );
          if ((updateRes?.affectedRows ?? 0) === 0) {
            const e = new Error('This coupon has just reached its usage limit. Please remove it and try again.');
            e.httpStatus = 400;
            throw e;
          }
        }

        const otp = genVisitOTP();
        const created = await Booking.create({
          booking_number: genBookingNumber(),
          customer_id: req.user.id,
          gardener_id,
          zone_id: activeZoneId,
          geofence_id: activeZoneId, // Map the selected geofence ID
          booking_type: 'ondemand',
          is_instant: !!is_instant,
          status: gardener_id ? 'assigned' : 'pending',
          assigned_at: gardener_id ? new Date() : null,
          scheduled_date,
          scheduled_time,
          otp,
          service_address,
          service_latitude,
          service_longitude,
          plant_count: totalPlants,   // exact plants to be serviced (min 10)
          extra_plants: 0,            // set later only if the gardener finds more plants at the visit
          base_amount: baseAmount,    // gardening service charge (pre-GST)
          vermicompost_kg: quote.vermicompost ? quote.vermicompost.kg : null,
          vermicompost_amount: quote.vermicompost ? quote.vermicompost.amount : 0,
          surcharge_amount: quote.surcharge_total,
          surcharge_details: quote.surcharges.length ? quote.surcharges : null,
          pricing_snapshot: pricingEngine.pricingSnapshot(zonePricing, quote),
          total_amount: grandTotal,
          coupon_code: appliedCoupon ? appliedCoupon.code : null,
          discount_amount: discountAmount,
          customer_notes,
          payment_status: payment_method === 'wallet' ? 'paid' : 'pending'
        }, { transaction: t });

        // Create BookingAddOn records
        if (resolvedAddons.length > 0) {
          await BookingAddOn.bulkCreate(resolvedAddons.map(a => ({ booking_id: created.id, ...a })), { transaction: t });
        }

        // Deduct from the wallet ledger if wallet payment (full total incl. addons).
        // Throws httpStatus 400 if the balance changed since the pre-check.
        if (payment_method === 'wallet') {
          const walletService = require('../services/wallet.service');
          await walletService.debit(req.user.id, Math.round(grandTotal * 100), {
            purposeType: 'booking', purposeId: created.id,
            note: `Paid for booking ${created.booking_number}`,
            transaction: t,
          });
          await User.increment({ total_spent: grandTotal }, { where: { id: req.user.id }, transaction: t });
        }

        return created;
      });
    } catch (txErr) {
      // Assignment/wallet failures throw a controlled httpStatus; surface them as-is.
      if (txErr.httpStatus) {
        const body = { success: false, message: txErr.message };
        if (txErr.noInstantSlot) body.no_instant_slot = true;
        return res.status(txErr.httpStatus).json(body);
      }
      throw txErr; // unexpected → bubble to the outer catch (500)
    }

    // Log booking creation
    await logBookingEvent(booking.id, 'created', req.user.id, 'customer', { zone_id: activeZoneId, payment_method: payment_method || 'online', surge_multiplier: surge, ...(appliedCoupon ? { coupon_code: appliedCoupon.code, discount_amount: discountAmount } : {}) }, `Booking ${booking.booking_number} created`);
    if (gardener_id) {
      await logBookingEvent(booking.id, 'assigned', null, 'system', { gardener_id }, 'Auto-assigned to gardener');
    }

    // Wave dispatch: wallet bookings are paid right now, so unassigned ones go
    // to the offer engine immediately. Online bookings are dispatched from
    // fulfillEntity once Razorpay confirms the payment.
    if (!gardener_id && payment_method === 'wallet') {
      require('../services/dispatch.service').startDispatch(booking.id)
        .catch(e => console.error('[dispatch] start after wallet booking failed:', e.message));
    }

    // Notify finance for wallet bookings (paid immediately). Online (Razorpay)
    // bookings are reported from fulfillEntity once payment is verified, so they
    // are NOT emailed here to avoid duplicates / reporting unpaid bookings.
    if (payment_method === 'wallet') {
      require('../services/financeMail').notifyBooking(booking.id, 'Wallet');
      // Paid in full → cashback applies exactly as for an online payment.
      require('../services/wallet.service').awardCashback(req.user.id, grandTotal, 'booking', booking.id);
      // Confirmation + gardener alerts go out only once the booking is paid:
      // now for wallet, from fulfillEntity for online payments.
      await announceBooking(booking.id);
    }

    const out = booking.get({ plain: true });
    out.price_breakdown = {
      plants: quote.plants,
      service_amount: quote.service.amount,
      vermicompost: quote.vermicompost,
      addon_total: quote.addon_total,
      surcharges: quote.surcharges,
      surcharge_total: quote.surcharge_total,
      subtotal: quote.subtotal,
      gst_amount: quote.gst_amount,
      discount_amount: discountAmount,
      total: grandTotal,
    };
    res.status(201).json({ success: true, message: 'Booking created', data: out });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// "Booking confirmed" messages to the customer, the admin alert, and — when a
// preferred gardener was assigned — the gardener's "New job" alert. Called
// only once the booking is PAID (wallet at creation; online from
// payment.controller fulfillEntity), so abandoned payments never notify.
async function announceBooking(bookingId) {
  try {
    const booking = await Booking.findByPk(bookingId);
    if (!booking) return;
    const customer = await User.findByPk(booking.customer_id);
    if (!customer) return;
    const { scheduled_date, scheduled_time, service_address, gardener_id } = booking;
    const notificationService = require('../services/notification.service');

    await sendWhatsApp(customer.phone, templates.bookingConfirmed(customer.name, scheduled_date, scheduled_time || 'Morning'));
    await notificationService.notifyUser(customer.id, {
      title: '🌿 Booking Confirmed',
      body: `Your booking ${booking.booking_number} for ${scheduled_date} has been confirmed.`,
      type: 'success',
      data: { booking_id: booking.id }
    });
    await notificationService.notifyAdmins({
      title: '🌿 New On-Demand Booking',
      body: `Booking ${booking.booking_number} received from ${customer.name} for ${scheduled_date}.`,
      type: 'info',
      data: { booking_id: booking.id }
    });

    if (gardener_id && booking.status === 'assigned') {
      const g = await User.findByPk(gardener_id);
      if (customer.fcm_token) await notify.bookingAssigned(customer.fcm_token, booking.booking_number, g?.name || 'Gardener');
      await notificationService.notifyUser(customer.id, {
        title: '👨‍🌾 Gardener Assigned',
        body: `${g?.name || 'A gardener'} has been assigned to your booking ${booking.booking_number}.`,
        type: 'info',
        data: { booking_id: booking.id, gardener_name: g?.name }
      });
      if (g?.fcm_token) await notify.newJobAssigned(g.fcm_token, booking.booking_number, service_address, scheduled_date);
      await notificationService.notifyUser(gardener_id, {
        title: '💼 New Job Assigned',
        body: `You have been assigned a new job ${booking.booking_number} at ${service_address}.`,
        type: 'info',
        data: { booking_id: booking.id }
      });
    }
  } catch (e) {
    console.error('[booking] announce failed:', e.message);
  }
}
exports.announceBooking = announceBooking;

// Get customer bookings
exports.getMyBookings = async (req, res) => {
  try {
    const { status, page = 1, limit = 10 } = req.query;
    const where = { customer_id: req.user.id };
    if (status) where.status = status;

    const { count, rows } = await Booking.findAndCountAll({
      where,
      include: [
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone', 'profile_image'], include: [{ model: GardenerProfile, as: 'gardenerProfile', attributes: ['rating', 'total_jobs'] }] },
        { model: ServiceZone, as: 'zone', attributes: ['name', 'city'] }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit
    });

    res.json({ success: true, data: { bookings: rows, total: count, page: parseInt(page), pages: Math.ceil(count / limit) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};



// Get booking detail
exports.getBookingDetail = async (req, res) => {
  try {
    const booking = await Booking.findOne({
      where: { id: req.params.id },
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'profile_image'] },
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone', 'profile_image'], include: [{ model: GardenerProfile, as: 'gardenerProfile' }] },
        { model: ServiceZone, as: 'zone' },
        { model: BookingTracking, as: 'tracking', order: [['created_at', 'DESC']], limit: 1, separate: true },
        { model: BookingAddOn, as: 'addons', include: [{ model: AddOnService, as: 'addon' }] },
        { model: BookingTimeAddon, as: 'timeAddons' },
        { model: Geofence, as: 'geofenceRef', attributes: ['id', 'name', 'visit_minutes', 'time_addon_minutes', 'time_addon_price'] }
      ]
    });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    // Access: the booking's customer, its assigned gardener, admins, supervisors,
    // and panel roles with bookings view. Everyone else gets a 404 so booking
    // ids can't be probed.
    const access = await bookingAccess(req.user, booking);
    if (!access) return res.status(404).json({ success: false, message: 'Booking not found' });

    const data = booking.toJSON();
    if (access !== 'staff') {
      // Customers and gardeners see only the other party's public details:
      // never the gardener's bank, ID-proof or salary fields.
      if (data.gardener) {
        const gp = data.gardener.gardenerProfile;
        data.gardener.gardenerProfile = gp ? pickPublicGardenerProfile(gp) : gp;
      }
    }
    // The visit OTP is the customer's to share on arrival — the gardener must
    // never receive it from the API.
    if (access === 'gardener') {
      delete data.otp;
      // Decision 5: the customer's number is visible to the gardener only while
      // the visit is live (accepted → in progress), hidden again once closed.
      if (data.customer && !GARDENER_CONTACT_STATUSES.includes(data.status)) data.customer.phone = null;
    }
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Who may read a booking: 'customer' | 'gardener' | 'staff' | null.
async function bookingAccess(user, booking) {
  if (!user) return null;
  if (booking.customer_id === user.id) return 'customer';
  if (booking.gardener_id && booking.gardener_id === user.id) return 'gardener';
  if (user.role === 'admin' || user.role === 'supervisor') return 'staff';
  const rbac = require('../services/rbac.service');
  if (rbac.PANEL_ROLES.includes(user.role)) {
    const matrix = await rbac.getMatrix();
    if (rbac.can(user, 'bookings', 'view', matrix)) return 'staff';
  }
  return null;
}
exports.bookingAccess = bookingAccess;

const PUBLIC_GARDENER_PROFILE_FIELDS = ['id', 'user_id', 'rating', 'total_ratings', 'experience_years', 'bio',
  'specializations', 'total_jobs', 'completed_jobs', 'is_available', 'profile_image', 'current_latitude',
  'current_longitude', 'last_location_update'];
function pickPublicGardenerProfile(gp) {
  const out = {};
  for (const k of PUBLIC_GARDENER_PROFILE_FIELDS) if (gp[k] !== undefined) out[k] = gp[k];
  return out;
}

// ───────────────────────────────────────────────────────────────────────────
// Customer: request a TIME ADDON on an on-demand booking.
// Each call adds one block of `time_addon_minutes` at `time_addon_price`,
// both configured per geofence/zone by the admin. Block size defaults to 30.
// ───────────────────────────────────────────────────────────────────────────
exports.requestTimeAddon = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const blocks = Math.max(1, parseInt(req.body.blocks) || 1); // allow buying N blocks at once

    const booking = await Booking.findByPk(bookingId);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.customer_id !== req.user.id) return res.status(403).json({ success: false, message: 'Not your booking' });
    if (booking.booking_type !== 'ondemand') return res.status(400).json({ success: false, message: 'Time addons are only available for on-demand visits' });

    // Customer can only add time AFTER they've shared the OTP and the visit has started.
    if (booking.status !== 'in_progress' || !booking.otp_verified) {
      return res.status(400).json({ success: false, message: 'Extra time can only be added after the gardener has started the visit (OTP verified).' });
    }

    // Resolve zone config (prefer geofence_id, then zone_id)
    const geofence = booking.geofence_id ? await Geofence.findByPk(booking.geofence_id) : null;
    if (!geofence) return res.status(400).json({ success: false, message: 'No service zone found for this booking' });

    const minutesPerBlock = parseInt(geofence.time_addon_minutes) || 30;
    const pricePerBlock = parseFloat(geofence.time_addon_price);
    if (!pricePerBlock || pricePerBlock <= 0) {
      return res.status(400).json({ success: false, message: 'Time addon is not configured for this zone. Please contact support.' });
    }

    const minutes = minutesPerBlock * blocks;
    const amount = pricePerBlock * blocks;

    const addon = await BookingTimeAddon.create({
      booking_id: booking.id,
      minutes,
      amount,
      requested_by: req.user.id,
      status: 'accepted',         // auto-accepted — customer-initiated
      payment_status: 'pending',  // settled at visit completion / via existing payment flow
    });

    await booking.update({
      extra_time_minutes: (booking.extra_time_minutes || 0) + minutes,
      extra_time_amount: parseFloat(booking.extra_time_amount || 0) + amount,
      total_amount: parseFloat(booking.total_amount || 0) + amount,
    });

    await logBookingEvent(booking.id, 'time_addon', req.user.id, 'customer',
      { minutes, amount, blocks },
      `Customer added ${minutes} mins (+₹${amount}) to the visit`);

    // Notify gardener
    if (booking.gardener_id) {
      try {
        const notificationService = require('../services/notification.service');
        await notificationService.notifyUser(booking.gardener_id, {
          title: '⏱️ Extra time requested',
          body: `Customer extended the visit by ${minutes} mins (+₹${amount}).`,
          type: 'info',
          data: { booking_id: booking.id, minutes, amount }
        });
        const gardener = await User.findByPk(booking.gardener_id);
        if (gardener?.fcm_token) {
          await notify.custom?.(gardener.fcm_token, '⏱️ Extra time requested',
            `Customer added ${minutes} mins (+₹${amount}) to booking ${booking.booking_number}`);
        }
      } catch (_) {}
    }

    res.status(201).json({
      success: true,
      message: `Added ${minutes} minutes (+₹${amount})`,
      data: {
        addon,
        booking: {
          id: booking.id,
          extra_time_minutes: booking.extra_time_minutes,
          extra_time_amount: booking.extra_time_amount,
          total_amount: booking.total_amount
        }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getTimeAddons = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const booking = await Booking.findByPk(bookingId);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    // Only customer, assigned gardener, or admin/supervisor can read
    const role = req.user.role;
    const isAuthed = role === 'admin' || role === 'business' || role === 'supervisor'
      || booking.customer_id === req.user.id
      || booking.gardener_id === req.user.id;
    if (!isAuthed) return res.status(403).json({ success: false, message: 'Not authorized' });

    const addons = await BookingTimeAddon.findAll({
      where: { booking_id: bookingId },
      order: [['created_at', 'ASC']]
    });

    let blockMinutes = 30, blockPrice = 0;
    if (booking.geofence_id) {
      const g = await Geofence.findByPk(booking.geofence_id);
      if (g) { blockMinutes = parseInt(g.time_addon_minutes) || 30; blockPrice = parseFloat(g.time_addon_price) || 0; }
    }

    res.json({
      success: true,
      data: {
        addons,
        config: { block_minutes: blockMinutes, block_price: blockPrice, configured: blockPrice > 0 },
        totals: {
          extra_time_minutes: booking.extra_time_minutes || 0,
          extra_time_amount: parseFloat(booking.extra_time_amount || 0)
        }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Verify OTP to start visit
exports.verifyVisitOtp = async (req, res) => {
  try {
    const { booking_id, otp } = req.body;
    const booking = await Booking.findByPk(booking_id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.gardener_id !== req.user.id) return res.status(403).json({ success: false, message: 'Not your booking' });
    if (booking.status !== 'arrived') return res.status(400).json({ success: false, message: 'Please mark yourself as arrived at the location first' });
    if (booking.otp !== otp) return res.status(400).json({ success: false, message: 'Invalid OTP. Please ask the customer to check their notification.' });

    await booking.update({ otp_verified: true, otp_verified_at: new Date(), status: 'in_progress', started_at: new Date() });

    await logBookingEvent(booking.id, 'otp_accepted', req.user.id, 'gardener', null, 'OTP verified, service started');

    const customer = await User.findByPk(booking.customer_id);
    await sendWhatsApp(customer.phone, `🌿 *GharKaMali*\nYour garden service has started! Estimated completion: 1-2 hours.`);

    res.json({ success: true, message: 'Visit started', data: booking });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Gardener: Update job status
exports.updateBookingStatus = async (req, res) => {
  try {
    const { booking_id, status, gardener_notes, extra_plants, latitude, longitude } = req.body;
    const booking = await Booking.findByPk(booking_id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.gardener_id !== req.user.id) return res.status(403).json({ success: false, message: 'Not your booking' });

    // Visit flow is fixed: assigned → en_route → arrived → (customer OTP via
    // /bookings/verify-otp) → in_progress → completed. A visit can only be
    // completed after the OTP started it; 'failed' only before it started.
    const FROM = {
      en_route: ['assigned'],
      arrived: ['assigned', 'en_route'],
      completed: ['in_progress'],
      failed: ['assigned', 'en_route', 'arrived'],
    };
    if (!FROM[status]) {
      return res.status(400).json({ success: false, message: `Invalid status. Use one of: ${Object.keys(FROM).join(', ')}` });
    }
    if (status === 'completed' && booking.status === 'completed') {
      return res.status(409).json({ success: false, message: 'Booking is already completed' });
    }
    if (!FROM[status].includes(booking.status)) {
      const msg = status === 'completed'
        ? 'Verify the customer OTP to start the visit before completing it'
        : `Can't mark this visit ${status.replace('_', ' ')} while it is ${String(booking.status).replace('_', ' ')}`;
      return res.status(409).json({ success: false, message: msg });
    }

    // Handle failed visit (customer unavailable)
    if (status === 'failed') {
      await booking.update({ status: 'failed', gardener_notes: gardener_notes || 'Customer unavailable' });
      const customer = await User.findByPk(booking.customer_id);
      if (customer) {
        await sendWhatsApp(customer.phone, `⚠️ *GharKaMali*\nYour gardener arrived for booking ${booking.booking_number} but couldn't reach you. The visit has been marked failed. Please reschedule or contact support.`);
      }
      return res.json({ success: true, message: 'Booking marked as failed', data: booking });
    }

    const updates = { status };
    const notificationService = require('../services/notification.service');

    if (status === 'en_route') {
      updates.en_route_at = new Date();
      await logBookingEvent(booking.id, 'en_route', req.user.id, 'gardener', null, 'Gardener is on the way');
      const customer = await User.findByPk(booking.customer_id);
      const gardener = await User.findByPk(req.user.id);
      await sendWhatsApp(customer.phone, templates.gardenerEnRoute(customer.name, gardener.name, '15'));
      if (customer.fcm_token) await notify.gardenerEnRoute(customer.fcm_token, gardener.name, booking.booking_number);

      // Real-time
      await notificationService.notifyUser(customer.id, {
        title: '🚚 Gardener En Route',
        body: `${gardener.name} is on the way to your location for booking ${booking.booking_number}.`,
        type: 'info',
        data: { booking_id: booking.id, latitude: gardener.latitude, longitude: gardener.longitude }
      });
    }
    if (status === 'arrived') {
      updates.gardener_arrived_at = new Date();
      // Geo-verified check-in: persist the gardener's arrival position and how
      // far it is from the booking's service coordinates (skipped when either
      // side has no usable coordinates — admin/offline bookings store 0/null).
      const lat = parseFloat(latitude), lng = parseFloat(longitude);
      if (!isNaN(lat) && !isNaN(lng)) {
        updates.checkin_latitude = lat;
        updates.checkin_longitude = lng;
        const sLat = parseFloat(booking.service_latitude), sLng = parseFloat(booking.service_longitude);
        if (lat && lng && sLat && sLng) {
          const { haversineMeters } = require('../utils/geo');
          updates.checkin_distance_m = haversineMeters(lat, lng, sLat, sLng);
        }
      }
      await logBookingEvent(booking.id, 'arrived', req.user.id, 'gardener', updates.checkin_distance_m != null ? { checkin_distance_m: updates.checkin_distance_m } : null, 'Gardener arrived at location');
      await logBookingEvent(booking.id, 'otp_sent', null, 'system', null, 'OTP sent to customer');
      const customer = await User.findByPk(booking.customer_id);
      await sendWhatsApp(customer.phone, templates.gardenerArrived(customer.name, booking.otp));
      if (customer.fcm_token) await notify.gardenerArrived(customer.fcm_token, booking.otp, booking.booking_number);

      // Real-time
      await notificationService.notifyUser(customer.id, {
        title: '📍 Gardener Arrived',
        body: `Your gardener has arrived! Please share the OTP ${booking.otp} to start the service.`,
        type: 'info',
        data: { booking_id: booking.id, otp: booking.otp }
      });
    }

    if (status === 'completed') {
      // Prevent double completion — a second 'completed' would re-notify the
      // customer, double-increment gardener stats and re-consume a subscription visit.
      if (booking.status === 'completed') {
        return res.status(409).json({ success: false, message: 'Booking is already completed' });
      }

      // Server-side proof-of-work: an after photo is mandatory to complete the
      // visit (VisitPhoto type=after, or the legacy after_image upload/column),
      // unless the admin disabled it via SystemSetting 'visit_photos_required' = '0'.
      const photoSetting = await SystemSetting.findOne({ where: { key: 'visit_photos_required' } });
      if (photoSetting?.value !== '0') {
        const hasAfterPhoto = (await VisitPhoto.count({ where: { booking_id: booking.id, type: 'after' } })) > 0
          || !!booking.after_image
          || !!(req.files && req.files.after_image);
        if (!hasAfterPhoto) {
          return res.status(400).json({ success: false, message: 'After photo is required to complete the visit' });
        }
      }

      // Optional checklist gate (visit report spec §14): OFF by default so
      // current app builds keep completing visits; enable via SystemSetting
      // 'visit_checklist_required' = '1' once the checklist UI has rolled out.
      const checklistSetting = await SystemSetting.findOne({ where: { key: 'visit_checklist_required' } });
      if (checklistSetting?.value === '1') {
        const { VisitChecklistResponse } = require('../models');
        const hasChecklist = await VisitChecklistResponse.count({ where: { booking_id: booking.id } });
        if (!hasChecklist) {
          return res.status(400).json({ success: false, message: 'Complete the visit checklist before finishing the visit' });
        }
      }

      updates.completed_at = new Date();

      // Geo-verified check-out position.
      const outLat = parseFloat(latitude), outLng = parseFloat(longitude);
      if (!isNaN(outLat) && !isNaN(outLng)) {
        updates.checkout_latitude = outLat;
        updates.checkout_longitude = outLng;
      }

      if (extra_plants > 0) {
        // Extra plants found at the visit are billed progressively with the
        // SAME rates the customer was quoted (the booking's pricing snapshot;
        // the zone's current table for older bookings): the difference between
        // the service charge for the new total and for the plants booked.
        // Past the last interval its rate continues (a visit can't be refused).
        const pricingEngine = require('../services/oneTimePricing');
        const snap = pricingEngine.parseJson(booking.pricing_snapshot);
        const zoneRow = snap ? null : await Geofence.findByPk(booking.geofence_id || booking.zone_id);
        const rates = snap ? pricingEngine.zonePricing({ id: snap.zone_id, base_price: snap.base_price, plant_rate_intervals: snap.intervals })
                           : pricingEngine.zonePricing(zoneRow || {});
        const charge = (n) => pricingEngine.serviceCharge(n, rates, { extendBeyondMax: true }).amount;
        const booked = Math.max(pricingEngine.MIN_PLANTS, parseInt(booking.plant_count) || 0);
        const found = parseInt(extra_plants, 10) || 0; // multipart sends strings
        const extraAmt = Math.max(0, charge(booked + found) - charge(booked));
        updates.extra_plants = found;
        updates.extra_amount = extraAmt;
        updates.total_amount = parseFloat(booking.total_amount) + extraAmt;
      }

      if (req.files) {
        const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
        if (req.files.before_image) updates.before_image = `${baseUrl}/uploads/work-proof/${req.files.before_image[0].filename}`;
        if (req.files.after_image) updates.after_image = `${baseUrl}/uploads/work-proof/${req.files.after_image[0].filename}`;
      }

      // Parse checklist submitted by gardener
      let checklistDone = [];
      if (req.body.checklist_done) {
        try { checklistDone = JSON.parse(req.body.checklist_done); } catch (_) {}
      }
      if (checklistDone.length > 0 || gardener_notes) {
        updates.gardener_notes = JSON.stringify({ tasks: checklistDone, notes: gardener_notes || null });
      }

      const customer = await User.findByPk(booking.customer_id);
      const finalAmount = updates.total_amount || booking.total_amount;

      // Send visit report via WhatsApp
      await sendWhatsApp(customer.phone, templates.visitReport(customer.name, booking.booking_number, checklistDone, gardener_notes || null));
      await sendWhatsApp(customer.phone, templates.visitCompleted(customer.name, finalAmount));
      if (customer?.fcm_token) await notify.visitCompleted(customer.fcm_token, booking.booking_number, finalAmount);

      // Real-time
      await notificationService.notifyUser(customer.id, {
        title: '✅ Service Completed',
        body: `Your garden service for booking ${booking.booking_number} is complete. Thank you!`,
        type: 'success',
        data: { booking_id: booking.id, total_amount: finalAmount }
      });

      // Update gardener stats
      // Job counters only — gardener PAY is the Policy v1.1 earnings ledger
      // (accrued below), not the customer's booking amount.
      await GardenerProfile.increment({
        total_jobs: 1,
        completed_jobs: 1,
      }, { where: { user_id: req.user.id } });

      if (booking.booking_type === 'subscription' && booking.subscription_id) {
        await Subscription.increment('visits_used', { where: { id: booking.subscription_id } });
      }

      await logBookingEvent(booking.id, 'completed', req.user.id, 'gardener', { total_amount: finalAmount }, 'Service completed');
    }

    await booking.update(updates);

    // Policy v1.1 earnings: job share (commission model) + compost commission
    // accrue once the completed status is persisted. Idempotent, best-effort.
    if (status === 'completed') {
      require('../services/gardenerEarnings.service').accrueForCompletedBooking(booking.id)
        .catch(e => console.error('[earnings] completion accrual failed:', e.message));

      // Lock the visit checklist — the report becomes the customer's proof of
      // service; further edits need an admin reopen (visit report spec §14).
      require('../models').VisitChecklistResponse
        .update({ locked: true }, { where: { booking_id: booking.id } })
        .catch(e => console.error('[visit] checklist lock failed:', e.message));

      // Tell the customer their report is ready (spec §13 notifications).
      require('../services/notification.service').notifyUser(booking.customer_id, {
        title: '📋 Visit Report Ready',
        body: `Your visit report for ${booking.booking_number} is ready — photos, work done and plant health inside.`,
        type: 'info', data: { booking_id: booking.id, report: true }
      }).catch(() => {});
    }

    res.json({ success: true, message: 'Status updated', data: booking });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Rate booking
exports.rateBooking = async (req, res) => {
  try {
    const { booking_id, rating, review, tags } = req.body;
    const booking = await Booking.findByPk(booking_id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.customer_id !== req.user.id) return res.status(403).json({ success: false, message: 'Not your booking' });
    if (booking.status !== 'completed') return res.status(400).json({ success: false, message: 'Can only rate completed bookings' });

    // Optional reason tags (visit report spec §12).
    const VALID_TAGS = ['quality', 'punctuality', 'behaviour', 'cleanliness', 'work_not_completed', 'other'];
    const ratingTags = Array.isArray(tags)
      ? [...new Set(tags.map(t => String(t).toLowerCase()).filter(t => VALID_TAGS.includes(t)))] : null;

    await booking.update({ rating, review, rating_tags: ratingTags?.length ? ratingTags : null, rated_at: new Date() });

    // Low rating → follow-up task for ops (spec §12). Threshold: 3 and below.
    if (rating <= 3) {
      require('../services/notification.service').notifyAdmins({
        title: '⚠️ Low Visit Rating — Follow Up',
        body: `Booking ${booking.booking_number} rated ${rating}★${ratingTags?.length ? ` (${ratingTags.join(', ')})` : ''}. Contact the customer.`,
        type: 'warning', data: { booking_id: booking.id }
      }).catch(() => {});
    }

    // Update gardener rating (ratings excluded on appeal don't count — policy 8.2)
    if (booking.gardener_id) {
      await require('../services/ratingAppeals.service').recomputeProfileRating(booking.gardener_id);
    }

    res.json({ success: true, message: 'Rating submitted', data: booking });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Gardener: get assigned jobs
exports.getGardenerJobs = async (req, res) => {
  try {
    const { status, date } = req.query;
    const where = { gardener_id: req.user.id };
    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      where.status = statuses.length > 1 ? { [Op.in]: statuses } : statuses[0];
    }
    if (date) where.scheduled_date = date;

    const bookings = await Booking.findAll({
      where,
      attributes: { exclude: ['otp'] }, // the visit OTP is the customer's to share
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'profile_image', 'address'] },
        { model: ServiceZone, as: 'zone', attributes: ['name', 'city'] }
      ],
      order: [['scheduled_date', 'ASC'], ['scheduled_time', 'ASC']]
    });

    // Decision 5: customer phone only while the visit is live.
    const data = bookings.map((b) => {
      const row = b.toJSON();
      if (row.customer && !GARDENER_CONTACT_STATUSES.includes(row.status)) row.customer.phone = null;
      return row;
    });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Update gardener location
exports.updateLocation = async (req, res) => {
  try {
    const { latitude, longitude, booking_id } = req.body;
    await GardenerProfile.update({ current_latitude: latitude, current_longitude: longitude, last_location_update: new Date() }, { where: { user_id: req.user.id } });

    if (booking_id) {
      await BookingTracking.create({ booking_id, gardener_id: req.user.id, latitude, longitude });
    }

    res.json({ success: true, message: 'Location updated' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get gardener location for tracking
exports.getGardenerLocation = async (req, res) => {
  try {
    const { booking_id } = req.params;
    const booking = await Booking.findByPk(booking_id);
    if (!booking || booking.customer_id !== req.user.id) return res.status(403).json({ success: false, message: 'Access denied' });

    const profile = await GardenerProfile.findOne({ where: { user_id: booking.gardener_id } });
    res.json({ success: true, data: { latitude: profile?.current_latitude, longitude: profile?.current_longitude, updated_at: profile?.last_location_update } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get booking audit logs
exports.getBookingLogs = async (req, res) => {
  try {
    const { id } = req.params;
    const booking = await Booking.findByPk(id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const access = await bookingAccess(req.user, booking);
    if (!access) return res.status(403).json({ success: false, message: 'Access denied' });

    const logs = await BookingLog.findAll({
      where: { booking_id: id },
      include: [{ model: User, as: 'actor', attributes: ['id', 'name', 'role'], required: false }],
      order: [['created_at', 'ASC']]
    });

    // Older 'otp_sent' rows carried the OTP in their metadata — never hand it
    // to anyone but the customer.
    const data = logs.map((l) => {
      const row = l.toJSON();
      if (access !== 'customer' && row.meta) {
        let meta = row.meta;
        if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = null; } }
        if (meta && typeof meta === 'object' && 'otp' in meta) {
          const { otp, ...rest } = meta;
          row.meta = rest;
        }
      }
      return row;
    });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Cancel booking
exports.cancelBooking = async (req, res) => {
  try {
    const { booking_id, reason } = req.body;
    const booking = await Booking.findByPk(booking_id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!['pending', 'assigned'].includes(booking.status)) {
      return res.status(400).json({ success: false, message: 'Cannot cancel booking in current status' });
    }

    await booking.update({ status: 'cancelled', cancellation_reason: reason });

    // Pull back any dispatch offers still sitting in gardener apps.
    require('../services/dispatch.service').revokeOpenOffers(booking.id)
      .catch(e => console.error('[dispatch] revoke on cancel failed:', e.message));

    await logBookingEvent(booking.id, 'cancelled', req.user.id, req.user.role, { reason }, `Booking cancelled: ${reason || 'No reason'}`);

    if (booking.gardener_id) {
      await GardenerProfile.increment({ cancelled_jobs: 1 }, { where: { user_id: booking.gardener_id } });
    }

    // Notifications (best-effort; never fail the cancellation)
    (async () => {
      try {
        const notificationService = require('../services/notification.service');
        const reasonText = reason || 'No reason provided';

        // Assigned gardener loses the job
        if (booking.gardener_id) {
          const gardener = await User.findByPk(booking.gardener_id, { attributes: ['id', 'fcm_token'] });
          if (gardener?.fcm_token) {
            await notify.jobCancelled(gardener.fcm_token, booking.booking_number, reasonText);
          }
          await notificationService.notifyUser(booking.gardener_id, {
            title: '❌ Job Cancelled',
            body: `Booking ${booking.booking_number} has been cancelled. Reason: ${reasonText}`,
            type: 'warning',
            data: { booking_id: booking.id, booking_number: booking.booking_number, reason: reasonText }
          });
        }

        // Customer gets a cancellation confirmation
        const customer = await User.findByPk(booking.customer_id, { attributes: ['id', 'fcm_token'] });
        if (customer?.fcm_token) {
          await notify.bookingCancelled(customer.fcm_token, booking.booking_number);
        }
        await notificationService.notifyUser(booking.customer_id, {
          title: 'Booking Cancelled',
          body: `Your booking ${booking.booking_number} has been cancelled. Reason: ${reasonText}`,
          type: 'info',
          data: { booking_id: booking.id, booking_number: booking.booking_number, reason: reasonText }
        });
      } catch (e) { console.error('[cancelBooking] notify failed:', e.message); }
    })();

    res.json({ success: true, message: 'Booking cancelled' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
