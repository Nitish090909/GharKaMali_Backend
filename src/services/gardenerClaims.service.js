// ─── GARDENER PAY CLAIMS & EVENTS (Gardener Policy v1.1) ─────────────────────
//   Overtime approvals   4.3.6 / 12d.2–3 (claims raised by gardenerEarnings)
//   Petrol claims        4.1.2 (A) / 4.3.7 (C); B gets none (4.2.3)
//   Pay events           4.4 refunds, customer no-show, compost returns;
//                        4.2.2 partner-product sales (5%, B) and off-booking
//                        compost sales (10%, all models)
//   Misconduct           4.3.4 / 7.3 upheld misconduct records
// Every approval/decision needs a reason (12g.2) and tells the gardener
// (12g.1). Ledger lines are idempotent per source row.
const moment = require('moment');
const { Op } = require('sequelize');
const {
  OvertimeClaim, PetrolClaim, GardenerPayEvent, GardenerMisconduct, GardenerEarning, GardenerProfile,
  GardenerDayOutcome, Booking, User, sequelize,
} = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST, todayIST } = require('../utils/time');
const earnings = () => require('./gardenerEarnings.service');

const httpError = (s, m) => Object.assign(new Error(m), { status: s });
const rupees = (p) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const notify = (uid, payload) => require('./notification.service').notifyUserEverywhere(uid, payload)
  .catch((e) => console.error('[claims] notify failed:', e.message));
const notifyOps = (payload) => require('./notification.service').notifyAdmins(payload).catch(() => {});
const needReason = (r, min = 3) => {
  const s = String(r || '').trim();
  if (s.length < min) throw httpError(400, 'A reason is required');
  return s.slice(0, 500);
};
const intPaise = (v, label) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) throw httpError(400, `${label} must be a positive amount in paise`);
  return n;
};
const gardenerInclude = { model: User, as: 'gardener', attributes: ['id', 'name', 'phone'] };

// ─── Overtime ────────────────────────────────────────────────────────────────
async function listOvertime({ status, gardener_id, period } = {}) {
  const where = {};
  if (status) {
    if (!['pending', 'approved', 'rejected'].includes(status)) throw httpError(400, 'status must be pending, approved or rejected');
    where.status = status;
  }
  if (gardener_id) where.gardener_id = Number(gardener_id);
  if (/^\d{4}-\d{2}$/.test(period || '')) where.date = { [Op.between]: [`${period}-01`, moment(`${period}-01`).endOf('month').format('YYYY-MM-DD')] };
  const rows = await OvertimeClaim.findAll({
    where, include: [gardenerInclude, { model: Booking, as: 'lastBooking', attributes: ['id', 'booking_number', 'completed_at'] }],
    order: [['status', 'ASC'], ['date', 'DESC']], limit: 500,
  });
  const now = new Date();
  return rows.map((r) => ({ ...r.toJSON(), overdue: r.status === 'pending' && r.due_at && r.due_at < now }));
}

async function decideOvertime(id, admin, { decision, approved_minutes, reason } = {}) {
  if (!['approve', 'reject'].includes(decision)) throw httpError(400, "decision must be 'approve' or 'reject'");
  const note = needReason(reason);
  const cfg = await getPolicy();
  const d = cfg.day;
  const result = await sequelize.transaction(async (t) => {
    const claim = await OvertimeClaim.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!claim) throw httpError(404, 'Overtime claim not found');
    if (claim.status !== 'pending') throw httpError(409, `This claim was already ${claim.status}`);
    const patch = { decided_by: admin.id, decided_by_name: admin.name || null, decision_reason: note, decided_at: new Date() };
    if (decision === 'reject') {
      await claim.update({ ...patch, status: 'rejected' }, { transaction: t });
      return claim;
    }
    let minutes = claim.claimed_minutes;
    if (approved_minutes !== undefined && approved_minutes !== null && approved_minutes !== '') {
      minutes = Math.round(Number(approved_minutes));
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 720) throw httpError(400, 'approved_minutes must be 0–720');
    }
    const block = d.overtime_block_minutes || 30;
    const blocks = Math.floor(minutes / block); // completed blocks only (4.3.6)
    const paise = Math.round(blocks * d.overtime_rate_paise_per_hour * block / 60);
    const date = String(claim.date).slice(0, 10);
    let earningId = null;
    if (paise > 0) {
      const row = await earnings().accrue({
        gardener_id: claim.gardener_id, period: await earnings().openPeriod(claim.gardener_id, date.slice(0, 7)),
        entry_type: 'overtime', amount_paise: paise, source_type: 'overtime_claim', source_id: claim.id,
        notes: `Approved overtime ${date}: ${blocks}×${block} min (${minutes} min after ${d.shift_end})`,
        meta: { approved_minutes: minutes, blocks }, created_by: admin.id, policy_version: cfg.version,
      }, { transaction: t });
      earningId = row?.id || null;
    }
    await claim.update({ ...patch, status: 'approved', approved_minutes: minutes, approved_paise: paise, earning_id: earningId }, { transaction: t });
    return claim;
  });
  notify(result.gardener_id, {
    title: result.status === 'approved' ? `✅ Overtime approved: ${rupees(result.approved_paise || 0)}` : 'Overtime not approved',
    body: `${moment(String(result.date).slice(0, 10)).format('D MMM')}: ${result.status === 'approved'
      ? `${result.approved_minutes} min after ${d.shift_end} approved — ${rupees(result.approved_paise || 0)} added to your earnings.`
      : 'your overtime claim was rejected.'} Reason: ${note}`,
    type: result.status === 'approved' ? 'success' : 'info',
    data: { type: 'overtime_claim', screen: 'earnings', overtime_claim_id: result.id, status: result.status },
  });
  return result;
}

// Daily: pending overtime past the 2-working-day review window → one alert a day.
async function escalateOverdueOvertime(today = todayIST()) {
  const rows = await OvertimeClaim.findAll({
    where: { status: 'pending', due_at: { [Op.lt]: new Date() }, [Op.or]: [{ escalated_on: null }, { escalated_on: { [Op.ne]: today } }] },
  });
  if (!rows.length) return { escalated: 0 };
  await OvertimeClaim.update({ escalated_on: today }, { where: { id: rows.map((r) => r.id) } });
  notifyOps({
    title: `⏰ ${rows.length} overtime claim${rows.length > 1 ? 's' : ''} overdue`,
    body: 'Policy 4.3.6: unapproved overtime is reviewed within 2 working days. Approve or reject them from Payouts → Overtime.',
    type: 'warning', data: { overtime_claim_ids: rows.map((r) => r.id) },
  });
  return { escalated: rows.length };
}

// ─── Petrol ──────────────────────────────────────────────────────────────────
function petrolEligible(cfg, model) {
  const v = { SALARIED: cfg.salaried.petrol, DAY_BASED: cfg.day.petrol, COMMISSION: cfg.commission.petrol }[model];
  return !!v && v !== 'none';
}

// Claims for month M close on payout.claims_close_day of M+1 (9.1).
function claimWindowOpen(claimDate, cfg) {
  const close = moment(claimDate).startOf('month').add(1, 'month').date(cfg.payout.claims_close_day || 2).format('YYYY-MM-DD');
  return todayIST() <= close;
}

async function submitPetrol(gardener, body = {}, file) {
  const cfg = await getPolicy();
  const profile = await GardenerProfile.findOne({ where: { user_id: gardener.id } });
  if (!profile || profile.engagement_status !== 'ACTIVE') throw httpError(403, 'Only active gardeners can claim petrol');
  const date = String(body.claim_date || body.date || '').slice(0, 10);
  if (!DATE_RE.test(date) || !moment(date, 'YYYY-MM-DD', true).isValid()) throw httpError(400, 'claim_date is required (YYYY-MM-DD)');
  if (date > todayIST()) throw httpError(400, 'claim_date cannot be in the future');
  const model = await earnings().modelOn(gardener.id, date, profile.engagement_model);
  if (!petrolEligible(cfg, model)) throw httpError(403, 'Petrol is not reimbursed on the commission model (policy 4.2.3)');
  if (!claimWindowOpen(date, cfg)) throw httpError(400, `Claims for ${moment(date).format('MMMM')} closed on day ${cfg.payout.claims_close_day} of the next month`);

  let km = null;
  if (body.km !== undefined && body.km !== null && body.km !== '') {
    km = Number(body.km);
    if (!Number.isFinite(km) || km <= 0 || km > 1000) throw httpError(400, 'km must be between 0 and 1000');
  }
  const rate = cfg.petrol.rate_per_km_paise || 0;
  let amount;
  if (rate > 0 && km) amount = Math.round(km * rate);
  else if (body.amount_paise !== undefined && body.amount_paise !== '') amount = intPaise(body.amount_paise, 'amount_paise');
  else if (body.amount_rupees !== undefined && body.amount_rupees !== '') amount = intPaise(Number(body.amount_rupees) * 100, 'amount_rupees');
  else throw httpError(400, rate > 0 ? 'Give km (or the amount)' : 'amount_paise is required');
  if (cfg.petrol.max_claim_paise > 0 && amount > cfg.petrol.max_claim_paise) {
    throw httpError(400, `A single claim can be at most ${rupees(cfg.petrol.max_claim_paise)}`);
  }
  const receipt = file ? `${process.env.BASE_URL || 'http://localhost:3000'}/uploads/petrol/${file.filename}` : null;
  const claim = await PetrolClaim.create({
    gardener_id: gardener.id, claim_date: date, km, amount_paise: amount, receipt_url: receipt,
    notes: body.notes ? String(body.notes).slice(0, 500) : null,
  });
  notifyOps({
    title: '⛽ Petrol claim submitted',
    body: `${gardener.name || `Gardener #${gardener.id}`}: ${rupees(amount)} for ${moment(date).format('D MMM')}${km ? ` (${km} km)` : ''}.`,
    type: 'info', data: { petrol_claim_id: claim.id, gardener_id: gardener.id },
  });
  return claim;
}

async function listPetrol({ status, gardener_id, period } = {}) {
  const where = {};
  if (status) {
    if (!['pending', 'approved', 'rejected'].includes(status)) throw httpError(400, 'status must be pending, approved or rejected');
    where.status = status;
  }
  if (gardener_id) where.gardener_id = Number(gardener_id);
  if (/^\d{4}-\d{2}$/.test(period || '')) where.claim_date = { [Op.between]: [`${period}-01`, moment(`${period}-01`).endOf('month').format('YYYY-MM-DD')] };
  return PetrolClaim.findAll({ where, include: [gardenerInclude], order: [['status', 'ASC'], ['claim_date', 'DESC']], limit: 500 });
}

async function decidePetrol(id, admin, { decision, approved_paise, reason } = {}) {
  if (!['approve', 'reject'].includes(decision)) throw httpError(400, "decision must be 'approve' or 'reject'");
  const note = decision === 'reject' ? needReason(reason) : (String(reason || '').trim().slice(0, 500) || null);
  const cfg = await getPolicy();
  const result = await sequelize.transaction(async (t) => {
    const claim = await PetrolClaim.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!claim) throw httpError(404, 'Petrol claim not found');
    if (claim.status !== 'pending') throw httpError(409, `This claim was already ${claim.status}`);
    const patch = { decided_by: admin.id, decided_by_name: admin.name || null, decision_reason: note, decided_at: new Date() };
    if (decision === 'reject') { await claim.update({ ...patch, status: 'rejected' }, { transaction: t }); return claim; }
    const amount = approved_paise !== undefined && approved_paise !== null && approved_paise !== '' ? intPaise(approved_paise, 'approved_paise') : claim.amount_paise;
    const date = String(claim.claim_date).slice(0, 10);
    const row = await earnings().accrue({
      gardener_id: claim.gardener_id, period: await earnings().openPeriod(claim.gardener_id, date.slice(0, 7)),
      entry_type: 'petrol', amount_paise: amount, source_type: 'petrol_claim', source_id: claim.id,
      notes: `Petrol ${date}${claim.km ? ` (${claim.km} km)` : ''}${amount !== claim.amount_paise ? ` — approved ${rupees(amount)} of ${rupees(claim.amount_paise)}` : ''}`,
      created_by: admin.id, policy_version: cfg.version,
    }, { transaction: t });
    await claim.update({ ...patch, status: 'approved', approved_paise: amount, earning_id: row?.id || null }, { transaction: t });
    return claim;
  });
  notify(result.gardener_id, {
    title: result.status === 'approved' ? `⛽ Petrol approved: ${rupees(result.approved_paise)}` : 'Petrol claim rejected',
    body: `${moment(String(result.claim_date).slice(0, 10)).format('D MMM')}: ${result.status === 'approved' ? 'it will be paid with your monthly statement.' : 'not approved.'}${note ? ` Reason: ${note}` : ''}`,
    type: result.status === 'approved' ? 'success' : 'info',
    data: { type: 'petrol_claim', screen: 'earnings', petrol_claim_id: result.id, status: result.status },
  });
  return result;
}

// ─── Pay events (4.4 reversals, 4.2.2 partner/compost sales) ─────────────────
const KINDS = ['refund', 'no_show_charge', 'compost_return', 'partner_sale', 'compost_sale'];

async function recordPayEvent(admin, body = {}) {
  const kind = body.kind;
  if (!KINDS.includes(kind)) throw httpError(400, `kind must be one of: ${KINDS.join(', ')}`);
  const cfg = await getPolicy();
  const value = intPaise(body.value_paise, 'value_paise');
  const reason = kind === 'partner_sale' || kind === 'compost_sale' ? (String(body.reason || body.notes || '').trim().slice(0, 500) || null) : needReason(body.reason);
  const date = DATE_RE.test(String(body.event_date || '')) ? String(body.event_date) : todayIST();

  let booking = null, gid = Number(body.gardener_id) || null, saleEvent = null;
  if (['refund', 'no_show_charge'].includes(kind) || (kind === 'compost_return' && body.booking_id)) {
    booking = await Booking.findByPk(body.booking_id);
    if (!booking) throw httpError(404, 'Booking not found');
    if (!booking.gardener_id) throw httpError(400, 'This booking has no gardener');
    gid = booking.gardener_id;
  }
  if (kind === 'compost_return' && !booking) {
    saleEvent = await GardenerPayEvent.findOne({ where: { id: body.sale_event_id, kind: 'compost_sale' } });
    if (!saleEvent) throw httpError(400, 'compost_return needs booking_id or the sale_event_id of a compost_sale');
    gid = saleEvent.gardener_id;
  }
  if (!gid) throw httpError(400, 'gardener_id is required');
  const profile = await GardenerProfile.findOne({ where: { user_id: gid } });
  if (!profile) throw httpError(404, 'Gardener not found');

  const bv = booking ? earnings().bookingValues(booking) : null;
  const ref = booking ? (booking.booking_number || `#${booking.id}`) : null;
  // Model on the sale/booking date (§10: commissions follow the model then).
  const modelDate = booking ? (earnings().istMoment(booking.completed_at)?.format('YYYY-MM-DD') || String(booking.scheduled_date).slice(0, 10)) : date;
  const model = await earnings().modelOn(gid, modelDate, profile.engagement_model);

  if (kind === 'refund' && booking.status !== 'completed') throw httpError(400, 'Refund reversals apply to completed bookings');
  if (kind === 'no_show_charge' && booking.status !== 'failed') throw httpError(400, 'A no-show charge applies to a visit marked failed (customer unavailable)');

  return sequelize.transaction(async (t) => {
    const ev = await GardenerPayEvent.create({
      gardener_id: gid, kind, booking_id: booking?.id || null, sale_event_id: saleEvent?.id || null, value_paise: value,
      event_date: date, product_name: body.product_name ? String(body.product_name).slice(0, 200) : null,
      reference: body.reference ? String(body.reference).slice(0, 100) : null, reason,
      company_error: body.company_error === true || body.company_error === 'true', engagement_model: model,
      created_by: admin.id, created_by_name: admin.name || null,
    }, { transaction: t });

    let type = null, amount = 0, notes = '', meta = {};
    if (kind === 'refund') {
      // 4.4: B keeps 35% of the amount retained; excess is recovered next
      // cycle. No recovery for company error. A and C: no effect.
      const share = await GardenerEarning.findOne({ where: { gardener_id: gid, entry_type: 'job_share', source_type: 'booking', source_id: booking.id }, transaction: t });
      if (share && !ev.company_error) {
        const cost = share.meta?.booking_cost_paise ?? bv.booking_cost_paise;
        const pct = share.meta?.pct ?? cfg.commission.job_share_pct;
        const refunds = await GardenerPayEvent.sum('value_paise', { where: { booking_id: booking.id, kind: 'refund', company_error: false }, transaction: t }) || 0;
        const retained = Math.max(0, cost - refunds);
        const target = Math.round(retained * pct / 100);
        const siblings = await GardenerPayEvent.findAll({ where: { booking_id: booking.id, kind: 'refund' }, attributes: ['id'], transaction: t });
        const prior = await GardenerEarning.sum('amount_paise', {
          where: { gardener_id: gid, entry_type: 'refund_reversal', source_type: 'pay_event', source_id: { [Op.in]: siblings.map((x) => x.id) } }, transaction: t,
        }) || 0;
        amount = Math.min(0, target - (share.amount_paise + prior));
        type = 'refund_reversal';
        notes = `Refund on ${ref}: ${pct}% of ${rupees(retained)} retained — reason: ${reason}`;
        meta = { booking_id: booking.id, booking_cost_paise: cost, refunded_total_paise: refunds, retained_paise: retained, target_paise: target };
      }
    } else if (kind === 'no_show_charge') {
      if (model === 'COMMISSION') {
        const pct = cfg.commission.job_share_pct || 0;
        type = 'no_show_share'; amount = Math.round(value * pct / 100);
        notes = `Customer no-show on ${ref}: ${pct}% of ${rupees(value)} collected`;
        meta = { booking_id: booking.id, pct };
      }
    } else if (kind === 'compost_return') {
      // 4.4: reverse the 10% commission on the returned value (never more
      // than the commission that was paid).
      const orig = booking
        ? await GardenerEarning.findOne({ where: { gardener_id: gid, entry_type: 'compost_commission', source_type: 'booking', source_id: booking.id }, transaction: t })
        : await GardenerEarning.findOne({ where: { gardener_id: gid, entry_type: 'compost_commission', source_type: 'pay_event', source_id: saleEvent.id }, transaction: t });
      if (orig) {
        const pct = orig.meta?.pct ?? earnings().compostRateFor(cfg, model);
        const siblings = await GardenerPayEvent.findAll({ where: booking ? { booking_id: booking.id, kind: 'compost_return' } : { sale_event_id: saleEvent.id, kind: 'compost_return' }, attributes: ['id'], transaction: t });
        const prior = await GardenerEarning.sum('amount_paise', { where: { entry_type: 'compost_reversal', source_type: 'pay_event', source_id: { [Op.in]: siblings.map((x) => x.id).filter((x) => x !== ev.id) } }, transaction: t }) || 0;
        amount = -Math.min(Math.round(value * pct / 100), Math.max(0, orig.amount_paise + prior));
        type = 'compost_reversal';
        notes = `Compost returned${ref ? ` on ${ref}` : ` (sale #${saleEvent.id})`}: ${pct}% of ${rupees(value)} reversed — ${reason}`;
        meta = { booking_id: booking?.id || null, sale_event_id: saleEvent?.id || null, pct };
      }
    } else if (kind === 'partner_sale') {
      // 4.2.2: 5% for B; A and C: none (policy table, †).
      if (model === 'COMMISSION' && cfg.commission.partner_rate_pct > 0) {
        type = 'partner_commission'; amount = Math.round(value * cfg.commission.partner_rate_pct / 100);
        notes = `${cfg.commission.partner_rate_pct}% of ${rupees(value)} partner products${ev.product_name ? ` (${ev.product_name})` : ''}`;
        meta = { pct: cfg.commission.partner_rate_pct };
      }
    } else if (kind === 'compost_sale') {
      const pct = earnings().compostRateFor(cfg, model);
      if (pct > 0) {
        type = 'compost_commission'; amount = Math.round(value * pct / 100);
        notes = `${pct}% of ${rupees(value)} compost sale${ev.reference ? ` (${ev.reference})` : ''}`;
        meta = { pct, compost_value_paise: value, model };
      }
    }

    if (type && amount !== 0) {
      const row = await earnings().accrue({
        gardener_id: gid, period: await earnings().openPeriod(gid, date.slice(0, 7)), entry_type: type, amount_paise: amount,
        source_type: 'pay_event', source_id: ev.id, notes: notes.slice(0, 255), meta, created_by: admin.id, policy_version: cfg.version,
      }, { transaction: t });
      await ev.update({ earning_paise: amount, earning_id: row?.id || null }, { transaction: t });
    }
    return ev;
  }).then((ev) => {
    if (ev.earning_paise !== 0) {
      const pos = ev.earning_paise > 0;
      notify(gid, {
        title: pos ? `Earning added: ${rupees(ev.earning_paise)}` : `Pay reversal: −${rupees(-ev.earning_paise)}`,
        body: `${{ refund: 'Customer refund', no_show_charge: 'Customer no-show charge', compost_return: 'Compost returned', partner_sale: 'Partner product sale', compost_sale: 'Compost sale' }[kind]}${ref ? ` on booking ${ref}` : ''}${reason ? `: ${reason}` : ''}.`,
        type: pos ? 'success' : 'warning',
        data: { type: 'pay_event', screen: 'earnings', pay_event_id: ev.id, kind, booking_id: ev.booking_id || '' },
      });
    }
    return ev;
  });
}

async function listPayEvents({ kind, gardener_id, booking_id } = {}) {
  const where = {};
  if (kind) where.kind = kind;
  if (gardener_id) where.gardener_id = Number(gardener_id);
  if (booking_id) where.booking_id = Number(booking_id);
  return GardenerPayEvent.findAll({
    where, include: [gardenerInclude, { model: Booking, as: 'booking', attributes: ['id', 'booking_number'] }],
    order: [['created_at', 'DESC']], limit: 500,
  });
}

// ─── Misconduct ──────────────────────────────────────────────────────────────
async function recordMisconduct(gardenerId, admin, body = {}) {
  const u = await User.findOne({ where: { id: gardenerId, role: 'gardener' } });
  if (!u) throw httpError(404, 'Gardener not found');
  const date = String(body.incident_date || '').slice(0, 10);
  if (!DATE_RE.test(date)) throw httpError(400, 'incident_date is required (YYYY-MM-DD)');
  const description = String(body.description || '').trim();
  if (description.length < 10) throw httpError(400, 'Describe the upheld misconduct (at least 10 characters)');
  const row = await GardenerMisconduct.create({
    gardener_id: u.id, incident_date: date, booking_id: body.booking_id || null,
    category: body.category ? String(body.category).slice(0, 40) : null, description,
    recorded_by: admin.id, recorded_by_name: admin.name || null,
  });
  await earnings().evaluateDay(u.id, date).catch(() => {});
  notify(u.id, {
    title: 'Misconduct recorded',
    body: `Upheld misconduct on ${moment(date).format('D MMM')}: ${description.slice(0, 140)}. Contact ops if you disagree.`,
    type: 'warning', data: { type: 'misconduct', screen: 'earnings', misconduct_id: row.id },
  });
  return row;
}

async function withdrawMisconduct(id, admin, { reason } = {}) {
  const note = needReason(reason);
  const row = await GardenerMisconduct.findByPk(id);
  if (!row) throw httpError(404, 'Record not found');
  if (row.status !== 'upheld') throw httpError(409, 'Already withdrawn');
  await row.update({ status: 'withdrawn', withdrawn_reason: note, withdrawn_by: admin.id, withdrawn_at: new Date() });
  await earnings().evaluateDay(row.gardener_id, String(row.incident_date).slice(0, 10)).catch(() => {});
  return row;
}

async function listMisconduct({ gardener_id, status } = {}) {
  const where = {};
  if (gardener_id) where.gardener_id = Number(gardener_id);
  if (status) where.status = status;
  return GardenerMisconduct.findAll({ where, include: [gardenerInclude], order: [['incident_date', 'DESC']], limit: 500 });
}

// ─── Day outcomes (admin list) ───────────────────────────────────────────────
async function listDayOutcomes({ period, gardener_id, outcome } = {}) {
  const where = {};
  const p = /^\d{4}-\d{2}$/.test(period || '') ? period : nowIST().format('YYYY-MM');
  where.date = { [Op.between]: [`${p}-01`, moment(`${p}-01`).endOf('month').format('YYYY-MM-DD')] };
  if (gardener_id) where.gardener_id = Number(gardener_id);
  if (outcome) where.outcome = outcome;
  return GardenerDayOutcome.findAll({ where, include: [gardenerInclude], order: [['date', 'DESC']], limit: 1000 });
}

module.exports = {
  listOvertime, decideOvertime, escalateOverdueOvertime,
  submitPetrol, listPetrol, decidePetrol, petrolEligible,
  KINDS, recordPayEvent, listPayEvents,
  recordMisconduct, withdrawMisconduct, listMisconduct, listDayOutcomes,
};
