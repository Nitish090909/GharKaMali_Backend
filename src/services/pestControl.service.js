// ─────────────────────────────────────────────────────────────────────────────
// Pest control on a visit (founder ruling D4, 16 Dec 2026):
//   • a pest INSPECTION is part of every visit (no charge) — the checklist
//     always carries `pest_inspection`;
//   • TREATMENT is paid: either the catalogue add-on (service_key
//     'pest_control') on the booking, or a standalone booking with
//     service_type 'plant-pest-control'. Only then is `pest_control_treatment`
//     expected on the checklist.
// Shared by the gardener checklist and the visit report so both describe the
// same contract.
// ─────────────────────────────────────────────────────────────────────────────

const PEST_SERVICE_KEY = 'pest_control';
const PEST_SERVICE_TYPE = 'plant-pest-control';
const INSPECTION_ITEM = { key: 'pest_inspection', label: 'Pest Inspection (every visit)', required: true };
const TREATMENT_KEY = 'pest_control_treatment';

// { inspection_required, treatment_paid, treatment_source, addon, terms }
async function pestContext(booking) {
  const { BookingAddOn, AddOnService } = require('../models');
  let addonRow = null;
  if (booking?.id) {
    const rows = await BookingAddOn.findAll({
      where: { booking_id: booking.id },
      include: [{ model: AddOnService, as: 'addon', attributes: ['id', 'name', 'service_key', 'terms'] }],
    });
    addonRow = rows.find((r) => r.addon && r.addon.service_key === PEST_SERVICE_KEY) || null;
  }
  const standalone = booking?.service_type === PEST_SERVICE_TYPE;
  let terms = addonRow?.addon?.terms || null;
  if (standalone && !terms) {
    const svc = await AddOnService.findOne({ where: { service_key: PEST_SERVICE_KEY }, attributes: ['terms'] });
    terms = svc?.terms || null;
  }
  return {
    inspection_required: true,
    treatment_paid: standalone || !!addonRow,
    treatment_source: standalone ? 'service' : (addonRow ? 'addon' : null),
    addon: addonRow ? { id: addonRow.addon.id, name: addonRow.addon.name, quantity: addonRow.quantity || 1 } : null,
    terms,
  };
}

// Template items + the always-on inspection item; the treatment item is
// flagged paid and, for a known booking, required only when it was paid for.
function checklistItems(templateItems, ctx = null) {
  const items = (Array.isArray(templateItems) ? templateItems : []).map((it) => ({ ...it }));
  if (!items.some((it) => it.key === INSPECTION_ITEM.key)) items.unshift({ ...INSPECTION_ITEM });
  for (const it of items) {
    if (it.key !== TREATMENT_KEY) continue;
    it.paid = true;
    if (ctx) {
      it.enabled = ctx.treatment_paid;
      it.required = ctx.treatment_paid;
    }
  }
  return items;
}

// Visit-report section built from the checklist response + health reports.
function reportSection(ctx, checklist, healthReports = []) {
  const items = Array.isArray(checklist?.items) ? checklist.items : [];
  const pick = (key) => {
    const it = items.find((i) => i.key === key);
    return it ? { status: it.status, note: it.note || null } : null;
  };
  const pestFound = (healthReports || []).some((h) => {
    const c = Array.isArray(h.conditions) ? h.conditions : (() => { try { return JSON.parse(h.conditions || '[]'); } catch { return []; } })();
    return c.includes('pest_attack');
  });
  const treatment = pick(TREATMENT_KEY);
  return {
    inspection: pick(INSPECTION_ITEM.key),       // { status: done|not_required|no, note } | null (not reported)
    pests_found: pestFound,                      // a health report flagged pest_attack
    treatment_paid: ctx.treatment_paid,
    treatment_source: ctx.treatment_source,      // 'addon' | 'service' | null
    treatment: treatment,                        // checklist status of the treatment, if reported
    treatment_done: !!treatment && treatment.status === 'done',
    // Pests found but no paid treatment → ops can offer the add-on.
    recommend_treatment: pestFound && !ctx.treatment_paid,
  };
}

module.exports = { PEST_SERVICE_KEY, PEST_SERVICE_TYPE, INSPECTION_ITEM, TREATMENT_KEY, pestContext, checklistItems, reportSection };
