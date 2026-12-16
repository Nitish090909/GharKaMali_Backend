const express = require('express');
const router = express.Router();
const { authenticate, authenticateOptional, authorize } = require('../middleware/auth');
const { uploadProfile, uploadWorkProof, uploadPlant, uploadBlog, uploadIdProof, uploadShop, uploadBanner, uploadVisit } = require('../middleware/upload');
const { validate } = require('../middleware/validate');
const V = require('../middleware/validators');
const authCtrl = require('../controllers/auth.controller');
const bookingCtrl = require('../controllers/booking.controller');
const subscriptionCtrl = require('../controllers/subscription.controller');
const adminCtrl = require('../controllers/admin.controller');
const contentCtrl = require('../controllers/content.controller');
const shopCtrl = require('../controllers/shop.controller');
const taglineCtrl = require('../controllers/tagline.controller');
const bannerCtrl = require('../controllers/banner.controller');
const engagementCtrl = require('../controllers/gardenerEngagement.controller');
const dispatchCtrl = require('../controllers/dispatch.controller');
const payoutCtrl = require('../controllers/gardenerPayout.controller');
const visitReportCtrl = require('../controllers/visitReport.controller');
const assetCtrl = require('../controllers/asset.controller');
const fieldCtrl = require('../controllers/field.controller');

// ── Audit trail + sensitive-field masking (all routes) ───────────────────────
// auditOnFinish writes one audit_logs row per staff write/export AFTER the
// handler finishes (outcome, entity, before/after). maskSensitive masks
// gardener bank/ID/salary fields in JSON responses for staff without the
// staff_sensitive / payroll permission. Both are no-ops for customers and
// gardeners.
const audit = require('../services/audit.service');
const scope = require('../services/scope.service');
const approvals = require('../services/approval.service');
router.use(audit.auditOnFinish);
router.use(scope.maskSensitive);

// Private uploads (ID proofs, KYC documents) — short-lived signed links only.
router.get('/files/:cat/:name', require('../services/privateFiles.service').serve);
const { dateRangeWhere } = require('../utils/dateRange');

// Browser-runnable maintenance tools (/admin/maintenance/*) authenticate with
// ?key=. Set MAINTENANCE_KEY in the environment to replace the old shared key.
const maintenanceKeyOk = (req) => req.query.key === (process.env.MAINTENANCE_KEY || 'gharkamali');

// ── RBAC: central permission guard + audit for the WHOLE admin panel ─────────
// Runs before every /admin route. Enforces the module matrix for the panel
// roles (accounts/sales/business), leaves admin/supervisor to the per-route
// authorize() lists, and writes every change to audit_logs. Backend-side
// enforcement per the RBAC requirement doc — hiding buttons is not security.
const rbac = require('../services/rbac.service');
router.use('/admin', (req, res, next) => {
  // The browser-runnable /admin/maintenance/* tools are deliberately
  // token-less (each protects itself with its ?key=…) — leave them be.
  if (req.path.startsWith('/maintenance')) return next();
  authenticate(req, res, () => rbac.guard(req, res, next));
});

// Panel security endpoints: own password / 2FA / login history, invites,
// suspension, custom roles, export audit, approvals, expenses.
router.use(require('./security.routes'));

// Effective permissions for the logged-in staff member (drives the dashboard
// menu + landing page). Any staff role may call it.
router.get('/admin/rbac/me', async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        role: req.user.role,
        modules: await rbac.effectivePermissions(req.user),
        catalog: rbac.MODULES.map(({ key, label }) => ({ key, label })),
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Accounts, roles and the permission matrix are Super Admin only (Admin Roles
// doc: "User roles & permissions: Super Admin only"). authorize('admin') alone
// would also admit an RBAC-approved panel role holding users:manage, which
// could then create admins or reset the Super Admin — so mutations check the
// real role.
const superAdminOnly = (req, res, next) => (req.user && req.user.role === 'admin')
  ? next()
  : res.status(403).json({ success: false, message: 'Only the Super Admin can change accounts, roles and permissions' });

// Role matrix editor (Super Admin only).
router.get('/admin/rbac/config', authorize('admin'), async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        matrix: await rbac.getMatrix(),
        defaults: rbac.DEFAULT_MATRIX,
        catalog: rbac.MODULES.map(({ key, label }) => ({ key, label })),
        // view/create/edit/delete/approve/export + legacy 'manage' (= all writes).
        actions: rbac.ACTIONS,
        write_actions: rbac.WRITE_ACTIONS,
        // Business managers have fixed Super-Admin parity (minus accounts &
        // roles) — the editable matrix no longer applies to them. Custom
        // roles (panel_roles) are appended.
        roles: rbac.PANEL_ROLES.filter((r) => r !== 'business'),
        custom_roles: rbac.CUSTOM_ROLES,
        admin_only_modules: rbac.ADMIN_ONLY_MODULES,
        supervisor_modules: rbac.SUPERVISOR_MODULES,
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.put('/admin/rbac/config', authorize('admin'), superAdminOnly, async (req, res) => {
  try {
    const saved = await rbac.saveMatrix(req.body && req.body.matrix);
    res.json({ success: true, data: saved });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── Panel user management (Super Admin only) ─────────────────────────────────
router.get('/admin/panel-users', authorize('admin'), async (req, res) => {
  try {
    const { User } = require('../models');
    const { Op } = require('sequelize');
    await rbac.getMatrix(); // refresh custom roles
    const users = await User.findAll({
      where: { role: { [Op.in]: rbac.STAFF_ROLES } },
      attributes: ['id', 'name', 'phone', 'email', 'role', 'is_active', 'permissions', 'last_login',
        'suspended_at', 'suspended_reason', 'totp_enabled', 'invite_expires_at', 'password_changed_at', 'password'],
      order: [['role', 'ASC'], ['name', 'ASC']],
    });
    // account_status: active | suspended | inactive | invited (no password yet).
    res.json({
      success: true,
      data: users.map((u) => {
        const d = u.toJSON();
        d.account_status = !d.is_active ? 'inactive' : d.suspended_at ? 'suspended' : (!d.password && d.invite_expires_at) ? 'invited' : 'active';
        delete d.password;
        return d;
      }),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.post('/admin/panel-users', authorize('admin'), superAdminOnly, async (req, res) => {
  try {
    const { User } = require('../models');
    const bcrypt = require('bcryptjs');
    const { name, phone, email, password, role } = req.body || {};
    await rbac.getMatrix(); // refresh custom roles
    const assignable = ['supervisor', ...rbac.PANEL_ROLES, 'admin'];
    if (!assignable.includes(role)) return res.status(400).json({ success: false, message: `role must be one of ${assignable.join(', ')}` });
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, message: 'Name is required' });
    if (!/^\d{10}$/.test(String(phone || ''))) return res.status(400).json({ success: false, message: 'Phone must be a 10-digit mobile number (it is the login ID)' });
    if (!password || String(password).length < 8) return res.status(400).json({ success: false, message: 'Password must be at least 8 characters (or use POST /admin/panel-users/invite to let them set it)' });
    const clash = await User.findOne({ where: { phone: String(phone) } });
    if (clash) return res.status(409).json({ success: false, message: `That phone number already belongs to ${clash.name || 'another account'} (${clash.role})` });
    const user = await User.create({
      name: String(name).trim().slice(0, 100),
      phone: String(phone),
      email: email ? String(email).trim().slice(0, 100) : null,
      password: await bcrypt.hash(String(password), 10),
      role, is_active: true, is_approved: true,
    });
    const data = user.toJSON(); delete data.password; delete data.otp;
    res.status(201).json({ success: true, data });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.patch('/admin/panel-users/:id', authorize('admin'), superAdminOnly, async (req, res) => {
  try {
    const { User } = require('../models');
    const { Op } = require('sequelize');
    const bcrypt = require('bcryptjs');
    const user = await User.findOne({ where: { id: req.params.id, role: { [Op.in]: rbac.STAFF_ROLES } } });
    if (!user) return res.status(404).json({ success: false, message: 'Staff account not found' });
    const { is_active, role, password, permissions, name, email } = req.body || {};
    const patch = {};
    let revoke = false; // sign the account out everywhere
    if (is_active !== undefined) {
      if (user.id === req.user.id && is_active === false) {
        return res.status(400).json({ success: false, message: 'You cannot deactivate your own account' });
      }
      patch.is_active = !!is_active; // deactivated accounts cannot log in; history stays attributable
      if (!patch.is_active) revoke = true;
    }
    if (role !== undefined) {
      await rbac.getMatrix(); // refresh custom roles
      const assignable = ['supervisor', ...rbac.PANEL_ROLES, 'admin'];
      if (!assignable.includes(role)) return res.status(400).json({ success: false, message: `role must be one of ${assignable.join(', ')}` });
      if (user.id === req.user.id && role !== 'admin') {
        return res.status(400).json({ success: false, message: 'You cannot remove your own Super Admin role' });
      }
      if (role !== user.role) revoke = true;
      patch.role = role;
    }
    if (password !== undefined && password !== '') {
      // Admin-initiated reset (kept). Min 8; signs the account out everywhere.
      if (String(password).length < 8) return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
      patch.password = await bcrypt.hash(String(password), 10);
      patch.password_changed_at = new Date();
      patch.invite_token_hash = null; patch.invite_expires_at = null;
      revoke = true;
    }
    if (revoke) patch.token_version = (user.token_version || 0) + 1;
    if (permissions !== undefined) {
      // { "module:action": true|false } — validated loosely; unknown keys ignored by the checker.
      patch.permissions = permissions && typeof permissions === 'object' ? permissions : null;
    }
    if (name !== undefined && String(name).trim()) patch.name = String(name).trim().slice(0, 100);
    if (email !== undefined) patch.email = email ? String(email).trim().slice(0, 100) : null;
    await user.update(patch);
    const data = user.toJSON();
    for (const k of ['password', 'otp', 'totp_secret', 'invite_token_hash']) delete data[k];
    res.json({ success: true, data });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── Audit logs (Super Admin only; append-only, no edit/delete routes) ────────
// Filters: module, actor_id, action, outcome, entity_type, entity_id, from, to.
// Login history = ?module=auth.
router.get('/admin/audit-logs', authorize('admin'), async (req, res) => {
  try {
    const { AuditLog } = require('../models');
    const { Op } = require('sequelize');
    const where = {};
    if (req.query.module) where.module = String(req.query.module);
    if (req.query.actor_id) where.actor_id = parseInt(req.query.actor_id) || 0;
    for (const k of ['action', 'outcome', 'entity_type', 'entity_id']) if (req.query[k]) where[k] = String(req.query[k]);
    if (req.query.from || req.query.to) {
      where.createdAt = {
        ...(req.query.from ? { [Op.gte]: new Date(`${req.query.from}T00:00:00+05:30`) } : {}),
        ...(req.query.to ? { [Op.lte]: new Date(`${req.query.to}T23:59:59+05:30`) } : {}),
      };
    }
    const logs = await AuditLog.findAll({ where, order: [['id', 'DESC']], limit: Math.min(parseInt(req.query.limit) || 200, 500) });
    res.json({ success: true, data: logs });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── AUTH ──────────────────────────────────────────────────────────────────────
router.post('/auth/send-otp',       validate(V.auth.sendOtp),       authCtrl.sendOtp);
router.post('/auth/verify-otp',     validate(V.auth.verifyOtp),     authCtrl.verifyOtp);
router.post('/auth/admin-login',    validate(V.auth.adminLogin),    authCtrl.adminLogin);
// (Invite links: GET /auth/invite/:token, POST /auth/accept-invite — routes/security.routes.js)
router.post('/auth/gardener-login', validate(V.auth.gardenerLogin), authCtrl.gardenerLogin);
router.post('/auth/gardener-register/send-otp', authCtrl.gardenerRegisterOtp);
router.post('/auth/gardener-register',
  uploadIdProof.fields([{ name: 'profile_image', maxCount: 1 }, { name: 'id_proof', maxCount: 1 }]),
  validate(V.auth.gardenerRegister),
  authCtrl.gardenerRegister
);
router.get('/auth/profile', authenticate, authCtrl.getProfile);
router.put('/auth/profile', authenticate, uploadProfile.single('profile_image'), validate(V.auth.updateProfile), authCtrl.updateProfile);
// FCM tokens rotate (app reinstall, cache clear, OS refresh) — apps call this
// on every launch/refresh so pushes keep reaching the device after login.
router.post('/auth/update-fcm-token', authenticate, async (req, res) => {
  try {
    const token = String(req.body?.fcm_token || '').trim();
    if (!token || token.length > 500) {
      return res.status(400).json({ success: false, message: 'fcm_token is required (max 500 chars)' });
    }
    await req.user.update({ fcm_token: token });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});
router.use('/addresses', require('./address.routes'));

// ── BOOKINGS ──────────────────────────────────────────────────────────────────

// ── OPERATIONS KILL-SWITCH ────────────────────────────────────────────────────
// Admin can pause operations ("not serviceable right now"). While paused, new
// bookings/subscriptions/shop orders are refused with a friendly 503 (enforced
// server-side, so even old app builds are covered) and the public status
// endpoint lets the website/apps show a banner. 15s in-memory cache keeps the
// hot creation paths off the DB; the admin toggle busts it instantly.
const OPS_DEFAULT_MESSAGE = "We're not serviceable right now — we'll be back very soon!";
let _opsCache = { at: 0, paused: false, message: OPS_DEFAULT_MESSAGE };
async function getOperationsStatus() {
  if (Date.now() - _opsCache.at < 15000) return _opsCache;
  try {
    const { SystemSetting } = require('../models');
    const [p, m] = await Promise.all([
      SystemSetting.findOne({ where: { key: 'operations_paused' } }),
      SystemSetting.findOne({ where: { key: 'operations_pause_message' } }),
    ]);
    _opsCache = { at: Date.now(), paused: p?.value === '1', message: (m?.value || '').trim() || OPS_DEFAULT_MESSAGE };
  } catch (e) { _opsCache.at = Date.now(); /* fail open: never block on a read error */ }
  return _opsCache;
}
const requireOperational = async (req, res, next) => {
  const s = await getOperationsStatus();
  if (s.paused) return res.status(503).json({ success: false, paused: true, message: s.message });
  next();
};
// Standard service details + FAQs (single source for website + customer app).
// GET /service-details            -> all services
// GET /service-details?slug=x     -> one service (404 when unknown)
router.get('/service-details', (req, res) => {
  const { SERVICE_DETAILS } = require('../config/serviceDetails');
  const slug = typeof req.query.slug === 'string' ? req.query.slug.trim().toLowerCase() : '';
  if (slug) {
    const svc = SERVICE_DETAILS.find((x) => x.slug === slug);
    if (!svc) return res.status(404).json({ success: false, message: 'Unknown service' });
    return res.json({ success: true, data: svc });
  }
  res.json({ success: true, data: SERVICE_DETAILS });
});

// Public — website + apps poll this to show/hide the "we'll be back soon" banner.
router.get('/operations-status', async (req, res) => {
  const s = await getOperationsStatus();
  res.json({ success: true, data: { paused: s.paused, message: s.message } });
});
// Admin toggle.
router.put('/admin/operations-status', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { SystemSetting } = require('../models');
    const paused = !!req.body?.paused;
    const message = String(req.body?.message || '').trim().slice(0, 300);
    const upsert = async (key, value) => {
      const [row] = await SystemSetting.findOrCreate({ where: { key }, defaults: { value } });
      if (row.value !== value) await row.update({ value });
    };
    await upsert('operations_paused', paused ? '1' : '0');
    await upsert('operations_pause_message', message);
    _opsCache.at = 0; // take effect immediately
    const st = await getOperationsStatus();
    res.json({ success: true, data: { paused: st.paused, message: st.message } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.post('/bookings', authenticate, authorize('customer'), requireOperational, validate(V.booking.create), bookingCtrl.createBooking);
router.get('/bookings/my', authenticate, authorize('customer'), bookingCtrl.getMyBookings);
router.get('/bookings/previous-gardeners', authenticate, authorize('customer'), bookingCtrl.getPreviousGardeners);
router.get('/bookings/check-availability', bookingCtrl.checkAvailability);
router.get('/bookings/instant-availability', bookingCtrl.checkInstantAvailability);
router.get('/bookings/:id', authenticate, bookingCtrl.getBookingDetail);
router.get('/bookings/:id/logs', authenticate, bookingCtrl.getBookingLogs);
router.post('/bookings/verify-otp', authenticate, authorize('gardener'), validate(V.booking.verifyOtp), bookingCtrl.verifyVisitOtp);
router.put('/bookings/status',
  authenticate, authorize('gardener'),
  uploadWorkProof.fields([{ name: 'before_image', maxCount: 1 }, { name: 'after_image', maxCount: 1 }]),
  bookingCtrl.updateBookingStatus
);
router.post('/bookings/rate',     authenticate, authorize('customer'), validate(V.booking.rate),           bookingCtrl.rateBooking);

// Legacy unpaid time add-on — 410 UPDATE_REQUIRED (extra time is now a paid visit extra).
router.post('/bookings/:id/time-addon', authenticate, bookingCtrl.requestTimeAddon);

// ── VISIT EXTRAS: extra plants / extra time paid during a one-time visit ─────
const visitExtrasCtrl = require('../controllers/visitExtras.controller');
router.get('/bookings/:id/extras/options', authenticate, visitExtrasCtrl.options);
router.post('/bookings/:id/extras/quote', authenticate, visitExtrasCtrl.quote);
router.get('/bookings/:id/extras', authenticate, visitExtrasCtrl.list);
router.post('/bookings/:id/extras', authenticate, authorize('customer'), visitExtrasCtrl.create);
router.post('/bookings/:id/extras/:extraId/pay', authenticate, authorize('customer'), visitExtrasCtrl.pay);
router.post('/bookings/:id/extras/:extraId/decline', authenticate, authorize('customer'), visitExtrasCtrl.decline);
router.post('/bookings/:id/extras/:extraId/cancel', authenticate, authorize('customer'), visitExtrasCtrl.cancel);
router.post('/gardener/jobs/:bookingId/extras/request', authenticate, authorize('gardener'), visitExtrasCtrl.gardenerRequest);
router.get('/gardener/jobs/:bookingId/extras', authenticate, authorize('gardener'), visitExtrasCtrl.gardenerList);
router.get('/bookings/:id/time-addons', authenticate, bookingCtrl.getTimeAddons);
router.post('/bookings/cancel',   authenticate,                         validate(V.booking.cancel),         bookingCtrl.cancelBooking);
router.get('/bookings/gardener/jobs', authenticate, authorize('gardener'), bookingCtrl.getGardenerJobs);
router.post('/bookings/location', authenticate, authorize('gardener'),  validate(V.booking.updateLocation), bookingCtrl.updateLocation);
router.get('/bookings/track/:booking_id', authenticate, authorize('customer'), bookingCtrl.getGardenerLocation);

// ── MONTHLY 3-STEP MATRIX BOOKING (Oct 2026 spec) ────────────────────────────
const monthlyPlanCtrl = require('../controllers/monthlyPlan.controller');
router.get('/monthly-plans/options', monthlyPlanCtrl.getOptions);   // public: tiers + eligibility + surcharge
router.post('/monthly-plans/quote', monthlyPlanCtrl.quote);         // public: server-side price + schedule
router.post('/monthly-plans/subscribe', authenticate, authorize('customer'), requireOperational, monthlyPlanCtrl.subscribe);
router.get('/admin/pricing/monthly-matrix', authenticate, authorize('admin'), monthlyPlanCtrl.getMatrixAdmin);
router.put('/admin/pricing/monthly-matrix', authenticate, authorize('admin'), monthlyPlanCtrl.saveMatrixAdmin);

// ── SUBSCRIPTIONS ─────────────────────────────────────────────────────────────
router.get('/plans', subscriptionCtrl.getPlans);
router.post('/subscriptions', authenticate, authorize('customer'), requireOperational, validate(V.subscription.create), subscriptionCtrl.subscribe);
router.get('/subscriptions/my', authenticate, authorize('customer'), subscriptionCtrl.getMySubscriptions);
router.put('/subscriptions/:id/cancel', authenticate, authorize('customer'), subscriptionCtrl.cancelSubscription);
router.post('/subscriptions/:id/select-dates', authenticate, authorize('customer'), subscriptionCtrl.selectDates);

// ── MONTHLY PLAN RENEWAL + AUTOPAY ───────────────────────────────────────────
// Wallet pays the renewal; a Razorpay UPI/card autopay mandate is the backup.
const renewalCtrl = require('../controllers/renewal.controller');
router.get('/subscriptions/:id/renewal', authenticate, authorize('customer'), renewalCtrl.getRenewal);
router.patch('/subscriptions/:id/auto-renew', authenticate, authorize('customer'), renewalCtrl.setAutoRenew);
router.post('/subscriptions/:id/renew-now', authenticate, authorize('customer'), renewalCtrl.renewNow);
router.get('/customer/autopay', authenticate, authorize('customer'), renewalCtrl.getAutopay);
router.post('/customer/autopay/setup', authenticate, authorize('customer'), renewalCtrl.setupAutopay);
router.post('/customer/autopay/verify', authenticate, authorize('customer'), renewalCtrl.verifyAutopay);
router.delete('/customer/autopay', authenticate, authorize('customer'), renewalCtrl.cancelAutopay);
router.get('/admin/renewals', authenticate, authorize('admin'), renewalCtrl.adminList);
router.post('/admin/renewals/run', authenticate, authorize('admin'), renewalCtrl.adminRun);

// ── CAREERS ───────────────────────────────────────────────────────────────────
const careersCtrl = require('../controllers/careers.controller');
router.post('/careers/apply', validate([
  V.name('name'),
  V.phone(),
  V.phone('whatsapp', true),
  V.email('email', true),
  V.text('experience', { min: 1, max: 100 }),
  V.text('cities', { min: 2, max: 500 }),
  V.text('bio', { max: 2000, optional: true }),
]), careersCtrl.apply);

// ── CONTACT ───────────────────────────────────────────────────────────────────
router.post('/contact', validate(V.contact.create), async (req, res) => {
  try {
    const { name, phone, email, message, geofence_id } = req.body;
    const { ContactMessage } = require('../models');
    const contact = await ContactMessage.create({ name, email, phone, message, geofence_id });
    res.status(201).json({ success: true, data: contact, message: 'Message received successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});



// ── PLANTOPEDIA ───────────────────────────────────────────────────────────────
router.post('/plants/identify', authenticate, uploadPlant.single('image'), contentCtrl.identifyPlant);
router.get('/plants/history', authenticate, contentCtrl.getMyPlantHistory);

// ── BLOGS ─────────────────────────────────────────────────────────────────────
router.get('/blogs', contentCtrl.getBlogs);
router.get('/blogs/categories', contentCtrl.getBlogCategories);
router.get('/blogs/:slug', contentCtrl.getBlogBySlug);

// ── CITY PAGES ────────────────────────────────────────────────────────────────
router.get('/cities', contentCtrl.getCityPages);
router.get('/cities/:slug', contentCtrl.getCityPage);

// ── PRIVACY POLICY ────────────────────────────────────────────────────────────
router.get('/privacy-policy', contentCtrl.getPrivacyPolicy);

// ── GEOFENCES (public — used by customer app for location picker) ─────────────
router.get('/geofences', async (req, res) => {
  try {
    const { Geofence } = require('../models');
    const geofences = await Geofence.findAll({
      where: { is_active: true },
      attributes: ['id', 'name', 'city', 'base_price', 'min_plants', 'surge_multiplier', 'polygon_coords', 'plant_price_slabs'],
      order: [['city', 'ASC'], ['name', 'ASC']],
    });
    // base_price / min_plants are derived from the zone's slab table (the old
    // columns no longer price anything): price at 10 plants, minimum 1 plant.
    const P = require('../services/oneTimePricing');
    res.json({
      success: true,
      data: geofences.map((g) => {
        const { plant_price_slabs, ...o } = g.get({ plain: true });
        const p = P.zonePricing(g);
        return { ...o, base_price: p.base_price, min_plants: p.min_plants };
      }),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── SHOP / MARKETPLACE ────────────────────────────────────────────────────────
router.get('/shop/categories', authenticateOptional, shopCtrl.getCategories);
router.get('/shop/products', authenticateOptional, shopCtrl.getProducts);
router.get('/shop/products/:id', authenticateOptional, shopCtrl.getProductDetail);
router.post('/shop/orders', authenticate, authorize('customer'), requireOperational, validate(V.order.create), shopCtrl.createOrder);
router.get('/shop/orders/my', authenticate, authorize('customer'), shopCtrl.getMyOrders);

// ── SHOP WISHLIST ─────────────────────────────────────────────────────────────
// Customers save products for later; inactive products stay in the list so the
// app can gray them out. The admin customer profile exposes the same rows.
router.get('/shop/wishlist', authenticate, authorize('customer'), async (req, res) => {
  try {
    const { Wishlist, Product, ProductCategory } = require('../models');
    const rows = await Wishlist.findAll({
      where: { user_id: req.user.id },
      order: [['created_at', 'DESC']],
      attributes: ['id', 'product_id', 'created_at'],
      include: [{
        model: Product, as: 'product',
        attributes: ['id', 'name', 'price', 'mrp', 'images', 'icon_key', 'stock_quantity', 'is_active', 'gst_rate'],
        include: [{ model: ProductCategory, as: 'category', attributes: ['name'] }]
      }]
    });
    res.json({ success: true, data: rows });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Toggle: adds the product if absent, removes it if already wishlisted.
router.post('/shop/wishlist', authenticate, authorize('customer'), async (req, res) => {
  try {
    const { Wishlist, Product } = require('../models');
    const productId = parseInt(req.body.product_id);
    if (!productId) return res.status(400).json({ success: false, message: 'product_id is required' });

    const product = await Product.findByPk(productId);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });

    const existing = await Wishlist.findOne({ where: { user_id: req.user.id, product_id: productId } });
    if (existing) {
      await existing.destroy();
      return res.json({ success: true, added: false });
    }
    await Wishlist.create({ user_id: req.user.id, product_id: productId });
    res.json({ success: true, added: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.delete('/shop/wishlist/:product_id', authenticate, authorize('customer'), async (req, res) => {
  try {
    const { Wishlist } = require('../models');
    await Wishlist.destroy({ where: { user_id: req.user.id, product_id: req.params.product_id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.post('/admin/shop/products/bulk-import', authenticate, authorize('admin'), validate(V.product.bulkImport), async (req, res) => {
  try {
    const { Product, ProductCategory } = require('../models');
    const rows = req.body.products;
    if (!Array.isArray(rows) || rows.length === 0)
      return res.status(400).json({ success: false, message: 'No products provided' });

    // Build category name → id map for convenience
    const cats = await ProductCategory.findAll({ attributes: ['id', 'name'] });
    const catMap = {};
    cats.forEach(c => { catMap[c.name.toLowerCase().trim()] = c.id; });

    // Helpers for parsing complex Excel-friendly columns
    const splitList = (val, sep) => String(val == null ? '' : val)
      .split(sep).map(s => s.trim()).filter(Boolean);
    const parseFeatures = (val) => {
      if (val == null || val === '') return null;
      if (Array.isArray(val)) return val;
      // Accept JSON array or pipe-separated string
      const s = String(val).trim();
      if (s.startsWith('[')) { try { return JSON.parse(s); } catch (_) {} }
      const list = splitList(s, '|');
      return list.length ? list : null;
    };
    const parseFaqs = (val) => {
      if (val == null || val === '') return null;
      if (Array.isArray(val)) return val;
      const s = String(val).trim();
      if (s.startsWith('[')) { try { return JSON.parse(s); } catch (_) {} }
      // Format: "Q::A||Q::A"
      return splitList(s, '||').map(pair => {
        const [q, ...rest] = pair.split('::');
        return { q: (q || '').trim(), a: rest.join('::').trim() };
      }).filter(f => f.q && f.a);
    };
    const parseImages = (val) => {
      if (val == null || val === '') return null;
      if (Array.isArray(val)) return val;
      const s = String(val).trim();
      if (s.startsWith('[')) { try { return JSON.parse(s); } catch (_) {} }
      const list = splitList(s, ',');
      return list.length ? list : null;
    };
    const parseGeofenceIds = (val) => {
      if (val == null || val === '') return null;
      if (Array.isArray(val)) return val.map(n => parseInt(n)).filter(Number.isFinite);
      const s = String(val).trim();
      if (s.startsWith('[')) { try { const arr = JSON.parse(s); return Array.isArray(arr) ? arr.map(n => parseInt(n)).filter(Number.isFinite) : null; } catch (_) {} }
      const ids = splitList(s, ',').map(n => parseInt(n)).filter(Number.isFinite);
      return ids.length ? ids : null;
    };

    const created = [], failed = [];
    for (const row of rows) {
      try {
        const data = {
          name: String(row.name || '').trim(),
          slug: row.slug ? String(row.slug).trim() : undefined,
          price: parseFloat(row.price) || 0,
          mrp: row.mrp !== '' && row.mrp != null ? parseFloat(row.mrp) : null,
          stock_quantity: parseInt(row.stock_quantity) || 0,
          gst_rate: row.gst_rate !== '' && row.gst_rate != null ? parseInt(row.gst_rate) : 0,
          description: row.description || null,
          long_description: row.long_description || null,
          badge: row.badge || null,
          icon_key: row.icon_key || 'plant',
          is_active: String(row.is_active).toLowerCase() !== 'false',
          tags: row.tags ? splitList(row.tags, ',') : null,
          features: parseFeatures(row.features),
          faqs: parseFaqs(row.faqs),
          images: parseImages(row.images),
          available_geofence_ids: parseGeofenceIds(row.available_geofence_ids),
          category_id: row.category_id
            ? parseInt(row.category_id)
            : (catMap[String(row.category_name || '').toLowerCase().trim()] || null),
        };
        if (!data.name) throw new Error('name is required');
        if (!data.price) throw new Error('price is required');
        // Strip undefined so Sequelize uses model defaults
        Object.keys(data).forEach(k => data[k] === undefined && delete data[k]);
        const product = await Product.create(data);
        created.push(product.id);
      } catch (err) {
        failed.push({ row: row.name || '(unnamed)', reason: err.message });
      }
    }
    res.json({ success: true, message: `Import complete: ${created.length} created, ${failed.length} failed`, data: { created: created.length, failed: failed.length, errors: failed } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});


// ── ZONES (public) ────────────────────────────────────────────────────────────
router.get('/zones', adminCtrl.getZones);

// ── NOTIFICATIONS ─────────────────────────────────────────────────────────────
router.get('/notifications', authenticate, contentCtrl.getNotifications);
router.put('/notifications/:id/read', authenticate, contentCtrl.markNotificationRead);

// ── SUPERVISOR ────────────────────────────────────────────────────────────────
const supervisorCtrl = require('../controllers/supervisor.controller');
router.get('/supervisor/dashboard', authenticate, authorize('supervisor', 'admin'), supervisorCtrl.getDashboard);
router.get('/supervisor/gardeners', authenticate, authorize('supervisor'), supervisorCtrl.getMyGardeners);
router.get('/supervisor/gardeners/unassigned', authenticate, authorize('supervisor'), supervisorCtrl.getUnassignedGardeners);
router.get('/supervisor/gardeners/:id', authenticate, authorize('supervisor'), supervisorCtrl.getGardenerDetail);
router.put('/supervisor/gardeners/:id', authenticate, authorize('supervisor'), supervisorCtrl.updateGardener);
router.post('/supervisor/gardeners/:id/approve', authenticate, authorize('supervisor'), supervisorCtrl.approveGardener);
router.post('/supervisor/gardeners/:id/reject', authenticate, authorize('supervisor'), supervisorCtrl.rejectGardener);
router.post('/supervisor/gardeners/:id/toggle', authenticate, authorize('supervisor'), supervisorCtrl.toggleGardener);
router.post('/supervisor/gardeners/:id/assign', authenticate, authorize('supervisor'), supervisorCtrl.assignGardener);
router.post('/supervisor/gardeners/:id/unassign', authenticate, authorize('supervisor'), supervisorCtrl.unassignGardener);
router.post('/supervisor/gardeners/:id/zones', authenticate, authorize('supervisor'), supervisorCtrl.assignGeofences);
router.get('/supervisor/bookings', authenticate, authorize('supervisor'), supervisorCtrl.getBookings);
router.get('/supervisor/rewards', authenticate, authorize('supervisor'), supervisorCtrl.getRewards);
router.post('/supervisor/rewards', authenticate, authorize('supervisor'), supervisorCtrl.giveReward);
router.get('/supervisor/complaints', authenticate, authorize('supervisor'), supervisorCtrl.getMyComplaints);

// ── ADMIN ─────────────────────────────────────────────────────────────────────
router.get('/admin/dashboard', authenticate, authorize('admin'), adminCtrl.getDashboard);
router.get('/admin/analytics', authenticate, authorize('admin'), adminCtrl.getAnalytics);
router.get('/admin/analytics/zone-orders', authenticate, authorize('admin'), adminCtrl.getZoneOrders);

// Supervisors: own team only (controller scopes via services/scope.service).
router.get('/admin/gardeners', authenticate, authorize('admin', 'supervisor'), adminCtrl.getGardeners);
router.put('/admin/gardeners/:id', authenticate, authorize('admin'), adminCtrl.updateGardener);
router.post('/admin/gardeners/approve', authenticate, authorize('admin'), adminCtrl.approveGardener);
router.post('/admin/gardeners/reject', authenticate, authorize('admin'), adminCtrl.rejectGardener);
router.delete('/admin/gardeners/:id', authenticate, authorize('admin'), adminCtrl.deleteGardener);

// ── GEOFENCE MANAGEMENT ──────────────────────────────────────────────────────
router.get('/admin/geofence', authenticate, authorize('admin'), adminCtrl.getGeofences);
router.post('/admin/geofence', authenticate, authorize('admin'), adminCtrl.createGeofence);
router.put('/admin/geofence/:id', authenticate, authorize('admin'), adminCtrl.updateGeofence);
router.delete('/admin/geofence/:id', authenticate, authorize('admin'), adminCtrl.deleteGeofence);


router.get('/admin/supervisors', authenticate, authorize('admin'), adminCtrl.getSupervisors);
router.post('/admin/supervisors', authenticate, authorize('admin'), validate(V.admin.supervisor), adminCtrl.createSupervisor);
router.put('/admin/supervisors/:id', authenticate, authorize('admin'), validate(V.admin.supervisor), adminCtrl.updateSupervisor);
router.delete('/admin/supervisors/:id', authenticate, authorize('admin'), adminCtrl.deleteSupervisor);

router.get('/admin/zones', authenticate, authorize('admin'), adminCtrl.getZones);
router.post('/admin/zones', authenticate, authorize('admin'), validate(V.admin.zone), adminCtrl.createZone);
router.put('/admin/zones/:id', authenticate, authorize('admin'), validate(V.admin.zone), adminCtrl.updateZone);

router.get('/admin/plans', authenticate, authorize('admin'), adminCtrl.getAllPlans);
router.post('/admin/plans', authenticate, authorize('admin'), validate(V.admin.plan), adminCtrl.createPlan);
router.put('/admin/plans/:id', authenticate, authorize('admin'), validate(V.admin.plan), adminCtrl.updatePlan);
router.patch('/admin/plans/:id/active', authenticate, authorize('admin'), adminCtrl.setPlanActive);
router.delete('/admin/plans/:id', authenticate, authorize('admin'), adminCtrl.deletePlan);

router.get('/admin/bookings', authenticate, authorize('admin', 'supervisor'), adminCtrl.getAllBookings);
router.get('/admin/bookings/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('booking'), bookingCtrl.getBookingDetail);
router.get('/admin/subscriptions', authenticate, authorize('admin'), subscriptionCtrl.getAllSubscriptions);
router.get('/admin/customers', authenticate, authorize('admin'), adminCtrl.getCustomers);

// ── INVOICES (admin downloadable PDF tax invoices) ──────────────────────────────
const { streamInvoice } = require('../services/invoice.service');
const invoiceHandler = (type) => async (req, res) => {
  try {
    await streamInvoice(type, req.params.id, res);
  } catch (err) {
    // Only send JSON if nothing has been streamed yet (PDF sets headers early).
    if (!res.headersSent) res.status(err.statusCode || 500).json({ success: false, message: err.message });
    else res.end();
  }
};
// Tax invoices are finance documents: not for supervisors (Operations).
router.get('/admin/bookings/:id/invoice', authenticate, authorize('admin'), invoiceHandler('booking'));
router.get('/admin/subscriptions/:id/invoice', authenticate, authorize('admin'), invoiceHandler('subscription'));
router.get('/admin/shop/orders/:id/invoice', authenticate, authorize('admin'), invoiceHandler('order'));
router.get('/admin/renewals/:id/invoice', authenticate, authorize('admin'), invoiceHandler('renewal'));

// ── MANUAL INVOICE / BOOKING (admin-created, for offline customers) ─────────────
const manualInvoiceCtrl = require('../controllers/manualInvoice.controller');
router.post('/admin/manual-invoice', authenticate, authorize('admin'), manualInvoiceCtrl.createManualInvoice);
router.get('/admin/manual-invoices', authenticate, authorize('admin'), manualInvoiceCtrl.listManualInvoices);
router.get('/admin/manual-invoices/:id/invoice', authenticate, authorize('admin'), invoiceHandler('manual'));
// Invoices are never deleted: DELETE now VOIDS (reason required, number kept,
// excluded from totals). POST …/void is the explicit form of the same action.
router.delete('/admin/manual-invoices/:id', authenticate, authorize('admin'), manualInvoiceCtrl.voidManualInvoice);
router.post('/admin/manual-invoices/:id/void', authenticate, authorize('admin'), manualInvoiceCtrl.voidManualInvoice);
router.patch('/admin/manual-invoices/:id', authenticate, authorize('admin'), manualInvoiceCtrl.updateManualInvoice);

// ── CUSTOMER-FACING INVOICES ────────────────────────────────────────────────────
// The website and mobile app download the SAME PDF the admin does, so every
// channel produces a byte-identical invoice. Ownership is enforced: a customer
// may only download an invoice for their own booking / subscription / order.
const ownedInvoiceHandler = (type, model, ownerField = 'customer_id') => async (req, res) => {
  try {
    const { Booking, Subscription, Order, SubscriptionRenewal } = require('../models');
    const Models = { Booking, Subscription, Order, SubscriptionRenewal };
    const record = await Models[model].findByPk(req.params.id, { attributes: ['id', ownerField] });
    if (!record) return res.status(404).json({ success: false, message: `${type} not found` });
    if (record[ownerField] !== req.user.id) {
      return res.status(403).json({ success: false, message: 'You can only download your own invoice' });
    }
    await streamInvoice(type, req.params.id, res);
  } catch (err) {
    if (!res.headersSent) res.status(err.statusCode || 500).json({ success: false, message: err.message });
    else res.end();
  }
};
router.get('/bookings/:id/invoice', authenticate, ownedInvoiceHandler('booking', 'Booking'));
router.get('/subscriptions/:id/invoice', authenticate, ownedInvoiceHandler('subscription', 'Subscription'));
router.get('/shop/orders/:id/invoice', authenticate, ownedInvoiceHandler('order', 'Order'));
// One tax invoice per paid monthly-plan renewal (ids from GET /subscriptions/:id/renewal → history).
router.get('/renewals/:id/invoice', authenticate, ownedInvoiceHandler('renewal', 'SubscriptionRenewal'));

router.post('/admin/rewards', authenticate, authorize('admin'), adminCtrl.createRewardPenalty);
router.get('/admin/rewards', authenticate, authorize('admin'), adminCtrl.getRewardPenalties);

router.post('/admin/price-hike', authenticate, authorize('admin'), validate(V.admin.priceHike), adminCtrl.triggerPriceHike);

// ── ADMIN GARDENER GEOFENCE ASSIGNMENT ─────────────────────────────────────────
router.get('/admin/gardeners/:id/zones', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('gardener'), async (req, res) => {
  try {
    const { GardenerZone, Geofence } = require('../models');
    const zones = await GardenerZone.findAll({
      where: { gardener_id: req.params.id },
      include: [{ model: Geofence, as: 'geofence' }]
    });
    res.json({ success: true, data: zones });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/admin/gardeners/:id/zones', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('gardener'), async (req, res) => {
  try {
    const { GardenerZone } = require('../models');
    const { geofence_ids } = req.body;
    await GardenerZone.destroy({ where: { gardener_id: req.params.id } });
    for (const gid of geofence_ids || []) {
      await GardenerZone.create({ gardener_id: req.params.id, geofence_id: gid });
    }
    res.json({ success: true, message: 'Geofences assigned successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/admin/gardeners/:id/zones/:geofence_id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('gardener'), async (req, res) => {
  try {
    const { GardenerZone } = require('../models');
    await GardenerZone.destroy({ where: { gardener_id: req.params.id, geofence_id: req.params.geofence_id } });
    res.json({ success: true, message: 'Geofence association removed' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── ADMIN TAGS ───────────────────────────────────────────────────────────────
router.get('/admin/tags', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Tag } = require('../models');
    const tags = await Tag.findAll({ order: [['name', 'ASC']] });
    res.json({ success: true, data: tags });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/admin/tags', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Tag } = require('../models');
    const tag = await Tag.create(req.body);
    res.status(201).json({ success: true, data: tag });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/admin/tags/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Tag } = require('../models');
    await Tag.update(req.body, { where: { id: req.params.id } });
    const tag = await Tag.findByPk(req.params.id);
    res.json({ success: true, data: tag });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/admin/tags/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Tag } = require('../models');
    await Tag.destroy({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Tag deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── COUPONS ──────────────────────────────────────────────────────────────────
// Public: customer applies a code at checkout. Returns the rupee discount.
// `scope` = 'products' | 'subscription' | 'booking' (default 'products').
// Coupon lookup/preview is public (authenticateOptional): customers browse offers
// before they log in to pay. The coupon is validated again, with auth, when the
// booking/order is actually created — that's where it's enforced.
router.post('/coupons/validate', authenticateOptional, validate(V.coupon.validate), async (req, res) => {
  try {
    const { validateCoupon } = require('../utils/coupon');
    const result = await validateCoupon(req.body.code, req.body.subtotal, req.body.scope || 'products');
    if (!result.ok) return res.status(200).json({ success: false, message: result.reason });
    return res.json({
      success: true,
      message: 'Coupon applied',
      data: {
        code: result.coupon.code,
        discount_type: result.coupon.discount_type,
        discount_value: result.coupon.discount_value,
        discount_amount: result.discount,
        description: result.coupon.description || null,
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Public: list coupons a customer can currently apply (active, in-date, not exhausted).
// `?scope=products|subscription|booking` narrows to coupons usable for that
// purchase (applies_to IN ('all', scope)); no scope = every active coupon.
router.get('/coupons', authenticateOptional, async (req, res) => {
  try {
    const { Coupon } = require('../models');
    const { SCOPES } = require('../utils/coupon');
    const now = new Date();
    const where = { is_active: true };
    const scope = typeof req.query.scope === 'string' ? req.query.scope.trim().toLowerCase() : '';
    if (scope) {
      if (!SCOPES.includes(scope)) {
        return res.status(400).json({ success: false, message: `scope must be one of: ${SCOPES.join(', ')}` });
      }
      where.applies_to = ['all', scope];
    }
    // Optional ?subtotal= (pre-GST cart/service base) lets us compute real
    // eligibility + the exact saving per coupon, so clients can show
    // "eligible" offers first with "You save ₹x" and explain the rest.
    const { computeDiscount } = require('../utils/coupon');
    const subtotal = req.query.subtotal != null && req.query.subtotal !== '' ? Number(req.query.subtotal) : null;
    const hasSubtotal = subtotal != null && Number.isFinite(subtotal) && subtotal >= 0;

    const all = await Coupon.findAll({ where, order: [['min_order_amount', 'ASC']] });
    const available = all
      .filter(c => {
        if (c.valid_from && now < new Date(c.valid_from)) return false;
        if (c.valid_to && now > new Date(c.valid_to)) return false;
        if (c.usage_limit != null && c.usage_count >= c.usage_limit) return false;
        return true;
      })
      .map(c => {
        const minOrder = Number(c.min_order_amount) || 0;
        let eligible = true;
        let reason = null;
        let discount_amount = null;
        if (hasSubtotal) {
          if (minOrder > 0 && subtotal < minOrder) {
            eligible = false;
            reason = `Add ₹${(minOrder - subtotal).toFixed(0)} more to use this coupon (min order ₹${minOrder.toFixed(0)})`;
          } else {
            discount_amount = computeDiscount(c, subtotal);
            if (discount_amount <= 0) { eligible = false; reason = 'This coupon does not apply to your cart'; }
          }
        }
        return {
          code: c.code,
          description: c.description || null,
          discount_type: c.discount_type,
          discount_value: c.discount_value,
          min_order_amount: c.min_order_amount,
          max_discount: c.max_discount,
          applies_to: c.applies_to || 'all',
          eligible,           // always true when no subtotal was supplied
          reason,             // why it's not eligible right now (null when eligible)
          discount_amount,    // exact saving for the given subtotal (null when no subtotal)
        };
      })
      // Eligible first, biggest saving first; then the rest by lowest min order.
      .sort((a, b) => (Number(b.eligible) - Number(a.eligible))
        || ((b.discount_amount || 0) - (a.discount_amount || 0))
        || ((Number(a.min_order_amount) || 0) - (Number(b.min_order_amount) || 0)));
    res.json({ success: true, data: available });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Admin: manage coupons.
router.get('/admin/coupons', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Coupon } = require('../models');
    const coupons = await Coupon.findAll({ order: [['created_at', 'DESC']] });
    res.json({ success: true, data: coupons });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

async function createCoupon(req, res) {
  try {
    const { Coupon } = require('../models');
    const body = { ...req.body }; delete body.approval_reason;
    const payload = { ...body, code: String(body.code).trim().toUpperCase(), updated_by: req.user.id };
    const coupon = await Coupon.create(payload);
    res.status(201).json({ success: true, data: coupon });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ success: false, message: 'A coupon with this code already exists' });
    }
    res.status(500).json({ success: false, message: err.message });
  }
}
// Maker-checker: a percentage coupon at/above approval_thresholds.coupon_percent
// becomes a pending approval (202) instead of being created.
approvals.register('coupon', { module: 'pricing', handler: createCoupon });
router.post('/admin/coupons', authenticate, authorize('admin'), validate(V.coupon.save),
  approvals.gate('coupon', {
    module: 'pricing', thresholdKey: 'coupon_percent',
    measure: (req) => (req.body.discount_type || 'percentage') === 'percentage'
      ? { percent: Number(req.body.discount_value) || 0, summary: `Coupon ${String(req.body.code || '').toUpperCase()} — ${Number(req.body.discount_value) || 0}% off` }
      : null,
  }),
  createCoupon);

router.put('/admin/coupons/:id', authenticate, authorize('admin'), validate(V.coupon.save), async (req, res) => {
  try {
    const { Coupon } = require('../models');
    const payload = { ...req.body, code: String(req.body.code).trim().toUpperCase(), updated_by: req.user.id };
    await Coupon.update(payload, { where: { id: req.params.id } });
    const coupon = await Coupon.findByPk(req.params.id);
    res.json({ success: true, data: coupon });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ success: false, message: 'A coupon with this code already exists' });
    }
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/admin/coupons/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Coupon } = require('../models');
    await Coupon.destroy({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Coupon deleted' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ─── ADMIN CONTACTS ───────────────────────────────────────────────────────────
router.get('/admin/contacts', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { ContactMessage } = require('../models');
    const { page = 1, limit = 20 } = req.query;
    const offset = (page - 1) * limit;
    const { count, rows } = await ContactMessage.findAndCountAll({
      where: { ...dateRangeWhere(req.query) },
      limit: parseInt(limit),
      offset,
      order: [['created_at', 'DESC']]
    });
    res.json({ success: true, data: rows, pagination: { total: count, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(count / limit) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin blog/content management
router.post('/admin/blogs', authenticate, authorize('admin'), uploadBlog.single('featured_image'), validate(V.admin.blog), contentCtrl.createBlog);
router.put('/admin/blogs/:id', authenticate, authorize('admin'), uploadBlog.single('featured_image'), validate(V.admin.blog), contentCtrl.updateBlog);
router.delete('/admin/blogs/:id', authenticate, authorize('admin'), contentCtrl.deleteBlog);
router.post('/admin/cities', authenticate, authorize('admin'), contentCtrl.upsertCityPage);
router.get('/admin/plants/history', authenticate, authorize('admin'), contentCtrl.getAllPlantIdentifications);

// Admin Shop Management
router.get('/admin/shop/categories', authenticate, authorize('admin'), adminCtrl.getAdminCategories);
router.post('/admin/shop/categories', authenticate, authorize('admin'), uploadShop.single('image'), validate(V.product.category), adminCtrl.createCategory);
router.put('/admin/shop/categories/:id', authenticate, authorize('admin'), uploadShop.single('image'), validate(V.product.category), adminCtrl.updateCategory);
router.delete('/admin/shop/categories/:id', authenticate, authorize('admin'), adminCtrl.deleteCategory);

router.get('/admin/shop/products', authenticate, authorize('admin'), adminCtrl.getAdminProducts);
router.post('/admin/shop/products', authenticate, authorize('admin'), uploadShop.single('image'), validate(V.product.create), adminCtrl.createProduct);
router.put('/admin/shop/products/:id', authenticate, authorize('admin'), uploadShop.single('image'), validate(V.product.create), adminCtrl.updateProduct);
router.delete('/admin/shop/products/:id', authenticate, authorize('admin'), adminCtrl.deleteProduct);

// Supervisors keep shop-order delivery ops (list/status/tracking), not invoices.
router.get('/admin/shop/orders', authenticate, authorize('admin', 'supervisor'), adminCtrl.getAdminOrders);
router.put('/admin/shop/orders/:id/status', authenticate, authorize('admin', 'supervisor'), validate(V.order.updateStatus), adminCtrl.updateOrderStatus);

// ─── TAGLINES ────────────────────────────────────────────────────────────────
router.get('/taglines', taglineCtrl.getActiveTaglines);

// ─── APP BANNERS (home-screen advertisements) ────────────────────────────────
router.get('/banners', bannerCtrl.getActiveBanners); // public: the app polls this
router.get('/admin/banners', authenticate, authorize('admin'), bannerCtrl.getAdminBanners);
router.post('/admin/banners', authenticate, authorize('admin'), uploadBanner.single('image'), bannerCtrl.createBanner);
router.put('/admin/banners/:id', authenticate, authorize('admin'), uploadBanner.single('image'), bannerCtrl.updateBanner);
router.delete('/admin/banners/:id', authenticate, authorize('admin'), bannerCtrl.deleteBanner);

// ─── FAQS ────────────────────────────────────────────────────────────────────
router.get('/faqs', adminCtrl.getPublicFaqs);
router.get('/admin/faqs', authenticate, authorize('admin'), adminCtrl.getAdminFaqs);
router.post('/admin/faqs', authenticate, authorize('admin'), adminCtrl.createFaq);
router.put('/admin/faqs/:id', authenticate, authorize('admin'), adminCtrl.updateFaq);
router.delete('/admin/faqs/:id', authenticate, authorize('admin'), adminCtrl.deleteFaq);
router.get('/admin/taglines', authenticate, authorize('admin'), taglineCtrl.getAdminTaglines);
router.post('/admin/taglines', authenticate, authorize('admin'), uploadShop.single('image'), taglineCtrl.createTagline);
router.put('/admin/taglines/:id', authenticate, authorize('admin'), uploadShop.single('image'), taglineCtrl.updateTagline);
router.delete('/admin/taglines/:id', authenticate, authorize('admin'), taglineCtrl.deleteTagline);


// Browser-runnable invoice renumbering (for when there's no shell access).
//   ...?key=gharkamali           -> DRY RUN: returns the full old->new plan, writes NOTHING
//   ...?key=gharkamali&apply=1   -> applies the renumbering in one transaction
router.get('/admin/maintenance/renumber-invoices', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { renumberInvoices } = require('../utils/renumberInvoices');
    const result = await renumberInvoices({ apply: req.query.apply === '1' });
    res.json({
      success: true,
      mode: result.applied ? 'APPLIED' : 'DRY RUN — add &apply=1 to write',
      total: result.total,
      series: result.series,
      dropped: result.dropped,
      // Compact mapping for eyeballing in the browser.
      mapping: result.plan.map((p) => `${p.created_at.toISOString().slice(0, 10)} ${p.channel} ${p.entity_type} ${p.ref}: ${p.old_number || '(none)'} -> ${p.invoice_number}`),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ONLINE TIPS (customer → gardener; online only, no cash workflow) ─────────
const tipCtrl = require('../controllers/tip.controller');
router.get('/tips/config', tipCtrl.getConfig); // public: suggested amounts + limits
router.post('/tips', authenticate, authorize('customer'), tipCtrl.createTip);
router.post('/tips/verify', authenticate, authorize('customer'), tipCtrl.verifyTip);
router.post('/tips/cancel', authenticate, authorize('customer'), tipCtrl.cancelTip);
router.post('/tips/fail', authenticate, authorize('customer'), tipCtrl.failTip); // checkout reported payment.failed
router.get('/tips/:id', authenticate, authorize('customer'), tipCtrl.getMyTip);  // poll own tip status
router.post('/visits/:booking_id/tips', authenticate, authorize('customer'), tipCtrl.createTip); // spec alias of POST /tips
// Gardener: read-only, own data only (ids come from the auth token, never params)
router.get('/gardeners/me/tips/summary', authenticate, authorize('gardener'), tipCtrl.myTipSummary);
router.get('/gardeners/me/tips', authenticate, authorize('gardener'), tipCtrl.myTips);
router.get('/gardeners/me/payouts', authenticate, authorize('gardener'), tipCtrl.myPayouts);
// Admin tip management — money: not for supervisors (Operations).
router.get('/admin/tips/summary', authenticate, authorize('admin'), tipCtrl.adminSummary);
router.get('/admin/tips/config', authenticate, authorize('admin'), tipCtrl.getConfig);
router.put('/admin/tips/config', authenticate, authorize('admin'), tipCtrl.saveConfig);
router.get('/admin/tips', authenticate, authorize('admin'), tipCtrl.adminListTips);
router.get('/admin/tips/:id', authenticate, authorize('admin'), tipCtrl.adminTipDetail);
// Refund (decision 9b: only before payout) — real Razorpay refund. /reverse
// is kept as an alias for older admin builds; both go through the refund path.
router.post('/admin/tips/:id/refund', authenticate, authorize('admin'), tipCtrl.adminRefundTip);
router.post('/admin/tips/:id/reverse', authenticate, authorize('admin'), tipCtrl.adminRefundTip);
// Reports & CSV exports (§8, finance) — the RBAC guard treats /reports/ paths as
// exports, so panel roles need analytics:export (accounts/business have it).
router.get('/admin/reports/tips', authenticate, authorize('admin'), tipCtrl.adminTipReport);
router.get('/admin/reports/tips/export', authenticate, authorize('admin'), tipCtrl.adminTipExport);
router.get('/admin/payouts', authenticate, authorize('admin'), tipCtrl.adminListPayouts);
router.post('/admin/payouts', authenticate, authorize('admin'), tipCtrl.adminCreatePayout);
// Maker-checker: whoever created a tip payout draft can never approve it.
const notOwnTipPayout = async (req, res, next) => {
  try {
    const { TipPayout } = require('../models');
    const p = await TipPayout.findByPk(req.params.id, { attributes: ['id', 'initiated_by'] });
    if (p && Number(p.initiated_by) === Number(req.user.id)) {
      return res.status(403).json({ success: false, code: 'SELF_APPROVAL', message: 'You created this payout — a different team member must approve it' });
    }
    next();
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
router.post('/admin/payouts/:id/approve', authenticate, authorize('admin'), notOwnTipPayout, tipCtrl.adminApprovePayout);
router.post('/admin/payouts/:id/confirm-paid', authenticate, authorize('admin'), tipCtrl.adminConfirmPayoutPaid);
router.post('/admin/payouts/:id/cancel', authenticate, authorize('admin'), tipCtrl.adminCancelPayout);
router.post('/admin/payouts/:id/fail', authenticate, authorize('admin'), tipCtrl.adminFailPayout);

// ── CUSTOMER WALLET (cashback + top-ups — ledger in wallet.service) ───────────
const walletCtrl = require('../controllers/wallet.controller');
router.get('/wallet/offers', walletCtrl.getOffers); // public: cashback tiers for banners
router.get('/wallet', authenticate, authorize('customer'), walletCtrl.getMyWallet);
router.get('/admin/wallet/summary', authenticate, authorize('admin'), walletCtrl.adminSummary);
router.get('/admin/wallet/config', authenticate, authorize('admin'), walletCtrl.adminGetConfig);
router.put('/admin/wallet/config', authenticate, authorize('admin'), walletCtrl.adminSaveConfig);
// Maker-checker: credits at/above approval_thresholds.wallet_credit_paise wait
// for a different approver (202 + approval_id), then run unchanged.
approvals.register('wallet_credit', { module: 'wallet', handler: walletCtrl.adminCredit });
router.post('/admin/wallet/credit', authenticate, authorize('admin'),
  approvals.gate('wallet_credit', {
    module: 'wallet', thresholdKey: 'wallet_credit_paise',
    measure: (req) => ({ amount_paise: Math.round(Number(req.body.amount) * 100) || 0, summary: `Wallet credit ₹${Number(req.body.amount) || 0} to customer #${parseInt(req.body.user_id) || '?'}` }),
  }),
  walletCtrl.adminCredit);

// ── ONE-TIME SERVICE PRICING (Word spec, Nov 2026) ───────────────────────────
// Zone base price covers the first 10 plants; each quantity interval adds its
// per-plant rate only for the plants inside it (progressive). Vermicompost
// add-on and admin surcharges are separate line items. See
// services/oneTimePricing.js — the server always recomputes the final amount.
const pricingCtrl = require('../controllers/pricing.controller');
router.get('/pricing/one-time', pricingCtrl.getOneTimePricing);
router.post('/pricing/one-time/quote', pricingCtrl.quoteOneTime);
// Legacy: app builds released before progressive pricing read this table.
router.get('/pricing/plant-slabs', pricingCtrl.legacyPlantSlabs);
router.get('/admin/pricing/one-time/zones', authenticate, authorize('admin'), pricingCtrl.listZonePricing);
router.put('/admin/pricing/one-time/zones/:id', authenticate, authorize('admin'), pricingCtrl.updateZonePricing);
router.post('/admin/pricing/one-time/vermicompost/apply-all', authenticate, authorize('admin'), pricingCtrl.applyVermicompostToZones);
router.get('/admin/pricing/audit', authenticate, authorize('admin'), pricingCtrl.getPricingAudit);
// Custom quote (> 200 plants) from the app/website → sales lead.
router.post('/pricing/one-time/custom-quote', authenticateOptional, pricingCtrl.requestCustomQuote);
// Serviceability by pincode (admin pincode → zone map).
router.get('/serviceability/pincode/:pincode', pricingCtrl.checkPincode);
router.get('/admin/zone-pincodes', authenticate, authorize('admin'), pricingCtrl.listZonePincodes);
router.post('/admin/zone-pincodes', authenticate, authorize('admin'), pricingCtrl.createZonePincodes);
router.put('/admin/zone-pincodes/:id', authenticate, authorize('admin'), pricingCtrl.updateZonePincode);
router.delete('/admin/zone-pincodes/:id', authenticate, authorize('admin'), pricingCtrl.deleteZonePincode);
// GST / HSN / SAC master (invoice codes + fixed rates).
router.get('/admin/hsn-master', authenticate, authorize('admin'), pricingCtrl.listHsnMaster);
router.get('/admin/hsn-master/unmapped-products', authenticate, authorize('admin'), pricingCtrl.unmappedProducts);
router.post('/admin/hsn-master', authenticate, authorize('admin'), pricingCtrl.createHsn);
router.put('/admin/hsn-master/:id', authenticate, authorize('admin'), pricingCtrl.updateHsn);
router.delete('/admin/hsn-master/:id', authenticate, authorize('admin'), pricingCtrl.deactivateHsn);
// Booking-specific surcharges: ops propose, the customer accepts the new total before paying.
router.get('/admin/bookings/:id/surcharges', authenticate, authorize('admin'), pricingCtrl.getBookingSurcharges);
router.post('/admin/bookings/:id/surcharges', authenticate, authorize('admin'), pricingCtrl.addBookingSurcharge);
router.put('/admin/bookings/:id/surcharges/:key', authenticate, authorize('admin'), pricingCtrl.overrideBookingSurcharge);
router.delete('/admin/bookings/:id/surcharges/:key', authenticate, authorize('admin'), pricingCtrl.removeBookingSurcharge);
router.get('/bookings/:id/price-revision', authenticate, authorize('customer'), pricingCtrl.getPriceRevision);
router.post('/bookings/:id/price-revision/accept', authenticate, authorize('customer'), pricingCtrl.acceptPriceRevision);
router.post('/bookings/:id/price-revision/decline', authenticate, authorize('customer'), pricingCtrl.declinePriceRevision);
router.get('/admin/surcharges', authenticate, authorize('admin'), pricingCtrl.listSurcharges);
router.post('/admin/surcharges', authenticate, authorize('admin'), pricingCtrl.createSurcharge);
router.put('/admin/surcharges/:id', authenticate, authorize('admin'), pricingCtrl.updateSurcharge);
router.delete('/admin/surcharges/:id', authenticate, authorize('admin'), pricingCtrl.deleteSurcharge);

// Browser-runnable ONE-TIME wipe of ALL manual invoices (no shell access).
// Deletes every manual_invoices row + its issued OFF number and resets the OFF
// counters to 0, so the next manual invoice starts again at GKM/OFF/<fy>/000001.
// Bookings/subscriptions created alongside them are kept. The ONL (automatic)
// series is untouched.
//   ...?key=gharkamali           -> DRY RUN: shows what would be deleted
//   ...?key=gharkamali&apply=1   -> actually wipes, in one transaction
router.get('/admin/maintenance/purge-manual-invoices', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { ManualInvoice, IssuedInvoice, InvoiceCounter, sequelize } = require('../models');
    const invoices = await ManualInvoice.findAll({
      attributes: ['id', 'invoice_number', 'customer_name', 'total_amount', 'created_at'],
      order: [['id', 'ASC']],
    });
    const issued = await IssuedInvoice.findAll({ where: { entity_type: 'manual' }, order: [['seq', 'ASC']] });
    const counters = await InvoiceCounter.findAll({ where: { channel: 'OFF' } });

    if (req.query.apply === '1') {
      await sequelize.transaction(async (t) => {
        await IssuedInvoice.destroy({ where: { entity_type: 'manual' }, transaction: t });
        await ManualInvoice.destroy({ where: {}, transaction: t });
        await InvoiceCounter.update({ last_seq: 0 }, { where: { channel: 'OFF' }, transaction: t });
      });
    }

    res.json({
      success: true,
      mode: req.query.apply === '1' ? 'APPLIED — manual invoice history wiped, OFF series restarts at 000001' : 'DRY RUN — add &apply=1 to wipe',
      manual_invoices: invoices.length,
      off_numbers: issued.map((i) => i.invoice_number),
      off_counters_reset: counters.map((c) => `${c.financial_year}: ${c.last_seq} -> 0`),
      deleted: invoices.map((m) => `#${m.id} ${m.invoice_number} ${m.customer_name} ₹${m.total_amount}`),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Browser-runnable ONE-TIME reformat of all issued invoice numbers to the
// 16-character GST format (GKM/ONL/2627/123) — same sequence, channel and FY,
// only the string changes (dash dropped from the FY, 3-char sequence).
//   ...?key=gharkamali           -> DRY RUN: shows every old -> new mapping
//   ...?key=gharkamali&apply=1   -> rewrites the numbers in one transaction
router.get('/admin/maintenance/reformat-invoice-numbers', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { IssuedInvoice, sequelize } = require('../models');
    const { formatInvoiceNumberFromParts } = require('../config/invoice.config');
    const rows = await IssuedInvoice.findAll({ order: [['channel', 'ASC'], ['financial_year', 'ASC'], ['seq', 'ASC']] });
    const plan = rows.map((r) => ({
      id: r.id,
      old: r.invoice_number,
      next: formatInvoiceNumberFromParts(r.financial_year, r.seq, r.channel),
    }));
    const changes = plan.filter((p) => p.old !== p.next);

    if (req.query.apply === '1' && changes.length) {
      await sequelize.transaction(async (t) => {
        for (const p of changes) {
          await IssuedInvoice.update({ invoice_number: p.next }, { where: { id: p.id }, transaction: t });
        }
      });
    }

    res.json({
      success: true,
      mode: req.query.apply === '1' ? 'APPLIED' : 'DRY RUN — add &apply=1 to write',
      total: plan.length,
      changed: changes.length,
      mapping: changes.map((p) => `${p.old} -> ${p.next}`),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/maintenance/sync-db', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { sequelize } = require('../models');

    // Run the same idempotent column/enum guard that startup runs, so hitting
    // this URL is always a complete schema reconciliation on its own.
    try {
      const { ensureSchema } = require('../config/ensureSchema');
      await ensureSchema(sequelize);
    } catch (e) { console.error('sync-db: ensureSchema failed:', e.message); }

    // Fix zero dates in key tables that might block sync
    const tables = ['users', 'products', 'orders', 'payments', 'bookings', 'geofences'];
    for (const table of tables) {
      try {
        await sequelize.query(`UPDATE ${table} SET created_at = NOW() WHERE CAST(created_at AS CHAR) = '0000-00-00 00:00:00' OR created_at IS NULL`);
        await sequelize.query(`UPDATE ${table} SET updated_at = NOW() WHERE CAST(updated_at AS CHAR) = '0000-00-00 00:00:00' OR updated_at IS NULL`);
      } catch (e) {
        console.log(`Failed to fix dates for ${table}:`, e.message);
      }
    }

    // Explicitly add missing columns in case sync(alter: true) fails due to constraints or versioning
    try { await sequelize.query("ALTER TABLE geofences ADD COLUMN surge_multiplier DECIMAL(4, 2) DEFAULT 1.00"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE orders ADD COLUMN tracking_number VARCHAR(100)"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE orders ADD COLUMN tracking_url VARCHAR(500)"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(40)"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE order_items ADD COLUMN gst_rate INT NULL"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE orders ADD COLUMN discount_amount DECIMAL(10,2) DEFAULT 0"); } catch (e) { }
    // Coupons for services: scope column on coupons + discount columns on
    // bookings/subscriptions. "Duplicate column" on re-run is expected and
    // silent; anything else is LOGGED — a missing column here makes every
    // coupon-bearing booking/subscription insert fail.
    const couponAlters = [
      "ALTER TABLE coupons ADD COLUMN applies_to ENUM('all','products','subscription','booking') NOT NULL DEFAULT 'all'",
      "ALTER TABLE bookings ADD COLUMN coupon_code VARCHAR(40) NULL",
      "ALTER TABLE bookings ADD COLUMN discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0",
      "ALTER TABLE subscriptions ADD COLUMN coupon_code VARCHAR(40) NULL",
      "ALTER TABLE subscriptions ADD COLUMN discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0",
    ];
    for (const sql of couponAlters) {
      try { await sequelize.query(sql); }
      catch (e) {
        const dup = /Duplicate column|ER_DUP_FIELDNAME/i.test(e.message) || e.original?.code === 'ER_DUP_FIELDNAME';
        if (!dup) console.error('sync-db: coupon column ALTER FAILED:', sql, '->', e.message);
      }
    }
    // Stable URL slugs for plans & categories
    try { await sequelize.query("ALTER TABLE service_plans ADD COLUMN slug VARCHAR(120)"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE product_categories ADD COLUMN slug VARCHAR(100)"); } catch (e) { }
    // Allow 'order' payment type (Razorpay shop-order payments). ALGORITHM=INPLACE:
    // appending an enum value is metadata-only, so it skips the table copy that
    // would otherwise fail on a table near MySQL's 64-key limit.
    try { await sequelize.query("ALTER TABLE payments MODIFY COLUMN type ENUM('booking','subscription','refund','wallet_topup','order') NOT NULL, ALGORITHM=INPLACE, LOCK=NONE"); } catch (e) { }
    // Allow 'products' (admin shop-product sales) and 'makeover' (Green
    // Makeover quoted services) manual invoices. Appending enum values is
    // metadata-only, so INPLACE avoids the table-copy pitfalls. MUST list the
    // same values as ensureSchema.js so the two never fight.
    try { await sequelize.query("ALTER TABLE manual_invoices MODIFY COLUMN invoice_type ENUM('ondemand','plan','products','makeover') DEFAULT 'ondemand', ALGORITHM=INPLACE, LOCK=NONE"); }
    catch (e) {
      // INPLACE can be refused (older MySQL / column-definition drift). Retry as
      // a plain ALTER, and LOG a failure — a silent miss here breaks product
      // invoices with "Data truncated for column 'invoice_type'".
      try { await sequelize.query("ALTER TABLE manual_invoices MODIFY COLUMN invoice_type ENUM('ondemand','plan','products','makeover') DEFAULT 'ondemand'"); }
      catch (e2) { console.error('sync-db: manual_invoices.invoice_type enum extension FAILED:', e2.message); }
    }
    // Allow 'pending' subscription status (online subscriptions awaiting payment).
    // An enum reorder isn't INPLACE-able, and a needless COPY would fail on an
    // index-bloated table — so only ALTER when 'pending' is genuinely missing.
    try {
      const sc = await sequelize.query("SHOW COLUMNS FROM subscriptions LIKE 'status'", { type: sequelize.QueryTypes.SELECT });
      const enumDef = (sc && sc[0] && (sc[0].Type || sc[0].type)) || '';
      if (!/'pending'/i.test(enumDef)) {
        await sequelize.query("ALTER TABLE subscriptions MODIFY COLUMN status ENUM('pending','active','paused','cancelled','expired') NOT NULL DEFAULT 'active', ALGORITHM=COPY");
      }
    } catch (e) { }
    // Daily visitor counter: rebuild visitor_ips with per-(day,ip) uniqueness
    // (only when it's still on the old all-time schema, so re-running is safe).
    try {
      const vc = await sequelize.query("SHOW COLUMNS FROM visitor_ips LIKE 'visit_date'", { type: sequelize.QueryTypes.SELECT });
      if (!vc || vc.length === 0) {
        await sequelize.query("DROP TABLE IF EXISTS visitor_ips");
        await sequelize.query("CREATE TABLE visitor_ips (id INT AUTO_INCREMENT PRIMARY KEY, ip VARCHAR(45) NOT NULL, visit_date DATE NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, UNIQUE KEY uniq_visit_date_ip (visit_date, ip))");
      }
    } catch (e) { /* table absent — sync() will create it from the model */ }
    // Add columns causing 500 errors on the remote API due to sync failures
    try { await sequelize.query("ALTER TABLE notifications ADD COLUMN target_role ENUM('admin', 'customer', 'gardener', 'all', 'user') DEFAULT 'user'"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE gardener_zones ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE gardener_zones MODIFY COLUMN zone_id INT NULL"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE withdrawal_requests ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE reviews ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE tips ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE complaints ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE payments ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE plant_identifications ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE contact_messages ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE bookings ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE subscriptions ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE users ADD COLUMN geofence_id INT"); } catch (e) { }
    try { await sequelize.query("ALTER TABLE users ADD COLUMN service_zone_id INT"); } catch (e) { }

    // Do NOT use { alter: true } here. Repeated alter-syncs pile up duplicate
    // indexes until a table hits MySQL's hard cap of 64 keys, after which EVERY
    // future ALTER on that table fails with "Too many keys specified". Plain
    // sync() only creates missing tables (e.g. coupons) and never duplicates
    // indexes. Wrapped so a single bad model can't fail the whole migration.
    try { await sequelize.sync(); } catch (e) { console.error('sync() skipped (non-fatal):', e.message); }

    // Backfill slugs for existing plans & categories that don't have one yet.
    const { ServicePlan, ProductCategory } = require('../models');
    const { uniqueSlug } = require('../utils/slug');
    let slugged = 0;
    for (const M of [ServicePlan, ProductCategory]) {
      const rows = await M.findAll();
      for (const r of rows) {
        if (!r.slug && r.name) {
          const s = await uniqueSlug(M, r.name, r.id);
          await M.update({ slug: s }, { where: { id: r.id }, hooks: false });
          slugged++;
        }
      }
    }

    res.json({ success: true, message: `Database schema synchronized. Backfilled ${slugged} slug(s).` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Send Broadcast Notification
router.post('/admin/notifications/broadcast', authenticate, authorize('admin'), validate(V.admin.broadcast), adminCtrl.sendBroadcastNotification);

module.exports = router;

// ── PAYMENTS (Razorpay) ───────────────────────────────────────────────────────
const paymentCtrl = require('../controllers/payment.controller');
// ── Razorpay ──
router.post('/payments/razorpay/order', authenticate, validate(V.payment.razorpayOrder), paymentCtrl.createRazorpayOrder);
router.post('/payments/razorpay/verify', authenticate, validate(V.payment.razorpayVerify), paymentCtrl.verifyRazorpayPayment);
router.post('/payments/razorpay/cancel', authenticate, paymentCtrl.cancelRazorpayPayment);  // user dismissed Checkout → void the unpaid order/booking/subscription
router.post('/payments/razorpay/webhook', paymentCtrl.razorpayWebhook);  // Razorpay server-to-server (signature-verified, no auth)
router.get('/payments/status/:txnid', authenticate, paymentCtrl.checkPaymentStatus);
router.get('/payments/my', authenticate, paymentCtrl.getMyPayments);
router.post('/payments/wallet-topup', authenticate, validate(V.payment.walletTopup), paymentCtrl.walletTopup);
router.post('/payments/reschedule', authenticate, validate(V.booking.reschedule), paymentCtrl.rescheduleBooking);
router.get('/payments/check-serviceability', paymentCtrl.checkServiceability);
// Transaction Audit downloads: a payment RECEIPT (acknowledgment of money
// received) and the tax INVOICE of whatever entity the payment paid for.
router.get('/admin/payments/:id/receipt', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { streamPaymentReceipt } = require('../services/receipt.service');
    await streamPaymentReceipt(req.params.id, res);
  } catch (err) { if (!res.headersSent) res.status(500).json({ success: false, message: err.message }); }
});
router.get('/admin/payments/:id/invoice', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Payment } = require('../models');
    const { resolvePaymentInvoiceTarget } = require('../services/receipt.service');
    const p = await Payment.findByPk(req.params.id);
    if (!p) return res.status(404).json({ success: false, message: 'Payment not found' });
    const target = await resolvePaymentInvoiceTarget(p);
    if (!target) return res.status(404).json({ success: false, message: 'No invoice is linked to this payment (e.g. a wallet top-up or refund)' });
    const { streamInvoice } = require('../services/invoice.service');
    await streamInvoice(target.type, target.id, res);
  } catch (err) { if (!res.headersSent) res.status(err.statusCode || 500).json({ success: false, message: err.message }); }
});

router.get('/admin/payments', authenticate, authorize('admin'), paymentCtrl.getAllPayments);

// ── GARDENER EARNINGS BREAKDOWN ───────────────────────────────────────────────
router.get('/bookings/gardener/earnings', authenticate, authorize('gardener'), async (req, res) => {
  // Gardener pay comes from the Policy v1.1 earnings ledger (job share,
  // compost, day pay, overtime, salary, referral, deductions…) — NOT the
  // customer's booking amount, which this endpoint used to sum. Response shape
  // is unchanged so installed app versions show the right figures.
  try {
    const { period = 'monthly' } = req.query;
    const { Op } = require('sequelize');
    const moment = require('moment');
    const { GardenerEarning, Booking } = require('../models');
    // MySQL is configured with timezone +05:30 and dateStrings, so raw rows
    // come back as zone-less IST strings ('2026-12-16 09:30:00').
    const ist = (d) => {
      if (typeof d === 'string' && !/[zZ]|[+-]\d\d:?\d\d$/.test(d.trim())) {
        return moment.parseZone(d.trim().replace(' ', 'T') + '+05:30').utcOffset(330);
      }
      return moment(d).utcOffset(330);
    };
    const now = ist(new Date());

    let since, labelOf, labels = [];
    if (period === 'daily') {
      since = now.clone().subtract(6, 'days').startOf('day');
      labelOf = (d) => ist(d).format('YYYY-MM-DD');
      for (let i = 6; i >= 0; i--) labels.push(now.clone().subtract(i, 'days').format('YYYY-MM-DD'));
    } else if (period === 'weekly') {
      since = now.clone().subtract(7, 'weeks').startOf('isoWeek');
      labelOf = (d) => ist(d).format('GGGG-[W]WW');
      for (let i = 7; i >= 0; i--) labels.push(now.clone().subtract(i, 'weeks').format('GGGG-[W]WW'));
    } else {
      since = now.clone().subtract(5, 'months').startOf('month');
      labelOf = (d) => ist(d).format('YYYY-MM');
      for (let i = 5; i >= 0; i--) labels.push(now.clone().subtract(i, 'months').format('YYYY-MM'));
    }

    const [entries, jobs, allEarn, allJobs] = await Promise.all([
      GardenerEarning.findAll({ where: { gardener_id: req.user.id, created_at: { [Op.gte]: since.toDate() } }, attributes: ['amount_paise', 'created_at', 'period'], raw: true }),
      Booking.findAll({ where: { gardener_id: req.user.id, status: { [Op.in]: ['completed', 'cancelled'] }, completed_at: { [Op.gte]: since.toDate() } }, attributes: ['status', 'completed_at', 'rating'], raw: true }),
      GardenerEarning.sum('amount_paise', { where: { gardener_id: req.user.id } }),
      Booking.findAll({ where: { gardener_id: req.user.id, status: { [Op.in]: ['completed', 'cancelled'] } }, attributes: ['status', 'rating'], raw: true }),
    ]);

    const rows = new Map(labels.map((l) => [l, { label: l, period_label: l, jobs: 0, completed: 0, cancelled: 0, earnings_paise: 0, ratings: [] }]));
    for (const e of entries) {
      // Monthly view follows the ledger's accrual month (salary/statement
      // entries are dated when posted but belong to their period).
      const key = period === 'monthly' ? e.period : labelOf(e.created_at);
      const r = rows.get(key); if (r) r.earnings_paise += Number(e.amount_paise) || 0;
    }
    for (const b of jobs) {
      const r = rows.get(labelOf(b.completed_at)); if (!r) continue;
      r.jobs += 1;
      if (b.status === 'completed') r.completed += 1; else r.cancelled += 1;
      if (b.rating != null) r.ratings.push(Number(b.rating));
    }
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    const breakdown = [...rows.values()].map(({ ratings, earnings_paise, ...r }) => ({
      ...r, earnings: earnings_paise / 100, avg_rating: avg(ratings),
    }));
    const rated = allJobs.filter((b) => b.rating != null).map((b) => Number(b.rating));
    const totals = {
      total_jobs: allJobs.length,
      completed_jobs: allJobs.filter((b) => b.status === 'completed').length,
      total_earnings: (Number(allEarn) || 0) / 100,
      period_earnings: breakdown.reduce((s, r) => s + r.earnings, 0),
      avg_rating: avg(rated),
    };
    res.json({ success: true, data: { period, breakdown, totals, source: 'ledger' } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── SCHEDULED PRICE HIKES ─────────────────────────────────────────────────────
router.post('/admin/price-hike/schedule', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { PriceHikeSchedule } = require('../models');
    const schedule = await PriceHikeSchedule.create({ ...req.body, created_by: req.user.id });
    res.status(201).json({ success: true, data: schedule });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/price-hike/schedules', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { PriceHikeSchedule } = require('../models');
    const { Op } = require('sequelize');
    const schedules = await PriceHikeSchedule.findAll({ order: [['scheduled_at', 'DESC']] });
    res.json({ success: true, data: schedules });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.delete('/admin/price-hike/schedule/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { PriceHikeSchedule } = require('../models');
    await PriceHikeSchedule.destroy({ where: { id: req.params.id, is_applied: false } });
    res.json({ success: true, message: 'Schedule deleted' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── UTILIZATION REPORT ─────────────────────────────────────────────────────────
router.get('/admin/utilization', authenticate, authorize('admin'), adminCtrl.getUtilizationReport);

// ── COMPLAINTS / TICKETING ────────────────────────────────────────────────────
const complaintCtrl = require('../controllers/complaint.controller');
const { uploadComplaint } = require('../middleware/upload');

// Departments (list is auth'd-any; admin sees all incl inactive)
router.get('/complaints/departments', authenticate, complaintCtrl.listDepartments);
router.post('/admin/complaints/departments', authenticate, authorize('admin'), validate(V.complaint.department), complaintCtrl.createDepartment);
router.put('/admin/complaints/departments/:id', authenticate, authorize('admin'), validate(V.complaint.department), complaintCtrl.updateDepartment);
router.delete('/admin/complaints/departments/:id', authenticate, authorize('admin'), complaintCtrl.deleteDepartment);

// Assignees (admin/supervisor users)
router.get('/admin/complaints/assignees', authenticate, authorize('admin', 'supervisor'), complaintCtrl.getAssignees);

// Customer-facing
router.post('/complaints', authenticate, authorize('customer'), uploadComplaint.array('attachments', 5), validate(V.complaint.create), complaintCtrl.raiseComplaint);
router.get('/complaints/my', authenticate, authorize('customer'), complaintCtrl.getMyComplaints);

// Stats / list (staff)
router.get('/complaints/stats', authenticate, authorize('admin', 'supervisor'), complaintCtrl.getComplaintStats);
router.get('/complaints', authenticate, authorize('admin', 'supervisor'), complaintCtrl.getAllComplaints);

// Detail (any authed user — handler enforces ownership for customers;
// supervisors only for tickets assigned to them or about their team)
router.get('/complaints/:id', authenticate, scope.guardEntity('complaint'), complaintCtrl.getComplaintDetail);

// Comments / attachments (any authed; handler enforces ownership)
router.post('/complaints/:id/comments', authenticate, scope.guardEntity('complaint'), uploadComplaint.array('attachments', 5), validate(V.complaint.comment), complaintCtrl.addComment);

// Update (staff) — audited (with before/after) like every staff write.
router.put('/complaints/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('complaint'), validate(V.complaint.update), complaintCtrl.updateComplaint);

// ── SLA CONFIG & BREACHES ─────────────────────────────────────────────────────
router.get('/admin/sla/config', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { SLAConfig } = require('../models');
    const config = await SLAConfig.findOne({ where: { is_active: true } });
    res.json({ success: true, data: config || { max_arrival_delay_mins: 30, max_service_duration_hrs: 3, response_time_hrs: 24 } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/admin/sla/config', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { SLAConfig } = require('../models');
    let config = await SLAConfig.findOne({ where: { is_active: true } });
    if (config) await config.update({ ...req.body, updated_by: req.user.id });
    else config = await SLAConfig.create({ ...req.body, updated_by: req.user.id });
    res.json({ success: true, data: config });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/sla/breaches', authenticate, authorize('admin', 'supervisor'), async (req, res) => {
  try {
    const { SLABreach, Booking: B, User: U } = require('../models');
    const { Op } = require('sequelize');
    const { is_resolved, breach_type, page = 1, limit = 20 } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    const sc = await scope.supervisorScope(req);
    if (sc) where.gardener_id = { [Op.in]: sc.gardenerIds.length ? sc.gardenerIds : [0] };
    if (is_resolved !== undefined) where.is_resolved = is_resolved === 'true';
    if (breach_type) where.breach_type = breach_type;
    const { count, rows } = await SLABreach.findAndCountAll({
      where, order: [['detected_at', 'DESC']],
      include: [
        { model: B, as: 'booking', attributes: ['booking_number', 'scheduled_date', 'scheduled_time'] },
        { model: U, as: 'gardener', attributes: ['name', 'phone'] }
      ],
      limit: parseInt(limit), offset: (page - 1) * limit
    });
    // The dashboard reads `occurred_at` and `resolved`; expose them as aliases
    // of the stored `detected_at` / `is_resolved` columns.
    const breaches = rows.map(r => {
      const p = r.toJSON();
      p.occurred_at = p.detected_at;
      p.resolved = p.is_resolved;
      return p;
    });
    res.json({ success: true, data: { breaches, total: count } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/admin/sla/breaches/:id/resolve', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('sla'), async (req, res) => {
  try {
    const { SLABreach } = require('../models');
    await SLABreach.update({ is_resolved: true, resolved_at: new Date() }, { where: { id: req.params.id } });
    res.json({ success: true, message: 'Breach resolved' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADD-ON SERVICES ───────────────────────────────────────────────────────────
router.get('/addons', async (req, res) => {
  try {
    const { AddOnService } = require('../models');
    const addons = await AddOnService.findAll({ where: { is_active: true }, order: [['category', 'ASC'], ['price', 'ASC']] });
    res.json({ success: true, data: addons });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Add add-ons to an existing, still-UNPAID one-time booking (quantity per
// add-on). The booking is re-priced with the same engine as checkout (coupon
// before GST, per-line GST) so the payment and the invoice match. Paid
// bookings can't take add-ons this way (no payment flow for the difference).
router.post('/bookings/:id/addons', authenticate, authorize('customer'), async (req, res) => {
  try {
    const { BookingAddOn, Booking } = require('../models');
    const bp = require('../services/bookingPricing.service');
    const P = require('../services/oneTimePricing');
    const booking = await Booking.findOne({ where: { id: req.params.id, customer_id: req.user.id } });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!['pending', 'assigned'].includes(booking.status)) return res.status(400).json({ success: false, message: 'Can only add services to pending/assigned bookings' });
    if (booking.payment_status !== 'pending') return res.status(409).json({ success: false, message: 'This booking is already paid — add-ons can only be added before payment.' });
    const snap = bp.snapshotOf(booking);
    if (!booking.coupon_pre_tax || !snap || snap.version !== 2 || !snap.inputs) return res.status(409).json({ success: false, message: 'Please create a new booking to add services.' });
    const rev = bp.revisionOf(booking);
    if (rev && rev.status === 'pending') return res.status(409).json({ success: false, code: 'PRICE_REVISION_PENDING', message: 'Please accept the updated price first.' });

    const raw = Array.isArray(req.body.addons) ? req.body.addons : req.body.addon_ids; // [{ addon_id, quantity }]
    let lines;
    try { lines = await bp.loadAddonLines(raw); } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json({ success: false, message: e.message, ...(e.body || {}) });
      throw e;
    }
    if (!lines.length) return res.status(400).json({ success: false, message: 'Pick at least one add-on' });

    const inputs = JSON.parse(JSON.stringify(snap.inputs));
    for (const l of lines) {
      const ex = (inputs.addons || []).find((a) => a.addon_id === l.addon_id);
      if (ex) ex.quantity += l.quantity; else (inputs.addons = inputs.addons || []).push(l);
    }
    const q = P.quoteFromInputs(inputs);
    for (const l of lines) {
      const row = await BookingAddOn.findOne({ where: { booking_id: booking.id, addon_id: l.addon_id } });
      if (row) await row.update({ quantity: (row.quantity || 1) + l.quantity, price: l.unit_price });
      else await BookingAddOn.create({ booking_id: booking.id, addon_id: l.addon_id, quantity: l.quantity, price: l.unit_price });
    }
    await booking.update({
      total_amount: q.total,
      pricing_snapshot: { ...snap, inputs, lines: q.lines, subtotal: q.subtotal, discount: q.discount_amount, taxable_total: q.taxable_total, gst_amount: q.gst_amount, total: q.total, repriced_at: new Date().toISOString() },
    });
    const added = lines.reduce((s, l) => s + l.unit_price * l.quantity, 0);
    res.json({
      success: true,
      message: `${lines.length} add-on(s) added. New total ₹${q.total.toFixed(0)}`,
      data: { addons: q.addons, addon_total: q.addon_total, added_pre_gst: Math.round(added * 100) / 100, total_amount: q.total },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/bookings/:id/addons', authenticate, async (req, res) => {
  try {
    const { BookingAddOn, AddOnService, Booking } = require('../models');
    // Same access rule as the booking itself; anyone else gets a 404.
    const booking = await Booking.findByPk(req.params.id, { attributes: ['id', 'customer_id', 'gardener_id'] });
    if (!booking || !(await bookingCtrl.bookingAccess(req.user, booking))) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    const addons = await BookingAddOn.findAll({
      where: { booking_id: booking.id },
      include: [{ model: AddOnService, as: 'addon' }]
    });
    // price = unit price; line_total = price × quantity.
    res.json({
      success: true,
      data: addons.map((a) => ({ ...a.toJSON(), unit_price: Number(a.price), line_total: Math.round(Number(a.price) * (a.quantity || 1) * 100) / 100 })),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Admin: manage add-ons catalog
// ── ADMIN: BLOCKED BOOKING DATES (close new bookings on chosen days) ──────────
const blockedDatesService = require('../services/blockedDates.service');
router.get('/admin/blocked-dates', authenticate, authorize('admin', 'supervisor'), async (req, res) => {
  try { res.json({ success: true, data: await blockedDatesService.getBlockedDates() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.put('/admin/blocked-dates', authenticate, authorize('admin'), async (req, res) => {
  try {
    // Body: { dates: [{ date: 'YYYY-MM-DD', reason? }] } — the full list; the
    // service dedupes, validates and sorts. Malformed entries are dropped.
    res.json({ success: true, data: await blockedDatesService.saveBlockedDates(req.body && req.body.dates) });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: LEADS (synced from the marketing Google Sheet) ─────────────────────
const leadsService = require('../services/leads.service');

// Sales people see and work their leads only after checking in for the day
// (admin-panel check-in button). Other roles are never gated.
async function salesCheckinGate(req, res) {
  if (req.user.role !== 'sales') return true;
  const { StaffAttendance } = require('../models');
  const today = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10); // IST
  const row = await StaffAttendance.findOne({ where: { user_id: req.user.id, work_date: today } });
  if (row && row.check_in) return true;
  res.status(403).json({
    success: false,
    code: 'CHECKIN_REQUIRED',
    message: 'Check in first — your leads unlock after you check in for the day.',
  });
  return false;
}

// Sales leads (marketing sheet). Supervisors (Operations) have no leads access.
// NOTE: the gardener field-lead list that used to be declared as a second
// GET /admin/leads (and was shadowed by this one) is GET /admin/field-leads.
router.get('/admin/leads', authenticate, authorize('admin'), async (req, res) => {
  try {
    if (!(await salesCheckinGate(req, res))) return;
    // Refresh from the sheet first (throttled to every 2 min; never blocks the
    // list on a sheet error — the panel shows the sync error instead).
    const sync = await leadsService.syncLeads({ force: req.query.sync === '1' });
    // Auto-assign any lead without a sales person (new from this sync, or
    // pre-existing). Never blocks the list on failure.
    await leadsService.assignUnassigned().catch((e) => console.error('[leads] assign failed:', e.message));
    // After 11:30 AM IST, open leads held by sales people who haven't checked
    // in are redistributed equally among those who have. Never blocks the list.
    await leadsService.reassignLateCheckins().catch((e) => console.error('[leads] late-checkin sweep failed:', e.message));
    const { Lead } = require('../models');
    // Only the super admin and business managers see every lead; everyone else
    // sees just the leads assigned to them — by owner user id, never by name.
    const seesAll = req.user.role === 'admin' || req.user.role === 'business';
    const where = seesAll ? {} : { assigned_to_id: req.user.id };
    const leads = await Lead.findAll({
      where,
      order: [['sheet_date', 'DESC'], ['id', 'DESC']],
      limit: 5000,
    });
    const config = await leadsService.getConfig();
    res.json({
      success: true,
      data: {
        leads,
        sync: { at: sync.at, ok: sync.ok, error: sync.error, added: sync.added, updated: sync.updated, total: sync.total },
        sheet_url: config.sheet_url || (config.sheet_id ? `https://docs.google.com/spreadsheets/d/${config.sheet_id}/edit#gid=${config.gid || '0'}` : null),
        connection: config.webapp_url ? 'private' : 'link-shared',
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.patch('/admin/leads/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    if (!(await salesCheckinGate(req, res))) return;
    const { Lead } = require('../models');
    const lead = await Lead.findByPk(req.params.id);
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    // Admin and business managers may work any lead; everyone else only leads
    // assigned to them (404, not 403, so the existence of other people's leads
    // isn't leaked).
    const isSuper = req.user.role === 'admin' || req.user.role === 'business';
    if (!isSuper && Number(lead.assigned_to_id) !== Number(req.user.id)) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
    const { status, notes, follow_up_on, follow_up_time, assigned_to_name } = req.body || {};
    const patch = {};
    if (assigned_to_name !== undefined || (req.body && req.body.assigned_to_id !== undefined)) {
      // Only the super admin / business manager may reassign a lead; others
      // manage status/notes only.
      if (!isSuper) {
        return res.status(403).json({ success: false, message: 'Only an admin or business manager can reassign leads' });
      }
      const name = String(assigned_to_name || '').trim().slice(0, 100);
      let owner = null;
      // Prefer an explicit owner id (assigned_to_id); the name stays for display.
      const { User } = require('../models');
      if (req.body.assigned_to_id) {
        owner = await User.findOne({ where: { id: parseInt(req.body.assigned_to_id) || 0, is_active: true, role: rbac.STAFF_ROLES } });
        if (!owner) return res.status(400).json({ success: false, message: 'No active panel account with that id' });
      } else if (name) {
        // Only real, active panel accounts can own a lead — no free-text names.
        owner = await User.findOne({
          where: { name, is_active: true, role: rbac.STAFF_ROLES },
        });
        if (!owner) return res.status(400).json({ success: false, message: `No active panel account named "${name}"` });
      }
      patch.assigned_to_name = owner ? owner.name : null;
      patch.assigned_to_id = owner ? owner.id : null;
      patch.assigned_at = owner ? new Date() : null;
      // Record who made the manual assignment, so the panel can show it.
      patch.assigned_by_name = owner ? (req.user.name || req.user.phone || 'Admin') : null;
      patch.assigned_via = owner ? 'manual' : null;
    }
    if (status !== undefined) {
      const allowed = ['new', 'contacted', 'not_connected', 'follow_up', 'booked', 'completed', 'not_interested', 'invalid'];
      if (!allowed.includes(status)) return res.status(400).json({ success: false, message: `status must be one of ${allowed.join(', ')}` });
      patch.status = status;
    }
    if (notes !== undefined) patch.notes = String(notes).slice(0, 5000) || null;
    if (follow_up_on !== undefined) {
      patch.follow_up_on = follow_up_on && /^\d{4}-\d{2}-\d{2}$/.test(String(follow_up_on)) ? follow_up_on : null;
    }
    if (follow_up_time !== undefined) {
      const m = String(follow_up_time || '').match(/^(\d{1,2}):(\d{2})/);
      patch.follow_up_time = m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}:00` : null;
    }
    // Stamp the handler only for real lead work — a pure reassignment is not "handling".
    const worked = ['status', 'notes', 'follow_up_on', 'follow_up_time'].some((k) => k in patch);
    if (worked) {
      patch.status_updated_at = new Date();
      patch.status_updated_by = req.user.id;
      patch.status_updated_by_name = req.user.name || req.user.phone || null;
    }
    const prevStatus = lead.status;
    await lead.update(patch);
    // Append to the activity log (feeds the admin sales report). Best-effort —
    // never fail the save over it.
    try {
      const { LeadActivity } = require('../models');
      const actorName = req.user.name || req.user.phone || null;
      if (worked) {
        await LeadActivity.create({
          lead_id: lead.id, user_id: req.user.id, user_name: actorName, action: 'update',
          old_status: prevStatus, new_status: patch.status || prevStatus,
          follow_up_on: patch.follow_up_on || null,
          notes: patch.notes !== undefined ? patch.notes : null,
        });
      }
      if ('assigned_to_name' in patch) {
        await LeadActivity.create({
          lead_id: lead.id, user_id: req.user.id, user_name: actorName, action: 'assign',
          old_status: prevStatus, new_status: lead.status,
          notes: patch.assigned_to_name ? `assigned to ${patch.assigned_to_name}` : 'unassigned',
        });
      }
    } catch (e) { console.error('[leads] activity log failed:', e.message); }
    res.json({ success: true, data: lead });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// Super-admin sales report: everything the sales people did on leads in a
// date range (from the append-only lead_activities log), plus each person's
// current portfolio. The panel turns this into a daily/weekly/monthly CSV.
router.get('/admin/leads/report', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Lead, LeadActivity, sequelize } = require('../models');
    const { Op } = require('sequelize');
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    // Days are IST days whatever the server's own timezone is — a UTC server
    // would otherwise move 00:00–05:30 IST work into the previous day.
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const from = dateRe.test(String(req.query.from || '')) ? String(req.query.from) : today;
    const to = dateRe.test(String(req.query.to || '')) ? String(req.query.to) : today;
    const end = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86400000);
    const activities = await LeadActivity.findAll({
      where: { createdAt: { [Op.gte]: new Date(`${from}T00:00:00+05:30`), [Op.lt]: end } },
      include: [{ model: Lead, as: 'lead', attributes: ['id', 'name', 'phone', 'city', 'service', 'status', 'assigned_to_name'] }],
      order: [['createdAt', 'ASC']],
      limit: 20000,
    });
    // Per-person totals for the period. Automated moves (the 11:30 late
    // check-in sweep logs as 'System') stay in the detail trail but never
    // count toward anyone's performance numbers.
    const per = {};
    for (const a of activities) {
      if (a.user_name === 'System') continue;
      const n = a.user_name || 'Unknown';
      const p = per[n] || (per[n] = { name: n, actions: 0, updates: 0, assigns: 0, lead_ids: new Set(), follow_ups_set: 0, statuses: {}, outcome_sets: {} });
      p.actions += 1;
      if (a.action === 'assign') p.assigns += 1; else p.updates += 1;
      p.lead_ids.add(a.lead_id);
      if (a.follow_up_on) p.follow_ups_set += 1;
      if (a.action === 'update' && a.new_status) {
        p.statuses[a.new_status] = (p.statuses[a.new_status] || 0) + 1;
        // Unique leads this person MOVED into each status during the period —
        // the incentive numbers: saving a lead as booked twice counts once.
        if (a.new_status !== a.old_status) {
          (p.outcome_sets[a.new_status] = p.outcome_sets[a.new_status] || new Set()).add(a.lead_id);
        }
      }
    }
    // Bookings/completions made BEFORE the activity log existed (10 Dec 2026)
    // must still be credited: a lead whose CURRENT status is booked/completed,
    // set in-range but before the log started, counts for whoever set it
    // (status_updated_by_name) — as one worked lead and one outcome.
    const LOG_START = new Date('2026-12-10T00:00:00+05:30');
    const rangeStart = new Date(`${from}T00:00:00+05:30`);
    if (rangeStart < LOG_START) {
      const cap = end < LOG_START ? end : LOG_START;
      // Older leads (before ~8 Dec) only carry the handler's user id — the
      // name column came later. Accept either and resolve ids to names, so
      // bookings from 1 Dec onward are all credited.
      const legacy = await Lead.findAll({
        where: {
          status: ['booked', 'completed'],
          status_updated_at: { [Op.gte]: rangeStart, [Op.lt]: cap },
          [Op.or]: [
            { status_updated_by_name: { [Op.ne]: null } },
            { status_updated_by: { [Op.ne]: null } },
          ],
        },
        attributes: ['id', 'status', 'status_updated_by', 'status_updated_by_name'],
      });
      const missingIds = [...new Set(legacy.filter((l) => !l.status_updated_by_name && l.status_updated_by).map((l) => l.status_updated_by))];
      const nameById = {};
      if (missingIds.length) {
        const { User } = require('../models');
        for (const u of await User.findAll({ where: { id: missingIds }, attributes: ['id', 'name', 'phone'] })) {
          nameById[u.id] = u.name || u.phone;
        }
      }
      for (const l of legacy) {
        const n = l.status_updated_by_name || nameById[l.status_updated_by];
        if (!n) continue;
        const p = per[n] || (per[n] = { name: n, actions: 0, updates: 0, assigns: 0, lead_ids: new Set(), follow_ups_set: 0, statuses: {}, outcome_sets: {} });
        p.actions += 1;
        p.updates += 1;
        p.lead_ids.add(l.id);
        p.statuses[l.status] = (p.statuses[l.status] || 0) + 1;
        (p.outcome_sets[l.status] = p.outcome_sets[l.status] || new Set()).add(l.id);
      }
    }
    // Leads typed into the sheet already marked Booked/Completed start in the
    // panel with that status, so no save ever "moves" them there and the log
    // has nothing to credit. Credit the person handling the lead (the panel's
    // "Handled by") for the seeded outcome, dated when the lead arrived —
    // unless someone's save did log a move into that status (then that save
    // already counts, for whoever made it).
    {
      const seedFrom = rangeStart > LOG_START ? rangeStart : LOG_START;
      if (seedFrom < end) {
        const leadsService = require('../services/leads.service');
        const fresh = await Lead.findAll({
          where: { createdAt: { [Op.gte]: seedFrom, [Op.lt]: end }, raw: { [Op.ne]: null } },
          attributes: ['id', 'raw', 'status_updated_by', 'status_updated_by_name'],
        });
        const seeded = [];
        for (const l of fresh) {
          let raw = null;
          try { raw = JSON.parse(l.raw); } catch (_) { continue; }
          const s = leadsService.seedStatus(raw || {});
          if (s === 'booked' || s === 'completed') seeded.push({ lead: l, status: s });
        }
        if (seeded.length) {
          const logged = await LeadActivity.findAll({
            where: {
              lead_id: seeded.map((x) => x.lead.id),
              action: 'update',
              new_status: ['booked', 'completed'],
              user_name: { [Op.ne]: 'System' },
            },
            attributes: ['lead_id', 'old_status', 'new_status'],
          });
          const moved = new Set(logged.filter((a) => a.old_status !== a.new_status).map((a) => `${a.lead_id}:${a.new_status}`));
          const missing = [...new Set(seeded.filter((x) => !x.lead.status_updated_by_name && x.lead.status_updated_by).map((x) => x.lead.status_updated_by))];
          const nameById = {};
          if (missing.length) {
            const { User } = require('../models');
            for (const u of await User.findAll({ where: { id: missing }, attributes: ['id', 'name', 'phone'] })) nameById[u.id] = u.name || u.phone;
          }
          for (const { lead: l, status: s } of seeded) {
            if (moved.has(`${l.id}:${s}`)) continue;
            const n = l.status_updated_by_name || nameById[l.status_updated_by];
            if (!n || n === 'System') continue; // nobody has handled it in the panel yet
            const p = per[n] || (per[n] = { name: n, actions: 0, updates: 0, assigns: 0, lead_ids: new Set(), follow_ups_set: 0, statuses: {}, outcome_sets: {} });
            p.lead_ids.add(l.id);
            (p.outcome_sets[s] = p.outcome_sets[s] || new Set()).add(l.id);
          }
        }
      }
    }
    // Current portfolio (point-in-time, not range-bound): how many leads each
    // person holds right now, by status.
    const rows = await Lead.findAll({
      attributes: ['assigned_to_name', 'status', [sequelize.fn('COUNT', sequelize.col('id')), 'n']],
      where: { assigned_to_name: { [Op.ne]: null } },
      group: ['assigned_to_name', 'status'],
      raw: true,
    });
    const portfolio = {};
    for (const r of rows) {
      const p = portfolio[r.assigned_to_name] || (portfolio[r.assigned_to_name] = { total: 0, statuses: {} });
      p.total += +r.n;
      p.statuses[r.status] = +r.n;
    }
    res.json({
      success: true,
      data: {
        from, to,
        summary: Object.values(per)
          .map((p) => ({
            ...p,
            leads_worked: p.lead_ids.size,
            lead_ids: undefined,
            outcomes: Object.fromEntries(Object.entries(p.outcome_sets).map(([k, set]) => [k, set.size])),
            // Distinct leads that reached Booked OR Completed — a lead booked
            // and later completed in the same period counts ONCE. This is the
            // conversion numerator.
            converted: new Set([...(p.outcome_sets.booked || []), ...(p.outcome_sets.completed || [])]).size,
            outcome_sets: undefined,
          }))
          .sort((a, b) => b.actions - a.actions),
        portfolio,
        activities: activities.map((a) => ({
          at: a.createdAt, user: a.user_name, action: a.action,
          old_status: a.old_status, new_status: a.new_status,
          follow_up_on: a.follow_up_on, notes: a.notes,
          lead: a.lead ? { id: a.lead.id, name: a.lead.name, phone: a.lead.phone, city: a.lead.city, service: a.lead.service, status: a.lead.status, assigned_to_name: a.lead.assigned_to_name } : { id: a.lead_id },
        })),
      },
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// One-time browser tool: redo the auto-assignment after a rules fix.
// Clears only the auto-assignable names (manual assignments to other people
// are kept), then re-runs assignment with the current logic, under which a
// lead already handled by someone is assigned to that handler.
router.get('/admin/maintenance/reassign-leads', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { Lead } = require('../models');
    const { Op } = require('sequelize');
    const autoNames = ['Rupali', 'Rupali Mohan', 'Poulami Kayal', 'Sanya', 'GKM-Sanya', 'GKM-Saniya'];
    // The stale-backlog rule assigns to the super admin — include that name
    // so re-runs can redistribute those too.
    try {
      const { User } = require('../models');
      const admin = await User.findOne({ where: { role: 'admin', is_active: true }, order: [['id', 'ASC']] });
      if (admin && admin.name) autoNames.push(admin.name);
    } catch (e) { /* ignore */ }
    const [cleared] = await Lead.update(
      { assigned_to_name: null, assigned_to_id: null, assigned_at: null, assigned_via: null },
      // Only auto-made assignments; a manual one has assigned_by_name set.
      { where: { assigned_to_name: { [Op.in]: autoNames }, assigned_by_name: null } }
    );
    const result = await leadsService.assignUnassigned();
    res.json({ success: true, cleared, ...result });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// One-time browser tool: clear wrongly-stamped "handled by" names
// (names stamped by mere status clicks before saving became the only trigger).
// Optional &name=... clears only that person's stamps.
router.get('/admin/maintenance/clear-lead-handlers', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { Lead } = require('../models');
    const { Op } = require('sequelize');
    const where = req.query.name
      ? { status_updated_by_name: String(req.query.name) }
      : { status_updated_by_name: { [Op.ne]: null } };
    const [count] = await Lead.update({ status_updated_by_name: null, status_updated_by: null, status_updated_at: null }, { where });
    res.json({ success: true, cleared: count });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// ── ADMIN PANEL: STAFF ATTENDANCE (check-in / check-out) ─────────────────────
// Every panel user (any role) checks in/out from the panel header; the RBAC
// guard exempts these three self-endpoints. Listing and correcting everyone's
// attendance is Super Admin + business manager only (team_attendance module).
// Attendance days follow IST, not server UTC.
const istToday = () => new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);

router.get('/admin/staff-attendance/me', authenticate, async (req, res) => {
  try {
    const { StaffAttendance } = require('../models');
    const today = istToday();
    const [todayRow, recent] = await Promise.all([
      StaffAttendance.findOne({ where: { user_id: req.user.id, work_date: today } }),
      StaffAttendance.findAll({ where: { user_id: req.user.id }, order: [['work_date', 'DESC']], limit: 30 }),
    ]);
    res.json({ success: true, data: { date: today, today: todayRow, recent } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.post('/admin/staff-attendance/check-in', authenticate, async (req, res) => {
  try {
    const { StaffAttendance } = require('../models');
    const [row] = await StaffAttendance.findOrCreate({
      where: { user_id: req.user.id, work_date: istToday() },
      defaults: { user_name: req.user.name || req.user.phone, user_role: req.user.role, check_in: new Date() },
    });
    if (!row.check_in) await row.update({ check_in: new Date() });
    res.json({ success: true, data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.post('/admin/staff-attendance/check-out', authenticate, async (req, res) => {
  try {
    const { StaffAttendance } = require('../models');
    const row = await StaffAttendance.findOne({ where: { user_id: req.user.id, work_date: istToday() } });
    if (!row || !row.check_in) return res.status(400).json({ success: false, message: 'Check in first' });
    // Checking out again simply updates the time — the last check-out wins.
    await row.update({ check_out: new Date() });
    res.json({ success: true, data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// Management (admin + business manager; business passes authorize('admin')
// via the RBAC guard's rbacApproved).
router.get('/admin/staff-attendance', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { StaffAttendance, User } = require('../models');
    const { Op } = require('sequelize');
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = istToday();
    const from = dateRe.test(String(req.query.from || '')) ? String(req.query.from) : today;
    const to = dateRe.test(String(req.query.to || '')) ? String(req.query.to) : today;
    const rows = await StaffAttendance.findAll({
      where: { work_date: { [Op.gte]: from, [Op.lte]: to } },
      order: [['work_date', 'DESC'], ['check_in', 'ASC']],
      limit: 5000,
    });
    // Active panel accounts, so the page can show who has NOT checked in.
    const users = await User.findAll({
      where: { is_active: true, role: rbac.STAFF_ROLES },
      attributes: ['id', 'name', 'role'],
      order: [['name', 'ASC']],
    });
    res.json({ success: true, data: { from, to, today, rows, users } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// Manual entry for a user+date (e.g. someone forgot to check in).
router.post('/admin/staff-attendance', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { StaffAttendance, User } = require('../models');
    const { user_id, work_date } = req.body || {};
    const target = await User.findByPk(user_id);
    if (!target) return res.status(400).json({ success: false, message: 'Unknown user' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(work_date || ''))) return res.status(400).json({ success: false, message: 'work_date must be YYYY-MM-DD' });
    const [row] = await StaffAttendance.findOrCreate({
      where: { user_id: target.id, work_date },
      defaults: { user_name: target.name || target.phone, user_role: target.role },
    });
    req.params.id = String(row.id);
    req.attendanceRow = row;
    return patchAttendance(req, res);
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
async function patchAttendance(req, res) {
  try {
    const { StaffAttendance } = require('../models');
    const row = req.attendanceRow || await StaffAttendance.findByPk(req.params.id);
    if (!row) return res.status(404).json({ success: false, message: 'Attendance entry not found' });
    const body = req.body || {};
    const patch = {};
    for (const k of ['check_in', 'check_out']) {
      if (k in body) {
        if (!body[k]) { patch[k] = null; continue; }
        const d = new Date(body[k]);
        if (isNaN(d.getTime())) return res.status(400).json({ success: false, message: `${k} is not a valid date/time` });
        patch[k] = d;
      }
    }
    if ('note' in body) patch.note = String(body.note || '').slice(0, 300) || null;
    patch.edited_by_name = req.user.name || req.user.phone || 'Admin';
    await row.update(patch);
    res.json({ success: true, data: row });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
}
router.patch('/admin/staff-attendance/:id', authenticate, authorize('admin'), patchAttendance);

// ───────────────────────────── Offer letters (HR) ───────────────────────────
// Generates a branded offer-letter PDF from one of the four templates
// (supervisor / sales / operations / intern) with the candidate details
// filled in. Guarded by the 'offer_letters' RBAC module ('/download' suffix
// makes it an export action); admin + business always pass, HR by baseline.
router.get('/admin/offer-letters/templates', authenticate, authorize('admin'), (req, res) => {
  const { TEMPLATES } = require('../services/offerLetter.service');
  res.json({
    success: true,
    data: Object.entries(TEMPLATES).map(([key, t]) => ({
      key, title: t.title,
      default_salary: t.defaultSalary || null, default_pli: t.defaultPli || null,
      default_stipend: t.defaultStipend || null,
    })),
  });
});

router.get('/admin/offer-letters/download', authenticate, authorize('admin'), (req, res) => {
  try {
    const { generateOfferLetter } = require('../services/offerLetter.service');
    res.setHeader('Content-Type', 'application/pdf');
    const q = req.query || {};
    const params = {
      template: q.template,
      candidate_name: q.candidate_name, address1: q.address1, address2: q.address2,
      letter_date: q.letter_date, joining_date: q.joining_date, completion_date: q.completion_date,
      reporting_manager: q.reporting_manager,
      monthly_salary: q.monthly_salary, pli: q.pli, stipend: q.stipend, duration_months: q.duration_months,
    };
    // The PDF is buffered through a PassThrough so the Content-Disposition
    // header (which needs the derived filename) is set before bytes flow.
    const { PassThrough } = require('stream');
    const stream = new PassThrough();
    const { filename } = generateOfferLetter(params, stream);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    stream.pipe(res);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.put('/admin/leads/config', authenticate, authorize('admin'), async (req, res) => {
  try {
    const saved = await leadsService.saveConfig(req.body || {});
    const sync = await leadsService.syncLeads({ force: true });
    res.json({ success: true, data: { config: { ...saved, token: saved.token ? '•••' : undefined }, sync } });
  } catch (err) { res.status(err.httpStatus || 500).json({ success: false, message: err.message }); }
});

// ── MANUAL MONTHLY PLANS (offline customers, ex-Excel sheet) ────────────────
const PLAN_FIELDS = ['customer_name', 'phone', 'address', 'city', 'plan_label', 'visits_per_month', 'price',
  'payment_note', 'gardener_name', 'compost', 'compost_note', 'preferred_day', 'plan_start',
  'next_visit_on', 'next_visit_note', 'renew_on', 'status', 'remark', 'feedback'];
const pickPlanFields = (body) => {
  const out = {};
  for (const f of PLAN_FIELDS) if (body[f] !== undefined) out[f] = body[f] === '' ? null : body[f];
  if (out.status && !['active', 'inactive'].includes(out.status)) delete out.status;
  return out;
};
// Supervisors: only plans served by a gardener in their team (matched on the
// plan's gardener_name — offline plans carry no gardener id).
router.get('/admin/manual-plans', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data'), (p, sc) => sc.nameSet.has(String(p.gardener_name || '').trim().toLowerCase())),
  async (req, res) => {
  try {
    const { ManualPlan, ManualPlanVisit } = require('../models');
    const plans = await ManualPlan.findAll({
      include: [{ model: ManualPlanVisit, as: 'visits', attributes: ['id', 'visited_on', 'note'] }],
      order: [['customer_name', 'ASC'], [{ model: ManualPlanVisit, as: 'visits' }, 'visited_on', 'ASC']],
    });
    res.json({ success: true, data: plans });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.post('/admin/manual-plans', authenticate, authorize('admin', 'supervisor'), async (req, res) => {
  try {
    const { ManualPlan } = require('../models');
    const fields = pickPlanFields(req.body || {});
    if (!fields.customer_name || !String(fields.customer_name).trim()) {
      return res.status(400).json({ success: false, message: 'customer_name is required' });
    }
    const plan = await ManualPlan.create(fields);
    res.json({ success: true, data: plan });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.patch('/admin/manual-plans/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('manualPlan'), async (req, res) => {
  try {
    const { ManualPlan } = require('../models');
    const plan = await ManualPlan.findByPk(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    await plan.update(pickPlanFields(req.body || {}));
    res.json({ success: true, data: plan });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.delete('/admin/manual-plans/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { ManualPlan, ManualPlanVisit } = require('../models');
    const plan = await ManualPlan.findByPk(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    await ManualPlanVisit.destroy({ where: { plan_id: plan.id } });
    await plan.destroy();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.post('/admin/manual-plans/:id/visits', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('manualPlan'), async (req, res) => {
  try {
    const { ManualPlan, ManualPlanVisit } = require('../models');
    const plan = await ManualPlan.findByPk(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    const { visited_on, note } = req.body || {};
    if (!visited_on || !/^\d{4}-\d{2}-\d{2}$/.test(String(visited_on))) {
      return res.status(400).json({ success: false, message: 'visited_on must be YYYY-MM-DD' });
    }
    const visit = await ManualPlanVisit.create({ plan_id: plan.id, visited_on, note: note ? String(note).slice(0, 200) : null });
    res.json({ success: true, data: visit });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.delete('/admin/manual-plans/:id/visits/:visitId', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('manualPlan'), async (req, res) => {
  try {
    const { ManualPlanVisit } = require('../models');
    const n = await ManualPlanVisit.destroy({ where: { id: req.params.visitId, plan_id: req.params.id } });
    if (!n) return res.status(404).json({ success: false, message: 'Visit not found' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
// One-time browser/CLI tool: bulk-import plans parsed from the Excel sheet.
// Body: { plans: [{ ...PLAN_FIELDS, visits: ['YYYY-MM-DD', ...] }] }, &replace=1 wipes first.
router.post('/admin/maintenance/import-manual-plans', async (req, res) => {
  if (!maintenanceKeyOk(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
  try {
    const { ManualPlan, ManualPlanVisit } = require('../models');
    if (req.query.replace === '1') {
      await ManualPlanVisit.destroy({ where: {}, truncate: true });
      await ManualPlan.destroy({ where: {} });
    }
    const plans = (req.body && req.body.plans) || [];
    let created = 0, visitsCreated = 0;
    for (const p of plans) {
      const fields = pickPlanFields(p);
      if (!fields.customer_name) continue;
      const plan = await ManualPlan.create(fields);
      created += 1;
      for (const v of p.visits || []) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
          await ManualPlanVisit.create({ plan_id: plan.id, visited_on: v });
          visitsCreated += 1;
        }
      }
    }
    res.json({ success: true, created, visits: visitsCreated });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/addons', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { AddOnService } = require('../models');
    const addons = await AddOnService.findAll({ order: [['category', 'ASC'], ['name', 'ASC']] });
    res.json({ success: true, data: addons });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.post('/admin/addons', authenticate, authorize('admin'), validate(V.admin.addon), async (req, res) => {
  try {
    const { AddOnService } = require('../models');
    const addon = await AddOnService.create(req.body);
    res.status(201).json({ success: true, data: addon });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/admin/addons/:id', authenticate, authorize('admin'), validate(V.admin.addon), async (req, res) => {
  try {
    const { AddOnService } = require('../models');
    await AddOnService.update(req.body, { where: { id: req.params.id } });
    const addon = await AddOnService.findByPk(req.params.id);
    res.json({ success: true, data: addon });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── GARDENER PROFILE (dedicated gardener routes) ──────────────────────────────
// ─── GARDENER ENGAGEMENT (policy v1.1: models A/B/C, T&C, registration fee) ──
router.get('/gardener/engagement/models', authenticate, authorize('gardener'), engagementCtrl.getModelCards);
router.get('/gardener/engagement', authenticate, authorize('gardener'), engagementCtrl.getMyEngagement);
router.post('/gardener/engagement/select', authenticate, authorize('gardener'), engagementCtrl.selectModel);
router.post('/gardener/engagement/accept-tnc', authenticate, authorize('gardener'), engagementCtrl.acceptTnc);
// Model switching (policy §10) — every request needs ops approval.
router.get('/gardener/engagement/switch', authenticate, authorize('gardener'), engagementCtrl.mySwitch);
router.post('/gardener/engagement/switch', authenticate, authorize('gardener'), engagementCtrl.requestSwitch);
router.post('/gardener/engagement/switch/:id/cancel', authenticate, authorize('gardener'), engagementCtrl.cancelSwitch);
// Payroll module (RBAC 'payroll'): model switches, gardener policy, engagement,
// registration fee, monthly payouts, adjustments, referrals.
router.get('/admin/model-switches', authenticate, authorize('admin'), engagementCtrl.adminSwitches);
router.post('/admin/model-switches/:id/approve', authenticate, authorize('admin'), engagementCtrl.approveSwitch);
router.post('/admin/model-switches/:id/reject', authenticate, authorize('admin'), engagementCtrl.rejectSwitch);
router.get('/admin/gardener-policy', authenticate, authorize('admin'), engagementCtrl.getPolicy);
router.put('/admin/gardener-policy', authenticate, authorize('admin'), engagementCtrl.savePolicy);
router.get('/admin/gardener-policy/engagements', authenticate, authorize('admin'), engagementCtrl.listEngagements);
router.patch('/admin/gardeners/:id/engagement', authenticate, authorize('admin'), engagementCtrl.updateEngagement);
router.get('/admin/gardeners/:id/fee', authenticate, authorize('admin'), engagementCtrl.getFeeLedger);
router.post('/admin/gardeners/:id/fee', authenticate, authorize('admin'), engagementCtrl.recordFee);

// ─── GARDENER ONBOARDING, T&C, KIT, EXIT, SOS, GRIEVANCES (policy §3/§6/§11/§12a) ──
const onboardingCtrl = require('../controllers/gardenerOnboarding.controller');
const G = [authenticate, authorize('gardener')];
router.get('/gardener/onboarding', ...G, onboardingCtrl.myChecklist);
router.put('/gardener/onboarding/home', ...G, onboardingCtrl.setHome);
router.put('/gardener/onboarding/language', ...G, onboardingCtrl.setLanguage);
router.get('/gardener/onboarding/terms', ...G, onboardingCtrl.myTerms);
router.post('/gardener/onboarding/terms/otp', ...G, onboardingCtrl.sendTermsOtp);
router.post('/gardener/onboarding/kit/acknowledge', ...G, onboardingCtrl.acknowledgeKit);
router.post('/gardener/onboarding/fee-refund', ...G, onboardingCtrl.requestRefund);
router.get('/gardener/exit', ...G, onboardingCtrl.myExit);
router.post('/gardener/exit', ...G, onboardingCtrl.resign);
router.post('/gardener/exit/:id/cancel', ...G, onboardingCtrl.withdrawResignation);
router.post('/gardener/sos', ...G, onboardingCtrl.sos);
router.get('/gardener/support', ...G, onboardingCtrl.support);
router.get('/gardener/grievances', ...G, onboardingCtrl.myGrievances);
router.post('/gardener/grievances', ...G, onboardingCtrl.createGrievance);
router.get('/gardener/grievances/:id', ...G, onboardingCtrl.getMyGrievance);
router.post('/gardener/grievances/:id/reply', ...G, onboardingCtrl.replyGrievance);
router.post('/gardener/grievances/:id/escalate', ...G, onboardingCtrl.escalateGrievance);
router.get('/public/gardener-terms', onboardingCtrl.publicTerms);
router.get('/public/gardener-terms/view', onboardingCtrl.publicTermsPage);
router.get('/admin/gardeners/:id/onboarding', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.adminChecklist);
router.post('/admin/gardeners/:id/identity-review', authenticate, authorize('admin'), onboardingCtrl.reviewIdentity);
router.post('/admin/gardeners/:id/kit', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.recordKit);
router.post('/admin/gardeners/:id/fee-refunds', authenticate, authorize('admin'), onboardingCtrl.adminRequestRefund);
router.post('/admin/gardeners/:id/exit', authenticate, authorize('admin'), onboardingCtrl.initiateExit);
router.get('/admin/gardener-onboarding/settings', authenticate, authorize('admin'), onboardingCtrl.getSettings);
router.put('/admin/gardener-onboarding/settings', authenticate, authorize('admin'), onboardingCtrl.saveSettings);
router.get('/admin/gardener-terms', authenticate, authorize('admin'), onboardingCtrl.listTerms);
router.get('/admin/gardener-terms/:version/:lang', authenticate, authorize('admin'), onboardingCtrl.getTermsDoc);
router.put('/admin/gardener-terms/:version/:lang', authenticate, authorize('admin'), onboardingCtrl.saveTermsDoc);
router.post('/admin/gardener-terms/:version/publish', authenticate, authorize('admin'), onboardingCtrl.publishTerms);
router.get('/admin/gardener-fee-refunds', authenticate, authorize('admin'), onboardingCtrl.listRefunds);
router.post('/admin/gardener-fee-refunds/:id/decide', authenticate, authorize('admin'), onboardingCtrl.decideRefund);
router.get('/admin/gardener-exits', authenticate, authorize('admin'), onboardingCtrl.listExits);
router.patch('/admin/gardener-exits/:id', authenticate, authorize('admin'), onboardingCtrl.updateExit);
router.post('/admin/gardener-exits/:id/cancel', authenticate, authorize('admin'), onboardingCtrl.cancelExit);
router.post('/admin/gardener-exits/:id/settle', authenticate, authorize('admin'), onboardingCtrl.settleExit);
router.get('/admin/gardener-grievances', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.adminGrievances);
router.get('/admin/gardener-grievances/:id', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.adminGrievance);
router.patch('/admin/gardener-grievances/:id', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.adminRespondGrievance);
router.get('/admin/gardener-sos', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.adminSos);
router.post('/admin/gardener-sos/:id/acknowledge', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.ackSos);
router.post('/admin/gardener-sos/:id/resolve', authenticate, authorize('admin', 'supervisor'), onboardingCtrl.resolveSos);

// ─── GARDENER EARNINGS & MONTHLY PAYOUTS (policy v1.1 pay models) ────────────
router.get('/gardener/earnings', authenticate, authorize('gardener'), payoutCtrl.myEarnings);
router.get('/gardener/statements', authenticate, authorize('gardener'), payoutCtrl.myStatements);
router.get('/gardener/statements/:id', authenticate, authorize('gardener'), payoutCtrl.myStatementDetail);
// Rating warnings & appeals (policy 8.1–8.3)
const ratingAppealCtrl = require('../controllers/ratingAppeal.controller');
router.get('/gardener/ratings', authenticate, authorize('gardener'), ratingAppealCtrl.myRatings);
router.post('/gardener/rating-appeals', authenticate, authorize('gardener'), ratingAppealCtrl.fileAppeal);
router.get('/admin/rating-appeals', authenticate, authorize('admin'), ratingAppealCtrl.adminList);
router.get('/admin/rating-appeals/:id', authenticate, authorize('admin'), ratingAppealCtrl.adminDetail);
router.post('/admin/rating-appeals/:id/decide', authenticate, authorize('admin'), ratingAppealCtrl.decide);
router.get('/admin/rating-warnings', authenticate, authorize('admin'), ratingAppealCtrl.adminWarnings);
router.get('/admin/payouts/statements', authenticate, authorize('admin'), payoutCtrl.listStatements);
router.get('/admin/payouts/statements/:id', authenticate, authorize('admin'), payoutCtrl.statementDetail);
router.post('/admin/payouts/generate', authenticate, authorize('admin'), payoutCtrl.generate);
router.patch('/admin/payouts/statements/:id/pay', authenticate, authorize('admin'), payoutCtrl.markPaid);
router.get('/admin/payouts/gardeners/:id/earnings', authenticate, authorize('admin'), payoutCtrl.gardenerEarnings);
// Maker-checker: |adjustment| at/above approval_thresholds.payout_adjustment_paise
// waits for a different approver with payroll:approve.
approvals.register('payout_adjustment', { module: 'payroll', handler: payoutCtrl.addAdjustment });
router.post('/admin/payouts/gardeners/:id/adjustment', authenticate, authorize('admin'),
  approvals.gate('payout_adjustment', {
    module: 'payroll', thresholdKey: 'payout_adjustment_paise',
    measure: (req) => ({ amount_paise: Math.round(Number(req.body.amount_paise)) || 0, summary: `Payout adjustment ₹${((Number(req.body.amount_paise) || 0) / 100).toFixed(2)} for gardener #${req.params.id}` }),
  }),
  payoutCtrl.addAdjustment);
router.get('/admin/gardener-referrals', authenticate, authorize('admin'), payoutCtrl.listReferrals);
router.post('/admin/gardener-referrals', authenticate, authorize('admin'), payoutCtrl.createReferral);
router.post('/admin/gardener-referrals/:id/hold', authenticate, authorize('admin'), payoutCtrl.resolveReferralHold);
router.delete('/admin/gardener-referrals/:id', authenticate, authorize('admin'), payoutCtrl.cancelReferral);
// Gardener pay claims & events (policy 4.3.6 overtime, petrol, 4.4 reversals,
// partner sales, day-based day outcomes, misconduct).
const { uploadPetrol } = require('../middleware/upload');
router.get('/gardener/overtime-claims', authenticate, authorize('gardener'), payoutCtrl.myOvertime);
router.get('/gardener/petrol-claims', authenticate, authorize('gardener'), payoutCtrl.myPetrol);
router.post('/gardener/petrol-claims', authenticate, authorize('gardener'), uploadPetrol.single('receipt'), payoutCtrl.submitPetrol);
router.get('/gardener/referrals', authenticate, authorize('gardener'), payoutCtrl.myReferrals);
router.get('/admin/payouts/overtime', authenticate, authorize('admin'), payoutCtrl.listOvertime);
router.post('/admin/payouts/overtime/:id/decide', authenticate, authorize('admin'), payoutCtrl.decideOvertime);
router.get('/admin/payouts/petrol', authenticate, authorize('admin'), payoutCtrl.listPetrol);
router.post('/admin/payouts/petrol/:id/decide', authenticate, authorize('admin'), payoutCtrl.decidePetrol);
router.get('/admin/payouts/pay-events', authenticate, authorize('admin'), payoutCtrl.listPayEvents);
router.post('/admin/payouts/pay-events', authenticate, authorize('admin'), payoutCtrl.recordPayEvent);
router.get('/admin/payouts/day-outcomes', authenticate, authorize('admin'), payoutCtrl.listDayOutcomes);
router.post('/admin/payouts/day-outcomes/:id/override', authenticate, authorize('admin'), payoutCtrl.overrideDay);
router.get('/admin/gardener-misconduct', authenticate, authorize('admin'), payoutCtrl.listMisconduct);
router.post('/admin/gardeners/:id/misconduct', authenticate, authorize('admin'), payoutCtrl.recordMisconduct);
router.post('/admin/gardener-misconduct/:id/withdraw', authenticate, authorize('admin'), payoutCtrl.withdrawMisconduct);

// ─── VISIT REPORT (checklist responses, full report, customer requests) ──────
router.put('/gardener/visits/:bookingId/checklist', authenticate, authorize('gardener'), visitReportCtrl.saveChecklist);
router.post('/gardener/visits/:bookingId/requests', authenticate, authorize('gardener'), visitReportCtrl.createRequest);
router.get('/visits/:bookingId/report', authenticate, scope.guardEntity('booking', 'bookingId'), visitReportCtrl.getReport);
router.post('/customer-requests', authenticate, authorize('customer'), visitReportCtrl.createRequest);
router.get('/customer-requests', authenticate, authorize('customer'), visitReportCtrl.myRequests);
router.post('/customer-requests/:id/respond', authenticate, authorize('customer'), visitReportCtrl.respondToQuote);
// Supervisors: scoped to their team's visits / customers (scope.service).
const bookingInScope = (b, sc) => scope.bookingVisible(sc, b);
const gBooking = scope.guardEntity('booking', 'bookingId');
router.get('/admin/visits', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data'), bookingInScope), visitReportCtrl.adminVisits);
router.post('/admin/visits/:bookingId/reopen-checklist', authenticate, authorize('admin', 'supervisor'), gBooking, visitReportCtrl.reopenChecklist);
router.get('/admin/customer-requests', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data'), (r, sc, { custIds }) => custIds.has(Number(r.customer_id))), visitReportCtrl.adminListRequests);
router.patch('/admin/customer-requests/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('customerRequest'), visitReportCtrl.adminUpdateRequest);
router.post('/admin/customer-requests/:id/convert', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('customerRequest'), visitReportCtrl.convertRequest);

// Visit report hardening: summary, GPS status, customer confirmation/history,
// admin overrides with audit trail, GPS trail, repeat issues, ops tasks.
const visitOpsCtrl = require('../controllers/visitOps.controller');
router.put('/gardener/visits/:bookingId/summary', authenticate, authorize('gardener'), fieldCtrl.saveVisitSummary);
router.post('/gardener/visits/:bookingId/gps-status', authenticate, authorize('gardener'), fieldCtrl.reportGpsStatus);
router.post('/visits/:bookingId/confirmation', authenticate, authorize('customer'), visitReportCtrl.customerConfirmation);
router.get('/visits/history', authenticate, authorize('customer'), visitOpsCtrl.myHistory);
router.get('/admin/visits/repeat-issues', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data'), (r, sc, { custIds }) => r.customer_id == null || custIds.has(Number(r.customer_id))), visitOpsCtrl.repeatIssues);
router.post('/admin/visits/:bookingId/lock', authenticate, authorize('admin', 'supervisor'), gBooking, visitReportCtrl.relockReport);
router.post('/admin/visits/:bookingId/review', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.markReviewed);
router.patch('/admin/visits/:bookingId/checklist', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.editChecklist);
router.patch('/admin/visits/:bookingId/summary', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.editSummary);
router.post('/admin/visits/:bookingId/photos', authenticate, authorize('admin', 'supervisor'), gBooking, uploadVisit.single('photo'), fieldCtrl.uploadVisitPhoto);
router.post('/admin/visits/:bookingId/photos/:photoId/hide', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.hidePhoto);
router.post('/admin/visits/:bookingId/photos/:photoId/unhide', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.unhidePhoto);
router.post('/admin/visits/:bookingId/materials', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.addMaterials);
router.patch('/admin/visits/:bookingId/materials/:id', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.editMaterial);
router.delete('/admin/visits/:bookingId/materials/:id', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.deleteMaterial);
router.patch('/admin/visits/:bookingId/health/:id', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.editHealthReport);
router.delete('/admin/visits/:bookingId/health/:id', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.deleteHealthReport);
router.get('/admin/visits/:bookingId/audit', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.auditTrail);
router.get('/admin/visits/:bookingId/trail', authenticate, authorize('admin', 'supervisor'), gBooking, visitOpsCtrl.gpsTrail);
router.get('/admin/customers/:id/visit-history', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('customer'), visitOpsCtrl.adminCustomerHistory);
router.get('/admin/ops-tasks', authenticate, authorize('admin', 'supervisor'), visitOpsCtrl.listTasks);
router.post('/admin/ops-tasks', authenticate, authorize('admin', 'supervisor'), visitOpsCtrl.createTask);
router.patch('/admin/ops-tasks/:id', authenticate, authorize('admin', 'supervisor'), visitOpsCtrl.updateTask);

// ─── TOOLS & ASSETS (supervisor-managed; gardener sees "My Tools") ───────────
// Photo fields accept multipart uploads: photo (asset), issue_photo, return_photo.
const { uploadAsset } = require('../middleware/upload');
const assetPhotos = uploadAsset.fields([{ name: 'photo', maxCount: 1 }, { name: 'issue_photo', maxCount: 1 }, { name: 'return_photo', maxCount: 1 }]);
router.get('/gardener/assets', authenticate, authorize('gardener'), assetCtrl.myAssets);
router.get('/gardener/assets/requests', authenticate, authorize('gardener'), assetCtrl.myRequests);
router.post('/gardener/assets/request', authenticate, authorize('gardener'), assetCtrl.requestTool);
router.post('/gardener/assets/:allocationId/acknowledge', authenticate, authorize('gardener'), assetCtrl.acknowledge);
router.post('/gardener/assets/:allocationId/report', authenticate, authorize('gardener'), assetCtrl.reportIssue);
// Supervisors: shared unallocated stock + tools held by their own team.
const assetInScope = (a, sc) => !(a.allocations && a.allocations.length) || a.allocations.some((al) => sc.gardenerSet.has(Number(al.gardener_id)));
router.get('/admin/assets/dashboard', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data', 'by_gardener'), (g, sc) => sc.gardenerSet.has(Number(g.gardener && g.gardener.id))), assetCtrl.dashboard);
router.get('/admin/assets/requests', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data'), (r, sc) => sc.gardenerSet.has(Number(r.gardener_id))), assetCtrl.listRequests);
router.post('/admin/assets/requests/:id/approve', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('assetRequest'), assetCtrl.approveRequest);
router.post('/admin/assets/requests/:id/reject', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('assetRequest'), assetCtrl.rejectRequest);
router.post('/admin/assets/requests/:id/fulfil', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('assetRequest'), assetPhotos, assetCtrl.fulfilRequest);
router.get('/admin/assets', authenticate, authorize('admin', 'supervisor'), scope.filterList(scope.at('data'), assetInScope), assetCtrl.list);
router.post('/admin/assets', authenticate, authorize('admin', 'supervisor'), assetPhotos, assetCtrl.create);
router.get('/admin/assets/:id/history', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), assetCtrl.history);
router.patch('/admin/assets/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), assetPhotos, assetCtrl.update);
router.post('/admin/assets/:id/allocate', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), assetPhotos, scope.guardBodyGardener('gardener_id'), assetCtrl.allocate);
router.post('/admin/assets/:id/return', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), assetPhotos, assetCtrl.returnAsset);
router.post('/admin/assets/:id/transfer', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), scope.guardBodyGardener('to_gardener_id'), assetCtrl.transfer);
router.post('/admin/assets/:id/replace', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), assetPhotos, assetCtrl.replace);
router.post('/admin/assets/:id/maintenance', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('asset'), assetCtrl.recordMaintenance);
router.get('/admin/gardeners/:id/assets', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('gardener'), assetCtrl.gardenerAssets);

// ─── WAVE DISPATCH (job offers in ranked waves; first accept wins) ───────────
router.get('/gardener/offers', authenticate, authorize('gardener'), dispatchCtrl.myOffers);
router.post('/gardener/offers/:id/accept', authenticate, authorize('gardener'), dispatchCtrl.acceptOffer);
router.post('/gardener/offers/:id/decline', authenticate, authorize('gardener'), dispatchCtrl.declineOffer);
router.post('/gardener/jobs/:bookingId/cancel', authenticate, authorize('gardener'), dispatchCtrl.cancelJob);
// RBAC module 'dispatch' (not 'bookings'): sales cannot restart dispatch.
// Supervisors: team bookings + unassigned bookings in their geography.
const zoneBookingIds = async (req, res, next) => {
  try {
    const sc = await scope.supervisorScope(req);
    if (sc) {
      const { Booking } = require('../models');
      const { Op } = require('sequelize');
      const rows = await Booking.findAll({ where: { gardener_id: null, geofence_id: { [Op.in]: sc.geofenceIds.length ? sc.geofenceIds : [0] } }, attributes: ['id'], raw: true });
      sc.zoneBookingIds = new Set(rows.map((r) => r.id));
    }
    next();
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
router.get('/admin/dispatch', authenticate, authorize('admin', 'supervisor'), zoneBookingIds,
  scope.filterList(scope.at('data'), (b, sc) => (b.gardener_id ? sc.gardenerSet.has(Number(b.gardener_id)) : sc.zoneBookingIds.has(b.id))
    || (b.dispatchOffers || []).some((o) => sc.gardenerSet.has(Number(o.gardener_id)))),
  dispatchCtrl.monitor);
router.post('/admin/dispatch/:bookingId/restart', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('booking', 'bookingId'), dispatchCtrl.restart);
router.post('/gardener/jobs/:bookingId/contact-attempt', authenticate, authorize('gardener'), dispatchCtrl.logContactAttempt);
router.get('/gardener/jobs/:bookingId/contact-attempts', authenticate, authorize('gardener'), dispatchCtrl.contactAttempts);
router.post('/gardener/jobs/:bookingId/customer-no-show', authenticate, authorize('gardener'), dispatchCtrl.customerNoShow);
router.get('/admin/dispatch/cancellations', authenticate, authorize('admin', 'supervisor'),
  scope.filterList(scope.at('data', 'cancellations'), scope.inTeam('gardener_id')), dispatchCtrl.listCancellations);
router.post('/admin/dispatch/cancellations/:offerId/emergency', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('dispatchOffer', 'offerId'), dispatchCtrl.reviewEmergency);
router.post('/admin/gardeners/:id/offers-pause', authenticate, authorize('admin'), dispatchCtrl.pauseOffers);
router.post('/admin/gardeners/:id/offers-pause/clear', authenticate, authorize('admin'), dispatchCtrl.clearOffersPause);
router.get('/admin/dispatch/no-shows', authenticate, authorize('admin', 'supervisor'), scope.filterList(scope.at('data'), scope.inTeam('gardener_id')), dispatchCtrl.listNoShows);
router.post('/admin/dispatch/no-shows/:id/excuse', authenticate, authorize('admin'), dispatchCtrl.excuseNoShow);
router.post('/admin/bookings/:bookingId/gardener-no-show', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('booking', 'bookingId'), dispatchCtrl.markGardenerNoShow);
router.post('/admin/gardeners/:id/hearing', authenticate, authorize('admin'), dispatchCtrl.recordHearing);

router.get('/gardener/profile', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { GardenerProfile, User, Geofence, GardenerZone } = require('../models');
    const user = await User.findByPk(req.user.id, { attributes: { exclude: ['password', 'otp', 'otp_expires_at'] } });
    const profile = await GardenerProfile.findOne({ where: { user_id: req.user.id } });
    const zoneRows = await GardenerZone.findAll({
      where: { gardener_id: req.user.id },
      include: [{ model: Geofence, as: 'geofence' }]
    });
    // Return structure the app expects: user object with gardenerProfile nested
    const userData = user.toJSON();
    const profileData = profile ? profile.toJSON() : {};
    profileData.zones = zoneRows.map(gz => gz.geofence ? gz.geofence.toJSON() : {}).filter(g => g.id);
    userData.gardenerProfile = profileData;
    res.json({ success: true, data: userData });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/gardener/profile', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { GardenerProfile } = require('../models');
    const { bio, experience_years, bank_account, bank_ifsc, bank_name, id_proof_type, id_proof_number, upi_id } = req.body;
    const updates = {};
    if (bio !== undefined) updates.bio = bio;
    if (experience_years !== undefined) updates.experience_years = experience_years;
    if (bank_account !== undefined) updates.bank_account = bank_account;
    if (bank_ifsc !== undefined) updates.bank_ifsc = bank_ifsc;
    if (bank_name !== undefined) updates.bank_name = bank_name;
    if (id_proof_type !== undefined) updates.id_proof_type = id_proof_type;
    if (id_proof_number !== undefined) updates.id_proof_number = id_proof_number;
    if (upi_id !== undefined) {
      const u = upi_id ? String(upi_id).trim() : null;
      if (u && !/^[\w.\-]{2,256}@[a-zA-Z][\w.\-]{1,64}$/.test(u)) return res.status(400).json({ success: false, message: 'Invalid UPI ID (example: name@okbank)' });
      updates.upi_id = u;
    }
    await GardenerProfile.update(updates, { where: { user_id: req.user.id } });
    // 12h: a duplicate ID / bank / UPI across gardeners is flagged for ops.
    if (['bank_account', 'id_proof_number', 'upi_id'].some((k) => updates[k] !== undefined)) {
      try { await require('../services/gardenerOnboarding.service').runIdentityCheck(req.user.id); } catch (e) { console.error('[profile] identity check failed:', e.message); }
    }
    const profile = await GardenerProfile.findOne({ where: { user_id: req.user.id } });
    res.json({ success: true, message: 'Profile updated', data: profile });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.patch('/gardener/availability', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { GardenerProfile } = require('../models');
    const { is_available } = req.body;
    if (typeof is_available !== 'boolean') return res.status(400).json({ success: false, message: 'is_available must be boolean' });
    await GardenerProfile.update({ is_available }, { where: { user_id: req.user.id } });
    res.json({ success: true, message: `Availability set to ${is_available}`, data: { is_available } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── GARDENER DOCUMENTS ────────────────────────────────────────────────────────
const { uploadDocument } = require('../middleware/upload');

router.get('/gardener/documents', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { GardenerDocument } = require('../models');
    const docs = await GardenerDocument.findAll({ where: { user_id: req.user.id }, order: [['created_at', 'DESC']] });
    res.json({ success: true, data: docs });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.post('/gardener/documents', authenticate, authorize('gardener'), uploadDocument.single('document'), async (req, res) => {
  try {
    const { GardenerDocument } = require('../models');
    const { doc_type } = req.body;
    const allowed = ['aadhaar', 'pan', 'passbook', 'cancelled_cheque'];
    if (!allowed.includes(doc_type)) return res.status(400).json({ success: false, message: 'doc_type must be aadhaar, pan, or passbook' });
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    // Private storage: served only through short-lived signed links.
    const image_url = require('../services/privateFiles.service').refFor('documents', req.file.filename);
    // Replace existing doc of same type (one per type per gardener)
    await GardenerDocument.destroy({ where: { user_id: req.user.id, doc_type } });
    const doc = await GardenerDocument.create({
      user_id: req.user.id,
      doc_type,
      image_url,
      original_name: req.file.originalname,
      status: 'pending'
    });
    res.json({ success: true, message: 'Document uploaded successfully', data: doc });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.delete('/gardener/documents/:id', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { GardenerDocument } = require('../models');
    const doc = await GardenerDocument.findOne({ where: { id: req.params.id, user_id: req.user.id } });
    if (!doc) return res.status(404).json({ success: false, message: 'Document not found' });
    await doc.destroy();
    res.json({ success: true, message: 'Document deleted' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Admin: view a gardener's documents (Aadhaar/PAN/passbook — never supervisors;
// panel roles need staff_sensitive:view on top of staff access).
const needsSensitive = rbac.requirePermission('staff_sensitive', 'view');
router.get('/admin/gardeners/:id/documents', authenticate, authorize('admin'), needsSensitive, async (req, res) => {
  try {
    const { GardenerDocument } = require('../models');
    const docs = await GardenerDocument.findAll({ where: { user_id: req.params.id }, order: [['created_at', 'DESC']] });
    res.json({ success: true, data: docs });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Admin: update document status (verify / reject)
router.patch('/admin/gardeners/:gardener_id/documents/:id', authenticate, authorize('admin'), needsSensitive, async (req, res) => {
  try {
    const { GardenerDocument } = require('../models');
    const { status, admin_notes } = req.body;
    if (!['verified', 'rejected', 'pending'].includes(status)) return res.status(400).json({ success: false, message: 'Invalid status' });
    const doc = await GardenerDocument.findOne({ where: { id: req.params.id, user_id: req.params.gardener_id } });
    if (!doc) return res.status(404).json({ success: false, message: 'Document not found' });
    await doc.update({ status, admin_notes });
    res.json({ success: true, message: 'Document status updated', data: doc });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SUBSCRIPTION PAUSE / RESUME ───────────────────────────────────────────────
router.patch('/subscriptions/:id/pause', authenticate, authorize('customer'), async (req, res) => {
  try {
    const { Subscription } = require('../models');
    const sub = await Subscription.findOne({ where: { id: req.params.id, customer_id: req.user.id, status: 'active' } });
    if (!sub) return res.status(404).json({ success: false, message: 'Active subscription not found' });
    await sub.update({ status: 'paused' });
    res.json({ success: true, message: 'Subscription paused', data: sub });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.patch('/subscriptions/:id/resume', authenticate, authorize('customer'), async (req, res) => {
  try {
    const { Subscription } = require('../models');
    const sub = await Subscription.findOne({ where: { id: req.params.id, customer_id: req.user.id, status: 'paused' } });
    if (!sub) return res.status(404).json({ success: false, message: 'Paused subscription not found' });
    await sub.update({ status: 'active' });
    res.json({ success: true, message: 'Subscription resumed', data: sub });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── NOTIFICATIONS MARK ALL READ ───────────────────────────────────────────────
router.put('/notifications/read-all', authenticate, async (req, res) => {
  try {
    const { Notification } = require('../models');
    await Notification.update({ is_read: true, read_at: new Date() }, { where: { user_id: req.user.id, is_read: false } });
    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: SINGLE GARDENER DETAIL ─────────────────────────────────────────────
// Bank/ID/salary fields are masked by scope.maskSensitive for staff without
// staff_sensitive / payroll view (supervisors always masked).
router.get('/admin/gardeners/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('gardener'), async (req, res) => {
  try {
    const { User, GardenerProfile, GardenerZone, Geofence, RewardPenalty, Booking } = require('../models');
    const { Op } = require('sequelize');
    const user = await User.findOne({
      where: { id: req.params.id, role: 'gardener' },
      attributes: { exclude: ['password', 'otp', 'otp_expires_at'] },
      include: [{ model: GardenerProfile, as: 'gardenerProfile' }]
    });
    if (!user) return res.status(404).json({ success: false, message: 'Gardener not found' });
    const zones = await GardenerZone.findAll({ where: { gardener_id: req.params.id }, include: [{ model: Geofence, as: 'geofence' }] });
    const rewards = await RewardPenalty.findAll({ where: { gardener_id: req.params.id }, order: [['created_at', 'DESC']], limit: 10 });
    const recentJobs = await Booking.findAll({ where: { gardener_id: req.params.id }, order: [['created_at', 'DESC']], limit: 5, attributes: ['id', 'booking_number', 'status', 'scheduled_date', 'total_amount', 'rating'] });
    res.json({ success: true, data: { ...user.toJSON(), zones, recentRewards: rewards, recentJobs } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: TOGGLE GARDENER ACTIVE STATUS ─────────────────────────────────────
router.patch('/admin/gardeners/:id/toggle', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { User } = require('../models');
    const user = await User.findOne({ where: { id: req.params.id, role: 'gardener' } });
    if (!user) return res.status(404).json({ success: false, message: 'Gardener not found' });
    // Deactivating: outstanding company tools block it unless forced with a reason.
    if (user.is_active && !await assetCtrl.guardDeactivation(req, res, user.id)) return;
    await user.update({ is_active: !user.is_active });
    res.json({ success: true, message: `Gardener ${user.is_active ? 'activated' : 'deactivated'}`, data: { is_active: user.is_active } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: GARDENER ZONE ASSIGNMENT ──────────────────────────────────────────
router.get('/admin/gardeners/:id/zones', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('gardener'), async (req, res) => {
  try {
    const { GardenerZone, Geofence } = require('../models');
    const zones = await GardenerZone.findAll({ where: { gardener_id: req.params.id }, include: [{ model: Geofence, as: 'geofence' }] });
    res.json({ success: true, data: zones });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.post('/admin/gardeners/:id/zones', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { GardenerZone } = require('../models');
    const { zone_id } = req.body;
    const existing = await GardenerZone.findOne({ where: { gardener_id: req.params.id, zone_id } });
    if (existing) return res.status(400).json({ success: false, message: 'Zone already assigned' });
    const gz = await GardenerZone.create({ gardener_id: req.params.id, zone_id });
    res.status(201).json({ success: true, message: 'Zone assigned', data: gz });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.delete('/admin/gardeners/:id/zones/:zone_id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { GardenerZone } = require('../models');
    await GardenerZone.destroy({ where: { gardener_id: req.params.id, zone_id: req.params.zone_id } });
    res.json({ success: true, message: 'Zone removed from gardener' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: PRICE HIKE LOGS ─────────────────────────────────────────────────────
router.get('/admin/price-hike/logs', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { PriceHikeLog, ServiceZone, ServicePlan, User } = require('../models');
    const { page = 1, limit = 20 } = req.query;
    const { count, rows } = await PriceHikeLog.findAndCountAll({
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit
    });
    res.json({ success: true, data: { logs: rows, total: count, page: parseInt(page) } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SUPERVISOR: TEAM GARDENERS ────────────────────────────────────────────────
router.get('/supervisor/gardeners', authenticate, authorize('supervisor', 'admin'), async (req, res) => {
  try {
    const { GardenerProfile, User } = require('../models');
    const supervisorId = req.user.role === 'admin' ? (req.query.supervisor_id || req.user.id) : req.user.id;
    const gardeners = await GardenerProfile.findAll({
      where: { supervisor_id: supervisorId },
      include: [{ model: User, as: 'user', attributes: { exclude: ['password', 'otp', 'otp_expires_at'] } }],
      order: [[{ model: User, as: 'user' }, 'name', 'ASC']]
    });
    res.json({ success: true, data: gardeners });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SUPERVISOR: INDIVIDUAL GARDENER PERFORMANCE ───────────────────────────────
router.get('/supervisor/gardeners/:id/performance', authenticate, authorize('supervisor', 'admin'), async (req, res) => {
  try {
    const { GardenerProfile, Booking, RewardPenalty, User } = require('../models');
    const { Op } = require('sequelize');
    const moment = require('moment');
    const { period = '30' } = req.query;
    const since = moment().subtract(parseInt(period), 'days').toDate();

    const profile = await GardenerProfile.findOne({
      where: { user_id: req.params.id },
      include: [{ model: User, as: 'user', attributes: ['id', 'name', 'phone', 'city'] }]
    });
    if (!profile) return res.status(404).json({ success: false, message: 'Gardener not found' });

    // Verify supervisor owns this gardener (skip for admin)
    if (req.user.role === 'supervisor' && profile.supervisor_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const [allJobs, completedJobs, cancelledJobs, rewards, penalties] = await Promise.all([
      Booking.count({ where: { gardener_id: req.params.id, created_at: { [Op.gte]: since } } }),
      Booking.count({ where: { gardener_id: req.params.id, status: 'completed', created_at: { [Op.gte]: since } } }),
      Booking.count({ where: { gardener_id: req.params.id, status: 'cancelled', created_at: { [Op.gte]: since } } }),
      RewardPenalty.sum('amount', { where: { gardener_id: req.params.id, type: 'reward', created_at: { [Op.gte]: since } } }),
      RewardPenalty.sum('amount', { where: { gardener_id: req.params.id, type: 'penalty', created_at: { [Op.gte]: since } } })
    ]);

    const completionRate = allJobs > 0 ? ((completedJobs / allJobs) * 100).toFixed(1) : 0;
    res.json({
      success: true,
      data: {
        gardener: { ...profile.user.toJSON(), profile: { rating: profile.rating, is_available: profile.is_available, total_jobs: profile.total_jobs, total_earnings: profile.total_earnings } },
        period_days: parseInt(period),
        stats: { allJobs, completedJobs, cancelledJobs, completionRate: parseFloat(completionRate), rewards: rewards || 0, penalties: penalties || 0, net: (rewards || 0) - (penalties || 0) }
      }
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: DELETE ADD-ON ───────────────────────────────────────────────────────
router.delete('/admin/addons/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { AddOnService } = require('../models');
    await AddOnService.update({ is_active: false }, { where: { id: req.params.id } });
    res.json({ success: true, message: 'Add-on deactivated' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── GARDENER: OWN REWARD/PENALTY HISTORY ─────────────────────────────────────
router.get('/gardener/rewards', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { RewardPenalty } = require('../models');
    const { type, page = 1, limit = 20 } = req.query;
    const where = { gardener_id: req.user.id };
    if (type) where.type = type;
    const { count, rows } = await RewardPenalty.findAndCountAll({
      where,
      order: [['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: (page - 1) * limit
    });
    const totalRewards = await RewardPenalty.sum('amount', { where: { gardener_id: req.user.id, type: 'reward' } }) || 0;
    const totalPenalties = await RewardPenalty.sum('amount', { where: { gardener_id: req.user.id, type: 'penalty' } }) || 0;
    res.json({ success: true, data: { items: rows, total: count, page: parseInt(page), summary: { totalRewards, totalPenalties, net: totalRewards - totalPenalties } } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: MANUALLY REASSIGN GARDENER TO BOOKING ─────────────────────────────
// ── ADMIN: CORRECT A BOOKING STATUS ──────────────────────────────────────────
// For fixing mistakes (e.g. a gardener accidentally marking a job failed).
// Unlike the gardener flow this can reopen closed bookings; every correction is
// written to the booking's activity log with the admin as the actor.
router.patch('/admin/bookings/:id/status', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Booking, BookingLog, User } = require('../models');
    const { status, reason } = req.body;
    const VALID = ['pending', 'assigned', 'en_route', 'arrived', 'in_progress', 'completed', 'cancelled', 'failed', 'customer_no_show'];
    if (!VALID.includes(status)) {
      return res.status(400).json({ success: false, message: `status must be one of: ${VALID.join(', ')}` });
    }
    const booking = await Booking.findByPk(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.status === status) {
      return res.status(400).json({ success: false, message: `Booking is already '${status}'` });
    }
    if (['assigned', 'en_route', 'arrived', 'in_progress'].includes(status) && !booking.gardener_id) {
      return res.status(400).json({ success: false, message: 'No gardener on this booking — use Reassign to pick one' });
    }

    const oldStatus = booking.status;
    const patch = { status };
    if (status === 'completed' && !booking.completed_at) patch.completed_at = new Date();
    await booking.update(patch);
    // Cancelled by ops: store products bought with the visit go back to stock.
    if (status === 'cancelled') {
      require('../services/bookingPricing.service').releaseBookingProducts(booking.id)
        .catch((e) => console.error('[booking] product stock release failed:', e.message));
    }

    // Activity log — event_type enum lacks 'pending', so corrections to
    // pending are recorded as 'created'; everything else maps 1:1.
    try {
      await BookingLog.create({
        booking_id: booking.id,
        event_type: status === 'customer_no_show' ? 'failed' : (VALID.includes(status) && status !== 'pending' ? status : 'created'),
        actor_id: req.user.id, actor_role: req.user.role,
        meta: { corrected_from: oldStatus, corrected_to: status },
        description: `Status corrected by ${req.user.name || req.user.role} (${req.user.role}): ${oldStatus} → ${status}${reason ? ` (${reason})` : ''}`,
      });
    } catch (e) { console.error('status-correction log failed:', e.message); }

    // Reopened job? Let the gardener know it's back on their list (best-effort).
    if (['completed', 'cancelled', 'failed'].includes(oldStatus) && ['assigned', 'en_route', 'arrived', 'in_progress'].includes(status) && booking.gardener_id) {
      try {
        const g = await User.findByPk(booking.gardener_id);
        if (g?.fcm_token) {
          const { notify } = require('../services/push.service');
          await notify.newJobAssigned(g.fcm_token, booking.booking_number, booking.service_address, booking.scheduled_date);
        }
      } catch (e) { console.error('status-correction push failed:', e.message); }
    }

    res.json({ success: true, message: `Status corrected: ${oldStatus} → ${status}` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// RBAC: 'dispatch' module (ROUTE_RULES) — sales cannot reassign. Supervisors:
// booking in scope and the new gardener in their team.
router.patch('/admin/bookings/:id/reassign', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('booking'), scope.guardBodyGardener('gardener_id'), async (req, res) => {
  try {
    const { Booking, User, GardenerProfile } = require('../models');
    const { gardener_id, reason } = req.body;
    if (!gardener_id) return res.status(400).json({ success: false, message: 'gardener_id is required' });

    const booking = await Booking.findByPk(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (['completed', 'cancelled', 'failed'].includes(booking.status)) {
      return res.status(400).json({ success: false, message: 'Cannot reassign a closed booking' });
    }

    const gardener = await User.findOne({ where: { id: gardener_id, role: 'gardener', is_active: true, is_approved: true } });
    if (!gardener) return res.status(404).json({ success: false, message: 'Gardener not found or inactive' });

    const oldGardenerId = booking.gardener_id;
    await booking.update({ gardener_id, status: 'assigned', assigned_at: new Date(), reassignment_reason: reason || 'Manual reassignment by admin' });

    // If the wave dispatch engine had offers out for this booking, pull them
    // back — ops assignment wins ("Job no longer available" to the rest).
    require('../services/dispatch.service').revokeOpenOffers(booking.id, { manual: true })
      .catch(e => console.error('[dispatch] revoke on manual assign failed:', e.message));

    // Notify gardeners via Push & WhatsApp
    const { sendWhatsApp } = require('../services/otp.service');
    const { notify } = require('../services/push.service');

    // Notify new gardener
    await sendWhatsApp(gardener.phone, `🌿 *GharKaMali*\nHello ${gardener.name}, a booking (${booking.booking_number}) has been assigned to you for ${booking.scheduled_date} at ${booking.scheduled_time || 'morning'}. Please check your app.`);
    if (gardener.fcm_token) {
      await notify.newJobAssigned(gardener.fcm_token, booking.booking_number, booking.service_address, booking.scheduled_date);
    }

    // Notify old gardener if reassigned away
    if (oldGardenerId && oldGardenerId !== gardener_id) {
      const oldG = await User.findByPk(oldGardenerId);
      if (oldG?.fcm_token) {
        await notify.jobCancelled(oldG.fcm_token, booking.booking_number, 'Job has been reassigned to another gardener.');
      }
    }

    res.json({ success: true, message: `Booking reassigned to ${gardener.name}`, data: { booking_id: booking.id, old_gardener_id: oldGardenerId, new_gardener_id: gardener_id } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN: SINGLE CUSTOMER DETAIL ─────────────────────────────────────────────
router.get('/admin/customers/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('customer'), async (req, res) => {
  try {
    const { User, Booking, Subscription, ServicePlan, Payment, Order, OrderItem, Product, Wishlist, sequelize } = require('../models');
    const { Op } = require('sequelize');

    const customer = await User.findOne({
      where: { id: req.params.id, role: 'customer' },
      attributes: { exclude: ['password', 'otp', 'otp_expires_at'] }
    });
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

    const [bookings, subscriptions, payments, stats, orders, wishlist] = await Promise.all([
      Booking.findAll({
        where: { customer_id: req.params.id },
        order: [['created_at', 'DESC']],
        limit: 10,
        attributes: ['id', 'booking_number', 'status', 'scheduled_date', 'total_amount', 'rating', 'created_at']
      }),
      Subscription.findAll({
        where: { customer_id: req.params.id },
        include: [
          { model: ServicePlan, as: 'plan', attributes: ['name', 'duration_days', 'visits_per_month'] },
          {
            model: Booking, as: 'bookings', separate: true, order: [['scheduled_date', 'DESC']],
            attributes: ['id', 'booking_number', 'status', 'scheduled_date', 'scheduled_time', 'completed_at', 'total_amount', 'rating', 'gardener_id'],
            include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }]
          }
        ],
        order: [['created_at', 'DESC']]
      }),
      Payment.findAll({
        where: { user_id: req.params.id },
        order: [['created_at', 'DESC']],
        limit: 10,
        attributes: ['id', 'txn_id', 'amount', 'status', 'payment_for', 'created_at']
      }),
      // Stats — total_spent counts money actually PAID across every channel
      // (direct bookings + subscription plans + shop orders); subscription
      // visit bookings are excluded so plan money isn't double-counted.
      // Same definition as the customers-list column in admin.controller.
      sequelize.query(`SELECT
          (SELECT COUNT(*) FROM bookings WHERE customer_id = :cid) AS total_bookings,
          (SELECT AVG(rating) FROM bookings WHERE customer_id = :cid AND rating IS NOT NULL) AS avg_rating,
          (
            (SELECT COALESCE(SUM(total_amount),0) FROM bookings WHERE customer_id = :cid AND subscription_id IS NULL AND payment_status = 'paid')
            + (SELECT COALESCE(SUM(amount_paid),0) FROM subscriptions WHERE customer_id = :cid)
            + (SELECT COALESCE(SUM(total_amount),0) FROM orders WHERE customer_id = :cid AND payment_status = 'paid')
          ) AS total_spent
        `, { replacements: { cid: req.params.id }, type: require('sequelize').QueryTypes.SELECT }),
      // Shop (plant store) orders — shown in the admin customer profile with a
      // per-order invoice download.
      Order.findAll({
        where: { customer_id: req.params.id },
        order: [['created_at', 'DESC']],
        attributes: ['id', 'order_number', 'status', 'payment_status', 'total_amount', 'discount_amount', 'coupon_code', 'created_at'],
        include: [{
          model: OrderItem, as: 'items', attributes: ['id', 'quantity', 'price'],
          include: [{ model: Product, as: 'product', attributes: ['name'] }]
        }]
      }),
      // Wishlist — what this customer has saved in the shop (demand signal).
      Wishlist.findAll({
        where: { user_id: req.params.id },
        order: [['created_at', 'DESC']],
        attributes: ['id', 'product_id', 'created_at'],
        include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'price', 'is_active'] }]
      })
    ]);

    res.json({
      success: true,
      data: {
        customer,
        recentBookings: bookings,
        subscriptions,
        orders,
        recentPayments: payments,
        wishlist,
        stats: stats[0] || { total_bookings: 0, total_spent: 0, avg_rating: null }
      }
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── BOOKING LOGS TIMELINE ─────────────────────────────────────────────────────
router.get('/admin/bookings/:id/logs', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('booking'), async (req, res) => {
  try {
    const { BookingLog, User } = require('../models');
    const logs = await BookingLog.findAll({
      where: { booking_id: req.params.id },
      include: [{ model: User, as: 'actor', attributes: ['id', 'name', 'role'] }],
      order: [['created_at', 'ASC']]
    });
    res.json({ success: true, data: logs });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── TIP FEATURE (legacy wallet flow — RETIRED) ────────────────────────────────
// Tips are ONLINE-ONLY through the payment gateway now (POST /tips →
// /tips/verify). The old wallet-deduction tip is gone by design: a tip counts
// only after server-side gateway verification, and GharKaMali pays gardeners
// later through audited payouts, not instant wallet credits.
router.post('/bookings/:id/tip', authenticate, authorize('customer'), (req, res) => {
  res.status(410).json({ success: false, message: 'Wallet tips are discontinued — please update the app and tip online via the new flow' });
});

// ── GARDENER WITHDRAWAL ───────────────────────────────────────────────────────
router.post('/gardener/withdraw', authenticate, authorize('gardener'), (req, res) => {
  // Retired 16 Dec 2026: gardeners are paid monthly from the earnings ledger
  // (statement on the 4th, paid by the 7th). On-demand withdrawals against
  // the old customer-price total are no longer possible.
  res.status(410).json({ success: false, message: 'Withdrawals are discontinued — your pay is settled monthly. See Earnings → Statements.' });
});
router.get('/gardener/withdrawals', authenticate, authorize('gardener'), async (req, res) => {
  try {
    const { WithdrawalRequest } = require('../models');
    const requests = await WithdrawalRequest.findAll({
      where: { gardener_id: req.user.id },
      order: [['created_at', 'DESC']]
    });
    res.json({ success: true, data: requests });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/withdrawals', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { WithdrawalRequest, User } = require('../models');
    const { status, page = 1, limit = 20 } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    if (status) where.status = status;
    const { count, rows } = await WithdrawalRequest.findAndCountAll({
      where,
      include: [
        { model: User, as: 'gardener', attributes: ['id', 'name', 'phone', 'city'] },
        { model: User, as: 'processor', attributes: ['id', 'name'] }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit), offset: (page - 1) * limit
    });
    res.json({ success: true, data: { requests: rows, total: count } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/admin/withdrawals/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { WithdrawalRequest, GardenerProfile } = require('../models');
    const { status, admin_notes } = req.body;
    const request = await WithdrawalRequest.findByPk(req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (request.status !== 'pending') return res.status(400).json({ success: false, message: 'Request already processed' });

    const updates = { status, admin_notes, processed_by: req.user.id };
    if (status === 'processed') {
      updates.processed_at = new Date();
      // Deduct from total earnings and pending earnings
      await GardenerProfile.decrement({ total_earnings: request.amount, pending_earnings: request.amount }, { where: { user_id: request.gardener_id } });
    } else if (status === 'rejected') {
      // Release pending earnings
      await GardenerProfile.decrement({ pending_earnings: request.amount }, { where: { user_id: request.gardener_id } });
    }

    await request.update(updates);
    res.json({ success: true, message: `Withdrawal ${status}`, data: request });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── REVIEWS MANAGEMENT ────────────────────────────────────────────────────────
router.get('/reviews', async (req, res) => {
  try {
    const { Review, User } = require('../models');
    const { status = 'approved', page = 1, limit = 20 } = req.query;
    const { count, rows } = await Review.findAndCountAll({
      where: { status },
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'city', 'profile_image'] }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit), offset: (page - 1) * limit
    });
    res.json({ success: true, data: { reviews: rows, total: count } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.post('/bookings/:id/review', authenticate, authorize('customer'), validate(V.review.create), async (req, res) => {
  try {
    const { Review, Booking } = require('../models');
    const { rating, comment } = req.body;
    if (!rating || rating < 1 || rating > 5) return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });

    const booking = await Booking.findOne({ where: { id: req.params.id, customer_id: req.user.id, status: 'completed' } });
    if (!booking) return res.status(404).json({ success: false, message: 'Completed booking not found' });

    const existing = await Review.findOne({ where: { booking_id: booking.id, customer_id: req.user.id } });
    if (existing) return res.status(400).json({ success: false, message: 'Review already submitted for this booking' });

    const review = await Review.create({
      customer_id: req.user.id,
      booking_id: booking.id,
      gardener_id: booking.gardener_id,
      geofence_id: req.body.geofence_id || booking.geofence_id,
      rating,
      comment
    });
    res.status(201).json({ success: true, message: 'Review submitted for approval', data: review });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/reviews', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Review, User, Booking } = require('../models');
    const { status, page = 1, limit = 20 } = req.query;
    const where = { ...dateRangeWhere(req.query) };
    if (status) where.status = status;
    const { count, rows } = await Review.findAndCountAll({
      where,
      include: [
        { model: User, as: 'customer', attributes: ['id', 'name', 'phone', 'city'] },
        { model: User, as: 'gardener', attributes: ['id', 'name'] },
        { model: Booking, as: 'booking', attributes: ['id', 'booking_number'] }
      ],
      order: [['created_at', 'DESC']],
      limit: parseInt(limit), offset: (page - 1) * limit
    });
    res.json({ success: true, data: { reviews: rows, total: count } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/admin/reviews/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { Review } = require('../models');
    const { status, admin_notes } = req.body;
    await Review.update({ status, admin_notes }, { where: { id: req.params.id } });
    const review = await Review.findByPk(req.params.id);
    res.json({ success: true, message: `Review ${status}`, data: review });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN GLOBAL SEARCH ───────────────────────────────────────────────────────
router.get('/admin/search', authenticate, authorize('admin', 'supervisor'), async (req, res) => {
  try {
    const { User, Booking, Order } = require('../models');
    const { Op } = require('sequelize');
    const { q } = req.query;
    if (!q || q.length < 2) return res.status(400).json({ success: false, message: 'Search query must be at least 2 characters' });

    const searchTerm = `%${q}%`;
    // Each result group is limited to what the caller may view: supervisors get
    // their team / in-scope bookings & customers and no shop orders; panel roles
    // get only the groups whose module they can view.
    const sc = await scope.supervisorScope(req);
    const matrix = await rbac.getMatrix();
    const may = (m) => rbac.can(req.user, m, 'view', matrix);
    const none = Promise.resolve([]);
    const custWhere = { role: 'customer', [Op.or]: [{ name: { [Op.like]: searchTerm } }, { phone: { [Op.like]: searchTerm } }, { email: { [Op.like]: searchTerm } }] };
    const gardWhere = { role: 'gardener', [Op.or]: [{ name: { [Op.like]: searchTerm } }, { phone: { [Op.like]: searchTerm } }] };
    const bookWhere = { booking_number: { [Op.like]: searchTerm } };
    if (sc) {
      custWhere.id = { [Op.in]: [...(await scope.customerIds(sc)), 0] };
      gardWhere.id = { [Op.in]: [...sc.gardenerIds, 0] };
      bookWhere[Op.and] = [scope.bookingWhere(sc)];
    }
    const [customers, gardeners, bookings, orders] = await Promise.all([
      may('customers') ? User.findAll({ where: custWhere, attributes: ['id', 'name', 'phone', 'city'], limit: 5 }) : none,
      may('staff') ? User.findAll({ where: gardWhere, attributes: ['id', 'name', 'phone', 'city'], limit: 5 }) : none,
      may('bookings') ? Booking.findAll({ where: bookWhere, attributes: ['id', 'booking_number', 'status', 'scheduled_date'], limit: 5 }) : none,
      (!sc && may('shop')) ? Order.findAll({ where: { [Op.or]: [{ order_number: { [Op.like]: searchTerm } }] }, attributes: ['id', 'order_number', 'status', 'total_amount'], limit: 5 }) : none,
    ]);

    res.json({
      success: true,
      data: { customers, gardeners, bookings, orders, total: customers.length + gardeners.length + bookings.length + orders.length }
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── ADMIN EXPORT REPORTS (CSV) ────────────────────────────────────────────────
router.get('/admin/reports/export', authenticate, authorize('admin'), async (req, res) => {
  try {
    const db = require('../config/database');
    const { type = 'bookings', format = 'csv' } = req.query;
    // analytics:export (which routes here) must not unlock data the role can't
    // otherwise view: each report type also needs its own module's export right.
    const REPORT_MODULE = { bookings: 'bookings', orders: 'shop', earnings: 'payroll', customers: 'customers', visits: 'operations' };
    if (REPORT_MODULE[type] && !(await rbac.userCan(req.user, REPORT_MODULE[type], 'export'))) {
      return res.status(403).json({ success: false, message: `You need ${REPORT_MODULE[type]}:export for the ${type} report` });
    }
    req.auditExport = { module: REPORT_MODULE[type] || 'analytics', report: type };
    // Visit reports: duration, travel KM, checklist completion, photo counts,
    // plant health and flags (CSV or XLSX; same filters as GET /admin/visits).
    if (type === 'visits') return require('../controllers/visitOps.controller').exportVisits(req, res);

    let query = '';
    let filename = '';
    switch (type) {
      case 'bookings':
        query = `SELECT b.id, b.booking_number, b.status, b.scheduled_date, b.scheduled_time,
          b.total_amount, b.payment_status, b.plant_count, b.service_address,
          c.name as customer_name, c.phone as customer_phone,
          g.name as gardener_name, b.created_at, b.completed_at
          FROM bookings b
          LEFT JOIN users c ON b.customer_id = c.id
          LEFT JOIN users g ON b.gardener_id = g.id
          ORDER BY b.created_at DESC`;
        filename = 'bookings_report';
        break;
      case 'orders':
        query = `SELECT o.id, o.order_number, o.status, o.payment_status, o.total_amount,
          o.shipping_address, o.shipping_city, o.tracking_number,
          u.name as customer_name, u.phone as customer_phone, o.created_at
          FROM orders o LEFT JOIN users u ON o.customer_id = u.id
          ORDER BY o.created_at DESC`;
        filename = 'orders_report';
        break;
      case 'earnings':
        query = `SELECT u.id, u.name, u.phone, u.city,
          gp.total_earnings, gp.pending_earnings, gp.completed_jobs, gp.total_jobs, gp.rating
          FROM users u JOIN gardener_profiles gp ON u.id = gp.user_id
          WHERE u.role='gardener' ORDER BY gp.total_earnings DESC`;
        filename = 'gardener_earnings';
        break;
      case 'customers':
        query = `SELECT id, name, phone, email, city, state, wallet_balance, total_spent, created_at
          FROM users WHERE role='customer' ORDER BY created_at DESC`;
        filename = 'customers_report';
        break;
      default:
        return res.status(400).json({ success: false, message: 'Invalid report type. Use: bookings, orders, earnings, customers, visits' });
    }

    const rows = await db.query(query, { type: db.QueryTypes.SELECT });
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'No data found' });

    // Generate CSV
    const headers = Object.keys(rows[0]);
    const csvLines = [headers.join(',')];
    for (const row of rows) {
      csvLines.push(headers.map(h => {
        const val = row[h] !== null && row[h] !== undefined ? String(row[h]).replace(/"/g, '""') : '';
        return `"${val}"`;
      }).join(','));
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}_${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csvLines.join('\n'));
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SOCIAL PROOF ──────────────────────────────────────────────────────────────
router.get('/social-proof', async (req, res) => {
  try {
    const { SystemSetting } = require('../models');
    const db = require('../config/database');

    // Check if social proof is enabled
    const setting = await SystemSetting.findOne({ where: { key: 'social_proof_enabled' } });
    if (setting && setting.value === 'false') {
      return res.json({ success: true, data: { enabled: false, items: [] } });
    }

    // Get config settings
    const [intervalSetting, delaySetting, durationSetting, maxItemsSetting, bookingTemplateSetting, visitorTemplateSetting, visitorBaseSetting] = await Promise.all([
      SystemSetting.findOne({ where: { key: 'social_proof_interval' } }),
      SystemSetting.findOne({ where: { key: 'social_proof_delay' } }),
      SystemSetting.findOne({ where: { key: 'social_proof_duration' } }),
      SystemSetting.findOne({ where: { key: 'social_proof_max_items' } }),
      SystemSetting.findOne({ where: { key: 'social_proof_booking_template' } }),
      SystemSetting.findOne({ where: { key: 'social_proof_visitor_template' } }),
      SystemSetting.findOne({ where: { key: 'social_proof_visitor_base' } }),
    ]);

    const interval = intervalSetting ? parseInt(intervalSetting.value) || 8000 : 8000;
    const delay = delaySetting ? parseInt(delaySetting.value) || 5000 : 5000;
    const duration = durationSetting ? parseInt(durationSetting.value) || 5000 : 5000;
    const maxItems = maxItemsSetting ? parseInt(maxItemsSetting.value) || 10 : 10;
    const bookingTemplate = bookingTemplateSetting ? bookingTemplateSetting.value : '{name} from {city} just booked {service}';
    const visitorTemplate = visitorTemplateSetting ? visitorTemplateSetting.value : '{count} people are viewing this page right now';
    const visitorBase = visitorBaseSetting ? parseInt(visitorBaseSetting.value) || 0 : 1000;

    // Live visitor count: a smooth, plausibly-random figure that stays within
    // [350, 700]. It's a CONTINUOUS function of time (layered sine waves), so it
    // drifts gently and never jumps (e.g. 700 → 400) no matter how often it's
    // polled. A tiny per-request jitter keeps it changing on every load.
    const _t = Date.now() / 1000;
    const _wave = Math.sin(_t / 290) * 0.55 + Math.sin(_t / 127) * 0.30 + Math.sin(_t / 47) * 0.15; // ~[-1, 1]
    const _jitter = (Math.random() - 0.5) * 4; // ±2
    let liveVisitorCount = Math.round(525 + 175 * _wave + _jitter);
    liveVisitorCount = Math.max(350, Math.min(700, liveVisitorCount));

    // Fetch recent bookings
    const rows = await db.query(`
      SELECT 
        SUBSTRING_INDEX(u.name, ' ', 1) as first_name,
        u.city,
        COALESCE(sp.name, 'Gardening Visit') as service,
        b.status,
        b.created_at,
        TIMESTAMPDIFF(MINUTE, b.created_at, NOW()) as mins_ago,
        TIMESTAMPDIFF(HOUR, b.created_at, NOW()) as hours_ago
      FROM bookings b
      JOIN users u ON b.customer_id = u.id
      LEFT JOIN subscriptions sub ON b.subscription_id = sub.id
      LEFT JOIN service_plans sp ON sub.plan_id = sp.id
      WHERE b.status IN ('completed','assigned','in_progress','en_route')
        AND u.city IS NOT NULL AND u.city != ''
        AND b.created_at >= DATE_SUB(NOW(), INTERVAL 72 HOUR)
      ORDER BY b.created_at DESC
      LIMIT :limit
    `, {
      replacements: { limit: maxItems },
      type: db.QueryTypes.SELECT
    });

    const items = rows.map(r => {
      let timeAgo;
      if (r.mins_ago < 2) timeAgo = 'just now';
      else if (r.mins_ago < 60) timeAgo = `${r.mins_ago}m ago`;
      else if (r.hours_ago < 24) timeAgo = `${r.hours_ago}h ago`;
      else timeAgo = 'yesterday';

      // Format message
      let message = bookingTemplate
        .replace('{name}', r.first_name || 'Someone')
        .replace('{city}', r.city)
        .replace('{service}', r.service)
        .replace('{time}', timeAgo);

      return {
        type: 'booking',
        message,
        time_ago: timeAgo,
        data: {
          name: r.first_name,
          city: r.city,
          service: r.service
        }
      };
    });

    // Add visitor count notification if template is set
    if (visitorTemplate && visitorTemplate.trim() !== '') {
      const liveCountStr = liveVisitorCount.toLocaleString('en-IN');
      // If the saved template still has no {count} tag, fall back to a message
      // that includes the live number so it always reflects real growth.
      const visitorMessage = visitorTemplate.includes('{count}')
        ? visitorTemplate.replace('{count}', liveCountStr)
        : `${liveCountStr} people are viewing this page right now`;
      items.push({
        type: 'visitor',
        message: visitorMessage,
        time_ago: 'live'
      });
    }

    res.json({
      success: true,
      data: {
        enabled: true,
        interval,
        delay,
        duration,
        items: items.sort(() => Math.random() - 0.5) // Randomize order for variety
      }
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── CONTACT FORM ──────────────────────────────────────────────────────────────
router.post('/contact', async (req, res) => {
  try {
    const { ContactMessage } = require('../models');
    const { name, email, phone, message, geofence_id } = req.body;
    if (!name || !message) return res.status(400).json({ success: false, message: 'Name and message are required' });
    const msg = await ContactMessage.create({ name, email, phone, message, geofence_id });
    res.status(201).json({ success: true, message: 'Message received! We will get back to you soon.', data: { id: msg.id } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/contacts', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { ContactMessage } = require('../models');
    const { page = 1, limit = 20 } = req.query;
    const { count, rows } = await ContactMessage.findAndCountAll({
      where: { ...dateRangeWhere(req.query) },
      order: [['created_at', 'DESC']],
      limit: parseInt(limit), offset: (page - 1) * limit
    });
    res.json({ success: true, data: { messages: rows, total: count } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SYSTEM SETTINGS ───────────────────────────────────────────────────────────
router.get('/settings/:key', async (req, res) => {
  try {
    const { SystemSetting } = require('../models');
    const setting = await SystemSetting.findOne({ where: { key: req.params.key } });
    res.json({ success: true, data: setting ? setting.value : null });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.get('/admin/settings', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { SystemSetting } = require('../models');
    const settings = await SystemSetting.findAll({ order: [['key', 'ASC']] });
    res.json({ success: true, data: settings });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/admin/settings/:key', authenticate, authorize('admin'), validate(V.admin.setting), async (req, res) => {
  try {
    const { SystemSetting } = require('../models');
    const { value } = req.body;
    const [setting, created] = await SystemSetting.findOrCreate({
      where: { key: req.params.key },
      defaults: { value, updated_by: req.user.id }
    });
    if (!created) await setting.update({ value, updated_by: req.user.id });
    res.json({ success: true, message: `Setting '${req.params.key}' updated`, data: setting });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SHOP ORDER TRACKING ENHANCEMENT ──────────────────────────────────────────
router.put('/admin/shop/orders/:id/tracking', authenticate, authorize('admin', 'supervisor'), async (req, res) => {
  try {
    const { Order } = require('../models');
    const { tracking_number, tracking_url, status } = req.body;
    const updates = {};
    if (tracking_number !== undefined) updates.tracking_number = tracking_number;
    if (tracking_url !== undefined) updates.tracking_url = tracking_url;
    if (status) updates.status = status;
    await Order.update(updates, { where: { id: req.params.id } });
    const order = await Order.findByPk(req.params.id);
    res.json({ success: true, message: 'Order tracking updated', data: order });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── LOCATION-BASED PRODUCT AVAILABILITY ──────────────────────────────────────
router.get('/admin/product-zone-prices', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { ProductZonePrice, Product, Geofence } = require('../models');
    const prices = await ProductZonePrice.findAll({
      include: [
        { model: Product, as: 'product', attributes: ['id', 'name', 'price'] },
        { model: Geofence, as: 'zone', attributes: ['id', 'name', 'city'] }
      ],
      order: [['product_id', 'ASC'], ['geofence_id', 'ASC']]
    });
    res.json({ success: true, data: prices });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.post('/admin/product-zone-prices', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { ProductZonePrice } = require('../models');
    const { product_id, geofence_id, price, mrp, is_available } = req.body;
    const [pzp, created] = await ProductZonePrice.findOrCreate({
      where: { product_id, geofence_id },
      defaults: { price, mrp, is_available: is_available !== false }
    });
    if (!created) await pzp.update({ price, mrp, is_available: is_available !== false });
    res.json({ success: true, data: pzp });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.delete('/admin/product-zone-prices/:id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { ProductZonePrice } = require('../models');
    await ProductZonePrice.destroy({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Zone price removed' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── SUPERVISOR-GARDENER ASSIGNMENT ───────────────────────────────────────────
router.post('/admin/supervisors/:id/gardeners', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { GardenerProfile, User } = require('../models');
    const { gardener_ids } = req.body; // Array of gardener user IDs to assign
    if (!Array.isArray(gardener_ids)) return res.status(400).json({ success: false, message: 'gardener_ids must be an array' });

    // Verify supervisor exists
    const supervisor = await User.findOne({ where: { id: req.params.id, role: 'supervisor' } });
    if (!supervisor) return res.status(404).json({ success: false, message: 'Supervisor not found' });

    const { Op } = require('sequelize');
    // Assign gardeners to this supervisor
    await GardenerProfile.update({ supervisor_id: parseInt(req.params.id) }, { where: { user_id: { [Op.in]: gardener_ids } } });

    res.json({ success: true, message: `${gardener_ids.length} gardener(s) assigned to ${supervisor.name}` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.delete('/admin/supervisors/:id/gardeners/:gardener_id', authenticate, authorize('admin'), async (req, res) => {
  try {
    const { GardenerProfile } = require('../models');
    await GardenerProfile.update({ supervisor_id: null }, { where: { user_id: req.params.gardener_id, supervisor_id: req.params.id } });
    res.json({ success: true, message: 'Gardener removed from supervisor' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── FIELD-SERVICE MVP (gardener app: visit docs, leads, escalations, attendance) ──
// Gardener
router.get('/gardener/checklist', authenticate, authorize('gardener'), fieldCtrl.getChecklist);
router.post('/gardener/visits/:bookingId/photos', authenticate, authorize('gardener'), uploadVisit.single('photo'), fieldCtrl.uploadVisitPhoto);
router.get('/gardener/visits/:bookingId/report', authenticate, authorize('gardener'), fieldCtrl.getVisitReport);
router.post('/gardener/visits/:bookingId/health', authenticate, authorize('gardener'), fieldCtrl.createHealthReport);
router.post('/gardener/visits/:bookingId/materials', authenticate, authorize('gardener'), fieldCtrl.addMaterials);
// Edit / remove entries until the report locks at completion.
router.patch('/gardener/visits/:bookingId/photos/:photoId', authenticate, authorize('gardener'), fieldCtrl.updateVisitPhoto);
router.delete('/gardener/visits/:bookingId/photos/:photoId', authenticate, authorize('gardener'), fieldCtrl.deleteVisitPhoto);
router.patch('/gardener/visits/:bookingId/health/:id', authenticate, authorize('gardener'), fieldCtrl.updateHealthReport);
router.delete('/gardener/visits/:bookingId/health/:id', authenticate, authorize('gardener'), fieldCtrl.deleteHealthReport);
router.patch('/gardener/visits/:bookingId/materials/:id', authenticate, authorize('gardener'), fieldCtrl.updateMaterial);
router.delete('/gardener/visits/:bookingId/materials/:id', authenticate, authorize('gardener'), fieldCtrl.deleteMaterial);
router.put('/gardener/available-days', authenticate, authorize('gardener'), fieldCtrl.changeAvailableDays);
router.post('/gardener/leads', authenticate, authorize('gardener'), fieldCtrl.createLead);
router.get('/gardener/leads', authenticate, authorize('gardener'), fieldCtrl.getMyLeads);
router.post('/gardener/escalations', authenticate, authorize('gardener'), uploadVisit.single('photo'), fieldCtrl.createEscalation);
router.post('/gardener/attendance/checkin', authenticate, authorize('gardener'), fieldCtrl.checkin);
router.post('/gardener/attendance/checkout', authenticate, authorize('gardener'), fieldCtrl.checkout);
router.get('/gardener/attendance/today', authenticate, authorize('gardener'), fieldCtrl.getTodayAttendance);
router.get('/gardener/attendance', authenticate, authorize('gardener'), fieldCtrl.getMyAttendance);
router.post('/gardener/leaves', authenticate, authorize('gardener'), fieldCtrl.createLeave);
router.get('/gardener/leaves', authenticate, authorize('gardener'), fieldCtrl.getMyLeaves);
router.get('/gardener/supervisor', authenticate, authorize('gardener'), fieldCtrl.getMySupervisor);

// Admin / supervisor review
// Gardener-raised service leads. This list used to be a SECOND `GET /admin/leads`
// that was shadowed by the sales-lead list above and so never reachable — it now
// lives at /admin/field-leads (RBAC module 'operations'). Review is PUT
// /admin/field-leads/:id; PUT /admin/leads/:id stays as an alias (no sales-lead
// PUT exists) and is gated as operations:approve in rbac ROUTE_RULES.
const teamGardenerRow = (x, sc) => sc.gardenerSet.has(Number(x.gardener_id));
router.get('/admin/field-leads', authenticate, authorize('admin', 'supervisor'), scope.filterList(scope.at('data'), teamGardenerRow), fieldCtrl.adminGetLeads);
router.put('/admin/field-leads/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('serviceLead'), fieldCtrl.adminReviewLead);
router.put('/admin/leads/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('serviceLead'), fieldCtrl.adminReviewLead);
router.get('/admin/escalations', authenticate, authorize('admin', 'supervisor'), scope.filterList(scope.at('data'), teamGardenerRow), fieldCtrl.adminGetEscalations);
router.put('/admin/escalations/:id/resolve', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('escalation'), fieldCtrl.adminResolveEscalation);
router.get('/admin/attendance', authenticate, authorize('admin', 'supervisor'), fieldCtrl.adminGetAttendance);
router.post('/admin/attendance', authenticate, authorize('admin', 'supervisor'), fieldCtrl.adminCreateAttendance);
router.patch('/admin/attendance/:id', authenticate, authorize('admin', 'supervisor'), fieldCtrl.adminCorrectAttendance);
router.get('/admin/leaves', authenticate, authorize('admin', 'supervisor'), fieldCtrl.adminGetLeaves);
router.put('/admin/leaves/:id', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('leave'), fieldCtrl.adminReviewLeave);
router.get('/admin/checklist-templates', authenticate, authorize('admin', 'supervisor'), fieldCtrl.adminGetChecklistTemplates);
router.put('/admin/checklist-templates/:service_type', authenticate, authorize('admin', 'supervisor'), fieldCtrl.adminUpdateChecklistTemplate);
router.get('/admin/visits/:bookingId/report', authenticate, authorize('admin', 'supervisor'), scope.guardEntity('booking', 'bookingId'), fieldCtrl.adminGetVisitReport);
