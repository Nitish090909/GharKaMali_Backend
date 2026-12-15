// ─── RATING APPEALS — HTTP layer (Gardener Policy v1.1 §8) ────────────────────
const ratings = require('../services/ratingAppeals.service');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) { fail(res, err.status || 500, err.message); }
};

// ── Gardener ──────────────────────────────────────────────────────────────────
// GET /gardener/ratings — average, active warning, recent ratings, deductions, appeals.
exports.myRatings = handle(async (req, res) => {
  res.json({ success: true, data: await ratings.gardenerOverview(req.user.id) });
});

// POST /gardener/rating-appeals
//   { kind:'rating', booking_id, category, reason } | { kind:'deduction', statement_id, reason }
exports.fileAppeal = handle(async (req, res) => {
  const appeal = await ratings.fileAppeal(req.user, req.body || {});
  res.status(201).json({ success: true, message: 'Appeal submitted', data: appeal });
});

// ── Admin ─────────────────────────────────────────────────────────────────────
// GET /admin/rating-appeals?status=&kind=&overdue=true
exports.adminList = handle(async (req, res) => {
  res.json({ success: true, data: await ratings.adminList(req.query) });
});

// GET /admin/rating-appeals/:id
exports.adminDetail = handle(async (req, res) => {
  res.json({ success: true, data: await ratings.adminDetail(req.params.id) });
});

// POST /admin/rating-appeals/:id/decide { decision: 'upheld'|'rejected', reason }
exports.decide = handle(async (req, res) => {
  const appeal = await ratings.decide(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: `Appeal ${appeal.status}`, data: appeal });
});

// GET /admin/rating-warnings?active=true
exports.adminWarnings = handle(async (req, res) => {
  res.json({ success: true, data: await ratings.adminWarnings(req.query) });
});
