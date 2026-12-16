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
  // Demo gardener accounts (one per engagement model) always use the test OTP.
  return phones.includes(String(phone)) || require('../services/demoAccounts.service').DEMO_PHONES.includes(String(phone));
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

// Every panel login attempt — success or failure — goes to audit_logs
// (module 'auth'): the login history the requirement doc asks for, and the
// persistent record behind the in-memory lockout below.
function logLogin(req, { user, phone, outcome, reason, code }) {
  const audit = require('../services/audit.service');
  return audit.write({
    actor_id: user ? user.id : null,
    actor_name: user ? user.name : null,
    actor_role: user ? user.role : null,
    method: 'POST', path: '/auth/admin-login', module: 'auth',
    action: outcome === 'success' ? 'login' : 'login_failed',
    body: { phone: String(phone || '').slice(0, 20), ...(reason ? { reason } : {}) },
    ip: clientIp(req), user_agent: req.headers['user-agent'] || null,
    entity_type: 'users', entity_id: user ? user.id : null,
    status_code: code, outcome,
  });
}

exports.adminLogin = async (req, res) => {
  try {
    const { phone, password } = req.body;
    const totpCode = req.body.totp || req.body.otp_code || req.body.code;
    const ip = clientIp(req);
    const key = failedLoginKey(phone, ip);
    const now = Date.now();
    pruneFailedLogins(now);

    // Already locked out for this window?
    const entry = failedAdminLogins.get(key);
    if (entry && entry.count >= FAILED_LOGIN_BLOCK_AT) {
      await logLogin(req, { phone, outcome: 'rejected', reason: 'locked_out', code: 429 });
      return res.status(429).json({ success: false, message: 'Too many attempts, try again in 15 minutes' });
    }

    const recordFailure = async (user, reason, code = 401) => {
      await logLogin(req, { user, phone, outcome: 'failed', reason, code });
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

    // Any staff role (built-in or custom panel role) — never customers/gardeners.
    const user = await User.findOne({ where: { phone, role: { [Op.notIn]: ['customer', 'gardener'] } } });
    if (!user) {
      await recordFailure(null, 'unknown_account');
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    // An invited account has no password until the invite link is used.
    const isMatch = user.password ? await bcrypt.compare(String(password || ''), user.password) : false;
    if (!isMatch) {
      await recordFailure(user, user.password ? 'bad_password' : 'no_password_set');
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (!user.is_active) {
      await logLogin(req, { user, phone, outcome: 'rejected', reason: 'deactivated', code: 401 });
      return res.status(401).json({ success: false, message: 'Account is deactivated' });
    }
    if (user.suspended_at) {
      await logLogin(req, { user, phone, outcome: 'rejected', reason: 'suspended', code: 401 });
      return res.status(401).json({ success: false, code: 'ACCOUNT_SUSPENDED', message: 'Account is suspended — contact the Super Admin' });
    }

    // Two-factor: once enrolled, the authenticator code is required.
    if (user.totp_enabled) {
      if (!totpCode) {
        await logLogin(req, { user, phone, outcome: 'rejected', reason: 'totp_required', code: 401 });
        return res.status(401).json({ success: false, code: 'TOTP_REQUIRED', requires_2fa: true, message: 'Enter the 6-digit code from your authenticator app' });
      }
      const totp = require('../services/totp.service');
      const secret = totp.decryptSecret(user.totp_secret);
      if (!secret || !totp.verify(secret, totpCode)) {
        await recordFailure(user, 'bad_totp');
        return res.status(401).json({ success: false, code: 'TOTP_INVALID', requires_2fa: true, message: 'Invalid authenticator code' });
      }
    }

    failedAdminLogins.delete(key); // consecutive-failure counter resets on success

    await user.update({ last_login: new Date() });
    await logLogin(req, { user, phone, outcome: 'success', code: 200 });
    const token = generateToken(user);
    const userData = user.toJSON();
    delete userData.password; delete userData.otp; delete userData.totp_secret; delete userData.invite_token_hash;

    res.json({ success: true, message: 'Login successful', data: { token, user: userData } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── Invite flow: the invitee sets their own password from a one-time link ────
// GET  /auth/invite/:token            → { name, phone, role } if the link is valid
// POST /auth/accept-invite { token, password } → sets the password, consumes the link
const hashToken = (t) => require('crypto').createHash('sha256').update(String(t || '')).digest('hex');
async function inviteeFor(token) {
  if (!token || String(token).length < 20) return null;
  const user = await User.findOne({ where: { invite_token_hash: hashToken(token) } });
  if (!user || !user.invite_expires_at || new Date(user.invite_expires_at) < new Date()) return null;
  return user;
}
exports.MIN_PANEL_PASSWORD = 8;
exports.inviteInfo = async (req, res) => {
  try {
    const user = await inviteeFor(req.params.token);
    if (!user) return res.status(404).json({ success: false, message: 'This invite link is invalid or has expired. Ask the Super Admin for a new one.' });
    res.json({ success: true, data: { name: user.name, phone: user.phone, role: user.role, expires_at: user.invite_expires_at } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
exports.acceptInvite = async (req, res) => {
  try {
    const { token, password } = req.body || {};
    const user = await inviteeFor(token);
    if (!user) return res.status(404).json({ success: false, message: 'This invite link is invalid or has expired. Ask the Super Admin for a new one.' });
    if (!password || String(password).length < exports.MIN_PANEL_PASSWORD || String(password).length > 128) {
      return res.status(400).json({ success: false, message: `Password must be ${exports.MIN_PANEL_PASSWORD}–128 characters` });
    }
    await user.update({
      password: await bcrypt.hash(String(password), 10),
      invite_token_hash: null, invite_expires_at: null,
      password_changed_at: new Date(), token_version: (user.token_version || 0) + 1,
    });
    await require('../services/audit.service').write({
      actor_id: user.id, actor_name: user.name, actor_role: user.role, method: 'POST', path: '/auth/accept-invite',
      module: 'auth', action: 'invite_accepted', entity_type: 'users', entity_id: user.id, status_code: 200, outcome: 'success',
      ip: clientIp(req), user_agent: req.headers['user-agent'] || null,
    });
    res.json({ success: true, message: 'Password set. You can now sign in to the admin panel.' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
exports.hashToken = hashToken;

// A phone row that only exists because /auth/send-otp was called once (an
// unfinished customer signup) may become a gardener; anything else may not.
const isPlaceholderCustomer = (u) => u && u.role === 'customer' && (!u.name || u.name === 'Customer') && !u.last_login;

// POST /auth/gardener-register/send-otp { phone } — step 1 of registration
// (policy 12a.1: OTP → profile and location → …). Creates no user row.
exports.gardenerRegisterOtp = async (req, res) => {
  try {
    const phone = String(req.body?.phone || '');
    if (!/^\d{10}$/.test(phone)) return res.status(400).json({ success: false, message: 'Invalid phone number' });
    const existing = await User.findOne({ where: { phone } });
    if (existing && existing.role === 'gardener') return res.status(409).json({ success: false, message: 'This number is already registered. Please log in.' });
    if (existing && !isPlaceholderCustomer(existing)) return res.status(409).json({ success: false, message: 'This number belongs to another account type' });
    if (isTestPhone(phone)) return res.json({ success: true, message: 'OTP sent successfully', data: {} });
    const r = await require('../services/gardenerOnboarding.service').issueOtp({ phone, purpose: 'gardener_register', ip: clientIp(req) });
    res.json({ success: true, message: 'OTP sent successfully', data: r });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message });
  }
};

// Gardener register — step 2. Needs the OTP from step 1 and the home pin
// (base location for dispatch distance, policy 5.1/12a.1). Returns a token so
// the app continues straight into model → T&C → documents → payment; the
// account goes live only when an admin activates it (activation gate).
exports.gardenerRegister = async (req, res) => {
  try {
    const { name, phone, email, experience_years, bio, service_zone_ids } = req.body;
    const onboarding = require('../services/gardenerOnboarding.service');

    const existing = await User.findOne({ where: { phone } });
    if (existing && !isPlaceholderCustomer(existing)) return res.status(400).json({ success: false, message: 'Phone already registered' });

    // Home pin — the base location dispatch measures from. Required at sign-up
    // only when policy.onboarding.strict_registration = 1 (new app); otherwise
    // optional here and shown on the onboarding checklist.
    const strict = Number((await require('../services/gardenerPolicy.service').getPolicy()).onboarding?.strict_registration) === 1;
    const rawLat = req.body.home_latitude ?? req.body.latitude;
    const rawLng = req.body.home_longitude ?? req.body.longitude;
    const pinGiven = rawLat != null && rawLat !== '' && rawLng != null && rawLng !== '';
    const homeLat = pinGiven ? Number(rawLat) : null;
    const homeLng = pinGiven ? Number(rawLng) : null;
    const homeAddress = String(req.body.home_address ?? req.body.address ?? '').trim();
    if ((strict || pinGiven) && (!Number.isFinite(homeLat) || !Number.isFinite(homeLng) || Math.abs(homeLat) > 90 || Math.abs(homeLng) > 180 || (homeLat === 0 && homeLng === 0))) {
      return res.status(400).json({ success: false, message: 'Drop a pin on your home location (home_latitude, home_longitude)' });
    }
    if (strict && homeAddress.length < 5) return res.status(400).json({ success: false, message: 'Home address is required' });
    const pincode = req.body.home_pincode ?? req.body.pincode;
    if (pincode && !/^\d{6}$/.test(String(pincode))) return res.status(400).json({ success: false, message: 'Pincode must be 6 digits' });
    const upi = req.body.upi_id ? String(req.body.upi_id).trim() : null;
    if (upi && !/^[\w.\-]{2,256}@[a-zA-Z][\w.\-]{1,64}$/.test(upi)) return res.status(400).json({ success: false, message: 'Invalid UPI ID (example: name@okbank)' });
    const language = ['en', 'hi'].includes(String(req.body.preferred_language || req.body.language || '').toLowerCase())
      ? String(req.body.preferred_language || req.body.language).toLowerCase() : null;

    // Phone OTP (step 1). Test numbers keep their fixed OTP. Without strict
    // registration an omitted OTP is allowed (current app); a wrong one never is.
    const otpGiven = req.body.otp != null && String(req.body.otp) !== '';
    let phoneVerified = false;
    if (strict || otpGiven) {
      if (isTestPhone(phone)) {
        if (String(req.body.otp) !== TEST_OTP()) return res.status(400).json({ success: false, message: 'Invalid OTP' });
      } else {
        try {
          await onboarding.verifyOtp({ phone, purpose: 'gardener_register', otp: req.body.otp, reference: req.body.otp_reference });
        } catch (e) { return res.status(e.status || 400).json({ success: false, message: e.message }); }
      }
      phoneVerified = true;
    }

    let geofenceId = null;
    if (pinGiven) { try { const gf = await resolveGeofence(homeLat, homeLng); if (gf) geofenceId = gf.id; } catch { /* optional */ } }
    const referralCode = `GKM${phone.slice(-6)}`;
    const userFields = {
      name, phone, email: email || null, role: 'gardener', is_active: true, is_approved: false,
      ...(pinGiven ? { latitude: homeLat, longitude: homeLng } : {}),
      ...(homeAddress ? { address: homeAddress.slice(0, 500) } : {}),
      city: req.body.city ? String(req.body.city).slice(0, 100) : null, pincode: pincode ? String(pincode) : null,
      ...(geofenceId ? { geofence_id: geofenceId } : {}),
    };
    let user;
    if (existing) { await existing.update({ ...userFields, otp: null, otp_expires_at: null }); user = existing; }
    else user = await User.create({ ...userFields, referral_code: referralCode });
    const profile = await GardenerProfile.create({
      user_id: user.id, experience_years: experience_years || 0, bio: bio || '',
      engagement_status: 'PENDING', phone_verified_at: phoneVerified ? new Date() : null,
      preferred_language: language, upi_id: upi,
      id_proof_type: req.body.id_proof_type ? String(req.body.id_proof_type).slice(0, 50) : null,
      id_proof_number: req.body.id_proof_number ? String(req.body.id_proof_number).trim().slice(0, 50) : null,
      bank_account: req.body.bank_account ? String(req.body.bank_account).replace(/\s/g, '').slice(0, 30) : null,
      bank_ifsc: req.body.bank_ifsc ? String(req.body.bank_ifsc).trim().toUpperCase().slice(0, 15) : null,
      bank_name: req.body.bank_name ? String(req.body.bank_name).slice(0, 100) : null,
    });
    // 12h: duplicate ID / bank / UPI across gardeners → flagged for ops; it
    // blocks activation until reviewed.
    let identityReview = null;
    try { identityReview = await onboarding.runIdentityCheck(user.id); } catch (e) { console.error('[register] identity check failed:', e.message); }

    // Referral capture (policy v1.1 §7): an ACTIVE gardener's code, entered
    // before the fee is paid, links the two so the ₹1,000 / ₹1,500 milestones
    // accrue automatically. Fraud checks (7.6) may hold it for ops.
    const referral = await require('../services/gardenerReferrals.service')
      .captureAtRegistration(user, req.body.referral_code);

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

    const token = generateToken(user);
    const userData = user.toJSON();
    delete userData.password; delete userData.otp; delete userData.otp_expires_at;
    userData.gardenerProfile = (await GardenerProfile.findOne({ where: { user_id: user.id } }))?.toJSON() || null;
    res.status(201).json({
      success: true,
      message: 'Registration submitted. Complete your onboarding in the app.',
      data: {
        user_id: user.id, suggested_zones: service_zone_ids, token, user: userData,
        onboarding_only: true,
        identity_review: identityReview && identityReview.status === 'flagged' ? 'flagged' : null,
        referral_applied: referral.applied, referral_message: referral.reason || null,
      },
    });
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
      attributes: { exclude: ['password', 'otp', 'otp_expires_at', 'totp_secret', 'invite_token_hash'] },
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
    if (!user.is_active) return res.status(403).json({ success: false, message: 'Account is deactivated. Contact support.' });
    // Not yet approved: still onboarding (policy 12a.1 — T&C, documents and
    // payment happen in the app before activation), so a PENDING gardener may
    // sign in; dispatch only ever offers jobs to approved, eligible gardeners.
    const loginProfile = await GardenerProfile.findOne({ where: { user_id: user.id }, attributes: ['engagement_status'] });
    const onboardingOnly = !user.is_approved && loginProfile && (loginProfile.engagement_status === 'PENDING' || loginProfile.engagement_status == null);
    if (!user.is_approved && !onboardingOnly && !isTestLogin(phone, otp)) return res.status(403).json({ success: false, message: 'Account not yet approved' });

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

    res.json({ success: true, data: { token, user: userData, onboarding_only: !!onboardingOnly } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
