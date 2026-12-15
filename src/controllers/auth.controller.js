const bcrypt = require('bcryptjs');
const { Op } = require('sequelize');
const { User, GardenerProfile, Geofence, ServiceZone } = require('../models');
const { generateToken } = require('../middleware/auth');
const { generateOTP, sendOTP, sendWhatsApp, templates, OTP_EXPIRY_MINUTES } = require('../services/otp.service');
const { resolveGeofence } = require('../utils/geo');

// Send OTP

// TEST accounts (QA + app-store review logins). For these phone numbers no OTP
// is ever sent — the fixed OTP below is simply accepted, and the account
// self-provisions on first login:
//   9999999999 -> customer app     9333333333 -> gardener app (seeded demo gardener)
// (one number can hold only ONE role, hence two numbers). Override the list
// with TEST_LOGIN_PHONES / OTP with TEST_LOGIN_OTP; set TEST_LOGIN_DISABLED=true
// to switch the whole mechanism off.
const TEST_OTP = () => process.env.TEST_LOGIN_OTP || '123456';
const isTestPhone = (phone) => {
  if (process.env.TEST_LOGIN_DISABLED === 'true') return false;
  const phones = (process.env.TEST_LOGIN_PHONES || '9999999999,9333333333')
    .split(',').map((x) => x.trim()).filter(Boolean);
  return phones.includes(String(phone));
};
const isTestLogin = (phone, otp) => isTestPhone(phone) && String(otp) === TEST_OTP();

exports.sendOtp = async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone || !/^\d{10}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'Invalid phone number' });
    }
    // Test numbers: send nothing, create nothing — verify/gardener-login accept
    // the fixed test OTP and self-provision the account there.
    if (isTestPhone(phone)) {
      return res.json({ success: true, message: 'OTP sent successfully' });
    }

    const otp = process.env.USE_STATIC_OTP === 'true' ? (process.env.STATIC_OTP || '123456') : generateOTP();
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    // Store the OTP against the phone. New numbers have no user row yet, so we
    // create a minimal "pending" record (completed on verify) — otherwise the OTP
    // would be lost and verification could never succeed for first-time users.
    const existing = await User.findOne({ where: { phone } });
    if (existing) {
      await existing.update({ otp, otp_expires_at: expiresAt });
    } else {
      const referralCode = `GKM${phone.slice(-6)}`;
      await User.create({
        name: 'Customer', phone, role: 'customer',
        is_active: true, is_approved: true, referral_code: referralCode,
        otp, otp_expires_at: expiresAt,
      });
    }

    const sent = await sendOTP(phone, otp);
    if (!sent.success && process.env.USE_STATIC_OTP !== 'true') {
      return res.status(502).json({ success: false, message: 'Failed to send OTP. Please try again.' });
    }

    // Only echo the OTP back in dev/static mode — never in production.
    res.json({ success: true, message: 'OTP sent successfully', ...(process.env.USE_STATIC_OTP === 'true' ? { otp } : {}) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Verify OTP and login/register customer
exports.verifyOtp = async (req, res) => {
  try {
    const { phone, otp, name, fcm_token, lat, lng } = req.body;

    let user = await User.findOne({ where: { phone } });

    // This is the CUSTOMER login. Staff use /auth/admin-login (password +
    // lockout) and gardeners /auth/gardener-login — an OTP must never mint a
    // panel or gardener token.
    if (user && user.role && user.role !== 'customer') {
      return res.status(403).json({
        success: false,
        message: user.role === 'gardener'
          ? 'This number is registered as a gardener. Please use the GharKaMali Gardener app.'
          : 'This number belongs to a staff account. Please sign in on the admin panel with your password.',
      });
    }

    // In static/dev mode, the configured static OTP is accepted for any phone.
    const staticMode = process.env.USE_STATIC_OTP === 'true';
    const staticOtp = process.env.STATIC_OTP || '123456';

    if (isTestLogin(phone, otp)) {
      // Test account — skip real OTP checks; a missing user falls through to
      // the new-customer creation below, so the account self-provisions.
    } else if (staticMode) {
      if (otp !== staticOtp) return res.status(400).json({ success: false, message: 'Invalid OTP' });
    } else {
      // Real OTP: must match the code stored at sendOtp and not be expired.
      if (!user || !user.otp) return res.status(400).json({ success: false, message: 'Please request an OTP first' });
      if (user.otp !== otp) return res.status(400).json({ success: false, message: 'Invalid OTP' });
      if (!user.otp_expires_at || new Date() > user.otp_expires_at) {
        return res.status(400).json({ success: false, message: 'OTP expired. Please request a new one.' });
      }
    }

    if (!user) {
      // New customer (only reachable in static mode — real OTP creates the row at sendOtp).
      const referralCode = `GKM${phone.slice(-6)}`;
      user = await User.create({ name: name || 'Customer', phone, role: 'customer', is_active: true, is_approved: true, referral_code: referralCode });
    } else if (name && (!user.name || user.name === 'Customer')) {
      // Capture the real name on first successful login if provided.
      user.name = name;
    }

    const needsName = !user.name || user.name.trim() === '' || user.name === 'Customer';
    if (needsName && !name) {
      const userData = user.toJSON();
      delete userData.password;
      delete userData.otp;
      delete userData.otp_expires_at;
      return res.json({ success: true, message: 'Name is required to complete login', data: { requires_name: true, user: userData } });
    }

    await user.update({ otp: null, otp_expires_at: null, last_login: new Date(), name: user.name, ...(fcm_token ? { fcm_token } : {}) });

    if (lat != null && lng != null) {
      const gf = await resolveGeofence(parseFloat(lat), parseFloat(lng));
      if (gf) {
        await user.update({ geofence_id: gf.id, latitude: parseFloat(lat), longitude: parseFloat(lng) });
      }
    }

    const token = generateToken(user);
    const userData = user.toJSON();
    delete userData.password;
    delete userData.otp;

    res.json({ success: true, message: 'Login successful', data: { token, user: userData } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Admin login with password
// ── Failed admin-login tracking (in-memory, dependency-free) ─────────────────
// Keyed by normalized account + IP. 3+ consecutive failures inside a 15-min
// window alert the admins (once per window); 5+ failures lock the key out with
// a 429 until the window expires. Counters reset on success or window expiry.
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const FAILED_LOGIN_ALERT_AT = 3;
const FAILED_LOGIN_BLOCK_AT = 5;
const failedAdminLogins = new Map(); // key → { count, firstAt, alerted }

const failedLoginKey = (account, ip) =>
  `${String(account || '').trim().toLowerCase()}|${ip || 'unknown'}`;

const clientIp = (req) =>
  (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || req.connection?.remoteAddress || 'unknown';

function pruneFailedLogins(now) {
  // Keep the Map tiny — drop any expired windows on each touch.
  for (const [k, v] of failedAdminLogins) {
    if (now - v.firstAt > FAILED_LOGIN_WINDOW_MS) failedAdminLogins.delete(k);
  }
}

exports.adminLogin = async (req, res) => {
  try {
    const { phone, password } = req.body;
    const ip = clientIp(req);
    const key = failedLoginKey(phone, ip);
    const now = Date.now();
    pruneFailedLogins(now);

    // Already locked out for this window?
    const entry = failedAdminLogins.get(key);
    if (entry && entry.count >= FAILED_LOGIN_BLOCK_AT) {
      return res.status(429).json({ success: false, message: 'Too many attempts, try again in 15 minutes' });
    }

    const recordFailure = async () => {
      const e = failedAdminLogins.get(key) || { count: 0, firstAt: now, alerted: false };
      e.count += 1;
      failedAdminLogins.set(key, e);
      if (e.count >= FAILED_LOGIN_ALERT_AT && !e.alerted) {
        e.alerted = true; // throttle: one alert per key per window
        try {
          const notificationService = require('../services/notification.service');
          await notificationService.notifyAdmins({
            title: '⚠️ Repeated Failed Admin Logins',
            body: `⚠️ Repeated failed login attempts for ${phone} from IP ${ip} (${e.count} failures in the last 15 minutes).`,
            type: 'warning',
            data: { account: phone, ip, failures: e.count }
          });
        } catch (notifyErr) {
          console.error('[auth] failed-login alert error:', notifyErr.message);
        }
      }
    };

    const user = await User.findOne({ where: { phone, role: { [Op.in]: ['admin', 'supervisor', 'accounts', 'sales', 'business', 'hr'] } } });
    if (!user) {
      await recordFailure();
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      await recordFailure();
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (!user.is_active) return res.status(401).json({ success: false, message: 'Account is deactivated' });

    failedAdminLogins.delete(key); // consecutive-failure counter resets on success

    await user.update({ last_login: new Date() });
    const token = generateToken(user);
    const userData = user.toJSON();
    delete userData.password;

    res.json({ success: true, message: 'Login successful', data: { token, user: userData } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Gardener register
exports.gardenerRegister = async (req, res) => {
  try {
    const { name, phone, email, experience_years, bio, service_zone_ids } = req.body;

    const existing = await User.findOne({ where: { phone } });
    if (existing) return res.status(400).json({ success: false, message: 'Phone already registered' });

    const referralCode = `GKM${phone.slice(-6)}`;
    const user = await User.create({ name, phone, email, role: 'gardener', is_active: true, is_approved: false, referral_code: referralCode });
    const profile = await GardenerProfile.create({ user_id: user.id, experience_years: experience_years || 0, bio: bio || '' });

    // Referral capture (policy v1.1 §referrals): an existing gardener's code
    // links the two so the month-1/month-6 bonuses accrue automatically.
    if (req.body.referral_code && String(req.body.referral_code).trim()) {
      try {
        const referrer = await User.findOne({
          where: { referral_code: String(req.body.referral_code).trim().toUpperCase(), role: 'gardener' }
        });
        if (referrer && referrer.id !== user.id) {
          const { GardenerReferral } = require('../models');
          await user.update({ referred_by: referrer.id });
          await GardenerReferral.create({
            referrer_id: referrer.id, referred_id: user.id,
            referred_joined_at: new Date().toISOString().slice(0, 10)
          });
        }
      } catch (e) { console.error('[referral] capture at registration failed:', e.message); }
    }

    // Suggest service geofences (will be verified/active after admin approval)
    if (service_zone_ids) {
      const { GardenerZone } = require('../models');
      const zoneIds = Array.isArray(service_zone_ids) ? service_zone_ids : JSON.parse(service_zone_ids);
      for (const zid of zoneIds) {
        await GardenerZone.create({ gardener_id: user.id, geofence_id: zid });
      }
    }

    if (req.files) {
      const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
      if (req.files.profile_image) await user.update({ profile_image: `${baseUrl}/uploads/profiles/${req.files.profile_image[0].filename}` });
      if (req.files.id_proof) await profile.update({ id_proof_image: require('../services/privateFiles.service').refFor('id-proofs', req.files.id_proof[0].filename) });
    }

    res.status(201).json({ success: true, message: 'Registration submitted. Awaiting admin approval.', data: { user_id: user.id, suggested_zones: service_zone_ids } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get profile
exports.getProfile = async (req, res) => {
  try {
    // wallet_balance is a cache of the wallet ledger; refresh it here so the
    // profile never shows money that has expired since the last wallet op.
    if (req.user.role === 'customer') {
      try { await require('../services/wallet.service').syncBalanceCache(req.user.id); } catch (_) { /* display-only */ }
    }
    const user = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password', 'otp', 'otp_expires_at'] },
      include: [
        ...(req.user.role === 'gardener' ? [{ model: GardenerProfile, as: 'gardenerProfile' }] : []),
        { model: Geofence, as: 'geofence' },
        { model: ServiceZone, as: 'serviceZone' }
      ]
    });
    res.json({ success: true, data: user });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Update profile
exports.updateProfile = async (req, res) => {
  try {
    const { name, email, address, city, state, pincode, latitude, longitude } = req.body;
    const updates = { name, email, address, city, state, pincode };

    if (latitude != null && longitude != null) {
      updates.latitude = parseFloat(latitude);
      updates.longitude = parseFloat(longitude);
      
      const { resolveGeofence } = require('../utils/geo');
      const gf = await resolveGeofence(updates.latitude, updates.longitude);
      if (gf) {
        updates.geofence_id = gf.id;
        // Optionally update service_zone_id if needed, but geofence_id is prioritized for shop
      }
    }

    if (req.file) {
      const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
      updates.profile_image = `${baseUrl}/uploads/profiles/${req.file.filename}`;
    }

    await User.update(updates, { where: { id: req.user.id } });
    const user = await User.findByPk(req.user.id, { 
      attributes: { exclude: ['password', 'otp'] },
      include: [
        { model: Geofence, as: 'geofence' },
        { model: ServiceZone, as: 'serviceZone' }
      ]
    });
    res.json({ success: true, message: 'Profile updated', data: user });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Gardener OTP login (same as customer)
exports.gardenerLogin = async (req, res) => {
  try {
    const { phone, otp, fcm_token } = req.body;
    const staticOtp = process.env.STATIC_OTP || '123456';

    let user = await User.findOne({ where: { phone, role: 'gardener' } });
    // Test account (9333333333 by default): self-provision an approved gardener
    // on first login so the demo works with zero setup. If some earlier flow
    // claimed the number as a customer, convert that row instead (phone is unique).
    if (!user && isTestLogin(phone, otp)) {
      const existingAny = await User.findOne({ where: { phone } });
      // Only a plain customer row may be converted — never a staff account
      // that happens to share a test number (e.g. the seeded admin).
      if (existingAny && existingAny.role !== 'customer') {
        return res.status(403).json({ success: false, message: 'This number belongs to another account type' });
      }
      if (existingAny) {
        await existingAny.update({ role: 'gardener', is_active: true, is_approved: true });
        user = existingAny;
      } else {
        user = await User.create({
          name: 'Test Gardener', phone, role: 'gardener',
          is_active: true, is_approved: true, referral_code: `GKM${phone.slice(-6)}`,
        });
      }
      await GardenerProfile.findOrCreate({ where: { user_id: user.id }, defaults: { experience_years: 1, bio: 'Demo account for testing & app review.' } });
    }
    if (!user) return res.status(404).json({ success: false, message: 'Gardener not found' });
    if (!user.is_approved && !isTestLogin(phone, otp)) return res.status(403).json({ success: false, message: 'Account not yet approved' });

    if (isTestLogin(phone, otp)) {
      // designated test account — skip real OTP verification
    } else if (process.env.USE_STATIC_OTP === 'true') {
      if (otp !== staticOtp) return res.status(400).json({ success: false, message: 'Invalid OTP' });
    } else {
      if (!user.otp || user.otp !== otp) return res.status(400).json({ success: false, message: 'Invalid OTP' });
      if (!user.otp_expires_at || new Date() > user.otp_expires_at) {
        return res.status(400).json({ success: false, message: 'OTP expired. Please request a new one.' });
      }
    }

    await user.update({ otp: null, last_login: new Date(), ...(fcm_token ? { fcm_token } : {}) });
    const profile = await GardenerProfile.findOne({ where: { user_id: user.id } });
    const token = generateToken(user);
    const userData = user.toJSON();
    delete userData.password; delete userData.otp;
    userData.gardenerProfile = profile ? profile.toJSON() : null;

    res.json({ success: true, data: { token, user: userData } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
