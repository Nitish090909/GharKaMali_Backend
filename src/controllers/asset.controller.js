// ─── TOOLS & ASSETS (Visit Report spec §20) ───────────────────────────────────
// Asset master + allocation lifecycle (issue → acknowledge → return/transfer/
// replace), damage/lost reporting, maintenance history, supervisor dashboard.
// Every movement writes an AssetEvent — the audit trail that settles disputes.
const { Op } = require('sequelize');
const {
  Asset, AssetAllocation, AssetEvent, AssetMaintenance, AssetRequest, User, GardenerProfile, sequelize
} = require('../models');

const fail = (res, code, message, extra) => res.status(code).json({ success: false, message, ...(extra || {}) });
const CONDITIONS = ['new', 'good', 'fair', 'damaged', 'broken', 'missing'];
// allocated = issued, awaiting the gardener's acknowledgement; in_use = acknowledged.
const STATUSES = ['available', 'allocated', 'in_use', 'maintenance', 'damaged', 'lost', 'retired'];
const HELD = ['allocated', 'in_use'];

// Multipart forms send strings: 'false' must not become true.
const toBool = (v) => v === true || v === 1 || ['true', '1', 'yes', 'on'].includes(String(v).toLowerCase());
const toNum = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
// Uploaded photo (multipart field) or a URL in the JSON body.
const photoFrom = (req, field, urlField) => {
  const f = req.files && req.files[field] && req.files[field][0];
  if (f) return `${process.env.BASE_URL || 'http://localhost:3000'}/uploads/assets/${f.filename}`;
  const u = req.body && req.body[urlField];
  return u ? String(u).slice(0, 500) : null;
};
async function highValueLimit() {
  const Q = require('../services/visitQuality.service');
  return Q.num(await Q.getSettings(), 'asset_high_value_paise');
}
const isHighValue = (asset, limit) => !asset.is_consumable && Number(asset.purchase_cost_paise) >= limit && limit > 0;

const logEvent = (asset_id, event, req, { allocation_id, note, details } = {}) =>
  AssetEvent.create({
    asset_id, allocation_id: allocation_id || null, event,
    actor_id: req.user?.id || null, actor_role: req.user?.role || 'system',
    note: note || null, details: details || null
  }).catch(e => console.error('[assets] event log failed:', e.message));

async function nextAssetCode() {
  const last = await Asset.findOne({ order: [['id', 'DESC']], attributes: ['asset_code'] });
  const n = last ? (parseInt(String(last.asset_code).replace(/\D/g, ''), 10) || 0) + 1 : 1;
  return `GKM-TOOL-${String(n).padStart(4, '0')}`;
}

const openAllocation = (assetId) =>
  AssetAllocation.findOne({ where: { asset_id: assetId, status: 'issued' }, order: [['id', 'DESC']] });

// ── Master ────────────────────────────────────────────────────────────────────

// POST /admin/assets { name, category, is_consumable?, condition?, purchase_cost_paise?, purchase_date?, photo_url?, notes? }
exports.create = async (req, res) => {
  try {
    const { name, category } = req.body || {};
    if (!name || !String(name).trim()) return fail(res, 400, 'name is required');
    if (!category || !String(category).trim()) return fail(res, 400, 'category is required');
    const asset = await Asset.create({
      asset_code: req.body.asset_code?.trim() || await nextAssetCode(),
      name: String(name).trim().slice(0, 100),
      category: String(category).trim().toLowerCase().slice(0, 60),
      is_consumable: toBool(req.body.is_consumable),
      condition: CONDITIONS.includes(req.body.condition) ? req.body.condition : 'new',
      purchase_cost_paise: toNum(req.body.purchase_cost_paise) != null ? Math.round(toNum(req.body.purchase_cost_paise)) : null,
      purchase_date: req.body.purchase_date || null,
      photo_url: photoFrom(req, 'photo', 'photo_url'),
      operating_hours: toNum(req.body.operating_hours),
      notes: req.body.notes || null
    });
    await logEvent(asset.id, 'created', req, { details: { name: asset.name, category: asset.category } });
    res.json({ success: true, message: `Asset ${asset.asset_code} created`, data: asset });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') return fail(res, 409, 'That asset code already exists');
    fail(res, 500, err.message);
  }
};

// GET /admin/assets?status=&category=&gardener_id=&q=
exports.list = async (req, res) => {
  try {
    const where = {};
    if (STATUSES.includes(req.query.status)) where.status = req.query.status;
    if (req.query.category) where.category = String(req.query.category).toLowerCase();
    if (req.query.q) {
      where[Op.or] = [
        { name: { [Op.like]: `%${req.query.q}%` } },
        { asset_code: { [Op.like]: `%${req.query.q}%` } }
      ];
    }
    const include = [{
      model: AssetAllocation, as: 'allocations', required: false,
      where: { status: 'issued' },
      include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }]
    }];
    let rows = await Asset.findAll({ where, include, order: [['id', 'DESC']], limit: 1000 });
    if (req.query.gardener_id) {
      rows = rows.filter(a => a.allocations?.some(al => al.gardener_id === +req.query.gardener_id));
    }
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/assets/:id — edit master fields / status override (audited).
exports.update = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    const updates = {};
    for (const f of ['name', 'category', 'notes', 'purchase_date', 'next_service_due']) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    const photo = photoFrom(req, 'photo', 'photo_url');
    if (photo || req.body.photo_url !== undefined) updates.photo_url = photo;
    if (req.body.operating_hours !== undefined) updates.operating_hours = toNum(req.body.operating_hours);
    if (req.body.purchase_cost_paise !== undefined) {
      updates.purchase_cost_paise = toNum(req.body.purchase_cost_paise) != null ? Math.round(toNum(req.body.purchase_cost_paise)) : null;
    }
    if (req.body.condition !== undefined && CONDITIONS.includes(req.body.condition)) updates.condition = req.body.condition;
    if (req.body.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) return fail(res, 400, `status must be one of: ${STATUSES.join(', ')}`);
      const open = await openAllocation(asset.id);
      if (!HELD.includes(req.body.status) && open) {
        return fail(res, 400, 'Asset has an open allocation — return or transfer it first');
      }
      if (HELD.includes(req.body.status) && !open && !asset.is_consumable) {
        return fail(res, 400, `Issue the asset to a gardener instead of setting it ${req.body.status}`);
      }
      updates.status = req.body.status;
    }
    await asset.update(updates);
    await logEvent(asset.id, updates.status ? 'status_change' : 'updated', req, { details: updates, note: req.body.reason });
    res.json({ success: true, message: 'Asset updated', data: asset });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/assets/:id/history — allocations + events + maintenance.
exports.history = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id, {
      include: [
        {
          model: AssetAllocation, as: 'allocations',
          include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }]
        },
        { model: AssetEvent, as: 'events', include: [{ model: User, as: 'actor', attributes: ['id', 'name'] }] },
        { model: AssetMaintenance, as: 'maintenance' }
      ],
      order: [
        [{ model: AssetAllocation, as: 'allocations' }, 'id', 'DESC'],
        [{ model: AssetEvent, as: 'events' }, 'id', 'DESC'],
        [{ model: AssetMaintenance, as: 'maintenance' }, 'service_date', 'DESC']
      ]
    });
    if (!asset) return fail(res, 404, 'Asset not found');
    res.json({ success: true, data: asset });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Allocation lifecycle ──────────────────────────────────────────────────────

// Issue an asset to a gardener (shared by allocate, replace and request
// fulfilment). Spec §20.10 controls: no double allocation of a reusable
// asset; high-value equipment (purchase cost ≥ SystemSetting
// asset_high_value_paise) needs an issue photo and a supervisor/admin
// approver. Returns { allocation } or { error: [code, message] }.
async function issueAsset(asset, gardener, req, { quantity, condition, issuePhoto, expectedReturn, note, skipOpenCheck } = {}) {
  if (!asset.is_consumable && !skipOpenCheck) {
    if (await openAllocation(asset.id)) return { error: [409, 'Asset is already allocated — return or transfer it first'] };
    if (!['available', 'damaged'].includes(asset.status)) return { error: [400, `Asset is ${asset.status} and cannot be issued`] };
  }
  let approval = {};
  if (isHighValue(asset, await highValueLimit())) {
    if (!issuePhoto) return { error: [400, 'High-value equipment needs a photo at issue (issue_photo upload or issue_photo_url)'] };
    if (!['admin', 'supervisor', 'business'].includes(req.user.role)) {
      return { error: [403, 'High-value equipment must be issued (approved) by a supervisor or admin'] };
    }
    approval = { approved_by: req.user.id, approved_at: new Date() };
  }
  const allocation = await AssetAllocation.create({
    asset_id: asset.id, gardener_id: gardener.id,
    quantity: asset.is_consumable ? Math.max(1, Math.round(+quantity) || 1) : 1,
    issued_by: req.user.id, issued_at: new Date(),
    condition_at_issue: CONDITIONS.includes(condition) ? condition : asset.condition,
    issue_photo_url: issuePhoto || null,
    expected_return_date: expectedReturn || null,
    notes: note || null,
    ...approval
  });
  if (!asset.is_consumable) await asset.update({ status: 'allocated' });
  await logEvent(asset.id, 'issued', req, {
    allocation_id: allocation.id, note,
    details: { gardener_id: gardener.id, gardener_name: gardener.name, quantity: allocation.quantity, high_value_approved_by: approval.approved_by || undefined }
  });
  require('../services/notification.service').notifyUserEverywhere(gardener.id, {
    title: '🛠️ Tool Issued to You',
    body: `${asset.name} (${asset.asset_code}) has been issued to you. Open My Tools to acknowledge receipt.`,
    type: 'info', data: { type: 'asset_issued', screen: 'my_tools', allocation_id: allocation.id }
  }).catch(() => {});
  return { allocation };
}

// POST /admin/assets/:id/allocate (JSON or multipart with 'issue_photo')
//   { gardener_id, quantity?, condition?, expected_return_date?, issue_photo_url?, note? }
exports.allocate = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    const { gardener_id } = req.body || {};
    if (!gardener_id) return fail(res, 400, 'gardener_id is required');
    const gardener = await User.findOne({ where: { id: gardener_id, role: 'gardener', is_active: true } });
    if (!gardener) return fail(res, 404, 'Gardener not found or inactive');
    const r = await issueAsset(asset, gardener, req, {
      quantity: req.body.quantity, condition: req.body.condition,
      issuePhoto: photoFrom(req, 'issue_photo', 'issue_photo_url'),
      expectedReturn: req.body.expected_return_date, note: req.body.note
    });
    if (r.error) return fail(res, r.error[0], r.error[1]);
    res.json({ success: true, message: `${asset.asset_code} issued to ${gardener.name}`, data: r.allocation });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/assets/:id/replace (JSON or multipart 'return_photo' / 'issue_photo')
//   { replacement_asset_id, condition, note?, return_photo_url?, issue_photo_url? }
// Spec §20.5: closes the old allocation as 'replaced' and issues the
// replacement to the same gardener as a new allocation (history kept).
exports.replace = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    if (asset.is_consumable) return fail(res, 400, 'Consumables are re-issued, not replaced');
    const old = await openAllocation(asset.id);
    if (!old) return fail(res, 400, 'No open allocation to replace');
    const condition = req.body?.condition;
    if (!CONDITIONS.includes(condition)) return fail(res, 400, `condition (of the old asset) must be one of: ${CONDITIONS.join(', ')}`);
    const repl = await Asset.findByPk(req.body.replacement_asset_id);
    if (!repl) return fail(res, 404, 'Replacement asset not found');
    if (repl.id === asset.id) return fail(res, 400, 'Pick a different asset as the replacement');
    const gardener = await User.findByPk(old.gardener_id);
    if (!gardener) return fail(res, 404, 'Gardener not found');

    const r = await issueAsset(repl, gardener, req, {
      condition: repl.condition, issuePhoto: photoFrom(req, 'issue_photo', 'issue_photo_url'),
      note: req.body.note || `Replacement for ${asset.asset_code}`
    });
    if (r.error) return fail(res, r.error[0], r.error[1]);
    await old.update({
      status: 'replaced', returned_at: new Date(), received_by: req.user.id,
      condition_at_return: condition, return_photo_url: photoFrom(req, 'return_photo', 'return_photo_url'),
      replaced_by_allocation_id: r.allocation.id,
      notes: [old.notes, req.body.note].filter(Boolean).join(' | ') || null
    });
    const newStatus = condition === 'missing' ? 'lost' : ['damaged', 'broken'].includes(condition) ? 'damaged' : 'available';
    await asset.update({ status: newStatus, condition: condition === 'missing' ? asset.condition : condition });
    await logEvent(asset.id, 'replaced', req, {
      allocation_id: old.id, note: req.body.note,
      details: { condition, asset_status: newStatus, replacement_asset_id: repl.id, replacement_allocation_id: r.allocation.id, gardener_id: gardener.id }
    });
    // Close any pending replacement request for this allocation.
    await AssetRequest.update(
      { status: 'fulfilled', fulfilled_allocation_id: r.allocation.id, fulfilled_at: new Date(), reviewed_by: req.user.id, reviewed_at: new Date() },
      { where: { replaces_allocation_id: old.id, status: { [Op.in]: ['pending', 'approved'] } } }
    ).catch(() => {});
    res.json({ success: true, message: `${asset.asset_code} replaced by ${repl.asset_code} for ${gardener.name}`, data: { old_allocation: old, allocation: r.allocation } });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/assets/:id/return { condition, return_photo_url?, note? }
exports.returnAsset = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    const allocation = await openAllocation(asset.id);
    if (!allocation) return fail(res, 400, 'No open allocation for this asset');
    const condition = req.body?.condition;
    if (!CONDITIONS.includes(condition)) return fail(res, 400, `condition must be one of: ${CONDITIONS.join(', ')}`);

    await allocation.update({
      status: condition === 'missing' ? 'lost' : 'returned',
      returned_at: new Date(), received_by: req.user.id,
      condition_at_return: condition, return_photo_url: photoFrom(req, 'return_photo', 'return_photo_url'),
      notes: [allocation.notes, req.body.note].filter(Boolean).join(' | ') || null
    });
    const newStatus = condition === 'missing' ? 'lost'
      : ['damaged', 'broken'].includes(condition) ? 'damaged' : 'available';
    await asset.update({ status: newStatus, condition: condition === 'missing' ? asset.condition : condition });
    await logEvent(asset.id, 'returned', req, {
      allocation_id: allocation.id, note: req.body.note,
      details: { condition, asset_status: newStatus }
    });
    res.json({ success: true, message: `${asset.asset_code} returned (${condition})`, data: allocation });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/assets/:id/transfer { to_gardener_id, condition?, note? }
// Closes the open allocation as 'transferred' and issues to the next gardener
// in one step — history stays intact (spec §20.5).
exports.transfer = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    if (asset.is_consumable) return fail(res, 400, 'Consumables are issued per gardener, not transferred');
    const from = await openAllocation(asset.id);
    if (!from) return fail(res, 400, 'No open allocation to transfer');
    const to = await User.findOne({ where: { id: req.body?.to_gardener_id, role: 'gardener', is_active: true } });
    if (!to) return fail(res, 404, 'Target gardener not found or inactive');
    if (to.id === from.gardener_id) return fail(res, 400, 'Asset is already with that gardener');

    await from.update({
      status: 'transferred', returned_at: new Date(), received_by: req.user.id,
      condition_at_return: CONDITIONS.includes(req.body.condition) ? req.body.condition : null
    });
    const allocation = await AssetAllocation.create({
      asset_id: asset.id, gardener_id: to.id, quantity: 1,
      issued_by: req.user.id, issued_at: new Date(),
      condition_at_issue: CONDITIONS.includes(req.body.condition) ? req.body.condition : asset.condition,
      notes: req.body.note || `Transferred from gardener #${from.gardener_id}`
    });
    if (asset.status !== 'allocated') await asset.update({ status: 'allocated' }); // awaits the new holder's acknowledgement
    await logEvent(asset.id, 'transferred', req, {
      allocation_id: allocation.id, note: req.body.note,
      details: { from_gardener_id: from.gardener_id, to_gardener_id: to.id }
    });
    require('../services/notification.service').notifyUserEverywhere(to.id, {
      title: '🛠️ Tool Transferred to You',
      body: `${asset.name} (${asset.asset_code}) is now your responsibility. Acknowledge it in My Tools.`,
      type: 'info', data: { type: 'asset_issued', screen: 'my_tools', allocation_id: allocation.id }
    }).catch(() => {});
    res.json({ success: true, message: `${asset.asset_code} transferred to ${to.name}`, data: allocation });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/assets/:id/maintenance { service_date, next_due_date?, cost_paise?, vendor?, notes?, back_in_service? }
exports.recordMaintenance = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    const { service_date } = req.body || {};
    if (!service_date) return fail(res, 400, 'service_date is required');
    const hours = toNum(req.body.operating_hours);
    const row = await AssetMaintenance.create({
      asset_id: asset.id, service_date,
      next_due_date: req.body.next_due_date || null,
      cost_paise: toNum(req.body.cost_paise) != null ? Math.round(toNum(req.body.cost_paise)) : null,
      vendor: req.body.vendor || null, notes: req.body.notes || null, recorded_by: req.user.id,
      service_type: ['service', 'repair'].includes(req.body.service_type) ? req.body.service_type : 'service',
      operating_hours: hours
    });
    const updates = { last_service_date: service_date, next_service_due: req.body.next_due_date || asset.next_service_due };
    if (hours != null) updates.operating_hours = hours;
    // In the shop vs back on the shelf — only when not currently issued.
    if (!(await openAllocation(asset.id))) {
      updates.status = req.body.back_in_service === false ? 'maintenance' : 'available';
      if (updates.status === 'available' && ['damaged', 'maintenance'].includes(asset.status)) updates.condition = 'good';
    }
    await asset.update(updates);
    await logEvent(asset.id, 'maintenance', req, { details: { service_date, cost_paise: row.cost_paise, vendor: row.vendor, service_type: row.service_type, operating_hours: hours } });
    res.json({ success: true, message: 'Maintenance recorded', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Dashboard ─────────────────────────────────────────────────────────────────

// GET /admin/assets/dashboard
exports.dashboard = async (req, res) => {
  try {
    const assets = await Asset.findAll({ attributes: ['id', 'status', 'category', 'next_service_due'], raw: true });
    const byStatus = {};
    for (const a of assets) byStatus[a.status] = (byStatus[a.status] || 0) + 1;

    const today = new Date().toISOString().slice(0, 10);
    const dueMaintenance = assets.filter(a => a.next_service_due && a.next_service_due <= today && a.status !== 'retired').length;

    const open = await AssetAllocation.findAll({
      where: { status: 'issued' },
      include: [
        { model: User, as: 'gardener', attributes: ['id', 'name'] },
        { model: Asset, as: 'asset', attributes: ['id', 'asset_code', 'name', 'category'] }
      ]
    });
    const dueReturns = open.filter(a => a.expected_return_date && String(a.expected_return_date) <= today);
    const unacknowledged = open.filter(a => !a.acknowledged_at);
    const byGardener = {};
    for (const al of open) {
      const key = al.gardener_id;
      byGardener[key] = byGardener[key] || { gardener: al.gardener, count: 0, assets: [] };
      byGardener[key].count++;
      byGardener[key].assets.push({ allocation_id: al.id, ...al.asset?.toJSON(), quantity: al.quantity, issued_at: al.issued_at });
    }
    res.json({
      success: true,
      data: {
        total: assets.length,
        by_status: byStatus,
        due_maintenance: dueMaintenance,
        open_allocations: open.length,
        due_returns: dueReturns.length,
        unacknowledged: unacknowledged.length,
        by_gardener: Object.values(byGardener).sort((a, b) => b.count - a.count)
      }
    });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/gardeners/:id/assets — outstanding holdings (offboarding check).
exports.gardenerAssets = async (req, res) => {
  try {
    const rows = await AssetAllocation.findAll({
      where: { gardener_id: req.params.id, status: 'issued' },
      include: [{ model: Asset, as: 'asset' }], order: [['issued_at', 'DESC']]
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Gardener side ─────────────────────────────────────────────────────────────

// GET /gardener/assets — my current tools.
exports.myAssets = async (req, res) => {
  try {
    const rows = await AssetAllocation.findAll({
      where: { gardener_id: req.user.id, status: 'issued' },
      include: [{ model: Asset, as: 'asset', attributes: ['id', 'asset_code', 'name', 'category', 'condition', 'photo_url'] }],
      order: [['issued_at', 'DESC']]
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /gardener/assets/:allocationId/acknowledge
exports.acknowledge = async (req, res) => {
  try {
    const al = await AssetAllocation.findOne({ where: { id: req.params.allocationId, gardener_id: req.user.id, status: 'issued' } });
    if (!al) return fail(res, 404, 'Allocation not found');
    if (al.acknowledged_at) return fail(res, 400, 'Already acknowledged');
    await al.update({ acknowledged_at: new Date() });
    // Acknowledged receipt → the tool is in use (spec §20.6 'In Use').
    const asset = await Asset.findByPk(al.asset_id);
    if (asset && !asset.is_consumable && asset.status === 'allocated') await asset.update({ status: 'in_use' });
    await logEvent(al.asset_id, 'acknowledged', req, { allocation_id: al.id });
    res.json({ success: true, message: 'Receipt acknowledged' });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /gardener/assets/:allocationId/report { type: 'lost'|'damaged'|'malfunction', note }
exports.reportIssue = async (req, res) => {
  try {
    const al = await AssetAllocation.findOne({
      where: { id: req.params.allocationId, gardener_id: req.user.id, status: 'issued' },
      include: [{ model: Asset, as: 'asset' }]
    });
    if (!al) return fail(res, 404, 'Allocation not found');
    const type = req.body?.type;
    if (!['lost', 'damaged', 'malfunction'].includes(type)) {
      return fail(res, 400, "type must be 'lost', 'damaged' or 'malfunction'");
    }
    if (!req.body?.note || !String(req.body.note).trim()) return fail(res, 400, 'A short note is required');
    const note = String(req.body.note).trim().slice(0, 500);

    // Flag for supervisor review — nothing is silently removed (spec §20.5).
    if (type === 'lost') await al.asset.update({ status: 'lost' });
    else await al.asset.update({ status: 'damaged', condition: 'damaged' });
    await logEvent(al.asset_id, type === 'lost' ? 'lost_reported' : 'damage_reported', req, { allocation_id: al.id, note });
    require('../services/notification.service').notifyAdmins({
      title: type === 'lost' ? '🚨 Asset Reported Lost' : '⚠️ Asset Issue Reported',
      body: `${al.asset.name} (${al.asset.asset_code}) reported ${type} by gardener #${req.user.id}: ${note}`,
      type: 'warning', data: { asset_id: al.asset_id, allocation_id: al.id }
    }).catch(() => {});
    res.json({ success: true, message: 'Reported. Your supervisor will review it.' });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /gardener/assets/request { category?, note, replaces_allocation_id? } — ask for
// a new or replacement tool. Saved as an AssetRequest and tracked to fulfilment.
exports.requestTool = async (req, res) => {
  try {
    if (!req.body?.note || !String(req.body.note).trim()) return fail(res, 400, 'Tell us what you need');
    let replaces = null;
    if (req.body.replaces_allocation_id) {
      const al = await AssetAllocation.findOne({ where: { id: req.body.replaces_allocation_id, gardener_id: req.user.id, status: 'issued' } });
      if (!al) return fail(res, 404, 'The tool to replace is not issued to you');
      replaces = al.id;
    }
    const gardener = await User.findByPk(req.user.id, { attributes: ['id', 'name'] });
    const row = await AssetRequest.create({
      gardener_id: req.user.id,
      category: req.body.category ? String(req.body.category).trim().toLowerCase().slice(0, 60) : null,
      note: String(req.body.note).trim().slice(0, 1000),
      replaces_allocation_id: replaces
    });
    await require('../services/notification.service').notifyAdmins({
      title: replaces ? '🛠️ Tool Replacement Request' : '🛠️ Tool Request',
      body: `${gardener.name} requests ${req.body.category ? `${req.body.category}: ` : ''}${String(req.body.note).trim().slice(0, 300)}`,
      type: 'info', data: { type: 'asset_request', asset_request_id: row.id, gardener_id: req.user.id }
    });
    res.json({ success: true, message: 'Request sent to your supervisor', data: row });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /gardener/assets/requests — my tool requests and their status.
exports.myRequests = async (req, res) => {
  try {
    const rows = await AssetRequest.findAll({ where: { gardener_id: req.user.id }, order: [['id', 'DESC']], limit: 100 });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/assets/requests?status=
exports.listRequests = async (req, res) => {
  try {
    const where = {};
    if (['pending', 'approved', 'rejected', 'fulfilled'].includes(req.query.status)) where.status = req.query.status;
    const rows = await AssetRequest.findAll({
      where, include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }],
      order: [['id', 'DESC']], limit: 500
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

const notifyRequester = (row, title, body) => require('../services/notification.service').notifyUserEverywhere(row.gardener_id, {
  title, body, type: 'info', data: { type: 'asset_request', screen: 'my_tools', asset_request_id: row.id }
}).catch(() => {});

// POST /admin/assets/requests/:id/approve|reject { note? }
const reviewRequest = (status) => async (req, res) => {
  try {
    const row = await AssetRequest.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Request not found');
    if (row.status !== 'pending') return fail(res, 400, `Request is already ${row.status}`);
    if (status === 'rejected' && !(req.body?.note && String(req.body.note).trim())) return fail(res, 400, 'Give a reason for rejecting');
    await row.update({ status, reviewed_by: req.user.id, reviewed_at: new Date(), review_note: req.body?.note ? String(req.body.note).slice(0, 1000) : null });
    await notifyRequester(row, status === 'approved' ? '✅ Tool Request Approved' : '❌ Tool Request Rejected',
      status === 'approved' ? 'Your tool request is approved. Your supervisor will hand it over.' : `Your tool request was rejected: ${row.review_note}`);
    res.json({ success: true, message: `Request ${status}`, data: row });
  } catch (err) { fail(res, 500, err.message); }
};
exports.approveRequest = reviewRequest('approved');
exports.rejectRequest = reviewRequest('rejected');

// POST /admin/assets/requests/:id/fulfil (JSON or multipart 'issue_photo' / 'return_photo')
//   { asset_id, quantity?, condition?, note?, issue_photo_url?, old_condition? }
// Issues the asset to the requester. A replacement request (replaces_allocation_id)
// goes through the replace flow, closing the old allocation as 'replaced'.
exports.fulfilRequest = async (req, res) => {
  try {
    const row = await AssetRequest.findByPk(req.params.id);
    if (!row) return fail(res, 404, 'Request not found');
    if (!['pending', 'approved'].includes(row.status)) return fail(res, 400, `Request is already ${row.status}`);
    const asset = await Asset.findByPk(req.body?.asset_id);
    if (!asset) return fail(res, 404, 'asset_id: asset not found');
    const gardener = await User.findOne({ where: { id: row.gardener_id, role: 'gardener', is_active: true } });
    if (!gardener) return fail(res, 404, 'Gardener not found or inactive');

    if (row.replaces_allocation_id) {
      const old = await AssetAllocation.findOne({ where: { id: row.replaces_allocation_id, status: 'issued' } });
      if (old) {
        req.params.id = old.asset_id;
        req.body.replacement_asset_id = asset.id;
        req.body.condition = req.body.old_condition || 'damaged';
        return exports.replace(req, res); // marks this request fulfilled
      }
    }
    const r = await issueAsset(asset, gardener, req, {
      quantity: req.body.quantity, condition: req.body.condition,
      issuePhoto: photoFrom(req, 'issue_photo', 'issue_photo_url'), note: req.body.note || `Tool request #${row.id}`
    });
    if (r.error) return fail(res, r.error[0], r.error[1]);
    await row.update({ status: 'fulfilled', fulfilled_allocation_id: r.allocation.id, fulfilled_at: new Date(), reviewed_by: row.reviewed_by || req.user.id, reviewed_at: row.reviewed_at || new Date() });
    res.json({ success: true, message: `${asset.asset_code} issued to ${gardener.name}`, data: { request: row, allocation: r.allocation } });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Offboarding guard (spec §20.10: show outstanding assets before a gardener
// is marked inactive). Used by every deactivate path.
async function outstandingAssets(gardenerId) {
  const rows = await AssetAllocation.findAll({
    where: { gardener_id: gardenerId, status: 'issued' },
    include: [{ model: Asset, as: 'asset', attributes: ['id', 'asset_code', 'name', 'category', 'is_consumable', 'purchase_cost_paise'] }],
    order: [['issued_at', 'DESC']]
  });
  return rows.map(r => ({
    allocation_id: r.id, asset_id: r.asset_id, asset_code: r.asset?.asset_code, name: r.asset?.name,
    category: r.asset?.category, is_consumable: !!r.asset?.is_consumable, quantity: r.quantity, issued_at: r.issued_at
  }));
}
exports.outstandingAssets = outstandingAssets;

// Blocks deactivation while reusable tools are outstanding unless the caller
// forces it with a reason. Sends the 409 itself and returns false when blocked;
// returns true when the caller may go ahead (logging a forced override).
// Consumables (gloves, masks) never block.
async function guardDeactivation(req, res, gardenerId) {
  const list = (await outstandingAssets(gardenerId)).filter(a => !a.is_consumable);
  if (!list.length) return true;
  const force = toBool(req.body?.force ?? req.query?.force);
  const reason = String(req.body?.force_reason ?? req.body?.reason ?? '').trim();
  if (!force || !reason) {
    fail(res, 409, `This gardener still holds ${list.length} company asset(s). Collect them first, or resend with force=true and a force_reason.`,
      { code: 'ASSETS_OUTSTANDING', data: { assets: list } });
    return false;
  }
  for (const a of list) {
    await logEvent(a.asset_id, 'updated', req, {
      allocation_id: a.allocation_id,
      note: `Holder deactivated with the asset outstanding: ${reason.slice(0, 300)}`,
      details: { gardener_id: Number(gardenerId), gardener_deactivated: true, forced: true }
    });
  }
  require('../services/notification.service').notifyAdmins({
    title: '⚠️ Gardener Deactivated With Assets Outstanding',
    body: `Gardener #${gardenerId} was deactivated holding ${list.map(a => a.asset_code).join(', ')}. Reason: ${reason.slice(0, 200)}`,
    type: 'warning', data: { type: 'assets_outstanding', gardener_id: gardenerId }
  }).catch(() => {});
  return true;
}
exports.guardDeactivation = guardDeactivation;
