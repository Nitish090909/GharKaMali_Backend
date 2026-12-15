// ─── TOOLS & ASSETS (Visit Report spec §20) ───────────────────────────────────
// Asset master + allocation lifecycle (issue → acknowledge → return/transfer/
// replace), damage/lost reporting, maintenance history, supervisor dashboard.
// Every movement writes an AssetEvent — the audit trail that settles disputes.
const { Op } = require('sequelize');
const {
  Asset, AssetAllocation, AssetEvent, AssetMaintenance, User, GardenerProfile, sequelize
} = require('../models');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const CONDITIONS = ['new', 'good', 'fair', 'damaged', 'broken', 'missing'];
const STATUSES = ['available', 'allocated', 'maintenance', 'damaged', 'lost', 'retired'];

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
      is_consumable: !!req.body.is_consumable,
      condition: CONDITIONS.includes(req.body.condition) ? req.body.condition : 'new',
      purchase_cost_paise: Number.isFinite(+req.body.purchase_cost_paise) ? Math.round(+req.body.purchase_cost_paise) : null,
      purchase_date: req.body.purchase_date || null,
      photo_url: req.body.photo_url || null,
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
    for (const f of ['name', 'category', 'notes', 'photo_url', 'purchase_date', 'next_service_due']) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    if (req.body.purchase_cost_paise !== undefined) {
      updates.purchase_cost_paise = Number.isFinite(+req.body.purchase_cost_paise) ? Math.round(+req.body.purchase_cost_paise) : null;
    }
    if (req.body.condition !== undefined && CONDITIONS.includes(req.body.condition)) updates.condition = req.body.condition;
    if (req.body.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) return fail(res, 400, `status must be one of: ${STATUSES.join(', ')}`);
      if (req.body.status !== 'allocated' && await openAllocation(asset.id)) {
        return fail(res, 400, 'Asset has an open allocation — return or transfer it first');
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

// POST /admin/assets/:id/allocate { gardener_id, quantity?, condition?, expected_return_date?, issue_photo_url?, note? }
exports.allocate = async (req, res) => {
  try {
    const asset = await Asset.findByPk(req.params.id);
    if (!asset) return fail(res, 404, 'Asset not found');
    const { gardener_id } = req.body || {};
    if (!gardener_id) return fail(res, 400, 'gardener_id is required');
    const gardener = await User.findOne({ where: { id: gardener_id, role: 'gardener', is_active: true } });
    if (!gardener) return fail(res, 404, 'Gardener not found or inactive');

    // Spec §20.10: a reusable asset can never be held by two gardeners at once.
    if (!asset.is_consumable) {
      if (await openAllocation(asset.id)) return fail(res, 409, 'Asset is already allocated — return or transfer it first');
      if (!['available', 'damaged'].includes(asset.status)) {
        return fail(res, 400, `Asset is ${asset.status} and cannot be issued`);
      }
    }

    const allocation = await AssetAllocation.create({
      asset_id: asset.id, gardener_id,
      quantity: asset.is_consumable ? Math.max(1, Math.round(+req.body.quantity) || 1) : 1,
      issued_by: req.user.id, issued_at: new Date(),
      condition_at_issue: CONDITIONS.includes(req.body.condition) ? req.body.condition : asset.condition,
      issue_photo_url: req.body.issue_photo_url || null,
      expected_return_date: req.body.expected_return_date || null,
      notes: req.body.note || null
    });
    if (!asset.is_consumable) await asset.update({ status: 'allocated' });
    await logEvent(asset.id, 'issued', req, {
      allocation_id: allocation.id, note: req.body.note,
      details: { gardener_id, gardener_name: gardener.name, quantity: allocation.quantity }
    });
    require('../services/notification.service').notifyUserEverywhere(gardener_id, {
      title: '🛠️ Tool Issued to You',
      body: `${asset.name} (${asset.asset_code}) has been issued to you. Open My Tools to acknowledge receipt.`,
      type: 'info', data: { type: 'asset_issued', screen: 'my_tools', allocation_id: allocation.id }
    }).catch(() => {});
    res.json({ success: true, message: `${asset.asset_code} issued to ${gardener.name}`, data: allocation });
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
      condition_at_return: condition, return_photo_url: req.body.return_photo_url || null,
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
    const row = await AssetMaintenance.create({
      asset_id: asset.id, service_date,
      next_due_date: req.body.next_due_date || null,
      cost_paise: Number.isFinite(+req.body.cost_paise) ? Math.round(+req.body.cost_paise) : null,
      vendor: req.body.vendor || null, notes: req.body.notes || null, recorded_by: req.user.id
    });
    const updates = { last_service_date: service_date, next_service_due: req.body.next_due_date || asset.next_service_due };
    // In the shop vs back on the shelf — only when not currently issued.
    if (!(await openAllocation(asset.id))) {
      updates.status = req.body.back_in_service === false ? 'maintenance' : 'available';
      if (updates.status === 'available' && ['damaged', 'maintenance'].includes(asset.status)) updates.condition = 'good';
    }
    await asset.update(updates);
    await logEvent(asset.id, 'maintenance', req, { details: { service_date, cost_paise: row.cost_paise, vendor: row.vendor } });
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

// POST /gardener/assets/request { category?, note } — ask for a new/replacement tool.
exports.requestTool = async (req, res) => {
  try {
    if (!req.body?.note || !String(req.body.note).trim()) return fail(res, 400, 'Tell us what you need');
    const gardener = await User.findByPk(req.user.id, { attributes: ['id', 'name'] });
    await require('../services/notification.service').notifyAdmins({
      title: '🛠️ Tool Request',
      body: `${gardener.name} requests ${req.body.category ? `${req.body.category}: ` : ''}${String(req.body.note).trim().slice(0, 300)}`,
      type: 'info', data: { gardener_id: req.user.id }
    });
    res.json({ success: true, message: 'Request sent to your supervisor' });
  } catch (err) { fail(res, 500, err.message); }
};
