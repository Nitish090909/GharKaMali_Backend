const { Product, ProductCategory, Order, OrderItem, Payment, Geofence, User, sequelize } = require('../models');
const { Op } = require('sequelize');

// Effective GST for a product: a GST-master rate on the product's own HSN
// code wins (vermicompost 31010099 → 0%); else the CATEGORY's rate when set
// (Plants 0%, Pots 18%); else the product's own. Works on model instances and
// toJSON() objects alike. Call `await hsn.ready()` first in async handlers.
const hsn = require('../services/hsnMaster.service');
const effectiveGst = (p) => hsn.productGst(p);
exports.effectiveGst = effectiveGst;

// ─── PUBLIC SHOP ENDPOINTS ──────────────────────────────────────────────────

// List all categories
exports.getCategories = async (req, res) => {
  try {
    const categories = await ProductCategory.findAll({
      where: { is_active: true },
      order: [['name', 'ASC']]
    });
    res.json({ success: true, data: categories });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// List products with filters
exports.getProducts = async (req, res) => {
  try {
    const { category, search, min_price, max_price, zone_id, geofence_id, sort } = req.query;
    await hsn.ready();
    const pageNum = Math.max(1, parseInt(req.query.page) || 1);
    const lim = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 500);
    const where = { is_active: true };

    let productMarkup = 0;
    const activeZoneId = geofence_id || zone_id || (req.user ? (req.user.geofence_id || req.user.service_zone_id) : null);
    if (activeZoneId) {
      const zone = await Geofence.findByPk(activeZoneId);
      if (zone) productMarkup = parseFloat(zone.product_markup) || 0;
    }

    if (category) {
      const catObj = await ProductCategory.findOne({
        where: { [Op.or]: [{ slug: category }, { name: category }] }
      });
      where.category_id = catObj ? catObj.id : -1; // no match → empty result
    }

    if (min_price || max_price) {
      where.price = {};
      if (min_price) where.price[Op.gte] = parseFloat(min_price);
      if (max_price) where.price[Op.lte] = parseFloat(max_price);
    }

    // Location availability filtered in SQL so pagination counts stay accurate.
    const gfIdForFilter = geofence_id || (req.user ? req.user.geofence_id : null);
    if (gfIdForFilter) {
      const gf = Number(gfIdForFilter);
      if (!Number.isNaN(gf)) {
        where[Op.and] = [
          ...(where[Op.and] || []),
          sequelize.literal(`(available_geofence_ids IS NULL OR JSON_LENGTH(available_geofence_ids) = 0 OR JSON_CONTAINS(available_geofence_ids, '${gf}') OR JSON_CONTAINS(available_geofence_ids, '"${gf}"'))`),
        ];
      }
    }

    // Server-side sort (so it spans all pages, not just the current one).
    let order;
    if (sort === 'price_asc') order = [['price', 'ASC']];
    else if (sort === 'price_desc') order = [['price', 'DESC']];
    else if (sort === 'rating') order = [['rating', 'DESC'], ['created_at', 'DESC']];
    else order = [['created_at', 'DESC']]; // featured / newest

    const applyMarkup = (json) => {
      if (productMarkup > 0) {
        json.price = parseFloat(json.price) + productMarkup;
        json.mrp = json.mrp ? parseFloat(json.mrp) + productMarkup : null;
        json.location_markup = productMarkup;
      }
      // Clients read gst_rate off the product — serve the EFFECTIVE rate so the
      // website/app cart GST matches what checkout will actually charge.
      json.gst_rate = effectiveGst(json);
      return json;
    };
    const catInclude = [{ model: ProductCategory, as: 'category', attributes: ['name', 'slug', 'gst_rate'] }];
    const meta = (total) => ({ total, page: pageNum, pages: Math.max(1, Math.ceil(total / lim)), limit: lim });

    // ── Search: SQL prefilter on name/description, JS relevance rank, then page ──
    if (search) {
      where[Op.or] = [
        { name: { [Op.like]: `%${search}%` } },
        { description: { [Op.like]: `%${search}%` } },
      ];
      const rows = await Product.findAll({ where, include: catInclude, order, limit: 500 });
      const q = search.toLowerCase();
      const score = (p) => {
        const name = (p.name || '').toLowerCase();
        const tags = JSON.stringify(p.tags || '').toLowerCase();
        const desc = (p.description || '').toLowerCase();
        const longDesc = (p.long_description || '').toLowerCase();
        const feats = JSON.stringify(p.features || '').toLowerCase();
        const faqsStr = JSON.stringify(p.faqs || '').toLowerCase();
        if (name === q) return 100;
        if (name.startsWith(q)) return 90;
        if (name.includes(q)) return 80;
        if (tags.includes(q)) return 60;
        if (desc.includes(q)) return 40;
        if (longDesc.includes(q)) return 30;
        if (feats.includes(q)) return 20;
        if (faqsStr.includes(q)) return 10;
        return 0;
      };
      const ranked = rows.map(p => applyMarkup(p.toJSON()))
        .filter(p => score(p) > 0)
        .sort((a, b) => score(b) - score(a));
      const start = (pageNum - 1) * lim;
      return res.json({ success: true, data: ranked.slice(start, start + lim), ...meta(ranked.length) });
    }

    // ── Browse: SQL pagination with accurate total ──
    const { count, rows } = await Product.findAndCountAll({
      where,
      include: catInclude,
      order,
      limit: lim,
      offset: (pageNum - 1) * lim,
      distinct: true,
    });
    res.json({ success: true, data: rows.map(p => applyMarkup(p.toJSON())), ...meta(count) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get product detail
exports.getProductDetail = async (req, res) => {
  try {
    await hsn.ready();
    const product = await Product.findOne({
      where: { id: req.params.id, is_active: true },
      include: [{ model: ProductCategory, as: 'category' }]
    });
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });

    let json = product.toJSON();
    json.gst_rate = effectiveGst(json); // category rate wins when set
    const { zone_id, geofence_id } = req.query;
    const activeZoneId = geofence_id || zone_id || (req.user ? (req.user.geofence_id || req.user.service_zone_id) : null);
    if (activeZoneId) {
      const zone = await Geofence.findByPk(activeZoneId);
      if (zone) {
        const productMarkup = parseFloat(zone.product_markup) || 0;
        if (productMarkup > 0) {
          json.price = parseFloat(json.price) + productMarkup;
          json.mrp = json.mrp ? parseFloat(json.mrp) + productMarkup : null;
          json.location_markup = productMarkup;
        }
      }
    }

    res.json({ success: true, data: json });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ─── CUSTOMER ORDER ENDPOINTS ───────────────────────────────────────────────

// Create order / Checkout
exports.createOrder = async (req, res) => {
  const t = await sequelize.transaction();
  try {
    const {
      items, shipping_address, shipping_city, shipping_pincode, notes, zone_id,
      geofence_id, service_latitude, service_longitude,
      // GST fields
      apply_gst, shipping_state, billing_gstin, billing_business_name,
      // Discount coupon
      coupon_code,
      // Payment
      payment_method,
      // Book a Mali fields
      book_mali, service_address_for_mali, scheduled_date_for_mali, zone_id_for_mali,
      service_bookings
    } = req.body;
    // Online (Razorpay) orders are created pending and marked paid by the
    // payment verification/webhook. Other methods keep the existing behaviour.
    const onlinePayment = payment_method === 'razorpay';
    
    if ((!items || !items.length) && (!service_bookings || !service_bookings.length)) {
      return res.status(400).json({ success: false, message: 'Cart is empty' });
    }

    let productMarkup = 0;
    const activeZoneId = geofence_id || zone_id || req.user.geofence_id || req.user.service_zone_id;
    if (activeZoneId) {
      const zone = await Geofence.findByPk(activeZoneId);
      if (zone) productMarkup = parseFloat(zone.product_markup) || 0;
    }

    let subtotal = 0;
    let gstAmount = 0;
    const orderItemsData = [];
    await hsn.ready();

    // sum product items
    if (items && Array.isArray(items)) {
      for (const item of items) {
        const product = await Product.findByPk(item.product_id, {
          include: [{ model: ProductCategory, as: 'category', attributes: ['gst_rate', 'hsn_code'] }],
        });
        if (!product || !product.is_active) {
          throw new Error(`Product ${item.product_id} is no longer available`);
        }
        const finalPrice = parseFloat(product.price) + productMarkup;
        const itemTotal = finalPrice * item.quantity;
        subtotal += itemTotal;
        // GST is ALWAYS charged on products. apply_gst only means the customer
        // provided a GSTIN so the tax invoice carries it (input-credit claim).
        const rate = effectiveGst(product); // master HSN rate → category → product
        orderItemsData.push({
          product_id: product.id, quantity: item.quantity, price: finalPrice,
          gst_rate: rate, // snapshot — rate may change later
        });
        await product.decrement('stock_quantity', { by: item.quantity, transaction: t });
      }
    }

    // sum service bookings
    let serviceTotal = 0;
    if (service_bookings && Array.isArray(service_bookings)) {
      for (const service of service_bookings) {
        serviceTotal += (parseFloat(service.price) || 0);
      }
    }

    // ── Discount coupon (against product subtotal), taken off BEFORE GST ─────
    // (16 Dec ruling, same as monthly plans and bookings): the discount is
    // split over the items by value and GST is charged on each item's
    // discounted value. The invoice re-splits it the same way (coupon_pre_tax).
    let discountAmount = 0;
    let appliedCouponCode = null;
    let couponResult = null;
    if (coupon_code && String(coupon_code).trim()) {
      const { validateCoupon } = require('../utils/coupon');
      couponResult = await validateCoupon(coupon_code, subtotal);
      if (!couponResult.ok) {
        throw new Error(couponResult.reason || 'Coupon could not be applied');
      }
      discountAmount = couponResult.discount;
      appliedCouponCode = couponResult.coupon.code;
    }
    const { priceLines } = require('../utils/taxLines');
    const pricedItems = priceLines(orderItemsData.map((it) => ({
      gross: Math.round(it.price * it.quantity * 100) / 100, gst_rate: it.gst_rate,
    })), discountAmount);
    gstAmount = Math.round(pricedItems.reduce((s, l) => s + l.gst, 0) * 100) / 100;
    const itemsNet = pricedItems.reduce((s, l) => s + l.total, 0);
    let totalAmount = Math.max(0, Math.round((itemsNet + serviceTotal) * 100) / 100);
    if (couponResult) {
      const result = couponResult;
      // Atomically claim one redemption inside the transaction. The conditional
      // WHERE closes the race where two concurrent orders both pass the limit
      // check — the row lock serializes them and only one can increment.
      // BULKUPDATE → affected-row count on both MySQL and sqlite.
      const claimed = await sequelize.query(
        'UPDATE coupons SET usage_count = usage_count + 1 WHERE id = :id AND (usage_limit IS NULL OR usage_count < usage_limit)',
        { replacements: { id: result.coupon.id }, transaction: t, type: require('sequelize').QueryTypes.BULKUPDATE }
      );
      if (!claimed) {
        throw new Error('This coupon has just reached its usage limit. Please remove it and try again.');
      }
    }

    const orderNumber = `GKM-ORD-${Date.now()}`;
    const txnid = `GKM-TXN-${Date.now()}`;
    
    // Create Order
    const order = await Order.create({
      order_number: orderNumber,
      customer_id: req.user.id,
      zone_id: activeZoneId,
      geofence_id: activeZoneId,
      total_amount: totalAmount,
      shipping_address,
      shipping_city,
      shipping_pincode,
      service_latitude: service_latitude || null,
      service_longitude: service_longitude || null,
      notes,
      status: onlinePayment ? 'pending' : 'processing',
      payment_status: onlinePayment ? 'pending' : 'paid',
      payment_id: onlinePayment ? null : txnid,
      apply_gst: !!apply_gst,
      gst_amount: gstAmount,
      shipping_state: shipping_state || null,
      billing_gstin: billing_gstin || null,
      billing_business_name: billing_business_name || null,
      coupon_code: appliedCouponCode,
      discount_amount: discountAmount,
      coupon_pre_tax: true,
    }, { transaction: t });

    // Create Order Items
    await OrderItem.bulkCreate(
      orderItemsData.map(item => ({ ...item, order_id: order.id })),
      { transaction: t }
    );

    // Create a paid audit record only for non-online orders. Online (Razorpay)
    // orders get their Payment row from the Razorpay order/verify flow instead.
    if (!onlinePayment) {
      try {
        const { Payment } = require('../models');
        await Payment.create({
          transaction_id: txnid,
          user_id: req.user.id,
          amount: totalAmount,
          type: 'order',
          status: 'success',
          payment_for: `Order-${order.order_number}`,
          gateway_response: { order_id: order.id, mock: true }
        });
      } catch (_) { /* Non-critical, ignore */ }
    }

    // ── Book a Mali if requested ─────────────────────────────────────────────
    let maliBookingResults = [];
    if (book_mali) {
      try {
        const { Booking } = require('../models');
        
        // Handle new array-based service bookings from unified cart
        if (Array.isArray(service_bookings) && service_bookings.length > 0) {
          for (const service of service_bookings) {
            const bkgNumber = `GKM-BKG-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
            const otpCode = Math.floor(1000 + Math.random() * 9000).toString();
            
            const booking = await Booking.create({
              booking_number: bkgNumber,
              customer_id: req.user.id,
              zone_id: service.zone_id || zone_id_for_mali || null,
              geofence_id: service.geofence_id || geofence_id || zone_id_for_mali || null,
              booking_type: 'ondemand',
              status: 'pending',
              scheduled_date: service.scheduled_date || new Date().toISOString().split('T')[0],
              scheduled_time: service.scheduled_time || '09:00',
              otp: otpCode,
              service_address: service.service_address || shipping_address || '',
              service_latitude: service.service_latitude || 0,
              service_longitude: service.service_longitude || 0,
              plant_count: service.plant_count || 5,
              base_amount: service.price || 0,
              total_amount: service.price || 0,
              customer_notes: service.notes ? `${service.notes}\n(Via Order ${orderNumber})` : `Booked alongside shop order ${orderNumber}.`
            }, { transaction: t });
            
            maliBookingResults.push({
              booking_number: booking.booking_number,
              status: 'pending'
            });
          }
        } else {
          // Fallback to legacy single-booking logic
          const tomorrow = new Date();
          tomorrow.setDate(tomorrow.getDate() + 1);
          const scheduledDate = scheduled_date_for_mali || tomorrow.toISOString().split('T')[0];
          const maliAddr = service_address_for_mali || shipping_address || '';
          const maliBooking = await Booking.create({
            booking_number: `GKM-BKG-${Date.now()}`,
            customer_id: req.user.id,
            zone_id: zone_id_for_mali || null,
            geofence_id: geofence_id || zone_id_for_mali || null,
            booking_type: 'ondemand',
            status: 'pending',
            scheduled_date: scheduledDate,
            service_address: maliAddr,
            service_latitude: 0,
            service_longitude: 0,
            otp: Math.floor(1000 + Math.random() * 9000).toString(),
            total_amount: 0,
            customer_notes: `Booked alongside shop order ${orderNumber}. Please contact customer to confirm visit details.`
          }, { transaction: t });
          
          maliBookingResults.push({
            booking_number: maliBooking.booking_number,
            status: 'pending'
          });
        }
      } catch (err) {
        console.error("Booking Creation Error in Order Controller:", err.message);
        throw err; // Re-throw to trigger rollback
      }
    }

    await t.commit();

    // ── NOTIFY ─────────────────────────────────────────────────────────────
    const notificationService = require('../services/notification.service');
    
    // Notify User
    await notificationService.notifyUser(req.user.id, {
      title: '📦 Order Placed!',
      body: `Your order ${order.order_number} has been received and is processing.`,
      type: 'success',
      data: { order_id: order.id }
    });

    // Notify Admins
    await notificationService.notifyAdmins({
      title: '🛒 New Shop Order',
      body: `Order ${order.order_number} received from ${req.user.name}. Total: ₹${totalAmount}`,
      type: 'success',
      data: { order_id: order.id }
    });

    // Notify about each booking if created
    for (const bRef of maliBookingResults) {
      await notificationService.notifyAdmins({
        title: '🌿 New Service Booking',
        body: `Booking ${bRef.booking_number} created via Shop Order ${order.order_number}`,
        type: 'info',
        data: { booking_number: bRef.booking_number }
      });
    }

    // Notify finance for paid-at-creation (non-online) orders. Online (Razorpay)
    // orders are reported from fulfillEntity once payment is verified, so they are
    // NOT emailed here to avoid duplicates / reporting unpaid orders.
    if (!onlinePayment) {
      require('../services/financeMail').notifyOrder(order.id, payment_method || 'COD');
    }

    return res.json({
      success: true,
      message: book_mali
        ? 'Order placed & Mali booked! Our gardener will contact you soon.'
        : 'Order placed successfully! Payment confirmed.',
      data: {
        order_number: order.order_number,
        order_id: order.id,
        total_amount: totalAmount,
        payment_status: 'paid',
        txnid,
        mali_bookings: maliBookingResults
      }
    });

  } catch (err) {
    if (t && !t.finished) await t.rollback();
    console.error("Create Order Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get my orders
exports.getMyOrders = async (req, res) => {
  try {
    const orders = await Order.findAll({
      where: { customer_id: req.user.id },
      include: [
        { 
          model: OrderItem,
          as: 'items',
          include: [{ model: Product, as: 'product', attributes: ['name', 'icon_key', 'images', 'gst_rate', 'description'] }]
        }
      ],
      order: [['created_at', 'DESC']]
    });
    res.json({ success: true, data: orders });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
