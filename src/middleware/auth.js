const jwt = require('jsonwebtoken');
const { User } = require('../models');

// ── JWT secret ────────────────────────────────────────────────────────────────
// Dev/test may run without JWT_SECRET (fallback below). In production a
// missing secret is a serious misconfiguration — logged loudly at boot (we do
// not crash: we cannot see the prod environment, and a crash loop would take
// the whole API down). Set JWT_SECRET in the deploy environment.
const FALLBACK_SECRET = 'secret';
let warnedSecret = false;
function jwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (!warnedSecret) {
    warnedSecret = true;
    if (process.env.NODE_ENV === 'production') {
      console.error('\n🚨🚨🚨 SECURITY: JWT_SECRET is NOT SET in production. Tokens are signed with a public fallback — anyone can forge a login. Set JWT_SECRET in the deploy environment NOW. 🚨🚨🚨\n');
    } else {
      console.warn('[auth] JWT_SECRET not set — using the development fallback secret.');
    }
  }
  return FALLBACK_SECRET;
}
jwtSecret(); // evaluate at boot so the production warning is printed immediately

// Roles that are NOT panel staff. Everything else (admin, supervisor, the
// built-in panel roles and any custom panel role) is staff.
const NON_STAFF = ['customer', 'gardener'];
const isStaffRole = (role) => !!role && !NON_STAFF.includes(role);

// Rejection reason for a user record, or null when it may hold a session.
function accountBlock(user) {
  if (!user || !user.is_active) return 'User not found or inactive';
  if (user.suspended_at) return 'Account suspended';
  return null;
}

async function userFromToken(token) {
  const decoded = jwt.verify(token, jwtSecret());
  const user = await User.findByPk(decoded.id, { attributes: { exclude: ['password', 'otp', 'totp_secret', 'invite_token_hash'] } });
  if (!user) return { error: 'User not found or inactive' };
  const block = accountBlock(user);
  if (block) return { error: block };
  // Session revocation: tokens minted before the last password change,
  // deactivation, suspension, role change or 2FA reset carry an older
  // version. Legacy tokens (no tv claim) count as version 0.
  if ((decoded.tv || 0) !== (user.token_version || 0)) return { error: 'Session expired — please sign in again' };
  return { user };
}

const authenticate = async (req, res, next) => {
  try {
    // Already authenticated by an outer middleware (e.g. the /admin guard).
    if (req.user && req._authedToken) return next();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'No token provided' });
    }
    const token = authHeader.split(' ')[1];
    const { user, error } = await userFromToken(token);
    if (error) return res.status(401).json({ success: false, code: 'SESSION_INVALID', message: error });
    req.user = user;
    req._authedToken = true;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, code: 'SESSION_INVALID', message: 'Invalid or expired token' });
  }
};

// RBAC-governed panel roles (accounts/sales/business/hr + custom roles). The
// per-route role lists below predate them: when the central RBAC guard
// (services/rbac.service guard, mounted on /admin) has already approved the
// request's module for such a user, an admin-level route lets them through.
// What each role reaches is decided entirely by the guard: the editable
// matrix for matrix roles, and the hard parity branch for business managers
// (everything except managing the users module).
const authorize = (...roles) => (req, res, next) => {
  if (roles.includes(req.user.role)) return next();
  const { PANEL_ROLES } = require('../services/rbac.service');
  if (req.rbacApproved && PANEL_ROLES.includes(req.user.role) &&
      (roles.includes('admin') || roles.includes('supervisor'))) {
    return next();
  }
  return res.status(403).json({ success: false, message: 'Access denied' });
};

// Panel (staff) tokens are short-lived; customer and gardener app tokens keep
// their long lifetime so the apps don't log people out.
const generateToken = (user) => {
  const staff = isStaffRole(user.role);
  return jwt.sign(
    { id: user.id, phone: user.phone, role: user.role, tv: user.token_version || 0 },
    jwtSecret(),
    { expiresIn: staff ? (process.env.PANEL_JWT_EXPIRES_IN || '12h') : (process.env.JWT_EXPIRES_IN || '30d') }
  );
};

const authenticateOptional = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }
    const token = authHeader.split(' ')[1];
    const { user } = await userFromToken(token);
    if (user) req.user = user;
    next();
  } catch (error) {
    next();
  }
};

module.exports = { authenticate, authenticateOptional, authorize, generateToken, jwtSecret, isStaffRole, accountBlock };
