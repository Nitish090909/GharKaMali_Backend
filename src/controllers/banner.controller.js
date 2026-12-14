// Advertisement banners shown on the customer app's home screen.
// Admins upload/remove them from the panel; the app reads GET /banners.
const { Banner } = require('../models');

const BASE_URL = () => process.env.BASE_URL || 'http://localhost:3000';

// Public: active banners for the app, in display order
exports.getActiveBanners = async (req, res) => {
  try {
    const list = await Banner.findAll({
      where: { is_active: true },
      order: [['display_order', 'ASC'], ['created_at', 'DESC']]
    });
    res.json({ success: true, data: list });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Admin: all banners
exports.getAdminBanners = async (req, res) => {
  try {
    const list = await Banner.findAll({
      order: [['display_order', 'ASC'], ['created_at', 'DESC']]
    });
    res.json({ success: true, data: list });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Admin: upload a new banner (image file required)
exports.createBanner = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Please upload a banner image' });
    const { title, display_order, is_active } = req.body;
    const image_url = `${BASE_URL()}/uploads/banners/${req.file.filename}`;
    const item = await Banner.create({
      title: title || null,
      image_url,
      display_order: Number(display_order) || 0,
      is_active: is_active !== 'false' && is_active !== false,
    });
    res.status(201).json({ success: true, data: item });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Admin: update a banner (new image optional)
exports.updateBanner = async (req, res) => {
  try {
    const item = await Banner.findByPk(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Banner not found' });
    const data = { ...req.body };
    if (data.is_active !== undefined) data.is_active = data.is_active !== 'false' && data.is_active !== false;
    if (req.file) data.image_url = `${BASE_URL()}/uploads/banners/${req.file.filename}`;
    await item.update(data);
    res.json({ success: true, data: item });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Admin: remove a banner
exports.deleteBanner = async (req, res) => {
  try {
    const item = await Banner.findByPk(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Banner not found' });
    await item.destroy();
    res.json({ success: true, message: 'Banner deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
