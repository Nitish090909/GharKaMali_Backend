// ─────────────────────────────────────────────────────────────────────────────
// Gardener onboarding endpoints: checklist, home pin, language, Terms (text,
// OTP e-signature), kit, fee refunds, exit & settlement, SOS, grievances —
// gardener side and admin side. Logic lives in gardenerOnboarding.service.
// ─────────────────────────────────────────────────────────────────────────────
const { User, GardenerProfile, GardenerKitIssue, GardenerFeeRefund, GardenerStatusEvent, GardenerConsent } = require('../models');
const svc = require('../services/gardenerOnboarding.service');
const policy = require('../services/gardenerPolicy.service');

const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.message, ...(e.data ? { data: e.data } : {}) });
  }
};
const ok = (res, data, message, status = 200) => res.status(status).json({ success: true, ...(message ? { message } : {}), data });
const clientIp = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null;

// ── Gardener: checklist, home, language ─────────────────────────────────────

// GET /gardener/onboarding — what is done / missing before going live.
exports.myChecklist = handle(async (req, res) => {
  const cfg = await policy.getPolicy();
  const [list, settings, kit, refunds] = await Promise.all([
    svc.checklist(req.user.id, cfg), svc.getSettings(),
    GardenerKitIssue.findOne({ where: { gardener_id: req.user.id } }),
    GardenerFeeRefund.findAll({ where: { gardener_id: req.user.id }, order: [['id', 'DESC']], limit: 10 }),
  ]);
  ok(res, {
    ...list,
    fee: {
      registration_fee_paise: cfg.fees.registration_fee_paise,
      kit_items: settings.kit_items,                  // 6.1: quantities published before payment
      kit_issue_days: cfg.fees.kit_issue_days,
      refund_rule: '6.2',
    },
    kit: kit ? { issued_at: kit.issued_at, items: kit.items, acknowledged_at: kit.acknowledged_at } : null,
    fee_refunds: refunds,
  });
});

// PUT /gardener/onboarding/home { latitude, longitude, address, city?, pincode? }
// The home pin is the base location dispatch measures distance from (5.1).
exports.setHome = handle(async (req, res) => {
  const lat = Number(req.body?.latitude), lng = Number(req.body?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    return res.status(400).json({ success: false, message: 'Drop a pin on your home location (valid latitude and longitude)' });
  }
  const address = String(req.body?.address || '').trim();
  if (address.length < 5) return res.status(400).json({ success: false, message: 'Home address is required' });
  const updates = { latitude: lat, longitude: lng, address: address.slice(0, 500) };
  if (req.body?.city) updates.city = String(req.body.city).slice(0, 100);
  if (req.body?.pincode) {
    if (!/^\d{6}$/.test(String(req.body.pincode))) return res.status(400).json({ success: false, message: 'Pincode must be 6 digits' });
    updates.pincode = String(req.body.pincode);
  }
  try {
    const gf = await require('../utils/geo').resolveGeofence(lat, lng);
    if (gf) updates.geofence_id = gf.id;
  } catch { /* optional */ }
  await User.update(updates, { where: { id: req.user.id } });
  ok(res, { latitude: lat, longitude: lng, address: updates.address, pincode: updates.pincode || null, geofence_id: updates.geofence_id || null }, 'Home location saved');
});

// PUT /gardener/onboarding/language { language: 'en'|'hi' }
exports.setLanguage = handle(async (req, res) => {
  const lang = String(req.body?.language || '').toLowerCase();
  if (!['en', 'hi'].includes(lang)) return res.status(400).json({ success: false, message: 'language must be en or hi' });
  await GardenerProfile.update({ preferred_language: lang }, { where: { user_id: req.user.id } });
  ok(res, { preferred_language: lang }, 'Language saved');
});

// ── Gardener: Terms ─────────────────────────────────────────────────────────

// GET /gardener/onboarding/terms?lang=hi — current version text + tick boxes.
exports.myTerms = handle(async (req, res) => {
  const p = await GardenerProfile.findOne({ where: { user_id: req.user.id }, attributes: ['preferred_language', 'tnc_version', 'tnc_accepted_at'] });
  const cfg = await policy.getPolicy();
  const terms = await svc.getTerms({ language: req.query.lang || p?.preferred_language || 'en' });
  ok(res, { ...terms, accepted_version: p?.tnc_version || null, accepted_at: p?.tnc_accepted_at || null, tnc_current: svc.isTncCurrent(p, cfg) });
});

// POST /gardener/onboarding/terms/otp — OTP e-signature for the Terms (Part B).
exports.sendTermsOtp = handle(async (req, res) => {
  const r = await svc.issueOtp({ phone: req.user.phone, purpose: 'tnc_sign', userId: req.user.id, ip: clientIp(req) });
  ok(res, r, 'OTP sent to your registered mobile number');
});

// ── Gardener: kit, fee refunds ───────────────────────────────────────────────

// POST /gardener/onboarding/kit/acknowledge { device? }
exports.acknowledgeKit = handle(async (req, res) => {
  const kit = await svc.acknowledgeKit(req.user.id, { device: req.body?.device, ip: clientIp(req) });
  ok(res, kit, 'Thanks — kit receipt confirmed');
});

// POST /gardener/onboarding/fee-refund { reason_code: withdrew_before_kit|kit_not_issued_in_time, note? }
exports.requestRefund = handle(async (req, res) => {
  const r = await svc.requestRefund(req.user.id, req.body || {}, req.user);
  ok(res, r, r.eligible ? 'Refund request sent to ops' : `Request sent to ops. Note: ${r.eligibility_note}`, 201);
});

// ── Gardener: exit ───────────────────────────────────────────────────────────

// GET /gardener/exit — notice period, earliest date, tools to return, my exits.
exports.myExit = handle(async (req, res) => ok(res, await svc.myExit(req.user.id)));

// POST /gardener/exit { reason, exit_date? } — resignation with notice by model.
exports.resign = handle(async (req, res) => {
  const x = await svc.createExit(req.user.id, req.user, { exit_type: 'resignation', reason: req.body?.reason, exit_date: req.body?.exit_date });
  ok(res, x, `Resignation recorded. Your exit date is ${x.exit_date}.`, 201);
});

// POST /gardener/exit/:id/cancel { note? } — withdraw before the exit date.
exports.withdrawResignation = handle(async (req, res) => {
  ok(res, await svc.cancelExit(req.params.id, req.user, req.body?.note), 'Resignation withdrawn');
});

// ── Gardener: SOS, grievances, support ───────────────────────────────────────

// POST /gardener/sos { latitude?, longitude?, accuracy_m?, note?, booking_id? }
exports.sos = handle(async (req, res) => {
  const r = await svc.raiseSos(req.user, req.body || {});
  ok(res, { sos_id: r.alert.id, status: r.alert.status, duplicate: r.duplicate, ops_phone: r.ops_phone },
    'Help is on the way. Ops has been alerted — stay in a safe place.', r.duplicate ? 200 : 201);
});

exports.support = handle(async (req, res) => ok(res, await svc.supportInfo()));
exports.myGrievances = handle(async (req, res) => ok(res, await svc.myGrievances(req.user.id)));
exports.createGrievance = handle(async (req, res) => {
  const g = await svc.createGrievance(req.user, req.body || {});
  ok(res, g, `Grievance ${g.ticket_no} raised`, 201);
});
exports.getMyGrievance = handle(async (req, res) => ok(res, await svc.getGrievance(req.params.id, req.user)));
exports.replyGrievance = handle(async (req, res) => ok(res, await svc.gardenerReply(req.params.id, req.user, req.body?.message), 'Reply sent'));
exports.escalateGrievance = handle(async (req, res) => ok(res, await svc.escalateGrievance(req.params.id, req.user, req.body?.message), 'Escalated to the Grievance Officer'));

// ── Public (no login) ────────────────────────────────────────────────────────

// GET /public/gardener-terms?version=&lang= — read-only JSON.
exports.publicTerms = handle(async (req, res) => {
  const t = await svc.getTerms({ version: req.query.version, language: req.query.lang });
  ok(res, { version: t.version, language: t.language, is_current: t.is_current, title: t.title, sections: t.sections, published_at: t.published_at });
});

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// GET /public/gardener-terms/view?version=&lang= — the read-only page linked
// from the copy sent to the gardener after acceptance.
exports.publicTermsPage = async (req, res) => {
  try {
    const t = await svc.getTerms({ version: req.query.version, language: req.query.lang });
    const other = t.language === 'hi' ? 'en' : 'hi';
    const html = `<!DOCTYPE html><html lang="${t.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(t.title)} (${esc(t.version)})</title>
<style>body{font-family:system-ui,-apple-system,"Noto Sans Devanagari",sans-serif;max-width:760px;margin:0 auto;padding:24px 18px;color:#1d2a1f;line-height:1.6}
h1{font-size:1.4rem;color:#1f5130}h2{font-size:1.02rem;margin:1.4em 0 .3em;color:#1f5130}p{margin:.2em 0;white-space:pre-line}
.meta{color:#5b6b5e;font-size:.9rem}a{color:#1f5130}</style></head><body>
<h1>${esc(t.title)}</h1><p class="meta">Version ${esc(t.version)}${t.is_current ? '' : ' (superseded)'} · <a href="?version=${encodeURIComponent(t.version)}&lang=${other}">${other === 'hi' ? 'हिंदी' : 'English'}</a></p>
${t.sections.map((s) => `<h2>${esc(s.heading)}</h2><p>${esc(s.body)}</p>`).join('\n')}
</body></html>`;
    res.set('Content-Type', 'text/html; charset=utf-8').send(html);
  } catch (e) {
    res.status(e.status || 500).set('Content-Type', 'text/plain; charset=utf-8').send(e.message);
  }
};

// ── Admin ────────────────────────────────────────────────────────────────────

// GET /admin/gardeners/:id/onboarding — checklist + kit, refunds, consents, status history.
exports.adminChecklist = handle(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const [list, kit, refunds, events, consents, profile] = await Promise.all([
    svc.checklist(id),
    GardenerKitIssue.findOne({ where: { gardener_id: id } }),
    GardenerFeeRefund.findAll({ where: { gardener_id: id }, order: [['id', 'DESC']] }),
    GardenerStatusEvent.findAll({ where: { gardener_id: id }, order: [['id', 'DESC']], limit: 50 }),
    GardenerConsent.findAll({ where: { gardener_id: id }, order: [['id', 'DESC']], limit: 20 }),
    GardenerProfile.findOne({ where: { user_id: id }, attributes: ['identity_review', 'upi_id', 'phone_verified_at', 'activated_at'] }),
  ]);
  ok(res, { ...list, identity_review: profile?.identity_review || null, upi_id: profile?.upi_id || null, activated_at: profile?.activated_at || null, kit, fee_refunds: refunds, status_events: events, consents });
});

// POST /admin/gardeners/:id/identity-review { action: clear|flag, note }
exports.reviewIdentity = handle(async (req, res) => {
  ok(res, await svc.reviewIdentity(parseInt(req.params.id, 10), req.user, req.body || {}), 'Identity review saved');
});

exports.getSettings = handle(async (req, res) => ok(res, await svc.getSettings()));
exports.saveSettings = handle(async (req, res) => ok(res, await svc.saveSettings(req.body || {}, req.user), 'Settings saved'));

// Terms admin
exports.listTerms = handle(async (req, res) => ok(res, await svc.listTermsVersions()));
exports.getTermsDoc = handle(async (req, res) => {
  ok(res, await svc.getTerms({ version: req.params.version, language: req.params.lang, raw: req.query.raw !== 'false', includeDrafts: true }));
});
exports.saveTermsDoc = handle(async (req, res) => {
  ok(res, await svc.saveTermsDraft(req.params.version, req.params.lang, req.body || {}, req.user), 'Draft saved');
});
exports.publishTerms = handle(async (req, res) => {
  const r = await svc.publishTerms(req.params.version, req.user);
  ok(res, r, r.reacceptance_required ? `Version ${r.version} published — every gardener must accept it before new offers` : `Version ${r.version} published`);
});

// Kit
exports.recordKit = handle(async (req, res) => {
  ok(res, await svc.recordKitIssue(parseInt(req.params.id, 10), req.body || {}, req.user), 'Kit issue recorded', 201);
});

// Fee refunds
exports.listRefunds = handle(async (req, res) => {
  const where = {};
  if (req.query.status) where.status = String(req.query.status);
  if (req.query.gardener_id) where.gardener_id = parseInt(req.query.gardener_id, 10) || 0;
  ok(res, await GardenerFeeRefund.findAll({ where, order: [['id', 'DESC']], limit: 300, include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }] }));
});
exports.adminRequestRefund = handle(async (req, res) => {
  ok(res, await svc.requestRefund(parseInt(req.params.id, 10), req.body || {}, req.user), 'Refund request created', 201);
});
exports.decideRefund = handle(async (req, res) => {
  const r = await svc.decideRefund(req.params.id, req.user, req.body || {});
  ok(res, r, r.status === 'approved' ? 'Refund approved and recorded on the fee ledger' : 'Refund rejected');
});

// Exits
exports.listExits = handle(async (req, res) => ok(res, await svc.listExits(req.query)));
exports.initiateExit = handle(async (req, res) => {
  const b = req.body || {};
  if (!['company_exit', 'termination'].includes(b.exit_type)) return res.status(400).json({ success: false, message: 'exit_type must be company_exit or termination' });
  const x = await svc.createExit(parseInt(req.params.id, 10), req.user, b);
  ok(res, x, x.status === 'exited' ? 'Gardener exited — settle the final dues' : `Exit scheduled for ${x.exit_date}`, 201);
});
exports.updateExit = handle(async (req, res) => ok(res, await svc.updateExit(req.params.id, req.user, req.body || {}), 'Exit updated'));
exports.cancelExit = handle(async (req, res) => ok(res, await svc.cancelExit(req.params.id, req.user, req.body?.note), 'Exit cancelled'));
exports.settleExit = handle(async (req, res) => ok(res, await svc.settleExit(req.params.id, req.user, req.body || {}), 'Final settlement recorded'));

// Grievances
exports.adminGrievances = handle(async (req, res) => ok(res, await svc.adminListGrievances(req.query)));
exports.adminGrievance = handle(async (req, res) => ok(res, await svc.getGrievance(req.params.id, req.user)));
exports.adminRespondGrievance = handle(async (req, res) => ok(res, await svc.adminRespondGrievance(req.params.id, req.user, req.body || {}), 'Grievance updated'));

// SOS
exports.adminSos = handle(async (req, res) => ok(res, await svc.adminListSos(req.query)));
exports.ackSos = handle(async (req, res) => ok(res, await svc.adminUpdateSos(req.params.id, req.user, 'acknowledge'), 'SOS acknowledged'));
exports.resolveSos = handle(async (req, res) => ok(res, await svc.adminUpdateSos(req.params.id, req.user, 'resolve', req.body?.note), 'SOS resolved'));
