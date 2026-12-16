require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 3000;

// Trust the first proxy hop (nginx / load balancer) so req.ip resolves to the
// real client instead of the proxy. This makes rate-limiting key per-client and
// prevents a spoofed X-Forwarded-For from inflating the visitor count.
app.set('trust proxy', 1);

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────
// Disable CSP for Swagger UI (helmet blocks its inline scripts by default)
app.use('/api-docs', (req, res, next) => {
  res.setHeader('Content-Security-Policy', '');
  next();
});
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use(compression());
app.use(express.json({ limit: '50mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// ── RATE LIMITING ─────────────────────────────────────────────────────────────
// Generic API limiter (loose — per IP)
const limiter = rateLimit({
  windowMs: 50 * 60 * 1000, max: 1000,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests — please slow down' },
});
app.use('/api/', limiter);

// Strict on OTP / auth — stops brute force + SMS bombing
const otpLimiter = rateLimit({
  windowMs: 60 * 1000, max: 5,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many OTP requests — try again in a minute' },
});
app.use('/api/auth/send-otp', otpLimiter);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts — try again in 15 minutes' },
});
app.use('/api/auth/admin-login', loginLimiter);
app.use('/api/auth/verify-otp',  loginLimiter);
app.use('/api/auth/gardener-login', loginLimiter);
// Own counter, so a few invite attempts don't eat the person's login quota.
app.use('/api/auth/accept-invite', rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many attempts — try again in 15 minutes' },
}));

// Strict on payment initiation — prevents abuse / abandoned-cart spam
const paymentLimiter = rateLimit({
  windowMs: 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many payment attempts — try again shortly' },
});
app.use('/api/payments/initiate', paymentLimiter);
app.use('/api/payments/wallet-topup', paymentLimiter);

// Public form spam protection
const publicFormLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many submissions — please try again later' },
});
app.use('/api/contact', publicFormLimiter);
app.use('/api/careers/apply', publicFormLimiter);
app.use('/api/complaints', publicFormLimiter);

// ── STATIC FILES ──────────────────────────────────────────────────────────────
const uploadPath = process.env.UPLOAD_PATH || path.join(__dirname, '../uploads');
app.use('/uploads', express.static(uploadPath));

// ── SWAGGER ───────────────────────────────────────────────────────────────────
const swaggerDoc = require('./swagger.json');
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc, { explorer: true }));

// ── ROUTES ────────────────────────────────────────────────────────────────────
app.use('/api', require('./routes'));

// ── HEALTH CHECK ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date(), version: '1.0.0' }));

// ── ERROR HANDLER ─────────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({ success: false, message: err.message || 'Internal server error' });
});

app.use((req, res) => res.status(404).json({ success: false, message: 'Route not found' }));

// ── START ─────────────────────────────────────────────────────────────────────
const { sequelize } = require('./models');
const http = require('http');
const { Server } = require('socket.io');
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// Socket.io for real-time tracking & notifications
const notificationService = require('./services/notification.service');
notificationService.init(io);

io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // Room Management
  socket.on('join-user', (userId) => {
    socket.join(`user-${userId}`);
    console.log(`Socket ${socket.id} joined user-${userId}`);
  });

  socket.on('join-admins', () => {
    socket.join('admins');
    console.log(`Socket ${socket.id} joined admins room`);
  });

  socket.on('join-geofence', (geofenceId) => {
    socket.join(`geofence-${geofenceId}`);
    console.log(`Socket ${socket.id} joined geofence-${geofenceId}`);
  });

  socket.on('join-booking', (bookingId) => socket.join(`booking-${bookingId}`));

  socket.on('gardener-location', (data) => {
    const { booking_id, latitude, longitude } = data;
    io.to(`booking-${booking_id}`).emit('location-update', { latitude, longitude, timestamp: new Date() });
  });

  socket.on('disconnect', () => console.log('Socket disconnected:', socket.id));
});

sequelize.authenticate()
  .then(() => {
    console.log('✅ Database connected');
    // A schema/table drift (e.g. a new model index on a column the live table
    // hasn't been migrated to yet) must NOT take the whole API down. Log and
    // continue — GET /api/admin/maintenance/sync-db reconciles the schema.
    return sequelize.sync({ alter: process.env.NODE_ENV === 'development' })
      .catch(err => console.error('⚠️  Schema sync failed (continuing anyway):', err.message));
  })
  .then(() => {
    // Add columns/enum values that new model attributes depend on. sync() never
    // alters existing tables, so without this a deploy that adds an attribute
    // breaks every query on that model until the schema is reconciled by hand.
    const { ensureSchema } = require('./config/ensureSchema');
    return ensureSchema(sequelize)
      .catch(err => console.error('⚠️  ensureSchema failed (continuing anyway):', err.message));
  })
  .then(async () => {
    // Security wave: load custom panel roles (panel_roles table) into the live
    // PANEL_ROLES list, and backfill leads.assigned_to_id from the legacy
    // name-only ownership (sales lead scoping is by id now). Idempotent: only
    // rows with a name and no id are touched.
    try { await require('./services/rbac.service').loadCustomRoles(); }
    catch (e) { console.error('[rbac] custom role load failed (continuing):', e.message); }
    try {
      const { Lead, User } = require('./models');
      const { Op } = require('sequelize');
      const names = (await Lead.findAll({
        where: { assigned_to_id: null, assigned_to_name: { [Op.ne]: null } },
        attributes: ['assigned_to_name'], group: ['assigned_to_name'], raw: true,
      })).map((r) => r.assigned_to_name).filter(Boolean);
      let n = 0;
      for (const name of names) {
        const u = await User.findOne({
          where: { name, role: { [Op.notIn]: ['customer', 'gardener'] } },
          order: [['is_active', 'DESC'], ['id', 'ASC']], attributes: ['id'],
        });
        if (u) n += (await Lead.update({ assigned_to_id: u.id }, { where: { assigned_to_name: name, assigned_to_id: null } }))[0] || 0;
      }
      if (n) console.log(`[leads] backfilled assigned_to_id on ${n} lead(s)`);
    } catch (e) { console.error('[leads] assigned_to_id backfill failed (continuing):', e.message); }
  })
  .then(() => require('./services/demoAccounts.service').ensureDemoGardeners()
    .catch(err => console.error('⚠️  demo gardener setup failed (continuing anyway):', err.message)))
  .then(() => require('./services/demoAccounts.service').removeOldTestAccounts()
    .catch(err => console.error('⚠️  old test account cleanup failed (continuing anyway):', err.message)))
  .then(() => require('./services/privateFiles.service').migrateLegacy()
    // ID proofs / KYC documents → private storage (nginx serves /uploads publicly).
    .catch(err => console.error('⚠️  private file migration failed (continuing anyway):', err.message)))
  .then(async () => {
    // One-time correction (requested 14 Dec 2026): the old held-count split
    // balancer, skewed by the 11:30 sweep, sent the whole day's leads to one
    // person. Rebalance that day's untouched split leads to the configured
    // weights. The SystemSetting row guards it so it runs exactly once.
    try {
      const { SystemSetting } = require('./models');
      const KEY = 'rebalance_split_2026-12-14';
      const [row, created] = await SystemSetting.findOrCreate({ where: { key: KEY }, defaults: { value: 'running' } });
      if (created) {
        const r = await require('./services/leads.service').rebalanceSplitDay('2026-12-14');
        await row.update({ value: JSON.stringify({ at: new Date().toISOString(), ...r }) });
      }
    } catch (e) { console.error('[rebalance] one-time 14 Dec rebalance failed (continuing):', e.message); }
  })
  .then(async () => {
    // One-time (ruled 15 Dec 2026): remove the fixed monthly + annual plans —
    // customers now build their own plan from the matrix — and publish the
    // single "Monthly Plant Care" card. Guarded so it runs exactly once.
    try {
      const { SystemSetting } = require('./models');
      const KEY = 'legacy_plans_retired_2026-12-15';
      const [row, created] = await SystemSetting.findOrCreate({ where: { key: KEY }, defaults: { value: 'running' } });
      if (created) {
        const r = await require('./services/monthlyPlans.service').retireLegacyPlans();
        await row.update({ value: JSON.stringify({ at: new Date().toISOString(), ...r }) });
        console.log('[plans] legacy plans retired:', JSON.stringify(r));
      }
    } catch (e) { console.error('[plans] legacy plan retirement failed (continuing):', e.message); }
  })
  .then(() => {
    require('./services/cron.service');
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 GharKaMali API running on port ${PORT}`);
      console.log(`📚 Swagger docs: http://localhost:${PORT}/api-docs`);
    });
  })
  .catch(err => {
    console.error('Failed to start:', err);
    process.exit(1);
  });

module.exports = app;
