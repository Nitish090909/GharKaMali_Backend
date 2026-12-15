// Private uploads: gardener ID proofs and KYC documents (Aadhaar, PAN,
// passbook, cheque). Production nginx serves /uploads/ straight from disk with
// no auth, so these files must NOT live under UPLOAD_PATH. They are stored in
// PRIVATE_UPLOAD_PATH (default: a sibling "private-uploads" folder) and handed
// out only as short-lived HMAC-signed links to /api/files/<category>/<name>,
// generated when an authorised API response serialises the record.
//
// DB values: new rows store "private:<category>/<file>". Legacy rows hold
// "<BASE_URL>/uploads/<category>/<file>"; migrateLegacy() moves those files
// and rewrites the rows once at boot.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CATEGORIES = ['id-proofs', 'documents'];
const TTL_SECONDS = 60 * 60; // a signed link works for 1 hour

const publicUploadDir = () => process.env.UPLOAD_PATH || path.join(__dirname, '../../uploads');
const privateDir = () => process.env.PRIVATE_UPLOAD_PATH || path.join(path.dirname(path.resolve(publicUploadDir())), 'private-uploads');
const secret = () => process.env.FILE_URL_SECRET || process.env.JWT_SECRET || 'secret';
const baseUrl = () => (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

function categoryDir(cat) {
  const dir = path.join(privateDir(), cat);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sig = (cat, name, exp) => crypto.createHmac('sha256', secret()).update(`${cat}/${name}:${exp}`).digest('hex').slice(0, 32);

// "private:id-proofs/x.jpg" | ".../uploads/id-proofs/x.jpg" → { cat, name } | null
function parseRef(value) {
  if (!value || typeof value !== 'string') return null;
  let m = value.match(/^private:([a-z-]+)\/([^/?#]+)$/);
  if (!m) m = value.match(/\/uploads\/([a-z-]+)\/([^/?#]+)(?:[?#].*)?$/);
  if (!m) m = value.match(/\/api\/files\/([a-z-]+)\/([^/?#]+)(?:[?#].*)?$/);
  if (!m || !CATEGORIES.includes(m[1])) return null;
  return { cat: m[1], name: path.basename(m[2]) };
}

const refFor = (cat, filename) => `private:${cat}/${path.basename(filename)}`;

// Stored value → signed, expiring URL (non-private values pass through).
function signedUrl(value) {
  const ref = parseRef(value);
  if (!ref) return value;
  const exp = Math.floor(Date.now() / 1000) + TTL_SECONDS;
  return `${baseUrl()}/api/files/${ref.cat}/${encodeURIComponent(ref.name)}?exp=${exp}&sig=${sig(ref.cat, ref.name, exp)}`;
}

// GET /api/files/:cat/:name?exp&sig
function serve(req, res) {
  const cat = req.params.cat;
  const name = path.basename(String(req.params.name || ''));
  const exp = parseInt(req.query.exp, 10);
  if (!CATEGORIES.includes(cat) || !name || !exp) return res.status(404).end();
  const given = String(req.query.sig || '');
  const expected = sig(cat, name, exp);
  const ok = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) return res.status(403).json({ success: false, message: 'Invalid link' });
  if (exp < Math.floor(Date.now() / 1000)) return res.status(403).json({ success: false, message: 'This link has expired — reload the page' });
  const file = path.join(categoryDir(cat), name);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=300');
  res.set('X-Content-Type-Options', 'nosniff');
  return res.sendFile(file);
}

function moveFile(from, to) {
  try { fs.renameSync(from, to); }
  catch (_) { fs.copyFileSync(from, to); fs.unlinkSync(from); }
}

// One-time (idempotent) move of legacy public files + DB rewrite.
async function migrateLegacy() {
  const { GardenerProfile, GardenerDocument } = require('../models');
  const { Op } = require('sequelize');
  let moved = 0, rows = 0;
  for (const cat of CATEGORIES) {
    const pubDir = path.join(publicUploadDir(), cat);
    const privDir = categoryDir(cat);
    if (fs.existsSync(pubDir)) {
      for (const f of fs.readdirSync(pubDir)) {
        const src = path.join(pubDir, f);
        try {
          if (!fs.statSync(src).isFile()) continue;
          const dst = path.join(privDir, f);
          if (fs.existsSync(dst)) fs.unlinkSync(src); else moveFile(src, dst);
          moved++;
        } catch (e) { console.error(`[privateFiles] move ${cat}/${f} failed:`, e.message); }
      }
    }
  }
  const fix = async (Model, field) => {
    const list = await Model.findAll({ where: { [field]: { [Op.like]: '%/uploads/%' } }, attributes: ['id', field] });
    for (const r of list) {
      const ref = parseRef(r.getDataValue(field));
      if (!ref) continue;
      await Model.update({ [field]: refFor(ref.cat, ref.name) }, { where: { id: r.id } });
      rows++;
    }
  };
  await fix(GardenerProfile, 'id_proof_image');
  await fix(GardenerDocument, 'image_url');
  if (moved || rows) console.log(`[privateFiles] moved ${moved} file(s) to private storage, rewrote ${rows} row(s)`);
}

module.exports = { CATEGORIES, privateDir, categoryDir, refFor, signedUrl, parseRef, serve, migrateLegacy };
