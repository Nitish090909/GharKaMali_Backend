// ─────────────────────────────────────────────────────────────────────────────
// Audit trail (requirement doc §3 "Audit trail", §6 audit_logs).
//
// auditOnFinish is mounted once in front of every API route. For panel staff
// it writes one audit_logs row per write (and per export download) AFTER the
// handler has finished, so the row carries the real outcome:
//   status_code + outcome  success (<400) | rejected (401/403) | failed (other ≥400)
//                          | pending_approval (202 from the maker-checker gate)
//   entity_type/entity_id  taken from the path (…/coupons/12 → coupons, 12)
//   before_value/after_value  the CHANGED fields only, for the entities in
//                          SNAPSHOT_RULES (users, gardener profile, pricing,
//                          coupons, settings, gardener policy, bookings…)
// Customers' and gardeners' own app calls are not written here.
// Auditing must never block or fail a request: every write is best-effort.
// ─────────────────────────────────────────────────────────────────────────────
const SENSITIVE_KEYS = /pass(word)?|otp|token|secret|totp|invite_token/i;
const MAX_TEXT = 8000;

const clip = (s) => (s && s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '…' : s);

function sanitizedBody(body) {
  try {
    if (!body || typeof body !== 'object') return null;
    const clone = {};
    for (const [k, v] of Object.entries(body)) clone[k] = SENSITIVE_KEYS.test(k) ? '[redacted]' : v;
    const s = JSON.stringify(clone);
    return s === '{}' ? null : (s.length > 4000 ? s.slice(0, 4000) + '…' : s);
  } catch { return null; }
}

const clientIp = (req) => String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '').slice(0, 64) || null;

// Direct write (login events, export logs, approval decisions…).
async function write(row) {
  try {
    const { AuditLog } = require('../models');
    const r = { ...row };
    if (r.body && typeof r.body !== 'string') r.body = sanitizedBody(r.body);
    for (const k of ['before_value', 'after_value']) {
      if (r[k] && typeof r[k] !== 'string') r[k] = clip(JSON.stringify(r[k]));
    }
    if (r.path) r.path = String(r.path).slice(0, 500);
    if (r.entity_id != null) r.entity_id = String(r.entity_id).slice(0, 64);
    if (r.user_agent) r.user_agent = String(r.user_agent).slice(0, 255);
    await AuditLog.create(r);
  } catch (e) { console.error('[audit] write failed:', e.message); }
}

// ── Before/after snapshots ───────────────────────────────────────────────────
const plain = (inst) => (inst ? (typeof inst.get === 'function' ? inst.get({ plain: true }) : inst) : null);
const USER_SAFE = { exclude: ['password', 'otp', 'otp_expires_at', 'totp_secret', 'invite_token_hash', 'fcm_token'] };

const model = (name) => require('../models')[name];
const byPk = (name, attrs) => async (m) => plain(await model(name).findByPk(m[1], attrs ? { attributes: attrs } : undefined));
const setting = (key) => async () => plain(await model('SystemSetting').findOne({ where: { key } }));

const SNAPSHOT_RULES = [
  { re: /^\/admin\/panel-users\/(\d+)(?:\/(?:suspend|unsuspend|reactivate|2fa\/reset|invite))?$/, methods: ['PATCH', 'POST', 'DELETE'], load: byPk('User', USER_SAFE) },
  {
    re: /^\/admin\/gardeners\/(\d+)(?:\/(?:toggle|engagement))?$/,
    load: async (m) => {
      const u = plain(await model('User').findByPk(m[1], { attributes: USER_SAFE }));
      const gp = plain(await model('GardenerProfile').findOne({ where: { user_id: m[1] } }));
      return u ? { ...u, gardenerProfile: gp } : null;
    },
  },
  { re: /^\/admin\/supervisors\/(\d+)$/, load: byPk('User', USER_SAFE) },
  { re: /^\/admin\/coupons\/(\d+)$/, load: byPk('Coupon') },
  { re: /^\/admin\/settings\/([^/]+)$/, load: async (m) => plain(await model('SystemSetting').findOne({ where: { key: decodeURIComponent(m[1]) } })) },
  { re: /^\/admin\/gardener-policy$/, load: setting('gardener_policy_config') },
  { re: /^\/admin\/pricing\/monthly-matrix$/, load: setting('monthly_plan_matrix') },
  { re: /^\/admin\/rbac\/config$/, load: setting('rbac_config') },
  { re: /^\/admin\/tips\/config$/, load: setting('tip_config') },
  { re: /^\/admin\/wallet\/config$/, load: setting('wallet_config') },
  { re: /^\/admin\/blocked-dates$/, load: setting('blocked_booking_dates') },
  { re: /^\/admin\/approval-thresholds$/, load: setting('approval_thresholds') },
  { re: /^\/admin\/pricing\/one-time\/zones\/(\d+)$/, load: byPk('Geofence') },
  { re: /^\/admin\/geofence\/(\d+)$/, load: byPk('Geofence') },
  { re: /^\/admin\/zones\/(\d+)$/, load: byPk('ServiceZone') },
  { re: /^\/admin\/plans\/(\d+)(?:\/active)?$/, load: byPk('ServicePlan') },
  { re: /^\/admin\/surcharges\/(\d+)$/, load: byPk('Surcharge') },
  { re: /^\/admin\/addons\/(\d+)$/, load: byPk('AddOnService') },
  { re: /^\/admin\/shop\/products\/(\d+)$/, load: byPk('Product') },
  { re: /^\/admin\/bookings\/(\d+)\/(?:status|reassign)$/, load: byPk('Booking', ['id', 'status', 'gardener_id', 'assigned_at', 'completed_at', 'reassignment_reason']) },
  { re: /^\/admin\/manual-invoices\/(\d+)(?:\/void)?$/, methods: ['PATCH', 'PUT', 'DELETE', 'POST'], load: byPk('ManualInvoice') },
  { re: /^\/admin\/leads\/(\d+)$/, methods: ['PATCH'], load: byPk('Lead', ['id', 'status', 'notes', 'follow_up_on', 'follow_up_time', 'assigned_to_name', 'assigned_to_id']) },
  { re: /^\/admin\/expenses\/(\d+)(?:\/\w+)?$/, methods: ['PATCH', 'PUT', 'DELETE', 'POST'], load: byPk('Expense') },
  { re: /^\/complaints\/(\d+)$/, load: byPk('Complaint') },
];

function findRule(method, rel) {
  for (const r of SNAPSHOT_RULES) {
    if (!(r.methods || ['PUT', 'PATCH', 'DELETE']).includes(method)) continue;
    const m = rel.match(r.re);
    if (m) return { rule: r, m };
  }
  return null;
}

const IGNORED_DIFF_KEYS = new Set(['updated_at', 'updatedAt']);
function diff(before, after) {
  const b = before || {}, a = after || {};
  const out = { before: {}, after: {} };
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  for (const k of keys) {
    if (IGNORED_DIFF_KEYS.has(k)) continue;
    const bv = SENSITIVE_KEYS.test(k) ? '[redacted]' : b[k];
    const av = SENSITIVE_KEYS.test(k) ? '[redacted]' : a[k];
    if (JSON.stringify(bv) !== JSON.stringify(av)) {
      if (SENSITIVE_KEYS.test(k)) { out.before[k] = '[changed]'; out.after[k] = '[changed]'; continue; }
      out.before[k] = bv === undefined ? null : bv;
      out.after[k] = av === undefined ? null : av;
    }
  }
  return out;
}

function entityFromPath(rel) {
  const segs = rel.split('?')[0].split('/').filter(Boolean);
  if (segs[0] === 'admin') segs.shift();
  const idx = segs.findIndex((s) => /^\d+$/.test(s));
  if (idx > 0) return { entity_type: segs[idx - 1].slice(0, 40), entity_id: segs[idx] };
  if (segs[0] === 'settings' && segs[1]) return { entity_type: 'settings', entity_id: decodeURIComponent(segs[1]) };
  return { entity_type: (segs[0] || '').slice(0, 40) || null, entity_id: null };
}

const outcomeFor = (code) => (code === 202 ? 'pending_approval' : code < 400 ? 'success' : (code === 401 || code === 403) ? 'rejected' : 'failed');

// ── Middleware ───────────────────────────────────────────────────────────────
async function auditOnFinish(req, res, next) {
  const method = req.method;
  if (method === 'OPTIONS') return next();
  const rel = (req.originalUrl || req.url || '').split('?')[0].replace(/^\/api(?=\/)/, '');
  const isWrite = !['GET', 'HEAD'].includes(method);
  const found = isWrite ? findRule(method, rel) : null;
  if (found) {
    try { req._auditBefore = await found.rule.load(found.m); } catch (_) { req._auditBefore = null; }
  }
  res.on('finish', () => {
    setImmediate(async () => {
      try {
        if (req.skipAudit) return;
        const user = req.user;
        const { isStaffRole } = require('../middleware/auth');
        if (!user || !isStaffRole(user.role)) return;
        const rbac = require('./rbac.service');
        const forRbac = rel.replace(/^\/admin\//, '');
        const exportGet = !isWrite && (rbac.isExportPath(rel) || req.auditExport);
        if (!isWrite && !exportGet) return;
        const resolved = req.rbac || rbac.resolve(method, forRbac);
        let module = resolved.module;
        if (!module || module === 'other') module = rbac.moduleForPath(forRbac) || forRbac.split('/')[0] || 'other';
        const code = res.statusCode;
        let before_value = null, after_value = null;
        if (found && code < 400) {
          let after = null;
          try { after = await found.rule.load(found.m); } catch (_) { /* ignore */ }
          const d = diff(req._auditBefore, after);
          if (Object.keys(d.before).length || Object.keys(d.after).length) {
            before_value = d.before; after_value = d.after;
          }
        }
        await write({
          actor_id: user.id, actor_name: user.name, actor_role: user.role,
          method, path: req.originalUrl || rel,
          module: String(module).slice(0, 40), action: resolved.action,
          body: isWrite ? req.body : null,
          ip: clientIp(req), user_agent: req.headers['user-agent'] || null,
          ...entityFromPath(rel),
          status_code: code, outcome: outcomeFor(code),
          before_value, after_value,
        });
      } catch (e) { console.error('[audit] finish hook failed:', e.message); }
    });
  });
  next();
}

module.exports = { auditOnFinish, write, sanitizedBody, clientIp, diff, entityFromPath, outcomeFor };
