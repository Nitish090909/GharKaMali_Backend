// Promotional banners: the strip on the customer app's home screen and the
// background of the website's homepage hero. Admins manage them from the panel;
// the app and the website read GET /banners. The panel crops one photo to each
// shape: image 12:5 (app), web_image 16:9 and mobile_image 9:16 (website).
// In the app a ready-made design (poster, 3:2) is shown whole instead; its `image` is the
// same design padded to 12:5 for app versions that don't know posters.
const path = require('path');
const { Op } = require('sequelize');
const { Banner, Product, ProductCategory } = require('../models');
const { SERVICE_TYPES } = require('../config/serviceTypes');

const BASE_URL = () => process.env.BASE_URL || 'http://localhost:3000';

// Where a tap leads: link_type + link_value.
//   none      not tappable
//   page      a key of PAGES
//   service   a service slug (opens its booking / details)
//   product   product id          category  product category id
//   url       any https address; https://wa.me/<number>?text=… is a WhatsApp chat
// PAGES keys are mapped to screens in GKM lib/data/banner_link.dart and to
// paths in the website's src/lib/bannerLink.ts — add a key in all three.
const PAGES = {
  book: 'Book a one-time visit',
  'monthly-care': 'Monthly care planner',
  plans: 'Plans',
  services: 'All services',
  shop: 'Plant shop',
  'green-makeover': 'Green Makeover',
  prive: 'Privé',
  plantopedia: 'Plantopedia',
  wallet: 'Wallet',
  subscriptions: 'My subscriptions',
  bookings: 'My bookings',
};
const SERVICES = {
  ...Object.fromEntries(Object.entries(SERVICE_TYPES).map(([slug, s]) => [slug, s.name])),
  'one-time-plant-care': 'One-time plant care',
  'monthly-plant-care': 'Monthly plant care',
};
const PLACEMENTS = ['app', 'website', 'both'];
const ORDER = [['display_order', 'ASC'], ['created_at', 'DESC']];

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const fail = (res, err) => res.status(err.status || 500).json({ success: false, message: err.message });
// Each upload field is stored in the column `<field>_url`. The *original ones
// are uncropped photos, kept so the panel can crop again.
const FILE_FIELDS = ['image', 'original', 'web_image', 'web_original', 'mobile_image', 'mobile_original', 'poster'];
exports.FILE_FIELDS = FILE_FIELDS;
const fileUrls = (req) => Object.fromEntries(FILE_FIELDS.filter((f) => req.files?.[f]?.[0])
  .map((f) => [`${f}_url`, `${BASE_URL()}/uploads/banners/${req.files[f][0].filename}`]));

async function cleanLink(type, rawValue) {
  const value = String(rawValue ?? '').trim();
  switch (type) {
    case 'none': return { link_type: 'none', link_value: null };
    case 'page': if (Object.hasOwn(PAGES, value)) break; throw badRequest('Choose which page the banner opens');
    case 'service': if (Object.hasOwn(SERVICES, value)) break; throw badRequest('Choose which service the banner opens');
    case 'product': if (/^\d+$/.test(value) && await Product.count({ where: { id: value } })) break; throw badRequest('Choose which product the banner opens');
    case 'category': if (/^\d+$/.test(value) && await ProductCategory.count({ where: { id: value } })) break; throw badRequest('Choose which category the banner opens');
    case 'url': {
      let ok = false;
      try { ok = new URL(value).protocol === 'https:'; } catch { /* not a URL */ }
      if (!ok) throw badRequest('Enter a full web address starting with https://');
      if (value.length > 2000) throw badRequest('This link or WhatsApp message is too long. Please shorten it.');
      break;
    }
    default: throw badRequest('Unknown banner link type');
  }
  return { link_type: type, link_value: value };
}

// Only these fields are writable; anything absent from the body is left alone.
async function readBody(body) {
  const data = {};
  if (body.title !== undefined) data.title = String(body.title).trim() || null;
  if (body.is_poster === 'false') data.poster_url = null; // back to a plain photo
  if (body.cta_text !== undefined) data.cta_text = String(body.cta_text).trim().slice(0, 40) || null;
  if (body.display_order !== undefined) data.display_order = Number(body.display_order) || 0;
  if (body.is_active !== undefined) data.is_active = body.is_active !== 'false' && body.is_active !== false;
  if (body.placement !== undefined) {
    if (!PLACEMENTS.includes(body.placement)) throw badRequest('Choose where the banner shows');
    data.placement = body.placement;
  }
  if (body.link_type !== undefined) Object.assign(data, await cleanLink(body.link_type, body.link_value));
  return data;
}

// Adds link_name (and link_slug for categories) to each row. link_missing marks
// a product / category that was deleted or hidden since the banner was made.
async function withLinks(rows) {
  const ids = (type) => rows.filter((b) => b.link_type === type).map((b) => b.link_value);
  const load = async (Model, list) => new Map((list.length
    ? await Model.findAll({ where: { id: { [Op.in]: list }, is_active: true }, attributes: ['id', 'name', 'slug'], raw: true })
    : []).map((r) => [String(r.id), r]));
  const [products, categories] = await Promise.all([load(Product, ids('product')), load(ProductCategory, ids('category'))]);
  return rows.map((row) => {
    const b = row.toJSON();
    const target = b.link_type === 'product' ? products.get(b.link_value)
      : b.link_type === 'category' ? categories.get(b.link_value) : null;
    b.link_name = target?.name ?? (b.link_type === 'page' ? PAGES[b.link_value] : b.link_type === 'service' ? SERVICES[b.link_value]
      : b.link_type === 'url' && b.link_value?.startsWith('https://wa.me/') ? 'WhatsApp' : null) ?? null;
    if (b.link_type === 'category') b.link_slug = target?.slug || null;
    b.link_missing = ['product', 'category'].includes(b.link_type) && !target;
    return b;
  });
}

// Public: active banners in display order. ?platform=website for the site;
// anything else is the app (older app builds send no platform).
exports.getActiveBanners = async (req, res) => {
  try {
    const platform = req.query.platform === 'website' ? 'website' : 'app';
    const list = await withLinks(await Banner.findAll({
      where: { is_active: true, placement: [platform, 'both'] },
      attributes: { exclude: ['original_url', 'web_original_url', 'mobile_original_url'] },
      order: ORDER,
    }));
    // A banner for a product that is gone opens the shop instead of an error.
    res.json({ success: true, data: list.map(({ link_missing, ...b }) => (link_missing
      ? { ...b, link_type: 'page', link_value: 'shop', link_name: PAGES.shop } : b)) });
  } catch (err) { fail(res, err); }
};

// Admin: all banners
exports.getAdminBanners = async (req, res) => {
  try {
    res.json({ success: true, data: await withLinks(await Banner.findAll({ order: ORDER })) });
  } catch (err) { fail(res, err); }
};

// Admin: what a banner can link to (products and categories come from /shop)
exports.getLinkOptions = (req, res) => {
  const list = (o) => Object.entries(o).map(([value, label]) => ({ value, label }));
  res.json({ success: true, data: { pages: list(PAGES), services: list(SERVICES) } });
};

// Admin: the uncropped photo (?shape=web|mobile for that crop's own), for re-cropping in the panel. /uploads is served by
// nginx without CORS headers, so the browser can't edit that copy directly.
exports.getPhoto = async (req, res) => {
  try {
    const item = await Banner.findByPk(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Banner not found' });
    const own = { web: item.web_original_url, mobile: item.mobile_original_url }[req.query.shape];
    const file = path.basename(own || item.original_url || item.image_url);
    res.sendFile(path.resolve(process.env.UPLOAD_PATH || './uploads', 'banners', file), (err) => {
      if (err && !res.headersSent) res.status(404).json({ success: false, message: 'The photo file is missing' });
    });
  } catch (err) { fail(res, err); }
};

// Admin: upload a new banner (an app or website image is required)
exports.createBanner = async (req, res) => {
  try {
    const files = fileUrls(req);
    // Website-only banners have no app crop; image_url is never empty.
    files.image_url ||= files.web_image_url || files.poster_url;
    if (!files.image_url) throw badRequest('Please upload a banner image');
    const item = await Banner.create({ ...(await readBody(req.body)), ...files });
    res.status(201).json({ success: true, data: item });
  } catch (err) { fail(res, err); }
};

// Admin: update a banner (new image optional)
exports.updateBanner = async (req, res) => {
  try {
    const item = await Banner.findByPk(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Banner not found' });
    await item.update({ ...(await readBody(req.body)), ...fileUrls(req) });
    res.json({ success: true, data: item });
  } catch (err) { fail(res, err); }
};

// Admin: remove a banner
exports.deleteBanner = async (req, res) => {
  try {
    const item = await Banner.findByPk(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Banner not found' });
    await item.destroy();
    res.json({ success: true, message: 'Banner deleted' });
  } catch (err) { fail(res, err); }
};
