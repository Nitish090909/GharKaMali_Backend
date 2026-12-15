// ─────────────────────────────────────────────────────────────────────────────
// Per-line GST with the coupon taken off BEFORE tax (Dec 2026 ruling — same
// as monthly plans). Shared by the one-time booking engine, shop checkout and
// the invoice builders, so the invoice always reprints exactly what was
// charged.
//
//   discount is split across the coupon-eligible lines in proportion to their
//   value (in paise; the last eligible line takes the rounding remainder),
//   taxable = gross − discount, GST = round(taxable × rate) per line.
// ─────────────────────────────────────────────────────────────────────────────

const toPaise = (n) => Math.round((Number(n) || 0) * 100);

/**
 * @param {Array<{gross:number, gst_rate:number, coupon_eligible?:boolean}>} lines
 * @param {number} discount rupees
 * @returns lines with discount, taxable, gst, total added (rupees, 2dp)
 */
function priceLines(lines, discount = 0) {
  const gross = lines.map((l) => toPaise(l.gross));
  const eligible = lines.map((l, i) => i).filter((i) => lines[i].coupon_eligible !== false && gross[i] > 0);
  const base = eligible.reduce((s, i) => s + gross[i], 0);
  const want = Math.max(0, Math.min(toPaise(discount), base));
  const disc = new Array(lines.length).fill(0);
  let left = want;
  eligible.forEach((i, k) => {
    const share = k === eligible.length - 1 ? left : Math.round((want * gross[i]) / base);
    disc[i] = Math.min(share, gross[i], left);
    left -= disc[i];
  });
  // A capped last line can leave a few paise over — give them to any line with room.
  for (const i of eligible) {
    if (left <= 0) break;
    const room = gross[i] - disc[i];
    const take = Math.min(room, left);
    disc[i] += take; left -= take;
  }
  return lines.map((l, i) => {
    const taxable = gross[i] - disc[i];
    const rate = Number(l.gst_rate) || 0;
    const gst = Math.round((taxable * rate) / 100);
    return {
      ...l,
      gross: gross[i] / 100,
      discount: disc[i] / 100,
      taxable: taxable / 100,
      gst_rate: rate,
      gst: gst / 100,
      total: (taxable + gst) / 100,
    };
  });
}

function totals(priced) {
  const sum = (k) => priced.reduce((s, l) => s + toPaise(l[k]), 0) / 100;
  const byRate = {};
  for (const l of priced) {
    const r = Number(l.gst_rate) || 0;
    byRate[r] = byRate[r] || { rate: r, taxable: 0, amount: 0 };
    byRate[r].taxable += toPaise(l.taxable);
    byRate[r].amount += toPaise(l.gst);
  }
  const gst_breakup = Object.values(byRate)
    .sort((a, b) => b.rate - a.rate)
    .map((g) => ({ rate: g.rate, taxable: g.taxable / 100, amount: g.amount / 100 }));
  const taxable = sum('taxable');
  const gst = sum('gst');
  return {
    gross: sum('gross'),
    discount: sum('discount'),
    taxable,
    gst,
    total: (toPaise(taxable) + toPaise(gst)) / 100,
    gst_breakup,
  };
}

module.exports = { priceLines, totals, toPaise };
