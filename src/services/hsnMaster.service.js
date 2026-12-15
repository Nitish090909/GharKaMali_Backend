// ─────────────────────────────────────────────────────────────────────────────
// GST / HSN / SAC master — "GharKaMali GST/HSN/SAC Master for Developers".
//
// The admin-editable `hsn_master` table is the source of truth for the code
// (and, where the master fixes one, the GST rate) printed on every invoice
// line. Lookups are synchronous against an in-memory cache so pricing and
// invoice code stay simple; call `await ready()` once in any async path that
// needs fresh data (the cache refreshes itself every few minutes and right
// after an admin edit). Until the table has loaded, the built-in defaults
// below answer — they mirror the CA-approved master.
//
// Resolution:
//   services       → row whose applies_to has 'service:<slug>', else 'service:default'
//   vermicompost   → row with 'goods:vermicompost' (Dec 2026 ruling: 0%, unbranded)
//   shop products  → product.hsn_code → category.hsn_code → keyword match on
//                    the name (logged — set the code in admin) → none (logged;
//                    no silent "live plants" default any more)
// A master row's gst_rate (when not NULL) overrides the category/product GST
// for products that carry that code explicitly.
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_ROWS = [
  { code: '998597', kind: 'service', gst_rate: 18, unit: 'Visit', sort_order: 10,
    description: 'Gardening & Plant Maintenance Service',
    applies_to: 'service:default,line:surcharge,line:addon' },
  { code: '998328', kind: 'service', gst_rate: 18, unit: 'Service', sort_order: 20,
    description: 'Landscape Design Consultancy',
    applies_to: 'service:landscape-design,service:balcony-garden-setup,service:terrace-garden-setup,service:kitchen-garden-setup,service:vertical-garden,invoice:makeover' },
  { code: '31010099', kind: 'goods', gst_rate: 0, unit: 'Pack', sort_order: 30,
    description: 'Vermicompost / organic manure (unbranded)',
    applies_to: 'goods:vermicompost', keywords: 'vermicompost,compost,manure,organic fertilizer' },
  { code: '3926', kind: 'goods', gst_rate: 18, unit: 'Nos', sort_order: 40,
    description: 'Plastic pots / planters', keywords: 'plastic pot,plastic planter,plastic' },
  { code: '6912', kind: 'goods', gst_rate: 18, unit: 'Nos', sort_order: 50,
    description: 'Ceramic pots / planters', keywords: 'ceramic,clay pot,terracotta' },
  // Codes below are not in the CA master: no fixed rate (product/category GST applies).
  { code: '1209', kind: 'goods', gst_rate: null, unit: 'Pack', sort_order: 60, description: 'Seeds', keywords: 'seed' },
  { code: '8201', kind: 'goods', gst_rate: null, unit: 'Nos', sort_order: 70, description: 'Garden hand tools', keywords: 'tool,pruner,cutter,shear' },
  { code: '2703', kind: 'goods', gst_rate: null, unit: 'Pack', sort_order: 80, description: 'Soil / cocopeat / peat', keywords: 'soil,cocopeat,peat' },
  { code: '3808', kind: 'goods', gst_rate: null, unit: 'Pack', sort_order: 90, description: 'Pesticides / insecticides', keywords: 'pesticide,insecticide' },
  { code: '0602', kind: 'goods', gst_rate: null, unit: 'Nos', sort_order: 200, description: 'Live plants / saplings', keywords: 'plant,sapling' },
];

const SERVICE_FALLBACK = { code: '998597', gst_rate: 18, unit: 'Visit', description: 'Gardening & Plant Maintenance Service' };
const VERMI_FALLBACK = { code: '31010099', gst_rate: 0, unit: 'Pack', description: 'Vermicompost / organic manure (unbranded)' };

const splitList = (s) => String(s || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const normalize = (r) => ({
  id: r.id ?? null,
  code: String(r.code),
  description: r.description,
  kind: r.kind || 'goods',
  gst_rate: r.gst_rate === null || r.gst_rate === undefined || r.gst_rate === '' ? null : Number(r.gst_rate),
  unit: r.unit || null,
  keywords: splitList(r.keywords),
  applies_to: splitList(r.applies_to),
  sort_order: Number(r.sort_order) || 100,
  is_active: r.is_active === undefined ? true : !!r.is_active,
});

let cache = { rows: DEFAULT_ROWS.map(normalize), at: 0, fromDb: false };
const TTL_MS = 5 * 60 * 1000;
let loading = null;

async function load() {
  const { HsnMaster } = require('../models');
  let rows = await HsnMaster.findAll({ order: [['sort_order', 'ASC'], ['id', 'ASC']] });
  if (!rows.length) {
    await HsnMaster.bulkCreate(DEFAULT_ROWS, { ignoreDuplicates: true });
    rows = await HsnMaster.findAll({ order: [['sort_order', 'ASC'], ['id', 'ASC']] });
  }
  cache = { rows: rows.map((r) => normalize(r.get({ plain: true }))), at: Date.now(), fromDb: true };
}

// Refresh the cache if it is stale. Never throws — defaults keep answering.
async function ready({ force = false } = {}) {
  if (!force && cache.fromDb && Date.now() - cache.at < TTL_MS) return;
  if (!loading) {
    loading = load()
      .catch((e) => console.error('[hsn] master load failed (using defaults):', e.message))
      .finally(() => { loading = null; });
  }
  await loading;
}

const active = () => cache.rows.filter((r) => r.is_active);
const byKey = (key) => active().find((r) => r.applies_to.includes(String(key).toLowerCase())) || null;
const byCode = (code) => (code ? active().find((r) => r.code === String(code).trim()) || null : null);

// SAC for a booked service type (config/serviceTypes.js slug).
function sacForServiceType(slug) {
  return (slug && byKey(`service:${slug}`)) || byKey('service:default') || SERVICE_FALLBACK;
}
function serviceDefault() { return byKey('service:default') || SERVICE_FALLBACK; }
function vermicompost() { return byKey('goods:vermicompost') || VERMI_FALLBACK; }
function forKey(key, fallback = SERVICE_FALLBACK) { return byKey(key) || fallback; }

// Last-resort HSN from a product/category name, in sort order.
function keywordMatch(text) {
  const hay = String(text || '').toLowerCase();
  if (!hay.trim()) return null;
  return active()
    .filter((r) => r.kind === 'goods' && r.keywords.length)
    .sort((a, b) => a.sort_order - b.sort_order)
    .find((r) => r.keywords.some((k) => hay.includes(k))) || null;
}

const warned = new Set();
function warnOnce(key, msg) {
  if (warned.has(key)) return;
  warned.add(key);
  if (warned.size > 5000) warned.clear();
  console.warn(msg);
}

// HSN for a shop product. p: { id?, name, hsn_code?, category?: { name, hsn_code } }
// Returns { hsn, unit, source: 'product' | 'category' | 'keyword' | 'none' }.
function productHsn(p = {}) {
  const own = p.hsn_code && String(p.hsn_code).trim();
  if (own) return { hsn: own, unit: byCode(own)?.unit || 'Nos', source: 'product' };
  const cat = p.category?.hsn_code && String(p.category.hsn_code).trim();
  if (cat) return { hsn: cat, unit: byCode(cat)?.unit || 'Nos', source: 'category' };
  const kw = keywordMatch(`${p.category?.name || ''} ${p.name || ''}`);
  if (kw) {
    warnOnce(`kw:${p.id || p.name}`, `[hsn] product ${p.id ? `#${p.id} ` : ''}"${p.name}" has no HSN code — guessed ${kw.code} from its name. Set it in admin → HSN master / product.`);
    return { hsn: kw.code, unit: kw.unit || 'Nos', source: 'keyword' };
  }
  warnOnce(`none:${p.id || p.name}`, `[hsn] product ${p.id ? `#${p.id} ` : ''}"${p.name}" has no HSN code and none could be matched — the invoice line prints without one. Set it in admin.`);
  return { hsn: '', unit: 'Nos', source: 'none' };
}

// Effective GST % for a shop product. A master rate on the product's OWN
// hsn_code wins (e.g. vermicompost 31010099 → 0%); else the category rate
// when set; else the product's own rate. Works on instances and plain objects.
function productGst(p = {}) {
  const own = p.hsn_code && byCode(p.hsn_code);
  if (own && own.gst_rate != null) return own.gst_rate;
  if (p.category && p.category.gst_rate != null) return Number(p.category.gst_rate);
  return Number(p.gst_rate) || 0;
}

function list() { return cache.rows; }

module.exports = {
  DEFAULT_ROWS, ready, list, byCode, byKey, forKey,
  sacForServiceType, serviceDefault, vermicompost, keywordMatch, productHsn, productGst,
};
