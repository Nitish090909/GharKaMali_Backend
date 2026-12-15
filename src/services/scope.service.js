// ─────────────────────────────────────────────────────────────────────────────
// Record-level scoping + sensitive-field masking for panel staff.
//
// Supervisors (requirement doc §1 Operations, §7 "Operations can only see
// assigned jobs, staff and geography"):
//   team      = gardeners whose GardenerProfile.supervisor_id = the supervisor
//   geography = the supervisor's own geofence + every geofence their team serves
//   bookings  = bookings of team gardeners, plus UNASSIGNED bookings in their
//               geography (nobody's job yet — needed for dispatch/assignment)
//   customers = customers with at least one booking in scope
// Everything below is a no-op for every other role.
//
// Masking (§5 "Do not expose salary, bank details, tax identifiers…"):
//   bank_account / bank_ifsc   → visible with payroll:view or staff_sensitive:view
//   monthly_salary_paise       → visible with payroll:view or staff_sensitive:view
//   id_proof_number / image    → visible with staff_sensitive:view
// Super Admin and business managers see everything; supervisors never do.
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');

const isSupervisor = (req) => !!(req.user && req.user.role === 'supervisor');

async function supervisorScope(req) {
  if (!isSupervisor(req)) return null;
  if (req._scope) return req._scope;
  const { GardenerProfile, GardenerZone, User } = require('../models');
  const team = await GardenerProfile.findAll({ where: { supervisor_id: req.user.id }, attributes: ['user_id'], raw: true });
  const gardenerIds = team.map((t) => Number(t.user_id));
  const zones = gardenerIds.length
    ? await GardenerZone.findAll({ where: { gardener_id: { [Op.in]: gardenerIds } }, attributes: ['geofence_id'], raw: true })
    : [];
  const geofenceIds = [...new Set([req.user.geofence_id, ...zones.map((z) => z.geofence_id)].filter((v) => v != null).map(Number))];
  const names = gardenerIds.length
    ? (await User.findAll({ where: { id: { [Op.in]: gardenerIds } }, attributes: ['name'], raw: true })).map((u) => String(u.name || '').trim().toLowerCase())
    : [];
  req._scope = {
    gardenerIds, geofenceIds,
    gardenerSet: new Set(gardenerIds), geofenceSet: new Set(geofenceIds),
    nameSet: new Set(names.filter(Boolean)),
  };
  return req._scope;
}

const nz = (arr) => (arr.length ? arr : [0]);
function bookingWhere(scope) {
  return {
    [Op.or]: [
      { gardener_id: { [Op.in]: nz(scope.gardenerIds) } },
      { gardener_id: null, geofence_id: { [Op.in]: nz(scope.geofenceIds) } },
    ],
  };
}
function bookingVisible(scope, b) {
  if (!b) return false;
  if (b.gardener_id) return scope.gardenerSet.has(Number(b.gardener_id));
  return b.geofence_id != null && scope.geofenceSet.has(Number(b.geofence_id));
}
async function customerIds(scope) {
  if (scope._customerIds) return scope._customerIds;
  const { Booking } = require('../models');
  const rows = await Booking.findAll({ where: bookingWhere(scope), attributes: ['customer_id'], group: ['customer_id'], raw: true });
  scope._customerIds = new Set(rows.map((r) => Number(r.customer_id)).filter(Boolean));
  return scope._customerIds;
}

// ── Entity checks ────────────────────────────────────────────────────────────
const CHECKS = {
  async booking(scope, id) {
    const { Booking } = require('../models');
    return bookingVisible(scope, await Booking.findByPk(id, { attributes: ['id', 'gardener_id', 'geofence_id'], raw: true }));
  },
  async gardener(scope, id) { return scope.gardenerSet.has(Number(id)); },
  async customer(scope, id) { return (await customerIds(scope)).has(Number(id)); },
  async complaint(scope, id, req) {
    const { Complaint } = require('../models');
    const c = await Complaint.findByPk(id, { attributes: ['id', 'assigned_to', 'gardener_id'], raw: true });
    return !!c && (Number(c.assigned_to) === req.user.id || scope.gardenerSet.has(Number(c.gardener_id)));
  },
  async sla(scope, id) {
    const { SLABreach } = require('../models');
    const r = await SLABreach.findByPk(id, { attributes: ['id', 'gardener_id', 'booking_id'], raw: true });
    if (!r) return false;
    if (r.gardener_id) return scope.gardenerSet.has(Number(r.gardener_id));
    return r.booking_id ? CHECKS.booking(scope, r.booking_id) : false;
  },
  async escalation(scope, id) { return gardenerOf('Escalation', scope, id); },
  async assetRequest(scope, id) { return gardenerOf('AssetRequest', scope, id); },
  async dispatchOffer(scope, id) { return gardenerOf('DispatchOffer', scope, id); },
  async leave(scope, id) { return gardenerOf('LeaveRequest', scope, id); },
  async serviceLead(scope, id) { return gardenerOf('ServiceLead', scope, id); },
  async customerRequest(scope, id) {
    const { CustomerRequest } = require('../models');
    const r = await CustomerRequest.findByPk(id, { attributes: ['id', 'booking_id', 'customer_id'], raw: true });
    if (!r) return false;
    if (r.booking_id) return CHECKS.booking(scope, r.booking_id);
    return (await customerIds(scope)).has(Number(r.customer_id));
  },
  // Unallocated stock is shared; an issued asset belongs to its holder's supervisor.
  async asset(scope, id) {
    const { AssetAllocation } = require('../models');
    const al = await AssetAllocation.findOne({ where: { asset_id: id, status: 'issued' }, attributes: ['gardener_id'], raw: true });
    return !al || scope.gardenerSet.has(Number(al.gardener_id));
  },
  async manualPlan(scope, id) {
    const { ManualPlan } = require('../models');
    const p = await ManualPlan.findByPk(id, { attributes: ['id', 'gardener_name'], raw: true });
    return !!p && scope.nameSet.has(String(p.gardener_name || '').trim().toLowerCase());
  },
};
async function gardenerOf(modelName, scope, id) {
  const r = await require('../models')[modelName].findByPk(id, { attributes: ['id', 'gardener_id'], raw: true });
  return !!r && scope.gardenerSet.has(Number(r.gardener_id));
}

const notFound = (res) => res.status(404).json({ success: false, message: 'Not found in your team' });

// Supervisor may only touch an entity in scope (404 otherwise, so ids can't be probed).
const guardEntity = (kind, param = 'id') => async (req, res, next) => {
  try {
    const scope = await supervisorScope(req);
    if (!scope) return next();
    const id = req.params[param];
    if (!id || !(await CHECKS[kind](scope, id, req))) return notFound(res);
    next();
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// Gardener ids in the body (assign/allocate/transfer targets) must be in the team.
const guardBodyGardener = (...fields) => async (req, res, next) => {
  try {
    const scope = await supervisorScope(req);
    if (!scope) return next();
    for (const f of fields) {
      const v = req.body && req.body[f];
      if (v != null && v !== '' && !scope.gardenerSet.has(Number(v))) {
        return res.status(403).json({ success: false, message: 'That gardener is not in your team' });
      }
    }
    next();
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// Filter a list response for supervisors. pick(body) returns the array (or
// null); keep(item, scope, req) decides. Count fields named in `counts` are
// reduced by the number of removed items.
const filterList = (pick, keep, { counts = [] } = {}) => async (req, res, next) => {
  try {
    const scope = await supervisorScope(req);
    if (!scope) return next();
    const custIds = await customerIds(scope);
    const json = res.json.bind(res);
    res.json = (body) => {
      try {
        if (body && body.success !== false) {
          const plainBody = JSON.parse(JSON.stringify(body));
          const holder = pick(plainBody);
          if (holder && Array.isArray(holder.arr)) {
            const before = holder.arr.length;
            const kept = holder.arr.filter((it) => keep(it, scope, { custIds, req }));
            holder.set(kept);
            const removed = before - kept.length;
            for (const c of counts) {
              const o = c.split('.').slice(0, -1).reduce((x, k) => (x ? x[k] : x), plainBody);
              const k = c.split('.').pop();
              if (o && typeof o[k] === 'number') o[k] = Math.max(0, o[k] - removed);
            }
          }
          return json(plainBody);
        }
      } catch (e) { console.error('[scope] filter failed:', e.message); return json({ success: false, message: 'Scope filter failed' }); }
      return json(body);
    };
    next();
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};
// Common pickers.
const at = (...path) => (body) => {
  let parent = body;
  for (const k of path.slice(0, -1)) parent = parent && parent[k];
  const last = path[path.length - 1];
  if (!parent || !Array.isArray(parent[last])) return null;
  return { arr: parent[last], set: (v) => { parent[last] = v; } };
};
const inTeam = (field) => (it, scope) => scope.gardenerSet.has(Number(it[field] ?? (it.gardener && it.gardener.id)));

// ── Masking ──────────────────────────────────────────────────────────────────
const last4 = (v) => {
  if (v == null || v === '') return v;
  const s = String(v);
  return s.length <= 4 ? '••••' : '•'.repeat(Math.min(s.length - 4, 8)) + s.slice(-4);
};

function maskWalk(node, flags, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (Array.isArray(node)) { for (const n of node) maskWalk(n, flags, depth + 1); return; }
  if (!flags.bank) {
    if ('bank_account' in node) node.bank_account = last4(node.bank_account);
    if ('bank_ifsc' in node) node.bank_ifsc = last4(node.bank_ifsc);
  }
  if (!flags.salary && 'monthly_salary_paise' in node && node.monthly_salary_paise != null) {
    node.monthly_salary_paise = null; node.monthly_salary_masked = true;
  }
  if (!flags.id) {
    if ('id_proof_number' in node) node.id_proof_number = last4(node.id_proof_number);
    if ('id_proof_image' in node && node.id_proof_image) node.id_proof_image = null;
  }
  for (const v of Object.values(node)) if (v && typeof v === 'object') maskWalk(v, flags, depth + 1);
}

// Mounted globally; acts only when a staff user lacking the permissions gets
// a JSON response. The matrix is pre-loaded (cached) so the check is sync.
async function maskSensitive(req, res, next) {
  try {
    const rbac = require('./rbac.service');
    const matrix = await rbac.getMatrix();
    const json = res.json.bind(res);
    res.json = (body) => {
      try {
        const u = req.user;
        if (!u || ['customer', 'gardener', 'admin', 'business'].includes(u.role) || !body || typeof body !== 'object') return json(body);
        const sensitive = rbac.can(u, 'staff_sensitive', 'view', matrix);
        const payroll = rbac.can(u, 'payroll', 'view', matrix);
        const flags = { bank: sensitive || payroll, salary: sensitive || payroll, id: sensitive };
        if (flags.bank && flags.salary && flags.id) return json(body);
        const text = JSON.stringify(body);
        if (!/"(bank_account|bank_ifsc|monthly_salary_paise|id_proof_number|id_proof_image)"/.test(text)) return json(body);
        const copy = JSON.parse(text);
        maskWalk(copy, flags);
        return json(copy);
      } catch (e) { console.error('[scope] mask failed:', e.message); return json({ success: false, message: 'Response masking failed' }); }
    };
  } catch (e) { /* never block on masking setup */ }
  next();
}

module.exports = {
  isSupervisor, supervisorScope, bookingWhere, bookingVisible, customerIds,
  guardEntity, guardBodyGardener, filterList, at, inTeam, maskSensitive, maskWalk, last4,
};
