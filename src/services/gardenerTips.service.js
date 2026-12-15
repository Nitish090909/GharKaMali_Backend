// ─── TIPS ON THE MONTHLY STATEMENT (founder decision 9 / 9b, 16 Dec 2026) ─────
// Every successful online tip accrues to the gardener's earnings ledger as a
// 'tip' entry (100% of the tip) in the IST month it was paid, and is paid with
// that month's statement (by the 7th). One entry per tip id (idempotent).
//
// • Tips are NOT part of the rating-deduction base (8.3: base pay, commissions
//   and overtime only) and are excluded from the TDS base: a customer's tip is
//   passed through, not a payment by the company (CA to confirm).
// • When the statement is marked paid, its tips are stamped paid out through a
//   TipPayout row (payment_method 'statement', status 'paid'), so every
//   existing tip view (payout_status / paid_out totals) keeps working.
// • Ad-hoc tip payout batches can no longer claim a tip that is on the ledger;
//   a tip already inside an older ad-hoc batch is never accrued (no double pay).
// • 9b: a tip can be refunded only BEFORE it is paid out. A refund reverses the
//   ledger entry (a 'tip_reversal' line); once the tip is on a paid statement
//   (or a paid ad-hoc batch) refunds are refused.
const moment = require('moment');
const { Op } = require('sequelize');
const { Tip, TipPayout, TipAudit, GardenerEarning, GardenerStatement, sequelize } = require('../models');
const { getPolicy } = require('./gardenerPolicy.service');
const { nowIST } = require('../utils/time');

const rupees = (p) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const istPeriod = (v) => {
  if (!v) return nowIST().format('YYYY-MM');
  if (v instanceof Date) return moment(v).utcOffset(330).format('YYYY-MM');
  const s = String(v);
  return (/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? moment(s).utcOffset(330) : moment(s.replace(' ', 'T')).utcOffset(330, true)).format('YYYY-MM');
};

async function tipEntry(tipId) {
  return GardenerEarning.findOne({ where: { entry_type: 'tip', source_type: 'tip', source_id: tipId } });
}

// Accrue one successful tip. Skips tips already claimed by an ad-hoc batch.
async function accrueTip(tipOrId) {
  const tip = typeof tipOrId === 'object' ? tipOrId : await Tip.findByPk(tipOrId);
  if (!tip || tip.status !== 'successful' || tip.payout_id) return null;
  const amount = tip.amount_paise || Math.round(parseFloat(tip.amount) * 100) || 0;
  if (amount <= 0) return null;
  const earnings = require('./gardenerEarnings.service');
  const cfg = await getPolicy();
  const period = await earnings.openPeriod(tip.gardener_id, istPeriod(tip.verified_at || tip.updated_at));
  return earnings.accrue({
    gardener_id: tip.gardener_id, period, entry_type: 'tip', amount_paise: amount,
    source_type: 'tip', source_id: tip.id,
    notes: `Customer tip${tip.booking_id ? ` (booking #${tip.booking_id})` : ''}`,
    meta: { booking_id: tip.booking_id }, policy_version: cfg.version,
  });
}

// Catch-up before statements: every successful, unallocated tip paid up to the
// end of `period` that has no ledger entry yet (webhook path, pre-deploy tips).
async function backfill(period) {
  const end = moment(`${period}-01T00:00:00`).utcOffset(330, true).endOf('month').toDate();
  const tips = await Tip.findAll({
    where: { status: 'successful', payout_id: null, verified_at: { [Op.lte]: end } },
  });
  let n = 0;
  for (const t of tips) {
    if (await tipEntry(t.id)) continue;
    try { if (await accrueTip(t)) n++; } catch (e) { console.error(`[tips] accrue ${t.id} failed:`, e.message); }
  }
  return n;
}

// Statement paid → stamp its tips as paid out (one TipPayout row per statement).
async function markPaidForStatement(st, reference, adminId) {
  const entries = await GardenerEarning.findAll({ where: { statement_id: st.id, entry_type: 'tip', source_type: 'tip' } });
  if (!entries.length) return null;
  const ids = entries.map((e) => e.source_id);
  return sequelize.transaction(async (t) => {
    const payout = await TipPayout.create({
      gardener_id: st.gardener_id, status: 'paid', payment_method: 'statement',
      payout_reference: (reference || `STATEMENT-${st.id}`).slice(0, 100), paid_at: new Date(),
      initiated_by: adminId || null, approved_by: adminId || null, approved_at: new Date(),
      notes: `Paid with the ${st.period} gardener statement #${st.id}`,
    }, { transaction: t });
    await Tip.update({ payout_id: payout.id }, {
      where: { id: { [Op.in]: ids }, status: 'successful', payout_id: null }, transaction: t,
    });
    const total = await Tip.sum('amount_paise', { where: { payout_id: payout.id }, transaction: t });
    await payout.update({ amount_paise: Number(total) || 0 }, { transaction: t });
    try {
      await TipAudit.create({ payout_id: payout.id, actor_id: adminId || null, action: 'payout_paid', to_status: 'paid', reason: `statement #${st.id} (${ids.length} tip(s))` }, { transaction: t });
    } catch { /* audit is best-effort */ }
    return payout;
  });
}

// 9b refund gate + ledger reversal. Returns { ok } or { ok:false, code, message }.
// Call BEFORE flipping the tip to 'refunded'.
async function reverseForRefund(tip, admin, reason) {
  const entry = await tipEntry(tip.id);
  if (!entry) return { ok: true, reversed: false };
  const existing = await GardenerEarning.findOne({ where: { entry_type: 'tip_reversal', source_type: 'tip', source_id: tip.id } });
  if (existing) return { ok: true, reversed: false };
  let st = entry.statement_id ? await GardenerStatement.findByPk(entry.statement_id) : null;
  if (st && st.status === 'paid') {
    return { ok: false, code: 409, message: `This tip was paid out with the ${st.period} statement — it can no longer be refunded` };
  }
  const cfg = await getPolicy();
  const amount = entry.amount_paise;
  return sequelize.transaction(async (t) => {
    if (st) {
      st = await GardenerStatement.findByPk(st.id, { transaction: t, lock: t.LOCK.UPDATE });
      if (st.status === 'paid') throw Object.assign(new Error('This tip was just paid out — it can no longer be refunded'), { status: 409 });
    }
    // Issued (unpaid) statement with room → reverse on that statement;
    // otherwise the reversal lands on the next open month.
    const onStatement = st && st.net_paise >= amount;
    const earnings = require('./gardenerEarnings.service');
    const period = onStatement ? st.period : await earnings.openPeriod(tip.gardener_id, entry.period);
    const row = await GardenerEarning.create({
      gardener_id: tip.gardener_id, period, entry_type: 'tip_reversal', amount_paise: -amount,
      source_type: 'tip', source_id: tip.id, statement_id: onStatement ? st.id : null,
      notes: `Tip refunded to customer${tip.booking_id ? ` (booking #${tip.booking_id})` : ''}: ${String(reason).slice(0, 150)}`,
      created_by: admin?.id || null, policy_version: cfg.version,
    }, { transaction: t });
    if (onStatement) {
      const lines = Array.isArray(st.lines) ? [...st.lines] : [];
      const idx = lines.findIndex((l) => l.type === 'tip_reversal');
      if (idx >= 0) lines[idx] = { ...lines[idx], count: lines[idx].count + 1, amount_paise: lines[idx].amount_paise - amount };
      else {
        const at = lines.findIndex((l) => l.group === 'statutory');
        const line = { group: 'penalties_reversals', group_label: 'Penalties and reversals', type: 'tip_reversal', label: 'Tip refunds', count: 1, amount_paise: -amount };
        if (at >= 0) lines.splice(at, 0, line); else lines.push(line);
      }
      const breakdown = { ...(st.breakdown || {}), tip_reversal: { total_paise: (st.breakdown?.tip_reversal?.total_paise || 0) - amount, count: (st.breakdown?.tip_reversal?.count || 0) + 1 } };
      await st.update({ deduction_paise: st.deduction_paise + amount, net_paise: st.net_paise - amount, lines, breakdown }, { transaction: t });
    }
    return { ok: true, reversed: true, earning: row, statement_id: onStatement ? st.id : null };
  });
}

// For tip listings: which statement each tip is on.
async function statementInfo(tipIds) {
  if (!tipIds.length) return {};
  const rows = await GardenerEarning.findAll({
    where: { entry_type: 'tip', source_type: 'tip', source_id: { [Op.in]: tipIds } },
    attributes: ['source_id', 'period', 'statement_id'],
  });
  const stIds = [...new Set(rows.map((r) => r.statement_id).filter(Boolean))];
  const sts = stIds.length ? await GardenerStatement.findAll({ where: { id: stIds }, attributes: ['id', 'status', 'period'] }) : [];
  const stById = Object.fromEntries(sts.map((s) => [s.id, s]));
  return Object.fromEntries(rows.map((r) => [r.source_id, {
    period: r.period, statement_id: r.statement_id || null, statement_status: r.statement_id ? stById[r.statement_id]?.status || null : null,
  }]));
}

module.exports = { accrueTip, backfill, markPaidForStatement, reverseForRefund, statementInfo, tipEntry };
