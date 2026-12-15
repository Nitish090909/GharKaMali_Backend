// ─── RATINGS, WARNINGS & APPEALS (Gardener Policy v1.1 §8) ───────────────────
//
// 8.1  Month-end check on the 90-day average (needs >= min_ratings reviews):
//        4.00+          → no action
//        below 4.00     → FIRST month: written warning (valid 90 days), no
//                         deduction. NEXT consecutive month still below, with a
//                         valid warning on file → deduct 2% (3.50–3.99) or
//                         3% (below 3.50), capped at cap_pct.
// 8.2  Ratings upheld on appeal as disputed / abusive / unrelated are excluded
//      from the average (Booking.rating_excluded) — kept on record.
// 8.3  The gardener may appeal within appeal_days (7) of the rating or of the
//      statement carrying the deduction. An UNINVOLVED reviewer (not the
//      gardener, not their supervisor) decides within appeal_days with a
//      reason. The deducted amount is held meanwhile: an upheld deduction
//      appeal refunds it (onto the unpaid statement, or the next one).
//      Undecided appeals past their deadline are escalated to admins daily
//      and stay held (founder ruling, 15 Dec 2026).
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const moment = require('moment');
const {
  Booking, GardenerProfile, GardenerStatement, GardenerEarning, RatingWarning, RatingAppeal, User, sequelize,
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST, todayIST } = require('../utils/time');

const WARNING_VALID_DAYS = 90;
const CATEGORIES = ['abusive', 'unrelated', 'incorrect', 'other'];
const CATEGORY_LABEL = {
  abusive: 'Abusive or offensive',
  unrelated: 'Not about my work (price, app, timing set by GharKaMali…)',
  incorrect: 'Factually wrong',
  other: 'Other',
};

const httpError = (status, message) => Object.assign(new Error(message), { status });
const appealDays = (cfg) => Number(cfg.rating?.appeal_days) || 7;
const addDaysDate = (d, n) => new Date(new Date(d).getTime() + n * 86400000);
const notify = (userId, payload) =>
  require('./notification.service').notifyUserEverywhere(userId, payload).catch((e) => console.error('[ratings] notify failed:', e.message));
const notifyOps = (payload) => require('./notification.service').notifyAdmins(payload).catch(() => {});

// ─── Averages ────────────────────────────────────────────────────────────────
// 90-day window used by the month-end check (excluded ratings left out).
async function ratingWindow(gardenerId, cfg) {
  const since = nowIST().clone().subtract(cfg.rating.window_days || 90, 'days').toDate();
  const rows = await Booking.findAll({
    where: {
      gardener_id: gardenerId, status: 'completed', rating_excluded: false,
      rating: { [Op.ne]: null }, rated_at: { [Op.gte]: since },
    },
    attributes: ['rating'], raw: true,
  });
  if (!rows.length) return { avg: null, count: 0 };
  const avg = rows.reduce((s, r) => s + r.rating, 0) / rows.length;
  return { avg: Math.round(avg * 100) / 100, count: rows.length };
}

// The all-time rating shown on the gardener's profile (excluded ones left out).
async function recomputeProfileRating(gardenerId) {
  const rows = await Booking.findAll({
    where: { gardener_id: gardenerId, rating: { [Op.ne]: null }, rating_excluded: false },
    attributes: ['rating'], raw: true,
  });
  const avg = rows.length ? rows.reduce((s, r) => s + r.rating, 0) / rows.length : 5;
  await GardenerProfile.update({ rating: avg.toFixed(2) }, { where: { user_id: gardenerId } });
  return Math.round(avg * 100) / 100;
}

async function activeWarning(gardenerId, asOf = todayIST()) {
  return RatingWarning.findOne({
    where: { gardener_id: gardenerId, valid_until: { [Op.gte]: asOf } },
    order: [['valid_until', 'DESC']],
  });
}

// ─── 8.1 Month-end assessment (called from statement generation) ─────────────
// Decides the action for `period`; does NOT write anything. `basePaise` is the
// deduction base (8.3 / 12f): the month's base pay + commissions + overtime
// (net of refund/compost reversals) — never referral, petrol, tips or adjustments.
async function assessMonth(gardenerId, period, basePaise, cfg) {
  const { avg, count } = await ratingWindow(gardenerId, cfg);
  const r = cfg.rating;
  const out = { avg, count, action: 'none', band: null, pct: 0, amount_paise: 0 };
  if (avg == null || count < (r.min_ratings || 10) || avg >= r.warn_threshold) return out;

  out.band = avg < r.low_threshold ? 'low' : 'mid';
  const prevPeriod = moment(`${period}-01`).subtract(1, 'month').format('YYYY-MM');
  const prev = await GardenerStatement.findOne({ where: { gardener_id: gardenerId, period: prevPeriod } });
  const prevBelow = !!prev && prev.rating_avg != null && (prev.rating_count || 0) >= (r.min_ratings || 10)
    && parseFloat(prev.rating_avg) < r.warn_threshold;
  const warning = prevBelow ? await activeWarning(gardenerId) : null;

  if (prevBelow && warning) {
    if (basePaise > 0) {
      const pct = Math.min(out.band === 'low' ? r.deduct_low_pct : r.deduct_mid_pct, r.cap_pct || 100);
      out.pct = pct;
      out.amount_paise = Math.round(basePaise * pct / 100);
      out.action = out.amount_paise > 0 ? 'deduction' : 'none';
    }
    return out;
  }
  // First month below (or no written warning on file yet): warn, never deduct.
  out.action = 'warning';
  return out;
}

// After the statement exists: record the warning / tell the gardener.
async function applyAssessment(gardenerId, period, statement, a, cfg) {
  const days = appealDays(cfg);
  const avgTxt = Number(a.avg).toFixed(2);
  const thr = Number(cfg.rating.warn_threshold).toFixed(1);
  if (a.action === 'warning') {
    const validUntil = moment(todayIST()).add(WARNING_VALID_DAYS, 'days').format('YYYY-MM-DD');
    const message = `Your rating over the last 90 days is ${avgTxt} (${a.count} reviews), below ${thr}. `
      + `This is a written warning, valid until ${moment(validUntil).format('D MMM YYYY')}. `
      + `If next month's rating is still below ${thr}, ${a.band === 'low' ? cfg.rating.deduct_low_pct : cfg.rating.deduct_mid_pct}% of that month's base pay, commissions and overtime will be deducted. `
      + `${a.band === 'low' ? 'Ops will arrange retraining.' : 'Ops will arrange coaching.'} You can appeal any unfair rating within ${days} days of receiving it.`;
    try {
      await RatingWarning.create({
        gardener_id: gardenerId, period, statement_id: statement?.id || null,
        rating_avg: a.avg, rating_count: a.count, band: a.band, message, valid_until: validUntil,
      });
    } catch (e) {
      if (e.name !== 'SequelizeUniqueConstraintError') throw e;
      return; // already warned for this month
    }
    await notify(gardenerId, {
      title: '⚠️ Rating warning', body: message, type: 'warning',
      data: { type: 'rating_warning', screen: 'ratings', period },
    });
    notifyOps({
      title: `Rating warning issued (${a.band === 'low' ? 'retraining' : 'coaching'})`,
      body: `Gardener #${gardenerId}: ${avgTxt} over ${a.count} reviews for ${period}.`, type: 'info',
      data: { gardener_id: gardenerId },
    });
  } else if (a.action === 'deduction') {
    const until = moment(addDaysDate(statement.issued_at || new Date(), days)).format('D MMM');
    await notify(gardenerId, {
      title: `Rating deduction: ₹${(a.amount_paise / 100).toFixed(0)}`,
      body: `Your rating stayed below ${thr} for a second month (${avgTxt}, ${a.count} reviews), so ${a.pct}% was deducted from your ${period} statement. You can appeal until ${until}; the amount is held while ops reviews it.`,
      type: 'warning', data: { type: 'rating_deduction', screen: 'ratings', statement_id: statement.id },
    });
  }
}

// ─── Appeals ─────────────────────────────────────────────────────────────────
const historyEntry = (by, action, note) => ({ at: new Date().toISOString(), by, action, note: note || null });

async function deductionOf(statementId) {
  return GardenerEarning.findOne({
    where: { entry_type: 'rating_deduction', source_type: 'statement', source_id: statementId },
  });
}

async function fileAppeal(gardener, body = {}) {
  const cfg = await getPolicy();
  const days = appealDays(cfg);
  const reason = String(body.reason || '').trim();
  if (reason.length < 10) throw httpError(400, 'Please explain the appeal in at least 10 characters.');
  if (reason.length > 2000) throw httpError(400, 'Please keep the explanation under 2000 characters.');
  const now = new Date();
  const base = {
    gardener_id: gardener.id, reason, status: 'pending', due_at: addDaysDate(now, days),
    history: [historyEntry(gardener.name || `Gardener #${gardener.id}`, 'filed')],
  };

  let appeal;
  if (body.kind === 'rating') {
    const category = String(body.category || '').toLowerCase();
    if (!CATEGORIES.includes(category)) throw httpError(400, `category must be one of: ${CATEGORIES.join(', ')}`);
    const b = await Booking.findByPk(body.booking_id);
    if (!b || b.gardener_id !== gardener.id) throw httpError(404, 'Visit not found');
    if (b.rating == null) throw httpError(400, 'This visit has no rating to appeal');
    if (b.rating >= 5) throw httpError(400, 'A 5-star rating cannot be appealed');
    if (b.rating_excluded) throw httpError(400, 'This rating is already excluded from your average');
    if (!b.rated_at || now > addDaysDate(b.rated_at, days)) {
      throw httpError(400, `Ratings can only be appealed within ${days} days of being given`);
    }
    if (await RatingAppeal.findOne({ where: { kind: 'rating', booking_id: b.id } })) {
      throw httpError(409, 'You have already appealed this rating');
    }
    appeal = await RatingAppeal.create({ ...base, kind: 'rating', booking_id: b.id, category, rating_value: b.rating });
  } else if (body.kind === 'deduction') {
    const st = await GardenerStatement.findByPk(body.statement_id);
    if (!st || st.gardener_id !== gardener.id) throw httpError(404, 'Statement not found');
    const ded = await deductionOf(st.id);
    if (!ded || ded.amount_paise >= 0) throw httpError(400, 'This statement has no rating deduction');
    if (now > addDaysDate(st.issued_at || st.created_at, days)) {
      throw httpError(400, `Deductions can only be appealed within ${days} days of the statement`);
    }
    if (await RatingAppeal.findOne({ where: { kind: 'deduction', statement_id: st.id } })) {
      throw httpError(409, 'You have already appealed this deduction');
    }
    appeal = await RatingAppeal.create({
      ...base, kind: 'deduction', statement_id: st.id, category: body.category && CATEGORIES.includes(body.category) ? body.category : 'other',
      amount_paise: -ded.amount_paise,
    });
  } else {
    throw httpError(400, "kind must be 'rating' or 'deduction'");
  }

  notifyOps({
    title: appeal.kind === 'rating' ? '⚖️ Rating appeal filed' : '⚖️ Deduction appeal filed',
    body: `${gardener.name || `Gardener #${gardener.id}`} appealed ${appeal.kind === 'rating' ? `a ${appeal.rating_value}★ rating` : `a ₹${(appeal.amount_paise / 100).toFixed(0)} rating deduction`}. Decide by ${moment(appeal.due_at).format('D MMM')}.`,
    type: 'warning', data: { rating_appeal_id: appeal.id },
  });
  await notify(gardener.id, {
    title: 'Appeal received',
    body: `We've received your appeal. ${appeal.kind === 'deduction' ? 'The amount is held while it is reviewed. ' : ''}A reviewer will decide by ${moment(appeal.due_at).format('D MMM')}.`,
    type: 'info', data: { type: 'rating_appeal', screen: 'ratings', rating_appeal_id: appeal.id },
  });
  return appeal;
}

// Policy 8.3: an UNINVOLVED reviewer decides. Not the gardener themselves and
// not their supervisor (who manages them day to day).
async function reviewerConflict(appeal, reviewer) {
  if (reviewer.id === appeal.gardener_id) return 'You cannot decide your own appeal.';
  const profile = await GardenerProfile.findOne({ where: { user_id: appeal.gardener_id }, attributes: ['supervisor_id'] });
  if (profile?.supervisor_id && profile.supervisor_id === reviewer.id) {
    return 'You supervise this gardener, so another reviewer must decide (policy 8.3: uninvolved reviewer).';
  }
  return null;
}

async function decide(appealId, reviewer, { decision, reason } = {}) {
  if (!['upheld', 'rejected'].includes(decision)) throw httpError(400, "decision must be 'upheld' or 'rejected'");
  const note = String(reason || '').trim();
  if (note.length < 5) throw httpError(400, 'A reason is required for the decision');
  const pre = await RatingAppeal.findByPk(appealId);
  if (!pre) throw httpError(404, 'Appeal not found');
  if (pre.status !== 'pending') throw httpError(409, `This appeal was already ${pre.status}`);
  const conflict = await reviewerConflict(pre, reviewer);
  if (conflict) throw httpError(403, conflict);

  const result = await sequelize.transaction(async (t) => {
    const appeal = await RatingAppeal.findByPk(appealId, { transaction: t, lock: t.LOCK.UPDATE });
    if (appeal.status !== 'pending') throw httpError(409, `This appeal was already ${appeal.status}`);
    const patch = {
      status: decision, reviewer_id: reviewer.id, reviewer_name: reviewer.name || null,
      decision_reason: note, decided_at: new Date(),
      history: [...(appeal.history || []), historyEntry(reviewer.name || `Admin #${reviewer.id}`, decision, note)],
    };

    if (decision === 'upheld' && appeal.kind === 'rating') {
      await Booking.update({ rating_excluded: true }, { where: { id: appeal.booking_id }, transaction: t });
    }
    if (decision === 'upheld' && appeal.kind === 'deduction') {
      const st = await GardenerStatement.findByPk(appeal.statement_id, { transaction: t, lock: t.LOCK.UPDATE });
      const unpaid = st && st.status === 'issued';
      const cfg = await getPolicy();
      // Refund the held amount: straight onto the statement if it hasn't been
      // paid yet, otherwise as a credit on the next statement.
      const refund = await GardenerEarning.create({
        gardener_id: appeal.gardener_id,
        period: unpaid ? st.period : moment(nowIST()).format('YYYY-MM'),
        entry_type: 'adjustment', amount_paise: appeal.amount_paise,
        source_type: 'rating_appeal', source_id: appeal.id,
        statement_id: unpaid ? st.id : null,
        notes: `Rating deduction refunded (appeal #${appeal.id} upheld)`,
        created_by: reviewer.id, policy_version: cfg.version,
      }, { transaction: t });
      if (unpaid) {
        const breakdown = { ...(st.breakdown || {}) };
        breakdown.rating_appeal_refund = { total_paise: appeal.amount_paise, count: 1 };
        const lines = Array.isArray(st.lines) ? [...st.lines] : [];
        const at = lines.findIndex((l) => l.group === 'penalties_reversals' || l.group === 'statutory');
        const line = { group: 'adjustment', group_label: 'Adjustments', type: 'rating_appeal_refund', label: 'Rating deduction refunded (appeal upheld)', count: 1, amount_paise: appeal.amount_paise };
        if (at >= 0) lines.splice(at, 0, line); else lines.push(line);
        await st.update({
          lines,
          deduction_paise: Math.max(0, st.deduction_paise - appeal.amount_paise),
          net_paise: st.net_paise + appeal.amount_paise,
          breakdown,
        }, { transaction: t });
      }
      patch.refund_earning_id = refund.id;
    }
    await appeal.update(patch, { transaction: t });
    return appeal;
  });

  if (decision === 'upheld' && result.kind === 'rating') await recomputeProfileRating(result.gardener_id);

  const upheldMsg = result.kind === 'rating'
    ? 'This rating is now left out of your average.'
    : `₹${(result.amount_paise / 100).toFixed(0)} will be paid back to you.`;
  await notify(result.gardener_id, {
    title: decision === 'upheld' ? '✅ Appeal upheld' : 'Appeal not upheld',
    body: `${decision === 'upheld' ? upheldMsg : 'The original decision stands.'} Reviewer's reason: ${note}`,
    type: decision === 'upheld' ? 'success' : 'info',
    data: { type: 'rating_appeal', screen: 'ratings', rating_appeal_id: result.id },
  });
  return result;
}

// Daily: appeals past their decision deadline → one alert per day; still held.
async function escalateOverdue(today = todayIST()) {
  const overdue = await RatingAppeal.findAll({
    where: {
      status: 'pending', due_at: { [Op.lt]: new Date() },
      [Op.or]: [{ escalated_on: null }, { escalated_on: { [Op.ne]: today } }],
    },
    order: [['due_at', 'ASC']],
  });
  if (!overdue.length) return { escalated: 0 };
  await RatingAppeal.update({ escalated_on: today }, { where: { id: overdue.map((a) => a.id) } });
  notifyOps({
    title: `⏰ ${overdue.length} rating appeal${overdue.length > 1 ? 's' : ''} overdue`,
    body: `Policy 8.3 requires a decision within the appeal window. Oldest was due ${moment(overdue[0].due_at).format('D MMM')}. Amounts stay held until decided.`,
    type: 'warning', data: { rating_appeal_ids: overdue.map((a) => a.id) },
  });
  return { escalated: overdue.length };
}

// ─── Views ───────────────────────────────────────────────────────────────────
// GET /gardener/ratings — the gardener's own ratings, average, warning, appeals.
async function gardenerOverview(gardenerId) {
  const cfg = await getPolicy();
  const days = appealDays(cfg);
  const windowDays = cfg.rating.window_days || 90;
  const since = nowIST().clone().subtract(windowDays, 'days').toDate();
  const [{ avg, count }, warning, bookings, appeals, statements] = await Promise.all([
    ratingWindow(gardenerId, cfg),
    activeWarning(gardenerId),
    Booking.findAll({
      where: { gardener_id: gardenerId, rating: { [Op.ne]: null }, rated_at: { [Op.gte]: since } },
      attributes: ['id', 'booking_number', 'scheduled_date', 'rating', 'review', 'rating_tags', 'rated_at', 'rating_excluded'],
      order: [['rated_at', 'DESC']], limit: 200,
    }),
    RatingAppeal.findAll({ where: { gardener_id: gardenerId }, order: [['created_at', 'DESC']], limit: 100 }),
    GardenerStatement.findAll({
      where: { gardener_id: gardenerId, rating_action: 'deduction' }, order: [['period', 'DESC']], limit: 12,
    }),
  ]);
  const appealByBooking = Object.fromEntries(appeals.filter((a) => a.kind === 'rating').map((a) => [a.booking_id, a]));
  const appealByStatement = Object.fromEntries(appeals.filter((a) => a.kind === 'deduction').map((a) => [a.statement_id, a]));
  const now = new Date();
  const appealView = (a) => a && { id: a.id, status: a.status, due_at: a.due_at, decision_reason: a.decision_reason, decided_at: a.decided_at };

  const deductions = [];
  for (const st of statements) {
    const ded = await deductionOf(st.id);
    if (!ded) continue;
    const until = addDaysDate(st.issued_at || st.created_at, days);
    const a = appealByStatement[st.id];
    deductions.push({
      statement_id: st.id, period: st.period, amount_paise: -ded.amount_paise,
      rating_avg: st.rating_avg, rating_count: st.rating_count, appeal_until: until,
      can_appeal: !a && now <= until, appeal: appealView(a),
    });
  }

  return {
    average: avg, count, window_days: windowDays,
    min_ratings: cfg.rating.min_ratings, warn_threshold: cfg.rating.warn_threshold, low_threshold: cfg.rating.low_threshold,
    deduct_mid_pct: cfg.rating.deduct_mid_pct, deduct_low_pct: cfg.rating.deduct_low_pct,
    warning_valid_days: WARNING_VALID_DAYS,
    appeal_days: days,
    warning: warning ? {
      period: warning.period, rating_avg: warning.rating_avg, band: warning.band,
      message: warning.message, valid_until: warning.valid_until,
    } : null,
    categories: CATEGORIES.map((k) => ({ key: k, label: CATEGORY_LABEL[k] })),
    ratings: bookings.map((b) => {
      const until = b.rated_at ? addDaysDate(b.rated_at, days) : null;
      const a = appealByBooking[b.id];
      return {
        booking_id: b.id, booking_number: b.booking_number, scheduled_date: b.scheduled_date,
        rating: b.rating, review: b.review, rating_tags: b.rating_tags, rated_at: b.rated_at,
        excluded: !!b.rating_excluded, appeal_until: until,
        can_appeal: !a && !b.rating_excluded && b.rating < 5 && !!until && now <= until,
        appeal: appealView(a),
      };
    }),
    deductions,
    appeals: appeals.map((a) => ({
      id: a.id, kind: a.kind, booking_id: a.booking_id, statement_id: a.statement_id, category: a.category,
      reason: a.reason, rating_value: a.rating_value, amount_paise: a.amount_paise, status: a.status,
      due_at: a.due_at, decision_reason: a.decision_reason, decided_at: a.decided_at, created_at: a.created_at,
    })),
  };
}

const STATUSES = ['pending', 'upheld', 'rejected'];
async function adminList({ status, kind, overdue } = {}) {
  const where = {};
  if (status) {
    if (!STATUSES.includes(status)) throw httpError(400, `status must be one of: ${STATUSES.join(', ')}`);
    where.status = status;
  }
  if (kind) {
    if (!['rating', 'deduction'].includes(kind)) throw httpError(400, "kind must be 'rating' or 'deduction'");
    where.kind = kind;
  }
  if (overdue === 'true' || overdue === true) { where.status = 'pending'; where.due_at = { [Op.lt]: new Date() }; }
  const rows = await RatingAppeal.findAll({
    where,
    include: [
      { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
      { model: Booking, as: 'booking', attributes: ['id', 'booking_number', 'scheduled_date', 'rating', 'review', 'rating_tags', 'rated_at', 'rating_excluded', 'customer_id'] },
      { model: GardenerStatement, as: 'statement', attributes: ['id', 'period', 'gross_paise', 'deduction_paise', 'net_paise', 'rating_avg', 'rating_count', 'status'] },
    ],
    order: [['status', 'ASC'], ['due_at', 'ASC']],
    limit: 500,
  });
  const now = new Date();
  return rows.map((r) => ({ ...r.toJSON(), overdue: r.status === 'pending' && r.due_at < now }));
}

async function adminDetail(id) {
  const a = await RatingAppeal.findByPk(id, {
    include: [
      { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] },
      { model: Booking, as: 'booking', include: [{ model: User, as: 'customer', attributes: ['id', 'name', 'phone'] }] },
      { model: GardenerStatement, as: 'statement' },
    ],
  });
  if (!a) throw httpError(404, 'Appeal not found');
  const cfg = await getPolicy();
  const [{ avg, count }, profile, warnings] = await Promise.all([
    ratingWindow(a.gardener_id, cfg),
    GardenerProfile.findOne({ where: { user_id: a.gardener_id }, attributes: ['supervisor_id', 'rating', 'engagement_model'] }),
    RatingWarning.findAll({ where: { gardener_id: a.gardener_id }, order: [['period', 'DESC']], limit: 6 }),
  ]);
  return {
    ...a.toJSON(),
    overdue: a.status === 'pending' && a.due_at < new Date(),
    gardener_stats: { window_avg: avg, window_count: count, profile_rating: profile?.rating, supervisor_id: profile?.supervisor_id, engagement_model: profile?.engagement_model },
    warnings,
  };
}

async function adminWarnings({ active } = {}) {
  const where = {};
  if (active === 'true' || active === true) where.valid_until = { [Op.gte]: todayIST() };
  return RatingWarning.findAll({
    where, include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
    order: [['created_at', 'DESC']], limit: 500,
  });
}

module.exports = {
  CATEGORIES, WARNING_VALID_DAYS,
  ratingWindow, recomputeProfileRating, activeWarning, assessMonth, applyAssessment,
  fileAppeal, decide, escalateOverdue, gardenerOverview, adminList, adminDetail, adminWarnings,
};
