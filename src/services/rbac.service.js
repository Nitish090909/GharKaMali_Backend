// ─────────────────────────────────────────────────────────────────────────────
// Role-based access control for the admin panel — implements the
// "Admin Role & Permission Management" requirement doc (Nov 2026).
//
// Staff roles:
//   admin       → Super Admin. Always allowed everything.
//   business    → Business Manager. Super-Admin parity everywhere EXCEPT the
//                 users module (accounts, roles, permissions), which is
//                 view-only (hard branch in can()).
//   supervisor  → Operations. Fixed module set (SUPERVISOR_MODULES) on top of
//                 the per-route authorize() lists; record-level scoping to
//                 their own team lives in services/scope.service.
//   accounts / sales / hr + custom roles (panel_roles table) → matrix roles.
//                 DEFAULT-DENY: they reach only what the matrix (or their
//                 per-user override) grants.
//
// Permissions are module × action:
//   view    → GET requests in the module
//   create  → POST to a collection           edit   → PUT/PATCH (and POST on a record)
//   delete  → DELETE                         approve → approval routes (…/approve, /reject, /decide…)
//   export  → CSV/PDF/report downloads (+ POST /admin/exports/log for client-side exports)
//   manage  → legacy umbrella: every write action (create/edit/delete/approve).
//             Saved matrices that say "manage" keep working unchanged.
// Any write action implies view. The Super Admin edits the matrix in Team &
// Roles (SystemSetting 'rbac_config'); per-user overrides live in
// users.permissions ({ "module:action": true|false }).
//
// Every write (and every export) by panel staff is audited by
// services/audit.service AFTER the handler finishes, with its outcome.
// ─────────────────────────────────────────────────────────────────────────────
const { SystemSetting } = require('../models');

const SETTING_KEY = 'rbac_config';
const MATRIX_VERSION = 2;
const BUILTIN_PANEL_ROLES = ['accounts', 'sales', 'business', 'hr'];
// Live arrays: custom roles are appended in place on refresh, so every module
// that captured these references sees them.
const PANEL_ROLES = [...BUILTIN_PANEL_ROLES];                    // RBAC-enforced
const STAFF_ROLES = ['admin', 'supervisor', ...PANEL_ROLES];     // can open the panel
const RESERVED_ROLE_KEYS = ['admin', 'supervisor', 'gardener', 'customer', ...BUILTIN_PANEL_ROLES, 'system', 'super_admin'];
const CUSTOM_ROLES = [];                                         // [{ key, label, description }]

// Never granted by default to anyone; grantable to matrix roles.
const ADMIN_ONLY_MODULES = ['users', 'settings', 'audit'];

const ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'export', 'manage'];
const WRITE_ACTIONS = ['create', 'edit', 'delete', 'approve'];

// Module catalog: label for the editor + which /admin/<prefix> paths it owns.
const MODULES = [
  { key: 'dashboard',       label: 'Dashboard & Search',            prefixes: ['dashboard', 'search'] },
  { key: 'analytics',       label: 'Analytics & Reports',           prefixes: ['analytics', 'reports', 'utilization'] },
  { key: 'leads',           label: 'Leads',                         prefixes: ['leads'] },
  { key: 'bookings',        label: 'Bookings',                      prefixes: ['bookings'] },
  // Setting a booking's status, reassigning its gardener and (re)starting
  // dispatch are operations actions — split out of Bookings so Sales can
  // create/edit bookings without touching them.
  { key: 'dispatch',        label: 'Dispatch, Status & Reassignment', prefixes: ['dispatch'] },
  { key: 'operations',      label: 'Field Ops (visits, assets, requests)', prefixes: ['visits', 'operations-status', 'checklist-templates', 'escalations', 'assets', 'customer-requests', 'field-leads', 'ops-tasks', 'gardener-grievances', 'gardener-sos'] },
  { key: 'field_attendance', label: 'Gardener Attendance & Leaves', prefixes: ['attendance', 'leaves'] },
  { key: 'subscriptions',   label: 'Subscriptions',                 prefixes: ['subscriptions', 'manual-plans', 'renewals'] },
  { key: 'customers',       label: 'Customers & Plant History',     prefixes: ['customers', 'plants'] },
  { key: 'staff',           label: 'Gardeners & Supervisors',       prefixes: ['gardeners', 'supervisors', 'rating-appeals', 'rating-warnings', 'gardener-misconduct', 'gardener-onboarding', 'gardener-terms', 'gardener-exits'] },
  // No routes: decides whether bank account/IFSC, ID-proof number/image and
  // salary are shown unmasked in gardener records (payroll:view also unmasks bank + salary).
  { key: 'staff_sensitive', label: 'Gardener bank, ID & salary details', prefixes: [] },
  { key: 'payroll',         label: 'Payroll (policy, payouts, referrals, model switches)', prefixes: ['gardener-policy', 'payouts', 'gardener-referrals', 'model-switches', 'gardener-fee-refunds'] },
  { key: 'payouts',         label: 'Tips, Rewards & Withdrawals',   prefixes: ['withdrawals', 'rewards', 'tips'] },
  { key: 'payments',        label: 'Payments & Transactions',       prefixes: ['payments'] },
  { key: 'invoices',        label: 'Invoices',                      prefixes: ['manual-invoice', 'manual-invoices'] },
  { key: 'wallet',          label: 'Wallet & Cashback',             prefixes: ['wallet'] },
  { key: 'expenses',        label: 'Expenses & Vendor Bills',       prefixes: ['expenses'] },
  { key: 'shop',            label: 'Shop',                          prefixes: ['shop', 'product-zone-prices'] },
  { key: 'pricing',         label: 'Pricing, Plans & Zones',        prefixes: ['plans', 'addons', 'pricing', 'surcharges', 'price-hike', 'zones', 'geofence', 'blocked-dates', 'coupons', 'zone-pincodes', 'hsn-master'] },
  { key: 'marketing',       label: 'Content & Marketing',           prefixes: ['blogs', 'cities', 'faqs', 'taglines', 'banners', 'tags', 'contacts', 'notifications', 'reviews'] },
  { key: 'support',         label: 'Complaints & SLA',              prefixes: ['complaints', 'sla'] },
  { key: 'team_attendance', label: 'Staff Attendance',              prefixes: ['staff-attendance'] },
  { key: 'offer_letters',   label: 'Offer Letters (HR)',            prefixes: ['offer-letters'] },
  { key: 'settings',        label: 'System Settings',               prefixes: ['settings', 'maintenance', 'approval-thresholds'] },
  { key: 'users',           label: 'Team, Roles & Permissions',     prefixes: ['panel-users', 'rbac', 'roles'] },
  { key: 'audit',           label: 'Audit Logs',                    prefixes: ['audit-logs'] },
];

const PREFIX_TO_MODULE = (() => {
  const m = {};
  for (const mod of MODULES) for (const p of mod.prefixes) m[p] = mod.key;
  return m;
})();

// Route-specific rules evaluated before the prefix map (path is relative to
// /admin, no leading slash). action omitted = derived from the HTTP method.
const ROUTE_RULES = [
  { re: /^bookings\/\d+\/(status|reassign)$/, module: 'dispatch', action: 'edit' },
  { re: /^gardeners\/\d+\/(engagement|fee)$/, module: 'payroll' },
  { re: /^payouts\/gardeners\/\d+\/adjustment$/, module: 'payroll', action: 'edit' },
  // Legacy alias of PUT /admin/field-leads/:id (gardener service-lead review):
  // an operations approval, never a sales "leads" permission.
  { re: /^leads\/\d+$/, methods: ['PUT'], module: 'operations', action: 'approve' },
  { re: /^field-leads\/\d+$/, methods: ['PUT'], module: 'operations', action: 'approve' },
  { re: /^leaves\/\d+$/, methods: ['PUT'], module: 'field_attendance', action: 'approve' },
  { re: /^expenses\/\d+\/pay$/, module: 'expenses', action: 'edit' },
];

// Paths every staff member may call whatever their module permissions; the
// handlers enforce their own rules (self-service or per-module checks).
const SELF_PATHS = [
  /^rbac\/me$/,
  /^me(\/|$)/,
  /^staff-attendance\/(me|check-in|check-out)$/,
  /^exports\/log$/,            // handler requires <module>:export
  /^approvals(\/|$)/,          // handler requires <module>:approve / own requests
];

// Supervisors: what Operations reaches (requirement doc §1/§2). Payroll,
// payouts/tips, payments, invoices, wallet, expenses, leads and every
// admin-only module stay out of reach.
const SUPERVISOR_MODULES = {
  dashboard: ACTIONS, bookings: ['view', 'export'], dispatch: ACTIONS, operations: ACTIONS,
  field_attendance: ACTIONS, staff: ['view', 'create', 'edit', 'export'], customers: ['view'],
  support: ['view', 'create', 'edit'], shop: ['view', 'edit'], subscriptions: ACTIONS, pricing: ['view'],
};

// ── Baseline matrix (requirement doc §2, least-privilege defaults) ──────────
const DEFAULT_MATRIX = {
  accounts: {
    dashboard: ['view'], analytics: ['view', 'export'],
    payments: ['view', 'manage', 'export'], invoices: ['view', 'manage', 'export'],
    wallet: ['view'], payouts: ['view'],
    expenses: ['view', 'manage', 'export'],
    // export on bookings/subscriptions/shop = their tax-invoice PDF downloads
    bookings: ['view', 'export'], subscriptions: ['view', 'export'], customers: ['view'],
    shop: ['view', 'export'], pricing: ['view'],
  },
  sales: {
    dashboard: ['view'], analytics: ['view'],
    leads: ['view', 'manage'],
    // Create bookings + permitted edits; status changes / reassignment /
    // dispatch are the separate 'dispatch' module (not granted).
    bookings: ['view', 'create', 'edit'],
    customers: ['view', 'create', 'edit'], subscriptions: ['view'],
    // payments: none — sales see payment STATUS on the booking itself.
    shop: ['view'], pricing: ['view'],
  },
  business: {
    dashboard: ['view'], analytics: ['view', 'export'],
    leads: ['view'], bookings: ['view'], operations: ['view'],
    subscriptions: ['view'], customers: ['view'], staff: ['view'],
    payments: ['view'], invoices: ['view'], wallet: ['view'],
    shop: ['view'], pricing: ['view'], marketing: ['view'], support: ['view'],
  },
  hr: {
    dashboard: ['view'], analytics: ['view'],
    // People ops: everyone's check-in/check-out records…
    team_attendance: ['view', 'manage', 'export'],
    // …and the gardener & supervisor workforce (hire, edit, deactivate).
    staff: ['view', 'manage', 'export'],
    // Gardener attendance & leave approvals only — not the rest of field ops,
    // and nothing in payroll.
    field_attendance: ['view', 'manage'],
    // export (not view) on leads = the team performance report only.
    leads: ['export'],
    offer_letters: ['view', 'manage', 'export'],
  },
};

// ── Config (SystemSetting, 30s cache) ───────────────────────────────────────
let cache = null, cacheAt = 0;
const CACHE_MS = 30 * 1000;

async function loadCustomRoles() {
  try {
    const { PanelRole } = require('../models');
    const rows = await PanelRole.findAll({ where: { is_active: true }, order: [['id', 'ASC']] });
    CUSTOM_ROLES.length = 0;
    for (const r of rows) CUSTOM_ROLES.push({ key: r.key, label: r.label, description: r.description });
    // Rebuild the live arrays in place.
    PANEL_ROLES.length = 0;
    PANEL_ROLES.push(...BUILTIN_PANEL_ROLES, ...CUSTOM_ROLES.map((r) => r.key));
    STAFF_ROLES.length = 0;
    STAFF_ROLES.push('admin', 'supervisor', ...PANEL_ROLES);
  } catch (e) { /* table missing on first boot — built-ins only */ }
}

function sanitizeMatrix(input) {
  const out = {};
  for (const role of PANEL_ROLES) {
    const src = (input && input[role]) || {};
    out[role] = {};
    for (const mod of MODULES) {
      const acts = Array.isArray(src[mod.key]) ? src[mod.key].filter((a) => ACTIONS.includes(a)) : [];
      if (acts.length) out[role][mod.key] = [...new Set(acts)];
    }
  }
  return out;
}

// Matrices saved before v2 had attendance/leaves inside 'operations'; carry
// those grants over to the new field_attendance module so nobody silently
// loses gardener attendance. (dispatch, payroll and staff_sensitive start
// empty on purpose — they are the restrictions this version introduces.)
function migrateMatrix(parsed) {
  if (parsed._v >= MATRIX_VERSION) return parsed;
  for (const role of Object.keys(parsed)) {
    const row = parsed[role];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (Array.isArray(row.operations) && !row.field_attendance) row.field_attendance = [...row.operations];
  }
  return parsed;
}

async function getMatrix() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  await loadCustomRoles();
  try {
    const row = await SystemSetting.findOne({ where: { key: SETTING_KEY } });
    if (row && row.value) {
      const parsed = migrateMatrix(JSON.parse(row.value) || {});
      // A role added after the matrix was last saved starts from its
      // baseline; a role the Super Admin explicitly saved — even as all
      // unchecked — keeps exactly what was saved.
      for (const role of PANEL_ROLES) if (!(role in parsed)) parsed[role] = DEFAULT_MATRIX[role] || {};
      cache = sanitizeMatrix(parsed);
    } else {
      cache = sanitizeMatrix(DEFAULT_MATRIX);
    }
  } catch (e) {
    console.error('[rbac] config read failed:', e.message);
    cache = cache || sanitizeMatrix(DEFAULT_MATRIX);
  }
  cacheAt = Date.now();
  return cache;
}

async function saveMatrix(matrix) {
  await loadCustomRoles();
  const value = sanitizeMatrix(matrix);
  const json = JSON.stringify({ ...value, _v: MATRIX_VERSION });
  const [row, created] = await SystemSetting.findOrCreate({ where: { key: SETTING_KEY }, defaults: { value: json } });
  if (!created) await row.update({ value: json });
  cache = value; cacheAt = Date.now();
  return value;
}

function invalidate() { cache = null; cacheAt = 0; }

// ── Permission check ─────────────────────────────────────────────────────────
function parseOverrides(user) {
  const v = user && user.permissions;
  if (!v) return {};
  if (typeof v === 'string') { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return v;
}

// Does an action list grant `action`? manage = every write; any write = view.
function actsGrant(acts, action) {
  if (acts.includes(action)) return true;
  if (WRITE_ACTIONS.includes(action) && acts.includes('manage')) return true;
  if (action === 'manage') return WRITE_ACTIONS.every((a) => acts.includes(a));
  if (action === 'view') return acts.some((a) => a !== 'export');
  return false;
}

// Effective check. `matrix` comes from getMatrix().
function can(user, module, action, matrix) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const o = parseOverrides(user);
  if (user.role === 'business') {
    // Super-Admin parity across the whole panel EXCEPT accounts & roles: the
    // team list stays readable (it feeds lead reassignment), but creating or
    // editing accounts, roles and permissions remains Super Admin only. A
    // per-user override can still take any module away from an individual.
    if (o[`${module}:${action}`] === false) return false;
    if (module === 'users') return action === 'view';
    return true;
  }
  if (user.role === 'supervisor') {
    const acts = SUPERVISOR_MODULES[module];
    return !!acts && acts.includes(action === 'manage' ? 'edit' : action);
  }
  if (!PANEL_ROLES.includes(user.role)) return false;
  const key = `${module}:${action}`;
  if (o[key] === false) return false;
  if (o[key] === true) return true;
  if (WRITE_ACTIONS.includes(action)) {
    if (o[`${module}:manage`] === false) return false;
    if (o[`${module}:manage`] === true) return true;
  }
  if (action === 'view' && ['manage', ...WRITE_ACTIONS].some((a) => o[`${module}:${a}`] === true)) return true;
  const acts = (matrix && matrix[user.role] && matrix[user.role][module]) || [];
  return actsGrant(acts, action);
}

// Full effective module→actions map for one user (drives the dashboard UI).
async function effectivePermissions(user) {
  const matrix = await getMatrix();
  const out = {};
  for (const mod of MODULES) {
    const acts = ACTIONS.filter((a) => can(user, mod.key, a, matrix));
    if (acts.length) out[mod.key] = acts;
  }
  return out;
}

async function userCan(user, module, action) {
  return can(user, module, action, await getMatrix());
}

// ── Request → (module, action) ───────────────────────────────────────────────
const trimPath = (p) => String(p || '').split('?')[0].replace(/^\/+|\/+$/g, '');
const moduleForPath = (path) => PREFIX_TO_MODULE[trimPath(path).split('/')[0]] || null;

// GET routes that are really exports/downloads (checked by suffix).
const isExportPath = (path) => /\/(invoice|export|download|report|receipt)s?(\/|\?|$)/.test(String(path || ''));
const APPROVE_RE = /\/(approve|reject|decide|confirm-paid)$/;

function resolve(method, path) {
  const p = trimPath(path);
  const m = String(method || 'GET').toUpperCase();
  for (const r of ROUTE_RULES) {
    if (r.methods && !r.methods.includes(m)) continue;
    if (r.re.test(p)) return { module: r.module, action: r.action || actionFor(m, p) };
  }
  return { module: moduleForPath(p), action: actionFor(m, p) };
}

function actionFor(method, p) {
  if (method === 'GET' || method === 'HEAD') return isExportPath('/' + p) ? 'export' : 'view';
  if (APPROVE_RE.test('/' + p)) return 'approve';
  if (method === 'DELETE') return 'delete';
  if (method === 'PUT' || method === 'PATCH') return 'edit';
  // POST on a specific record (…/12/allocate) changes it; POST on a collection creates.
  return /(^|\/)\d+(\/|$)/.test(p) ? 'edit' : 'create';
}

const isSelfPath = (p) => SELF_PATHS.some((re) => re.test(trimPath(p)));

const deny = (res, action, module) => res.status(403).json({
  success: false,
  code: 'NO_PERMISSION',
  message: `Your role does not have ${action} access to ${module ? `the ${module} section` : 'this section'}. Ask the Super Admin to grant it in Team & Roles.`,
});

// ── Request guard (mounted on /admin before the routes, after authenticate) ─
async function guard(req, res, next) {
  try {
    const user = req.user;
    if (!user || !STAFF_ROLES.includes(user.role)) {
      // Roles may have been added since the last refresh.
      if (user && !['customer', 'gardener'].includes(user.role)) await getMatrix();
      if (!user || !STAFF_ROLES.includes(user.role)) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }
    }
    const { module, action } = resolve(req.method, req.path);
    req.rbac = { module: module || 'other', action };
    if (isSelfPath(req.path)) { req.rbac.self = true; return next(); }
    if (user.role === 'admin') return next();

    const matrix = await getMatrix();
    if (user.role === 'supervisor') {
      // Per-route authorize() lists still apply on top of this.
      if (!module || !can(user, module, action, matrix)) return deny(res, action, module);
      return next();
    }
    if (!module || !can(user, module, action, matrix)) return deny(res, action, module);
    req.rbacApproved = true; // lets the legacy per-route authorize() pass
    next();
  } catch (err) {
    console.error('[rbac] guard error:', err.message);
    res.status(500).json({ success: false, message: 'Permission check failed' });
  }
}

// Route-level helper: require module:action (used where the module is not the
// path prefix, e.g. report exports and approval decisions).
const requirePermission = (module, action) => async (req, res, next) => {
  try {
    if (await userCan(req.user, module, action)) return next();
    return deny(res, action, module);
  } catch (e) { res.status(500).json({ success: false, message: 'Permission check failed' }); }
};

// Kept for callers that write ad-hoc audit rows.
function logAudit(row) { return require('./audit.service').write(row); }

module.exports = {
  PANEL_ROLES, STAFF_ROLES, BUILTIN_PANEL_ROLES, CUSTOM_ROLES, RESERVED_ROLE_KEYS,
  ADMIN_ONLY_MODULES, MODULES, ACTIONS, WRITE_ACTIONS, DEFAULT_MATRIX, SUPERVISOR_MODULES,
  getMatrix, saveMatrix, invalidate, loadCustomRoles, can, userCan, effectivePermissions,
  guard, requirePermission, moduleForPath, resolve, isExportPath, logAudit,
};
