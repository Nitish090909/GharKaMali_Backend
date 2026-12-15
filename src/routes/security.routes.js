// ─────────────────────────────────────────────────────────────────────────────
// Panel security endpoints (Dec 2026 RBAC hardening). Mounted from
// routes/index.js AFTER the /admin authenticate + RBAC guard, so every
// /admin/* route here already has req.user and the module check applied
// (self-service paths — /admin/me/*, /admin/exports/log, /admin/approvals —
// are exempt from the module check and enforce their own rules).
// ─────────────────────────────────────────────────────────────────────────────
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { Op } = require('sequelize');
const router = express.Router();
const { authenticate, generateToken } = require('../middleware/auth');
const rbac = require('../services/rbac.service');
const audit = require('../services/audit.service');
const approvals = require('../services/approval.service');
const totp = require('../services/totp.service');
const authCtrl = require('../controllers/auth.controller');

const MIN_PW = authCtrl.MIN_PANEL_PASSWORD;
const fail = (res, code, message, extra) => res.status(code).json({ success: false, message, ...(extra || {}) });
const superAdminOnly = (req, res, next) => (req.user && req.user.role === 'admin')
  ? next() : fail(res, 403, 'Only the Super Admin can change accounts, roles and permissions');
const models = () => require('../models');
const safeUser = (u) => {
  const d = u.toJSON ? u.toJSON() : { ...u };
  for (const k of ['password', 'otp', 'otp_expires_at', 'totp_secret', 'invite_token_hash', 'fcm_token']) delete d[k];
  d.account_status = accountStatus(d);
  return d;
};
function accountStatus(u) {
  if (!u.is_active) return 'inactive';
  if (u.suspended_at) return 'suspended';
  if (!u.password && u.invite_expires_at) return 'invited';
  return 'active';
}
const bump = (u) => (u.token_version || 0) + 1;

// ── Invite links (public side) ───────────────────────────────────────────────
router.get('/auth/invite/:token', authCtrl.inviteInfo);
router.post('/auth/accept-invite', authCtrl.acceptInvite);

// ── Self-service: password, 2FA, login history ──────────────────────────────
router.post('/admin/me/password', async (req, res) => {
  try {
    const { User } = models();
    const { current_password, new_password } = req.body || {};
    const user = await User.findByPk(req.user.id);
    if (!user.password || !(await bcrypt.compare(String(current_password || ''), user.password))) {
      return fail(res, 400, 'Current password is incorrect');
    }
    if (!new_password || String(new_password).length < MIN_PW || String(new_password).length > 128) {
      return fail(res, 400, `New password must be ${MIN_PW}–128 characters`);
    }
    await user.update({ password: await bcrypt.hash(String(new_password), 10), password_changed_at: new Date(), token_version: bump(user) });
    // Every other session is now revoked; hand this one a fresh token.
    res.json({ success: true, message: 'Password changed. Other sessions have been signed out.', data: { token: generateToken(user) } });
  } catch (err) { fail(res, 500, err.message); }
});

router.get('/admin/me/2fa', async (req, res) => {
  const { User } = models();
  const u = await User.findByPk(req.user.id, { attributes: ['id', 'totp_enabled'] });
  res.json({ success: true, data: { enabled: !!u.totp_enabled } });
});

// Step 1: a fresh secret (not active until verified).
router.post('/admin/me/2fa/enroll', async (req, res) => {
  try {
    const { User } = models();
    const user = await User.findByPk(req.user.id);
    if (user.totp_enabled) return fail(res, 409, 'Two-factor login is already on. Disable it first to re-enrol.');
    const secret = totp.generateSecret();
    await user.update({ totp_secret: totp.encryptSecret(secret) });
    res.json({
      success: true,
      message: 'Scan the QR code / enter the key in your authenticator app, then confirm with a code.',
      data: { secret, otpauth_url: totp.otpauthUrl(secret, user.phone || user.email || `user-${user.id}`) },
    });
  } catch (err) { fail(res, 500, err.message); }
});

// Step 2: confirm with a current code → 2FA on, other sessions revoked.
router.post('/admin/me/2fa/verify', async (req, res) => {
  try {
    const { User } = models();
    const user = await User.findByPk(req.user.id);
    const secret = totp.decryptSecret(user.totp_secret);
    if (!secret) return fail(res, 400, 'Start enrolment first (POST /admin/me/2fa/enroll)');
    if (!totp.verify(secret, req.body && req.body.code)) return fail(res, 400, 'Invalid code — check the time on your phone and try again');
    await user.update({ totp_enabled: true, token_version: bump(user) });
    res.json({ success: true, message: 'Two-factor login is on.', data: { enabled: true, token: generateToken(user) } });
  } catch (err) { fail(res, 500, err.message); }
});

router.post('/admin/me/2fa/disable', async (req, res) => {
  try {
    const { User } = models();
    const user = await User.findByPk(req.user.id);
    if (!user.totp_enabled) return fail(res, 400, 'Two-factor login is not on');
    const secret = totp.decryptSecret(user.totp_secret);
    const okCode = secret && totp.verify(secret, req.body && req.body.code);
    const okPw = user.password && req.body && req.body.password && await bcrypt.compare(String(req.body.password), user.password);
    if (!okCode && !okPw) return fail(res, 400, 'Confirm with a current authenticator code or your password');
    await user.update({ totp_enabled: false, totp_secret: null, token_version: bump(user) });
    res.json({ success: true, message: 'Two-factor login is off.', data: { enabled: false, token: generateToken(user) } });
  } catch (err) { fail(res, 500, err.message); }
});

const loginHistory = async (userId, limit) => {
  const { AuditLog } = models();
  return AuditLog.findAll({
    where: { module: 'auth', [Op.or]: [{ actor_id: userId }, { entity_id: String(userId) }] },
    attributes: ['id', 'action', 'outcome', 'status_code', 'ip', 'user_agent', 'body', 'created_at'],
    order: [['id', 'DESC']], limit,
  });
};
router.get('/admin/me/logins', async (req, res) => {
  res.json({ success: true, data: await loginHistory(req.user.id, Math.min(parseInt(req.query.limit) || 50, 200)) });
});

// ── Account lifecycle (Super Admin) ─────────────────────────────────────────
router.get('/admin/panel-users/:id/logins', async (req, res) => {
  res.json({ success: true, data: await loginHistory(parseInt(req.params.id) || 0, Math.min(parseInt(req.query.limit) || 100, 500)) });
});

async function staffUser(id) {
  const { User } = models();
  return User.findOne({ where: { id, role: { [Op.in]: rbac.STAFF_ROLES } } });
}
const assignableRoles = () => ['supervisor', ...rbac.PANEL_ROLES, 'admin'];

function newInvite() {
  const token = crypto.randomBytes(32).toString('base64url');
  const days = Math.max(1, Math.min(30, parseInt(process.env.INVITE_EXPIRY_DAYS) || 7));
  return { token, hash: authCtrl.hashToken(token), expires: new Date(Date.now() + days * 86400000) };
}
const inviteUrl = (token) => `${String(process.env.ADMIN_PANEL_URL || '').replace(/\/+$/, '')}/accept-invite?token=${encodeURIComponent(token)}`;

// Create an account WITHOUT a password: the invitee sets it from a one-time
// link (the old "admin types a password" POST /admin/panel-users still works).
router.post('/admin/panel-users/invite', superAdminOnly, async (req, res) => {
  try {
    await rbac.getMatrix(); // refresh custom roles
    const { User } = models();
    const { name, phone, email, role } = req.body || {};
    if (!assignableRoles().includes(role)) return fail(res, 400, `role must be one of ${assignableRoles().join(', ')}`);
    if (!name || !String(name).trim()) return fail(res, 400, 'Name is required');
    if (!/^\d{10}$/.test(String(phone || ''))) return fail(res, 400, 'Phone must be a 10-digit mobile number (it is the login ID)');
    const clash = await User.findOne({ where: { phone: String(phone) } });
    if (clash) return fail(res, 409, `That phone number already belongs to ${clash.name || 'another account'} (${clash.role})`);
    const inv = newInvite();
    const user = await User.create({
      name: String(name).trim().slice(0, 100), phone: String(phone),
      email: email ? String(email).trim().slice(0, 100) : null,
      password: null, role, is_active: true, is_approved: true,
      invite_token_hash: inv.hash, invite_expires_at: inv.expires,
    });
    res.status(201).json({
      success: true,
      message: 'Account created. Send the invite link to the team member — it works once.',
      data: { user: safeUser(user), invite_token: inv.token, invite_url: inviteUrl(inv.token), expires_at: inv.expires },
    });
  } catch (err) { fail(res, 500, err.message); }
});

// Re-issue an invite / password-set link (also a self-service reset path).
router.post('/admin/panel-users/:id/invite', superAdminOnly, async (req, res) => {
  try {
    const user = await staffUser(req.params.id);
    if (!user) return fail(res, 404, 'Staff account not found');
    const inv = newInvite();
    await user.update({ invite_token_hash: inv.hash, invite_expires_at: inv.expires });
    res.json({ success: true, data: { invite_token: inv.token, invite_url: inviteUrl(inv.token), expires_at: inv.expires } });
  } catch (err) { fail(res, 500, err.message); }
});

router.post('/admin/panel-users/:id/suspend', superAdminOnly, async (req, res) => {
  try {
    const user = await staffUser(req.params.id);
    if (!user) return fail(res, 404, 'Staff account not found');
    if (user.id === req.user.id) return fail(res, 400, 'You cannot suspend your own account');
    await user.update({ suspended_at: new Date(), suspended_reason: String((req.body && req.body.reason) || '').slice(0, 300) || null, token_version: bump(user) });
    res.json({ success: true, message: `${user.name} is suspended and signed out everywhere`, data: safeUser(user) });
  } catch (err) { fail(res, 500, err.message); }
});

router.post('/admin/panel-users/:id/unsuspend', superAdminOnly, async (req, res) => {
  try {
    const user = await staffUser(req.params.id);
    if (!user) return fail(res, 404, 'Staff account not found');
    await user.update({ suspended_at: null, suspended_reason: null });
    res.json({ success: true, message: `${user.name} can sign in again`, data: safeUser(user) });
  } catch (err) { fail(res, 500, err.message); }
});

// Lost phone: the Super Admin turns someone's 2FA off (they re-enrol).
router.post('/admin/panel-users/:id/2fa/reset', superAdminOnly, async (req, res) => {
  try {
    const user = await staffUser(req.params.id);
    if (!user) return fail(res, 404, 'Staff account not found');
    await user.update({ totp_enabled: false, totp_secret: null, token_version: bump(user) });
    res.json({ success: true, message: `Two-factor login reset for ${user.name}; they must sign in again and can re-enrol.` });
  } catch (err) { fail(res, 500, err.message); }
});

// ── Custom roles ─────────────────────────────────────────────────────────────
router.get('/admin/roles', async (req, res) => {
  try {
    await rbac.getMatrix();
    const { PanelRole, User } = models();
    const counts = await User.findAll({ where: { role: { [Op.in]: rbac.STAFF_ROLES } }, attributes: ['role'], raw: true });
    const n = {}; for (const c of counts) n[c.role] = (n[c.role] || 0) + 1;
    const builtin = [
      { key: 'admin', label: 'Super Admin', is_system: true, matrix: false },
      { key: 'business', label: 'Business Manager', is_system: true, matrix: false },
      { key: 'supervisor', label: 'Operations (Supervisor)', is_system: true, matrix: false },
      { key: 'accounts', label: 'Accounts', is_system: true, matrix: true },
      { key: 'sales', label: 'Sales', is_system: true, matrix: true },
      { key: 'hr', label: 'HR', is_system: true, matrix: true },
    ].map((r) => ({ ...r, is_active: true, users: n[r.key] || 0 }));
    const custom = (await PanelRole.findAll({ order: [['id', 'ASC']] }))
      .map((r) => ({ key: r.key, label: r.label, description: r.description, is_system: false, matrix: true, is_active: r.is_active, users: n[r.key] || 0 }));
    res.json({ success: true, data: [...builtin, ...custom] });
  } catch (err) { fail(res, 500, err.message); }
});

router.post('/admin/roles', superAdminOnly, async (req, res) => {
  try {
    const { PanelRole } = models();
    const key = String((req.body && req.body.key) || '').trim().toLowerCase();
    const label = String((req.body && req.body.label) || '').trim().slice(0, 80);
    if (!/^[a-z][a-z0-9_]{2,29}$/.test(key)) return fail(res, 400, 'key must be 3–30 chars: lowercase letters, digits, underscore, starting with a letter');
    if (rbac.RESERVED_ROLE_KEYS.includes(key)) return fail(res, 400, `"${key}" is a built-in role name`);
    if (!label) return fail(res, 400, 'label is required');
    if (await PanelRole.findOne({ where: { key } })) return fail(res, 409, 'A role with that key already exists');
    const role = await PanelRole.create({ key, label, description: req.body.description ? String(req.body.description).slice(0, 300) : null, created_by: req.user.id });
    rbac.invalidate();
    const matrix = await rbac.getMatrix();
    // Optional starting permission row: { module: [actions] } (default-deny otherwise).
    if (req.body.permissions && typeof req.body.permissions === 'object') {
      await rbac.saveMatrix({ ...matrix, [key]: req.body.permissions });
    }
    res.status(201).json({ success: true, data: { ...role.toJSON(), matrix: (await rbac.getMatrix())[key] || {} } });
  } catch (err) { fail(res, 500, err.message); }
});

router.patch('/admin/roles/:key', superAdminOnly, async (req, res) => {
  try {
    const { PanelRole, User } = models();
    const role = await PanelRole.findOne({ where: { key: req.params.key } });
    if (!role) return fail(res, 404, 'Custom role not found (built-in roles cannot be edited here)');
    const patch = {};
    if (req.body.label !== undefined && String(req.body.label).trim()) patch.label = String(req.body.label).trim().slice(0, 80);
    if (req.body.description !== undefined) patch.description = req.body.description ? String(req.body.description).slice(0, 300) : null;
    if (req.body.is_active !== undefined) {
      if (req.body.is_active === false && await User.count({ where: { role: role.key, is_active: true } })) {
        return fail(res, 400, 'Move or deactivate the accounts that hold this role first');
      }
      patch.is_active = !!req.body.is_active;
    }
    await role.update(patch);
    rbac.invalidate();
    res.json({ success: true, data: role });
  } catch (err) { fail(res, 500, err.message); }
});

// ── Export audit (client-side CSV/PDF exports) ──────────────────────────────
// The dashboard calls this BEFORE generating a file; 403 = do not export.
// Every allowed export becomes an audit_logs row (action 'export').
router.post('/admin/exports/log', async (req, res) => {
  try {
    const { module, filters, row_count, format, label } = req.body || {};
    if (!rbac.MODULES.some((m) => m.key === module)) return fail(res, 400, 'Unknown module');
    req.skipAudit = true; // the explicit row below replaces the generic one
    const allowed = await rbac.userCan(req.user, module, 'export');
    await audit.write({
      actor_id: req.user.id, actor_name: req.user.name, actor_role: req.user.role,
      method: 'POST', path: '/admin/exports/log', module, action: 'export',
      body: { filters: filters || null, row_count: Number(row_count) || 0, format: format || 'csv', label: label || null },
      ip: audit.clientIp(req), user_agent: req.headers['user-agent'] || null,
      entity_type: 'export', status_code: allowed ? 200 : 403, outcome: allowed ? 'success' : 'rejected',
    });
    if (!allowed) return fail(res, 403, `Your role does not have export permission on ${module}`, { code: 'NO_PERMISSION' });
    res.json({ success: true, data: { allowed: true } });
  } catch (err) { fail(res, 500, err.message); }
});

// ── Approvals (maker-checker) ────────────────────────────────────────────────
router.get('/admin/approval-thresholds', async (req, res) => {
  res.json({ success: true, data: await approvals.getThresholds() });
});
router.put('/admin/approval-thresholds', async (req, res) => {
  try { res.json({ success: true, data: await approvals.saveThresholds(req.body || {}) }); }
  catch (err) { fail(res, 500, err.message); }
});

// Lists the requests this user may decide (approve permission on the
// module) plus their own; ?status=pending|approved|rejected|failed|cancelled|all
router.get('/admin/approvals', async (req, res) => {
  try {
    const { ApprovalRequest } = models();
    const where = {};
    const st = String(req.query.status || 'pending');
    if (st !== 'all') where.status = st;
    const rows = await ApprovalRequest.findAll({ where, order: [['id', 'DESC']], limit: 500 });
    const matrix = await rbac.getMatrix();
    const out = rows.filter((r) => Number(r.requested_by) === req.user.id || rbac.can(req.user, r.module, 'approve', matrix) || rbac.can(req.user, r.module, 'view', matrix))
      .map((r) => ({ ...r.toJSON(), can_decide: r.status === 'pending' && Number(r.requested_by) !== req.user.id && rbac.can(req.user, r.module, 'approve', matrix) }));
    res.json({ success: true, data: out });
  } catch (err) { fail(res, 500, err.message); }
});

const decideRoute = (decision) => async (req, res) => {
  try {
    const r = await approvals.decide(req.params.id, req.user, decision, req.body && (req.body.note || req.body.reason));
    if (r.code >= 400) return fail(res, r.code, r.message, r.result ? { result: r.result } : undefined);
    res.json({ success: true, message: decision === 'reject' ? 'Request rejected' : 'Approved and carried out', data: r.row, result: r.result });
  } catch (err) { fail(res, 500, err.message); }
};
router.post('/admin/approvals/:id/approve', decideRoute('approve'));
router.post('/admin/approvals/:id/reject', decideRoute('reject'));
router.post('/admin/approvals/:id/cancel', async (req, res) => {
  try {
    const { ApprovalRequest } = models();
    const row = await ApprovalRequest.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Approval request not found');
    if (Number(row.requested_by) !== req.user.id && req.user.role !== 'admin') return fail(res, 403, 'Only the requester can withdraw this request');
    if (row.status !== 'pending') return fail(res, 409, `Request is already ${row.status}`);
    await row.update({ status: 'cancelled', decided_by: req.user.id, decided_by_name: req.user.name, decided_at: new Date() });
    const ex = approvals.EXECUTORS[row.request_type];
    if (ex && ex.onReject) await ex.onReject(row, req.user).catch(() => {});
    res.json({ success: true, data: row });
  } catch (err) { fail(res, 500, err.message); }
});

// ── Expenses & vendor bills ──────────────────────────────────────────────────
const toPaise = (v) => (v === undefined || v === null || v === '' ? null : Math.round(Number(v)));
const EXPENSE_FIELDS = ['kind', 'expense_date', 'vendor', 'bill_number', 'category', 'description', 'vendor_gstin', 'attachment_url'];
function expensePatch(body) {
  const p = {};
  for (const f of EXPENSE_FIELDS) if (body[f] !== undefined) p[f] = body[f] === '' ? null : String(body[f]).slice(0, f === 'description' || f === 'attachment_url' ? 500 : 150);
  if (p.kind && !['expense', 'vendor_bill'].includes(p.kind)) p.kind = 'expense';
  if (body.amount_paise !== undefined) p.amount_paise = toPaise(body.amount_paise);
  if (body.gst_paise !== undefined) p.gst_paise = toPaise(body.gst_paise) || 0;
  return p;
}
function validExpense(e) {
  if (!e.expense_date || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.expense_date))) return 'expense_date must be YYYY-MM-DD';
  if (!e.category) return 'category is required';
  if (!(Number(e.amount_paise) > 0)) return 'amount_paise must be > 0';
  if (Number(e.gst_paise) < 0) return 'gst_paise cannot be negative';
  return null;
}

router.get('/admin/expenses', async (req, res) => {
  try {
    const { Expense } = models();
    const where = {};
    if (req.query.status) where.status = String(req.query.status);
    if (req.query.category) where.category = String(req.query.category);
    if (req.query.from || req.query.to) {
      where.expense_date = { ...(req.query.from ? { [Op.gte]: req.query.from } : {}), ...(req.query.to ? { [Op.lte]: req.query.to } : {}) };
    }
    const rows = await Expense.findAll({ where, order: [['expense_date', 'DESC'], ['id', 'DESC']], limit: 1000 });
    const totals = rows.filter((r) => ['approved', 'paid'].includes(r.status))
      .reduce((t, r) => ({ amount_paise: t.amount_paise + Number(r.amount_paise), gst_paise: t.gst_paise + Number(r.gst_paise), total_paise: t.total_paise + Number(r.total_paise) }), { amount_paise: 0, gst_paise: 0, total_paise: 0 });
    res.json({ success: true, data: { expenses: rows, totals_approved: totals } });
  } catch (err) { fail(res, 500, err.message); }
});

router.post('/admin/expenses', async (req, res) => {
  try {
    const { Expense } = models();
    const p = expensePatch(req.body || {});
    p.gst_paise = p.gst_paise || 0;
    const err = validExpense(p);
    if (err) return fail(res, 400, err);
    const row = await Expense.create({ ...p, total_paise: Number(p.amount_paise) + Number(p.gst_paise), status: 'draft', created_by: req.user.id, created_by_name: req.user.name });
    res.status(201).json({ success: true, data: row });
  } catch (err) { fail(res, 500, err.message); }
});

router.patch('/admin/expenses/:id', async (req, res) => {
  try {
    const { Expense } = models();
    const row = await Expense.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Expense not found');
    if (!['draft', 'rejected'].includes(row.status)) return fail(res, 400, `A ${row.status} expense cannot be edited`);
    const merged = { ...row.toJSON(), ...expensePatch(req.body || {}) };
    const err = validExpense(merged);
    if (err) return fail(res, 400, err);
    await row.update({ ...expensePatch(req.body || {}), total_paise: Number(merged.amount_paise) + Number(merged.gst_paise || 0), status: 'draft' });
    res.json({ success: true, data: row });
  } catch (err) { fail(res, 500, err.message); }
});

router.delete('/admin/expenses/:id', async (req, res) => {
  try {
    const { Expense } = models();
    const row = await Expense.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Expense not found');
    if (row.status !== 'draft') return fail(res, 400, 'Only drafts can be deleted — reject or keep the record otherwise');
    await row.destroy();
    res.json({ success: true });
  } catch (err) { fail(res, 500, err.message); }
});

// Submit → a pending approval (a different user with expenses:approve decides).
router.post('/admin/expenses/:id/submit', async (req, res) => {
  try {
    const { Expense } = models();
    const row = await Expense.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Expense not found');
    if (!['draft', 'rejected'].includes(row.status)) return fail(res, 400, `A ${row.status} expense cannot be submitted`);
    const ar = await approvals.createRequest({
      type: 'expense', module: 'expenses', user: req.user, amount_paise: Number(row.total_paise),
      summary: `${row.kind === 'vendor_bill' ? 'Vendor bill' : 'Expense'}: ${row.vendor || row.category} ₹${(Number(row.total_paise) / 100).toFixed(2)}`,
      reason: req.body && req.body.note, entity_type: 'expenses', entity_id: row.id,
      payload: { expense_id: row.id },
    });
    await row.update({ status: 'submitted', approval_id: ar.id });
    res.json({ success: true, message: `Submitted for approval (request #${ar.id})`, data: row });
  } catch (err) { fail(res, 500, err.message); }
});

router.post('/admin/expenses/:id/pay', async (req, res) => {
  try {
    const { Expense } = models();
    const row = await Expense.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Expense not found');
    if (row.status !== 'approved') return fail(res, 400, 'Only approved expenses can be marked paid');
    const ref = String((req.body && req.body.payment_reference) || '').trim();
    if (!ref) return fail(res, 400, 'payment_reference is required');
    await row.update({ status: 'paid', paid_at: new Date(), payment_reference: ref.slice(0, 100) });
    res.json({ success: true, data: row });
  } catch (err) { fail(res, 500, err.message); }
});

approvals.register('expense', {
  module: 'expenses',
  async run(ar, approver) {
    const { Expense } = models();
    const row = await Expense.findByPk(ar.entity_id || (ar.payload && ar.payload.expense_id));
    if (!row) throw Object.assign(new Error('Expense no longer exists'), { status: 404 });
    if (row.status !== 'submitted') throw Object.assign(new Error(`Expense is ${row.status}`), { status: 409 });
    await row.update({ status: 'approved', decided_by: approver.id, decision_note: ar.decision_note || null });
    return { success: true, data: row };
  },
  async onReject(ar, approver) {
    const { Expense } = models();
    const row = await Expense.findByPk(ar.entity_id);
    if (row && row.status === 'submitted') await row.update({ status: 'rejected', decided_by: approver.id, decision_note: ar.decision_note || null });
  },
});

module.exports = router;
