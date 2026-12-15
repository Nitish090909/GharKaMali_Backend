// ─────────────────────────────────────────────────────────────────────────────
// Maker-checker approvals (requirement doc §3 "Approval workflow", §6
// approval_requests). An action whose value is above its configured threshold
// is parked as a pending approval_requests row instead of running; a
// DIFFERENT user holding <module>:approve decides it. On approval the original
// handler is replayed with the stored request (as the requester), so the
// business logic is exactly the one that would have run directly.
//
// Thresholds live in SystemSetting 'approval_thresholds' (PUT
// /admin/approval-thresholds, Super Admin / business). null = no approval
// needed (the default, so nothing changes until thresholds are configured).
//   wallet_credit_paise      manual wallet credit ≥ this needs approval
//   payout_adjustment_paise  |gardener payout adjustment| ≥ this
//   coupon_percent           new percentage coupon with discount ≥ this %
// Expenses always go through approval (submit → approve/reject).
// Tip payouts already have draft → approve; the creator can never approve.
// ─────────────────────────────────────────────────────────────────────────────
const SETTING_KEY = 'approval_thresholds';
const DEFAULT_THRESHOLDS = { wallet_credit_paise: null, payout_adjustment_paise: null, coupon_percent: null };

async function getThresholds() {
  const { SystemSetting } = require('../models');
  try {
    const row = await SystemSetting.findOne({ where: { key: SETTING_KEY } });
    const v = row && row.value ? JSON.parse(row.value) : {};
    return { ...DEFAULT_THRESHOLDS, ...v };
  } catch { return { ...DEFAULT_THRESHOLDS }; }
}

async function saveThresholds(input) {
  const { SystemSetting } = require('../models');
  const out = {};
  for (const k of Object.keys(DEFAULT_THRESHOLDS)) {
    const v = input ? input[k] : undefined;
    out[k] = v === null || v === '' || v === undefined ? null : Math.max(0, Number(v));
    if (out[k] !== null && !Number.isFinite(out[k])) out[k] = null;
  }
  const json = JSON.stringify(out);
  const [row, created] = await SystemSetting.findOrCreate({ where: { key: SETTING_KEY }, defaults: { value: json } });
  if (!created) await row.update({ value: json });
  return out;
}

// type → { module, handler(req,res) | run(row, approver) }
const EXECUTORS = {};
const register = (type, def) => { EXECUTORS[type] = def; };

async function createRequest({ type, module, user, amount_paise = null, value_percent = null, summary, payload, reason, entity_type, entity_id }) {
  const { ApprovalRequest } = require('../models');
  const row = await ApprovalRequest.create({
    request_type: type, module, amount_paise, value_percent,
    summary: summary ? String(summary).slice(0, 300) : null,
    payload: payload || null, reason: reason ? String(reason).slice(0, 500) : null,
    requested_by: user.id, requested_by_name: user.name || user.phone || null,
    entity_type: entity_type || null, entity_id: entity_id || null,
  });
  try {
    require('./notification.service').notifyAdmins({
      title: '🕒 Approval needed',
      body: `${user.name || 'A team member'} requested: ${row.summary || type}. Review it under Approvals.`,
      type: 'info', data: { approval_id: row.id, request_type: type },
    }).catch(() => {});
  } catch (_) { /* best-effort */ }
  return row;
}

// Route middleware: park the request when over threshold.
//   measure(req) → { amount_paise?, percent?, summary } | null (null = never gate)
const gate = (type, { module, thresholdKey, measure }) => async (req, res, next) => {
  try {
    if (req.approvalExecution) return next();
    const th = (await getThresholds())[thresholdKey];
    if (th === null || th === undefined) return next();
    const m = measure(req);
    if (!m) return next();
    const value = m.percent != null ? Number(m.percent) : Math.abs(Number(m.amount_paise || 0));
    if (!(value >= th)) return next();
    const row = await createRequest({
      type, module, user: req.user,
      amount_paise: m.amount_paise != null ? Math.round(m.amount_paise) : null,
      value_percent: m.percent != null ? m.percent : null,
      summary: m.summary, reason: req.body && (req.body.approval_reason || req.body.note || req.body.reason),
      payload: { body: req.body || {}, params: req.params || {}, query: req.query || {} },
    });
    return res.status(202).json({
      success: true, pending_approval: true,
      message: `Above the approval limit — sent for approval (request #${row.id}). Another team member with approve permission must approve it.`,
      data: { approval_id: row.id, status: row.status },
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// Run a stored request through its original express handler.
function replay(handler, { user, body, params, query, approval }) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200, headers: {},
      status(c) { this.statusCode = c; return this; },
      setHeader(k, v) { this.headers[k] = v; }, set() { return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
      send(b) { resolve({ status: this.statusCode, body: b }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; },
    };
    const req = { user, body: body || {}, params: params || {}, query: query || {}, headers: {}, approvalExecution: approval, method: 'POST' };
    Promise.resolve(handler(req, res, (err) => resolve({ status: err ? 500 : 200, body: err ? { success: false, message: err.message } : null })))
      .catch((e) => resolve({ status: 500, body: { success: false, message: e.message } }));
  });
}

async function decide(id, approver, decision, note) {
  const { ApprovalRequest, User } = require('../models');
  const rbac = require('./rbac.service');
  const row = await ApprovalRequest.findByPk(id);
  if (!row) return { code: 404, message: 'Approval request not found' };
  if (row.status !== 'pending') return { code: 409, message: `Request is already ${row.status}` };
  if (Number(row.requested_by) === Number(approver.id)) {
    return { code: 403, message: 'You raised this request — a different team member must approve or reject it' };
  }
  if (!(await rbac.userCan(approver, row.module, 'approve'))) {
    return { code: 403, message: `You need approve permission on ${row.module} to decide this request` };
  }
  const stamp = { decided_by: approver.id, decided_by_name: approver.name || approver.phone || null, decided_at: new Date(), decision_note: note ? String(note).slice(0, 500) : null };
  if (decision === 'reject') {
    await row.update({ ...stamp, status: 'rejected' });
    const ex = EXECUTORS[row.request_type];
    if (ex && ex.onReject) await ex.onReject(row, approver).catch(() => {});
    return { code: 200, row };
  }
  const ex = EXECUTORS[row.request_type];
  if (!ex) return { code: 500, message: `No executor for ${row.request_type}` };
  let result;
  if (ex.run) {
    result = await ex.run(row, approver).then((r) => ({ status: 200, body: r }), (e) => ({ status: e.status || 500, body: { success: false, message: e.message } }));
  } else {
    const requester = await User.findByPk(row.requested_by);
    const p = row.payload || {};
    result = await replay(ex.handler, { user: requester, body: p.body, params: p.params, query: p.query, approval: row });
  }
  const ok = result.status < 400 && !(result.body && result.body.success === false);
  await row.update({ ...stamp, status: ok ? 'approved' : 'failed', executed_at: ok ? new Date() : null, result: result.body || null });
  return { code: ok ? 200 : 422, row, result: result.body, message: ok ? undefined : (result.body && result.body.message) || 'The approved action failed' };
}

module.exports = { getThresholds, saveThresholds, register, gate, decide, createRequest, replay, EXECUTORS, DEFAULT_THRESHOLDS };
