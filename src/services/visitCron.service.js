// ─────────────────────────────────────────────────────────────────────────────
// Scheduled visit / attendance jobs (scheduled in cron.service, IST):
//   • dueSoonReminders      — compost / fertilizer / next-action "Due Soon" (spec §13)
//   • checkoutReminders     — 18:00 check-out reminder (policy 12d.3)
//   • reportMissingCheckouts — next morning: missing check-outs to ops, no auto overtime
//   • gardenerVisitReminders — evening-before reminder of tomorrow's jobs (app reqs §13)
// Each is idempotent (sent markers on the rows), so a re-run never double-sends.
// ─────────────────────────────────────────────────────────────────────────────
const { Op } = require('sequelize');
const {
  Booking, User, VisitMaterial, VisitChecklistResponse, Attendance
} = require('../models');
const { nowIST, todayIST } = require('../utils/time');
const notify = () => require('./notification.service');

const LABEL = {
  compost: 'compost', vermicompost: 'vermicompost', manure: 'manure',
  fertilizer: 'fertilizer', pest_control: 'pest control', other: 'treatment'
};

// Rows due exactly N days from today (IST) that were not reminded yet. A newer
// record of the same kind for the same customer supersedes an older one.
async function dueSoonReminders({ days } = {}) {
  const Q = require('./visitQuality.service');
  const lead = days ?? Q.num(await Q.getSettings(), 'visit_due_reminder_days');
  const target = nowIST().add(lead, 'days').format('YYYY-MM-DD');
  const sent = { materials: 0, actions: 0 };
  const opsLines = [];

  const mats = await VisitMaterial.findAll({
    where: { next_due_date: { [Op.between]: [todayIST(), target] }, reminder_sent_at: null },
    order: [['created_at', 'DESC']]
  });
  const seen = new Set();
  for (const m of mats) {
    const booking = await Booking.findByPk(m.booking_id, { attributes: ['id', 'customer_id', 'booking_number', 'status'] });
    if (!booking || ['cancelled', 'failed'].includes(booking.status)) { await m.update({ reminder_sent_at: new Date() }); continue; }
    const kind = m.material_type ? { material_type: m.material_type } : { item: m.item };
    const key = `${booking.customer_id}:${m.material_type || m.item}`;
    // Superseded by a later application of the same kind for this customer?
    const later = await VisitMaterial.findAll({
      where: { id: { [Op.ne]: m.id }, created_at: { [Op.gt]: m.createdAt }, ...kind },
      attributes: ['booking_id'], raw: true
    });
    const newer = later.length
      ? await Booking.count({ where: { id: { [Op.in]: later.map(x => x.booking_id) }, customer_id: booking.customer_id } })
      : 0;
    if (newer || seen.has(key)) { await m.update({ reminder_sent_at: new Date() }); continue; }
    seen.add(key);
    const what = m.material_type ? LABEL[m.material_type] : m.item;
    await notify().notifyUserEverywhere(booking.customer_id, {
      title: '🌱 Due Soon',
      body: `Your plants are due for ${what} on ${m.next_due_date}. Book a visit or tell your gardener on the next visit.`,
      type: 'info',
      data: { type: 'visit_due_soon', screen: 'visit_report', booking_id: String(booking.id), due_date: String(m.next_due_date), kind: m.material_type || 'material' }
    }).catch(() => {});
    await m.update({ reminder_sent_at: new Date() });
    opsLines.push(`${what} due ${m.next_due_date} (booking ${booking.booking_number})`);
    sent.materials++;
  }

  const actions = await VisitChecklistResponse.findAll({
    where: { next_action_date: { [Op.between]: [todayIST(), target] }, reminder_sent_at: null }
  });
  for (const a of actions) {
    const booking = await Booking.findByPk(a.booking_id, { attributes: ['id', 'customer_id', 'booking_number', 'status'] });
    if (!booking || ['cancelled', 'failed'].includes(booking.status)) { await a.update({ reminder_sent_at: new Date() }); continue; }
    await notify().notifyUserEverywhere(booking.customer_id, {
      title: '🌱 Due Soon',
      body: `${a.next_action || 'Your gardener\'s recommended action'} is due on ${a.next_action_date}.`,
      type: 'info',
      data: { type: 'visit_due_soon', screen: 'visit_report', booking_id: String(booking.id), due_date: String(a.next_action_date), kind: 'next_action' }
    }).catch(() => {});
    await a.update({ reminder_sent_at: new Date() });
    opsLines.push(`${a.next_action || 'next action'} due ${a.next_action_date} (booking ${booking.booking_number})`);
    sent.actions++;
  }

  if (opsLines.length) {
    await notify().notifyAdmins({
      title: '🗓️ Customer Care Due Soon',
      body: `${opsLines.length} customer(s) have care due within ${lead} day(s): ${opsLines.slice(0, 8).join('; ')}${opsLines.length > 8 ? '…' : ''}`,
      type: 'info', data: { type: 'visit_due_soon_ops' }
    }).catch(() => {});
  }
  return sent;
}

// 18:00 IST: gardeners checked in today without a check-out.
async function checkoutReminders() {
  const rows = await Attendance.findAll({
    where: { date: todayIST(), checkin_at: { [Op.ne]: null }, checkout_at: null, checkout_reminder_sent_at: null }
  });
  for (const r of rows) {
    await notify().notifyUserEverywhere(r.gardener_id, {
      title: '⏰ Check Out',
      body: 'It is 6 PM — check out in the app when you finish your last job. Work after 6 PM counts as overtime only with ops approval.',
      type: 'info', data: { type: 'attendance_checkout_reminder', screen: 'attendance' }
    }).catch(() => {});
    await r.update({ checkout_reminder_sent_at: new Date() });
  }
  return rows.length;
}

// Next morning: yesterday's open days go to ops (no automatic overtime — the
// day pay accrues only once ops correct the record with a check-out time).
async function reportMissingCheckouts({ date } = {}) {
  const day = date || nowIST().subtract(1, 'day').format('YYYY-MM-DD');
  const rows = await Attendance.findAll({
    where: { date: day, checkin_at: { [Op.ne]: null }, checkout_at: null, missing_checkout_reported_at: null },
    include: [{ model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] }]
  });
  if (!rows.length) return 0;
  const { createTask } = require('./opsTasks.service');
  for (const r of rows) {
    const flags = new Set(r.flags || []);
    flags.add('missing_checkout');
    await r.update({ flags: [...flags], needs_review: true, missing_checkout_reported_at: new Date() });
    await createTask({
      type: 'missing_checkout',
      title: `Missing check-out: ${r.gardener?.name || 'Gardener #' + r.gardener_id} on ${day}`,
      description: 'Correct the attendance record (PATCH /admin/attendance/:id) with the real check-out time and a reason. No overtime is paid automatically.',
      gardener_id: r.gardener_id, attendance_id: r.id, source_key: `missing_checkout:${r.id}`
    }, { notify: false });
  }
  await notify().notifyAdmins({
    title: '🕕 Missing Check-outs',
    body: `${rows.length} gardener(s) did not check out on ${day}: ${rows.map(r => r.gardener?.name || `#${r.gardener_id}`).join(', ')}. Correct their attendance — no overtime is paid automatically.`,
    type: 'warning', data: { type: 'attendance_missing_checkout', date: day }
  }).catch(() => {});
  return rows.length;
}

// Evening before: each gardener gets one reminder listing tomorrow's jobs.
async function gardenerVisitReminders() {
  const tomorrow = nowIST().add(1, 'day').format('YYYY-MM-DD');
  const jobs = await Booking.findAll({
    where: { scheduled_date: tomorrow, gardener_id: { [Op.ne]: null }, status: 'assigned' },
    attributes: ['id', 'gardener_id', 'booking_number', 'scheduled_time', 'service_address'],
    order: [['scheduled_time', 'ASC']]
  });
  const by = {};
  for (const j of jobs) (by[j.gardener_id] = by[j.gardener_id] || []).push(j);
  for (const [gid, list] of Object.entries(by)) {
    const first = list[0];
    const t = first.scheduled_time ? String(first.scheduled_time).slice(0, 5) : 'your slot';
    await notify().notifyUserEverywhere(Number(gid), {
      title: '📅 Tomorrow\'s Visits',
      body: `You have ${list.length} visit${list.length > 1 ? 's' : ''} tomorrow (${tomorrow}). First at ${t}${first.service_address ? ` — ${String(first.service_address).slice(0, 60)}` : ''}.`,
      type: 'info',
      data: { type: 'visit_reminder', screen: 'jobs', date: tomorrow, booking_ids: list.map(j => j.id).join(',') }
    }).catch(() => {});
  }
  return Object.keys(by).length;
}

module.exports = { dueSoonReminders, checkoutReminders, reportMissingCheckouts, gardenerVisitReminders };
