// ─────────────────────────────────────────────────────────────────────────────
// TOTP two-factor authentication (RFC 6238 over RFC 4226 HOTP) with Node's
// crypto only — works with Google Authenticator, Microsoft Authenticator,
// Authy, 1Password… (SHA-1, 6 digits, 30-second steps, ±1 step drift).
// Secrets are stored AES-256-GCM encrypted with a key derived from
// TOTP_ENCRYPTION_KEY (falls back to JWT_SECRET).
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30, DIGITS = 6, WINDOW = 1;

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function hotp(secretBuf, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

const generateSecret = () => base32Encode(crypto.randomBytes(20));

function codeAt(secretB32, time = Date.now()) {
  return hotp(base32Decode(secretB32), Math.floor(time / 1000 / STEP));
}

// Constant-time compare across the ±WINDOW steps.
function verify(secretB32, code, time = Date.now()) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(c)) return false;
  const key = base32Decode(secretB32);
  const counter = Math.floor(time / 1000 / STEP);
  let ok = false;
  for (let w = -WINDOW; w <= WINDOW; w++) {
    const expected = hotp(key, counter + w);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(c))) ok = true;
  }
  return ok;
}

function otpauthUrl(secretB32, account, issuer = 'GharKaMali Admin') {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;
}

// ── Secret storage ───────────────────────────────────────────────────────────
const encKey = () => crypto.createHash('sha256')
  .update(String(process.env.TOTP_ENCRYPTION_KEY || process.env.JWT_SECRET || 'secret'))
  .digest();

function encryptSecret(secretB32) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([c.update(secretB32, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

function decryptSecret(stored) {
  if (!stored) return null;
  const [v, iv, tag, ct] = String(stored).split(':');
  if (v !== 'v1') return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  } catch { return null; }
}

module.exports = { generateSecret, codeAt, verify, otpauthUrl, encryptSecret, decryptSecret, base32Encode, base32Decode };
