// ─────────────────────────────────────────────────────────────────────────────
// Gardener engagement (policy v1.1 §4, §6, §12a): model selection by the
// gardener, T&C consent logging, and the admin side — policy config editing,
// per-gardener model/status overrides and the registration-fee ledger.
// ─────────────────────────────────────────────────────────────────────────────
const { User, GardenerProfile, GardenerConsent, GardenerFeeLedger } = require('../models');
const policy = require('../services/gardenerPolicy.service');

const MODELS = ['SALARIED', 'COMMISSION', 'DAY_BASED'];
const STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED', 'EXITED'];
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const fail = (res, status, message) => res.status(status).json({ success: false, message });

async function myProfile(userId) {
  return GardenerProfile.findOne({ where: { user_id: userId } });
}

// Recompute fee_status / fee_paid_paise from the ledger (single source of truth).
async function syncFeeState(gardenerId, cfg) {
  const rows = await GardenerFeeLedger.findAll({ where: { gardener_id: gardenerId } });
  let paid = 0, waived = false;
  for (const r of rows) {
    if (r.entry_type === 'payment') paid += r.amount_paise;
    else if (r.entry_type === 'refund') paid -= r.amount_paise;
    else if (r.entry_type === 'waiver') waived = true;
  }
  const required = cfg.fees.registration_fee_paise;
  const fee_status = waived ? 'waived' : paid >= required ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
  await GardenerProfile.update(
    { fee_status, fee_paid_paise: Math.max(paid, 0) },
    { where: { user_id: gardenerId } }
  );
  return { fee_status, fee_paid_paise: Math.max(paid, 0), required_paise: required };
}

// ── Gardener-facing ──────────────────────────────────────────────────────────

// GET /gardener/engagement/models — the 3 onboarding cards with live values.
exports.getModelCards = async (req, res) => {
  try {
    const cfg = await policy.getPolicy();
    res.json({
      success: true,
      data: {
        policy_version: cfg.version,
        tnc_version: cfg.tnc_version,
        registration_fee_paise: cfg.fees.registration_fee_paise,
        cards: policy.modelCards(cfg),
      },
    });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /gardener/engagement — my current model, status, T&C and fee state.
exports.getMyEngagement = async (req, res) => {
  try {
    const cfg = await policy.getPolicy();
    const p = await myProfile(req.user.id);
    if (!p) return fail(res, 404, 'Gardener profile not found');
    res.json({
      success: true,
      data: {
        engagement_model: p.engagement_model,
        engagement_status: p.engagement_status,
        monthly_salary_paise: p.monthly_salary_paise,
        available_days: p.available_days,
        model_selected_at: p.model_selected_at,
        tnc_version: p.tnc_version,
        tnc_accepted_at: p.tnc_accepted_at,
        fee_status: p.fee_status,
        fee_paid_paise: p.fee_paid_paise,
        registration_fee_paise: cfg.fees.registration_fee_paise,
        policy_version: cfg.version,
      },
    });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /gardener/engagement/select { model, available_days?, language?, device? }
// First-time choice (or change while still PENDING). Once ACTIVE, switching
// follows §10 and goes through ops, not this endpoint.
exports.selectModel = async (req, res) => {
  try {
    const { model, available_days } = req.body || {};
    if (!MODELS.includes(model)) return fail(res, 400, 'Choose a valid model: SALARIED, COMMISSION or DAY_BASED');

    let days = null;
    if (model === 'DAY_BASED') {
      days = Array.isArray(available_days) ? available_days.map((d) => String(d).toLowerCase()).filter((d) => DAYS.includes(d)) : [];
      if (!days.length) return fail(res, 400, 'Pick at least one available day for the day-based model');
      days = [...new Set(days)];
    }

    const p = await myProfile(req.user.id);
    if (!p) return fail(res, 404, 'Gardener profile not found');
    if (p.engagement_status === 'ACTIVE') {
      return fail(res, 409, 'You are already active — use "Switch model" to request a change (needs ops approval)');
    }
    if (p.engagement_status === 'EXITED' || p.engagement_status === 'SUSPENDED') {
      return fail(res, 403, 'Your account is not eligible to select a model right now');
    }

    const cfg = await policy.getPolicy();
    await p.update({
      engagement_model: model,
      engagement_status: 'PENDING', // activation happens after verification + fee (admin)
      available_days: days,
      model_selected_at: new Date(),
      model_policy_version: cfg.version,
    });
    res.json({ success: true, message: 'Model selected', data: { engagement_model: model, engagement_status: 'PENDING', available_days: days } });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /gardener/engagement/accept-tnc { language?, device? }
// Stores the consent row (12a.5): gardener, T&C version, model, language,
// device, server timestamp, IP. The box must be ticked in the app; the server
// just refuses consent before a model is chosen.
exports.acceptTnc = async (req, res) => {
  try {
    const p = await myProfile(req.user.id);
    if (!p) return fail(res, 404, 'Gardener profile not found');
    if (!p.engagement_model) return fail(res, 400, 'Choose a model before accepting the terms');

    const cfg = await policy.getPolicy();
    const language = ['hi', 'en'].includes(String(req.body?.language).toLowerCase()) ? String(req.body.language).toLowerCase() : 'en';
    const device = String(req.body?.device || '').slice(0, 200) || null;

    // Onboarding Pack part B: the app ticks 4 separate boxes; store which.
    const scopes = Array.isArray(req.body?.scopes)
      ? req.body.scopes.map((s) => String(s).slice(0, 40)).slice(0, 10)
      : ['terms', 'conduct', 'deductions', 'data_consent'];

    await GardenerConsent.create({
      gardener_id: req.user.id,
      consent_type: 'tnc',
      tnc_version: cfg.tnc_version,
      engagement_model: p.engagement_model,
      policy_version: cfg.version,
      language,
      device,
      ip: req.ip || null,
      scopes,
      otp_reference: req.body?.otp_reference ? String(req.body.otp_reference).slice(0, 50) : null,
    });
    await p.update({ tnc_version: cfg.tnc_version, tnc_accepted_at: new Date() });
    res.json({ success: true, message: 'Terms accepted', data: { tnc_version: cfg.tnc_version } });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Admin-facing ─────────────────────────────────────────────────────────────

// GET /admin/gardener-policy — full config (+ version).
exports.getPolicy = async (req, res) => {
  try {
    res.json({ success: true, data: await policy.getPolicy() });
  } catch (err) { fail(res, 500, err.message); }
};

// PUT /admin/gardener-policy — partial update; validated, version bumped.
exports.savePolicy = async (req, res) => {
  try {
    const next = await policy.savePolicy(req.body || {});
    res.json({ success: true, message: `Policy saved (version ${next.version})`, data: next });
  } catch (err) { fail(res, err.status || 500, err.message); }
};

// GET /admin/gardener-policy/engagements — every gardener with model state.
exports.listEngagements = async (req, res) => {
  try {
    const cfg = await policy.getPolicy();
    const gardeners = await User.findAll({
      where: { role: 'gardener' },
      attributes: ['id', 'name', 'phone', 'is_active', 'is_approved'],
      order: [['name', 'ASC']],
    });
    const profiles = await GardenerProfile.findAll({
      where: { user_id: gardeners.map((g) => g.id) },
      attributes: ['user_id', 'engagement_model', 'engagement_status', 'monthly_salary_paise', 'available_days',
        'model_selected_at', 'tnc_version', 'tnc_accepted_at', 'fee_status', 'fee_paid_paise', 'rating'],
    });
    const byUser = Object.fromEntries(profiles.map((p) => [p.user_id, p]));
    res.json({
      success: true,
      data: {
        registration_fee_paise: cfg.fees.registration_fee_paise,
        policy_version: cfg.version,
        gardeners: gardeners.map((g) => ({
          id: g.id, name: g.name, phone: g.phone, is_active: g.is_active, is_approved: g.is_approved,
          ...(byUser[g.id] ? byUser[g.id].toJSON() : {}),
        })),
      },
    });
  } catch (err) { fail(res, 500, err.message); }
};

// PATCH /admin/gardeners/:id/engagement — ops sets model, status, salary, days.
exports.updateEngagement = async (req, res) => {
  try {
    const p = await GardenerProfile.findOne({ where: { user_id: req.params.id } });
    if (!p) return fail(res, 404, 'Gardener profile not found');
    const cfg = await policy.getPolicy();
    const updates = {};
    const b = req.body || {};

    if (b.engagement_model !== undefined) {
      if (b.engagement_model !== null && !MODELS.includes(b.engagement_model)) return fail(res, 400, 'Invalid engagement model');
      updates.engagement_model = b.engagement_model;
      if (b.engagement_model && !p.engagement_model) {
        updates.model_selected_at = new Date();
        updates.model_policy_version = cfg.version;
      }
    }
    if (b.engagement_status !== undefined) {
      if (b.engagement_status !== null && !STATUSES.includes(b.engagement_status)) return fail(res, 400, 'Invalid status');
      updates.engagement_status = b.engagement_status;
    }
    if (b.monthly_salary_paise !== undefined) {
      const v = b.monthly_salary_paise === null ? null : Number(b.monthly_salary_paise);
      if (v !== null && (!Number.isFinite(v) || v < 0)) return fail(res, 400, 'Invalid salary');
      if (v !== null && (v < cfg.salaried.salary_min_paise || v > cfg.salaried.salary_max_paise)) {
        return fail(res, 400, `Salary must be within the policy band (₹${cfg.salaried.salary_min_paise / 100}–₹${cfg.salaried.salary_max_paise / 100})`);
      }
      updates.monthly_salary_paise = v === null ? null : Math.round(v);
    }
    if (b.available_days !== undefined) {
      if (b.available_days === null) updates.available_days = null;
      else {
        const days = Array.isArray(b.available_days) ? [...new Set(b.available_days.map((d) => String(d).toLowerCase()).filter((d) => DAYS.includes(d)))] : [];
        updates.available_days = days;
      }
    }

    const model = updates.engagement_model !== undefined ? updates.engagement_model : p.engagement_model;
    const status = updates.engagement_status !== undefined ? updates.engagement_status : p.engagement_status;
    if (status === 'ACTIVE' && model === 'DAY_BASED') {
      const days = updates.available_days !== undefined ? updates.available_days : p.available_days;
      if (!Array.isArray(days) || !days.length) return fail(res, 400, 'A day-based gardener needs at least one available day');
    }

    const fromModel = p.engagement_model;
    const wasActive = p.engagement_status === 'ACTIVE';
    await p.update(updates);
    // Keep the model timeline (used to split pay by model) complete.
    if (wasActive && updates.engagement_model && updates.engagement_model !== fromModel) {
      await require('../services/modelSwitch.service').recordAdminChange(p.user_id, fromModel, updates.engagement_model, req.user);
    }
    res.json({ success: true, message: 'Engagement updated', data: p });
  } catch (err) { fail(res, 500, err.message); }
};

// POST /admin/gardeners/:id/fee { entry_type, amount_rupees?, amount_paise?, method?, reference?, instalment_no?, notes? }
exports.recordFee = async (req, res) => {
  try {
    const gardener = await User.findOne({ where: { id: req.params.id, role: 'gardener' } });
    if (!gardener) return fail(res, 404, 'Gardener not found');
    const b = req.body || {};
    if (!['payment', 'refund', 'waiver'].includes(b.entry_type)) return fail(res, 400, 'entry_type must be payment, refund or waiver');

    let amount = 0;
    if (b.entry_type !== 'waiver') {
      amount = Number.isFinite(Number(b.amount_paise)) && Number(b.amount_paise) > 0
        ? Math.round(Number(b.amount_paise))
        : Math.round(Number(b.amount_rupees) * 100);
      if (!Number.isFinite(amount) || amount <= 0) return fail(res, 400, 'Amount must be greater than zero');
    }

    const entry = await GardenerFeeLedger.create({
      gardener_id: gardener.id,
      entry_type: b.entry_type,
      amount_paise: amount,
      method: b.method ? String(b.method).slice(0, 30) : null,
      reference: b.reference ? String(b.reference).slice(0, 100) : null,
      instalment_no: Number.isFinite(Number(b.instalment_no)) ? Number(b.instalment_no) : null,
      notes: b.notes || null,
      recorded_by: req.user.id,
      recorded_by_name: req.user.name,
    });
    const cfg = await policy.getPolicy();
    const state = await syncFeeState(gardener.id, cfg);
    // 12g.1: tell the gardener about every fee event.
    const amt = `₹${(amount / 100).toLocaleString('en-IN')}`;
    require('../services/notification.service').notifyUserEverywhere(gardener.id, {
      title: { payment: `Registration fee received: ${amt}`, refund: `Registration fee refunded: ${amt}`, waiver: 'Registration fee waived' }[b.entry_type],
      body: b.entry_type === 'waiver'
        ? 'Your registration fee has been waived.'
        : `${b.entry_type === 'payment' ? 'We received' : 'We refunded'} ${amt}${entry.reference ? ` (ref ${entry.reference})` : ''}. Fee status: ${state.fee_status || 'updated'}.`,
      type: 'info', data: { type: 'fee', screen: 'engagement', fee_entry_id: entry.id, entry_type: b.entry_type },
    }).catch(() => {});
    res.status(201).json({ success: true, message: 'Fee entry recorded', data: { entry, ...state } });
  } catch (err) { fail(res, 500, err.message); }
};

// GET /admin/gardeners/:id/fee — the ledger for one gardener.
exports.getFeeLedger = async (req, res) => {
  try {
    const rows = await GardenerFeeLedger.findAll({
      where: { gardener_id: req.params.id },
      order: [['created_at', 'DESC']],
    });
    res.json({ success: true, data: rows });
  } catch (err) { fail(res, 500, err.message); }
};

// ── Model switching (policy §10) ─────────────────────────────────────────────
const modelSwitch = require('../services/modelSwitch.service');
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { fail(res, err.status || 500, err.message); }
};

// GET /gardener/engagement/switch — rules (next eligible / earliest dates) + my requests.
exports.mySwitch = handle(async (req, res) => {
  res.json({ success: true, data: await modelSwitch.gardenerView(req.user.id) });
});

// POST /gardener/engagement/switch { to_model, available_days?, effective_date?, mid_month?, reason? }
exports.requestSwitch = handle(async (req, res) => {
  const r = await modelSwitch.requestSwitch(req.user, req.body || {});
  res.status(201).json({ success: true, message: 'Switch request sent for approval', data: r });
});

// POST /gardener/engagement/switch/:id/cancel
exports.cancelSwitch = handle(async (req, res) => {
  const r = await modelSwitch.cancelRequest(req.user, req.params.id);
  res.json({ success: true, message: 'Request cancelled', data: r });
});

// GET /admin/model-switches?status=pending|approved|held|rejected|cancelled|applied
exports.adminSwitches = handle(async (req, res) => {
  res.json({ success: true, data: await modelSwitch.adminList(req.query) });
});

// POST /admin/model-switches/:id/approve { reason?, vacancy_confirmed?, monthly_salary_paise?, effective_date? }
exports.approveSwitch = handle(async (req, res) => {
  const r = await modelSwitch.approve(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: r.status === 'applied' ? 'Approved and applied' : (r.hold_reason ? 'Approved — on hold until accepted jobs are done' : 'Approved'), data: r });
});

// POST /admin/model-switches/:id/reject { reason }
exports.rejectSwitch = handle(async (req, res) => {
  const r = await modelSwitch.reject(req.params.id, req.user, req.body || {});
  res.json({ success: true, message: 'Request rejected', data: r });
});
