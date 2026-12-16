// Panel-wide search behind the dashboard's search bar. Each source names the
// RBAC module that owns it; a caller only gets sources they may view. Results
// are { title, sub, status, href }, href being the dashboard page that opens
// the record (supervisors can't open /customers or /gardeners, so theirs go to
// their own pages). Add a source here and it shows up in the panel by itself.
const { Op } = require('sequelize');
const scope = require('./scope.service');
const rbac = require('./rbac.service');
const M = () => require('../models');

const LIMIT = 5;
const list = (path, q) => `${path}?q=${encodeURIComponent(q || '')}`;
const join = (...parts) => parts.filter(Boolean).join(' · ');
const person = (as) => ({ model: M().User, as, attributes: ['name', 'phone'] });

// columns: matched with LIKE. `$customer.name$` reaches into an include.
const SOURCES = [
  { label: 'Customers', module: 'customers', model: 'User', columns: ['name', 'phone', 'email'], supervisor: true,
    where: (_req, sc) => ({ role: 'customer', ...(sc && { id: { [Op.in]: [...sc.customerIds, 0] } }) }),
    row: (r, sc) => ({ title: r.name || r.phone, sub: join(r.phone, r.city), href: list(sc ? '/bookings' : '/customers', r.phone || r.name) }) },
  { label: 'Gardeners', module: 'staff', model: 'User', columns: ['name', 'phone'], supervisor: true,
    where: (_req, sc) => ({ role: 'gardener', ...(sc && { id: { [Op.in]: [...sc.gardenerIds, 0] } }) }),
    row: (r, sc) => ({ title: r.name, sub: join(r.phone, r.city), href: sc ? list('/supervisor/gardeners', r.phone) : `/gardeners/${r.id}` }) },
  { label: 'Bookings', module: 'bookings', model: 'Booking', columns: ['booking_number', '$customer.name$', '$customer.phone$'], include: () => [person('customer')], supervisor: true,
    where: (_req, sc) => (sc ? { [Op.and]: [scope.bookingWhere(sc)] } : {}),
    row: (r) => ({ title: r.booking_number, sub: join(r.customer?.name, r.scheduled_date), status: r.status, href: `/bookings/${r.id}` }) },
  { label: 'Leads', module: 'leads', model: 'Lead', columns: ['name', 'phone', 'email', 'city'],
    // Same rule as GET /admin/leads: others see only the leads they own.
    where: (req) => (['admin', 'business'].includes(req.user.role) ? {} : { assigned_to_id: req.user.id }),
    row: (r) => ({ title: r.name || r.phone, sub: join(r.phone, r.service), status: r.status, href: list('/leads', r.phone || r.name) }) },
  { label: 'Subscriptions', module: 'subscriptions', model: 'Subscription', columns: ['$customer.name$', '$customer.phone$'], include: () => [person('customer'), { model: M().ServicePlan, as: 'plan', attributes: ['name'] }],
    row: (r) => ({ title: r.customer?.name || `Subscription #${r.id}`, sub: r.plan?.name, status: r.status, href: list('/subscriptions', r.customer?.phone) }) },
  { label: 'Complaints', module: 'support', model: 'Complaint', columns: ['ticket_number', 'subject', '$customer.name$', '$customer.phone$'], include: () => [person('customer')],
    row: (r) => ({ title: r.subject || r.ticket_number || `Complaint #${r.id}`, sub: join(r.ticket_number, r.customer?.name), status: r.status, href: list('/complaints', r.ticket_number || r.subject) }) },
  { label: 'Shop orders', module: 'shop', model: 'Order', columns: ['order_number', '$customer.name$', '$customer.phone$'], include: () => [person('customer')],
    row: (r) => ({ title: r.order_number, sub: join(r.customer?.name, `₹${r.total_amount}`), status: r.status, href: list('/shop-orders', r.order_number) }) },
  { label: 'Products', module: 'shop', model: 'Product', columns: ['name'],
    row: (r) => ({ title: r.name, sub: `₹${r.price} · ${r.stock_quantity} in stock`, status: r.is_active ? null : 'hidden', href: list('/shop-products', r.name) }) },
  { label: 'Shop categories', module: 'shop', model: 'ProductCategory', columns: ['name'],
    row: (r) => ({ title: r.name, href: '/shop-categories' }) },
  { label: 'Transactions', module: 'payments', model: 'Payment', columns: ['transaction_id', 'txn_id', '$user.name$', '$user.phone$'], include: () => [person('user')],
    row: (r) => ({ title: r.txn_id || r.transaction_id || `Payment #${r.id}`, sub: join(r.user?.name, `₹${r.amount}`), status: r.status, href: list('/payments', r.transaction_id || r.txn_id || r.user?.name) }) },
  { label: 'Invoices', module: 'invoices', model: 'ManualInvoice', columns: ['invoice_number', 'customer_name', 'customer_phone'],
    row: (r) => ({ title: r.invoice_number, sub: r.customer_name, status: r.payment_status, href: list('/manual-invoices', r.invoice_number) }) },
  { label: 'Coupons', module: 'pricing', model: 'Coupon', columns: ['code', 'description'],
    row: (r) => ({ title: r.code, sub: r.description, href: '/coupons' }) },
  { label: 'Plans', module: 'pricing', model: 'ServicePlan', columns: ['name'],
    row: (r) => ({ title: r.name, sub: `₹${r.price}`, href: '/plans' }) },
  { label: 'Service zones', module: 'pricing', model: 'Geofence', columns: ['name', 'city'],
    row: (r) => ({ title: r.name, sub: r.city, href: '/geofencing' }) },
  { label: 'Banners', module: 'marketing', model: 'Banner', columns: ['title'],
    row: (r) => ({ title: r.title, href: '/banners' }) },
  { label: 'Blogs', module: 'marketing', model: 'Blog', columns: ['title'],
    row: (r) => ({ title: r.title, status: r.status, href: '/blogs' }) },
  { label: 'FAQs', module: 'marketing', model: 'Faq', columns: ['question'],
    row: (r) => ({ title: r.question, href: '/faqs' }) },
];

// [{ label, items: [{ id, title, sub, status, href }] }], empty groups left out.
async function search(req, q) {
  const term = `%${q}%`;
  const sc = await scope.supervisorScope(req);
  if (sc) sc.customerIds = await scope.customerIds(sc);
  const matrix = await rbac.getMatrix();
  const sources = SOURCES.filter((s) => (!sc || s.supervisor) && rbac.can(req.user, s.module, 'view', matrix));
  const groups = await Promise.all(sources.map(async (s) => {
    try {
      const rows = await M()[s.model].findAll({
        where: { ...(s.where ? s.where(req, sc) : {}), [Op.or]: s.columns.map((c) => ({ [c]: { [Op.like]: term } })) },
        include: s.include?.() ?? [], order: [['id', 'DESC']], limit: LIMIT, subQuery: false,
      });
      return { label: s.label, items: rows.map((r) => ({ id: r.id, sub: null, status: null, ...s.row(r, sc) })) };
    } catch (e) {
      // One failing source must not blank the whole search.
      console.error(`[search] ${s.label} failed:`, e.message);
      return { label: s.label, items: [] };
    }
  }));
  return groups.filter((g) => g.items.length);
}

module.exports = { search };
