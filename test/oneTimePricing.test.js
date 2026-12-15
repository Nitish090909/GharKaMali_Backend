// One-time gardening pricing — founder decision D1 (16 Dec 2026): the Booking
// FINAL slab table replaces the progressive per-plant intervals. Coupons apply
// before GST (D2); vermicompost is HSN 31010099 at 0% GST (D3). Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/services/oneTimePricing');
const { priceLines, totals } = require('../src/utils/taxLines');

const zoneA = P.zonePricing({ id: 1, name: 'Noida' });
const price = (n, z = zoneA) => P.serviceCharge(n, z).amount;

// ── Slab table acceptance ───────────────────────────────────────────────────
test('acceptance: 10 plants = ₹349, 25 plants = ₹749', () => {
  assert.equal(price(10), 349);
  assert.equal(price(25), 749);
});

test('every slab boundary of the approved table', () => {
  const table = [
    [1, 10, 349], [11, 15, 499], [16, 20, 599], [21, 30, 749], [31, 40, 799], [41, 50, 999],
    [51, 60, 1199], [61, 70, 1399], [71, 80, 1599], [81, 100, 1699], [101, 150, 2199], [151, 200, 2399],
  ];
  for (const [min, max, amt] of table) {
    assert.equal(price(min), amt, `${min} plants`);
    assert.equal(price(max), amt, `${max} plants`);
    assert.deepEqual(P.serviceCharge(min, zoneA).slab, { min, max, price: amt });
  }
});

test('more than 200 plants → custom quote', () => {
  const over = P.serviceCharge(201, zoneA);
  assert.equal(over.ok, false);
  assert.equal(over.code, 'CUSTOM_QUOTE');
  assert.equal(over.max_plants, 200);
  const q = P.buildQuote({ pricing: zoneA, plantCount: 350, date: '2026-12-20' });
  assert.equal(q.ok, false);
  assert.equal(q.custom_quote, true);
  assert.equal(q.code, 'CUSTOM_QUOTE');
});

test('extra plants found on a visit beyond 200 are priced at the last slab and flagged', () => {
  const s = P.serviceCharge(240, zoneA, { extendBeyondMax: true });
  assert.equal(s.ok, true);
  assert.equal(s.beyond_max, true);
  assert.equal(s.amount, 2399);
});

test('minimum 1 plant: 1 plant is bookable at the first slab; 0 is clamped to 1', () => {
  assert.equal(price(1), 349);
  const zero = P.serviceCharge(0, zoneA);
  assert.equal(zero.plants, 1);
  assert.equal(zero.clamped, true);
  assert.equal(zero.amount, 349);
});

test('price never decreases as plants increase (1..200)', () => {
  let prev = 0;
  for (let n = 1; n <= 200; n++) {
    const p = price(n);
    assert.ok(p >= prev, `${n} plants`);
    prev = p;
  }
});

test('extra plants = slab(new total) − slab(booked)', () => {
  assert.equal(price(25) - price(10), 400);  // 10 booked, 25 found
  assert.equal(price(12) - price(11), 0);    // same slab → nothing extra
});

test('derived legacy base price = price of the slab holding 10 plants', () => {
  assert.equal(zoneA.base_price, 349);
  assert.equal(zoneA.min_plants, 1);
  assert.equal(zoneA.max_plants, 200);
  assert.equal(zoneA.uses_default_slabs, true);
});

// ── Slab validation (admin zone pricing) ────────────────────────────────────
test('slab validation: start, gaps, overlaps, non-increasing price, coverage, cap', () => {
  const ok = P.normalizeSlabs(P.DEFAULT_SLABS);
  assert.equal(P.validateSlabs(ok), null);
  const clone = () => ok.map((s) => ({ ...s }));
  const late = clone(); late[0].min = 2;
  assert.match(P.validateSlabs(late), /gap after 0 plants/);
  const gap = clone(); gap[1].min = 12;
  assert.match(P.validateSlabs(gap), /gap/);
  const overlap = clone(); overlap[1].min = 10;
  assert.match(P.validateSlabs(overlap), /overlaps/);
  const flat = clone(); flat[2].price = flat[1].price;
  assert.match(P.validateSlabs(flat), /higher than the previous range/);
  const zero = clone(); zero[0].price = 0;
  assert.match(P.validateSlabs(zero), /more than ₹0/);
  assert.match(P.validateSlabs(ok.slice(0, -1)), /up to 200/);
  const huge = clone(); huge[huge.length - 1].max = 5000;
  assert.match(P.validateSlabs(huge), /beyond 1000/);
  assert.match(P.validateSlabs([]), /at least one/);
  const frac = clone(); frac[0].max = 10.5;
  assert.match(P.validateSlabs(frac), /whole-number/);
});

test('an invalid saved table falls back to the default table', () => {
  const z = P.zonePricing({ id: 5, plant_price_slabs: [{ min: 1, max: 5, price: 100 }] });
  assert.equal(z.uses_default_slabs, true);
  assert.equal(price(10, z), 349);
});

// ── Zone-specific tables ────────────────────────────────────────────────────
const zoneB = P.zonePricing({
  id: 2,
  plant_price_slabs: JSON.stringify(P.DEFAULT_SLABS.map((s) => ({ ...s, price: s.price + 50 }))),
  vermicompost_prices: [{ kg: 1, price: 120 }, { kg: 5, price: 320 }, { kg: 10, price: 600 }],
});

test('same quantity, different zones → each zone\'s own table', () => {
  assert.equal(zoneB.uses_default_slabs, false);
  assert.equal(price(25, zoneB), 799);
  assert.equal(price(25, zoneA), 749);
  assert.equal(zoneB.base_price, 399);
});

test('vermicompost prices come from the selected zone', () => {
  assert.equal(P.vermicompostLine(5, zoneA).amount, 300);
  assert.equal(P.vermicompostLine(5, zoneB).amount, 320);
});

// ── Legacy clients ──────────────────────────────────────────────────────────
test('legacy intervals reproduce every slab price for old app builds', () => {
  for (const z of [zoneA, zoneB]) {
    const intervals = P.legacyIntervals(z);
    for (let n = 10; n <= 200; n++) {
      let p = z.base_price;
      for (const i of intervals) {
        if (n >= i.min) p += (Math.min(n, i.max) - i.min + 1) * i.rate;
      }
      assert.equal(p, price(n, z), `zone ${z.zone_id}, ${n} plants`);
    }
  }
});

test('legacy slab view reproduces the slab price (base_price + extra)', () => {
  const slabs = P.legacySlabs(zoneA);
  for (const n of [11, 13, 25, 199, 200]) {
    const slab = slabs.find((s) => n >= s.min && n <= s.max);
    assert.equal(zoneA.base_price + slab.extra, price(n), `${n} plants`);
  }
});

// ── Vermicompost: 0% GST, HSN 31010099 ──────────────────────────────────────
test('vermicompost add-on prices and 0% GST under HSN 31010099', () => {
  const q = (kg) => P.buildQuote({ pricing: zoneA, plantCount: 10, vermicompostKg: kg, date: '2026-12-01' });
  assert.equal(q(null).vermicompost, null);
  assert.equal(q(null).subtotal, 349);
  assert.equal(q(1).subtotal, 449);
  assert.equal(q(5).subtotal, 649);
  assert.equal(q(10).subtotal, 929);
  assert.equal(q(0).subtotal, 349, 'removing the add-on removes its price');
  assert.throws(() => q(3), /1, 5, 10 kg/);
  const v = q(5);
  assert.equal(v.vermicompost.gst_rate, 0);
  assert.equal(v.vermicompost.hsn, '31010099');
  assert.equal(v.vermicompost_gst_rate, 0);
  assert.equal(v.gst_amount, Math.round(349 * 0.18 * 100) / 100, 'no GST on vermicompost');
  assert.equal(P.validateVermicompost(P.normalizeVermicompost([{ kg: 1, price: 100 }, { kg: 5, price: 300 }])), 'Enter one price for 10 kg vermicompost');
});

// ── Surcharges ──────────────────────────────────────────────────────────────
const S = (o) => ({ id: 1, name: 'Peak demand', type: 'fixed', value: 50, zone_scope: 'all', zone_ids: null, starts_on: null, ends_on: null, is_active: true, ...o });
const quote = (surcharges, zone = zoneA, date = '2026-12-10') => P.buildQuote({ pricing: zone, plantCount: 20, surcharges, date });

test('no surcharge → no line, normal price', () => {
  const q = quote([]);
  assert.deepEqual(q.surcharges, []);
  assert.equal(q.subtotal, 599);
});

test('fixed surcharge added and shown separately', () => {
  const q = quote([S({})]);
  assert.equal(q.surcharges.length, 1);
  assert.equal(q.surcharges[0].amount, 50);
  assert.equal(q.surcharges[0].key, 'rule:1');
  assert.equal(q.service.amount, 599, 'not hidden inside the service price');
  assert.equal(q.subtotal, 649);
});

test('percentage surcharge uses the service charge as basis', () => {
  const q = quote([S({ type: 'percentage', value: 10 })]);
  assert.equal(q.surcharges[0].amount, 60);
  assert.match(q.surcharges[0].basis, /10% of the gardening service charge/);
});

test('zone-specific surcharge does not affect other zones', () => {
  const onlyB = S({ zone_scope: 'selected', zone_ids: [2] });
  assert.equal(quote([onlyB], zoneA).surcharges.length, 0);
  assert.equal(quote([onlyB], zoneB).surcharges.length, 1);
  assert.equal(quote([S({ zone_scope: 'selected', zone_ids: '[2]' })], zoneB).surcharges.length, 1, 'JSON-string zone ids');
});

test('disabled or expired surcharge is not applied; date window respected', () => {
  assert.equal(quote([S({ is_active: false })]).surcharges.length, 0);
  assert.equal(quote([S({ ends_on: '2026-12-01' })]).surcharges.length, 0);
  assert.equal(quote([S({ starts_on: '2026-12-15' })]).surcharges.length, 0);
  assert.equal(quote([S({ starts_on: '2026-12-01', ends_on: '2026-12-31' })]).surcharges.length, 1);
});

test('the same surcharge is never applied twice on recalculation', () => {
  const s = S({});
  const q = quote([s, s, { ...s }]);
  assert.equal(q.surcharges.length, 1);
  assert.equal(q.surcharge_total, 50);
});

test('booking-specific surcharges: remove, override and manual lines', () => {
  const base = quote([S({}), S({ id: 2, name: 'Rain', value: 30 })]);
  const rules = base.inputs.surcharge_rules;
  const out = P.effectiveSurcharges({
    rules,
    overrides: { 'rule:1': { removed: true }, 'rule:2': { value: 80 } },
    manual: [{ key: 'm:1', name: 'Heavy pots', type: 'fixed', value: 120 }, { key: 'm:1', name: 'dupe', type: 'fixed', value: 1 }],
  }, 599);
  assert.deepEqual(out.map((s) => [s.key, s.amount, s.source]), [['rule:2', 80, 'rule'], ['m:1', 120, 'booking']]);
  assert.equal(out[0].overridden, true);
});

test('re-quote from frozen inputs with an added booking surcharge', () => {
  const q = quote([]);
  const inputs = { ...q.inputs, manual_surcharges: [{ key: 'm:1', name: 'Heavy pots', type: 'fixed', value: 100 }] };
  const r = P.quoteFromInputs(inputs);
  assert.equal(r.subtotal, 699);
  assert.equal(r.total, Math.round(699 * 1.18 * 100) / 100);
});

// ── GST + coupon before GST (D2) ────────────────────────────────────────────
test('final payable: 18% on service/add-ons/surcharges, 0% vermicompost, products at their own rate', () => {
  const q = P.buildQuote({
    pricing: zoneA, plantCount: 25, vermicompostKg: 5, surcharges: [S({})], date: '2026-12-10',
    addons: [{ addon_id: 7, name: 'Pest control', unit_price: 99, quantity: 2, gst_rate: 18, hsn: '998597' }],
    products: [{ product_id: 3, name: 'Ceramic pot', unit_price: 200, quantity: 1, gst_rate: 12, hsn: '6912' }],
  });
  assert.equal(q.addons[0].line_total, 198);
  assert.equal(q.addon_total, 198);
  assert.equal(q.product_total, 200);
  assert.equal(q.subtotal, 749 + 300 + 198 + 50 + 200);
  const gst18 = Math.round((749 + 198 + 50) * 0.18 * 100) / 100;
  const gst12 = 24;
  assert.equal(q.gst_amount, Math.round((gst18 + gst12) * 100) / 100);
  assert.equal(q.total, Math.round((q.subtotal + gst18 + gst12) * 100) / 100);
  assert.deepEqual(q.gst_breakup.map((g) => g.rate), [18, 12, 0]);
});

test('coupon is deducted before GST and never touches store products', () => {
  const products = [{ product_id: 3, name: 'Pot', unit_price: 200, quantity: 1, gst_rate: 18, hsn: '3926' }];
  const q = P.buildQuote({ pricing: zoneA, plantCount: 10, products, discount: 49, date: '2026-12-10' });
  assert.equal(q.coupon_base, 349, 'products excluded from coupon base');
  assert.equal(q.discount_amount, 49);
  assert.equal(q.coupon_pre_tax, true);
  assert.equal(q.taxable_total, 349 - 49 + 200);
  assert.equal(q.gst_amount, 90);
  assert.equal(q.total, 590);
  const svc = q.lines.find((l) => l.kind === 'service');
  assert.equal(svc.discount, 49);
  assert.equal(svc.taxable, 300);
});

test('coupon is capped at the coupon base', () => {
  const q = P.buildQuote({ pricing: zoneA, plantCount: 10, discount: 999, date: '2026-12-10' });
  assert.equal(q.discount_amount, 349);
  assert.equal(q.total, 0);
});

test('coupon split across lines proportionally, exact to the paisa', () => {
  const lines = [
    { kind: 'a', gross: 100, gst_rate: 18, coupon_eligible: true },
    { kind: 'b', gross: 200, gst_rate: 0, coupon_eligible: true },
    { kind: 'c', gross: 50, gst_rate: 18, coupon_eligible: false },
  ];
  const priced = priceLines(lines, 100);
  assert.equal(Math.round((priced[0].discount + priced[1].discount) * 100), 10000);
  assert.equal(priced[2].discount, 0);
  assert.equal(priced[0].discount, 33.33);
  const t = totals(priced);
  assert.equal(t.discount, 100);
  assert.equal(t.taxable, 250);
  assert.equal(t.gst, 21);
});

// ── Catalogue-priced service (standalone pest control, D4) ──────────────────
test('catalogue service type is priced from the catalogue, not the slab', () => {
  const q = P.buildQuote({
    pricing: zoneA, plantCount: 300, serviceType: 'plant-pest-control',
    catalogueService: { name: 'Plant Pest Control Treatment', amount: 399 }, date: '2026-12-10',
  });
  assert.equal(q.ok, true, 'plant count does not trigger custom quote');
  assert.equal(q.pricing_mode, 'catalogue');
  assert.equal(q.service.amount, 399);
  assert.equal(q.service.hsn, '998597');
});

test('landscape / setup service types invoice under SAC 998328', () => {
  const q = P.buildQuote({ pricing: zoneA, plantCount: 20, serviceType: 'balcony-garden-setup', date: '2026-12-10' });
  assert.equal(q.service.hsn, '998328');
  assert.equal(q.service.amount, 599);
});

// ── Frozen price ────────────────────────────────────────────────────────────
test('confirmed bookings keep their price: snapshot re-prices identically after a table change', () => {
  const q = P.buildQuote({ pricing: zoneA, plantCount: 25, date: '2026-12-01' });
  const snap = P.pricingSnapshot(zoneA, q);
  assert.equal(snap.version, 2);
  assert.equal(snap.coupon_pre_tax, true);
  const fromSnap = P.zonePricing({ id: snap.zone_id, plant_price_slabs: snap.slabs });
  // admin later raises zone A's table
  const edited = P.zonePricing({ id: 1, plant_price_slabs: P.DEFAULT_SLABS.map((s) => ({ ...s, price: s.price + 100 })) });
  assert.equal(price(25, edited), 849);
  assert.equal(P.serviceCharge(25, fromSnap).amount, 749);
  assert.equal(P.quoteFromInputs(snap.inputs).total, q.total);
});
