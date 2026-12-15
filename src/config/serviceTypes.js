// ─────────────────────────────────────────────────────────────────────────────
// Bookable one-time service types (slugs match GET /service-details and the
// customer app's service menu). Stored on bookings.service_type.
//
//   pricing 'plant_slab' → the one-time plant-count slab table (default)
//   pricing 'catalogue'  → the AddOnService row with `service_key` (its
//                          standalone_price, else its price); no plant slab
//
// The SAC printed on the invoice comes from the HSN master
// (services/hsnMaster.service.js → 'service:<slug>'): landscape design and the
// garden setups are landscape design consultancy (998328); everything else is
// gardening & plant maintenance (998597).
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_SERVICE_TYPE = 'one-time-plant-care';

const SERVICE_TYPES = {
  'one-time-plant-care': { name: 'Gardening & Plant Maintenance Service', pricing: 'plant_slab' },
  'plant-pest-control': { name: 'Plant Pest Control Treatment', pricing: 'catalogue', service_key: 'pest_control' },
  'landscape-design': { name: 'Landscape Design', pricing: 'plant_slab' },
  'balcony-garden-setup': { name: 'Balcony Garden Setup', pricing: 'plant_slab' },
  'terrace-garden-setup': { name: 'Terrace Garden Setup', pricing: 'plant_slab' },
  'kitchen-garden-setup': { name: 'Kitchen Garden Setup', pricing: 'plant_slab' },
  'vertical-garden': { name: 'Vertical Garden Setup', pricing: 'plant_slab' },
  'lawn-installation': { name: 'Lawn Installation', pricing: 'plant_slab' },
  'lawn-maintenance': { name: 'Lawn Maintenance', pricing: 'plant_slab' },
  'plant-repotting': { name: 'Plant Repotting', pricing: 'plant_slab' },
  'plant-shifting': { name: 'Plant Shifting', pricing: 'plant_slab' },
  'plant-doctor': { name: 'Plant Doctor', pricing: 'plant_slab' },
  'office-plant-maintenance': { name: 'Office Plant Maintenance', pricing: 'plant_slab' },
  'society-garden-maintenance': { name: 'Society Garden Maintenance', pricing: 'plant_slab' },
};

const isServiceType = (s) => typeof s === 'string' && Object.prototype.hasOwnProperty.call(SERVICE_TYPES, s);

// Current customer-app builds send no service field: the chosen menu item
// travels as the first line of customer_notes ("Service: Setups / Makeovers ·
// Balcony setup"). Map that label to a slug — used for the invoice SAC and
// labels only, never to change how an older build's booking is priced.
const LABEL_RULES = [
  [/landscape/i, 'landscape-design'],
  [/balcony/i, 'balcony-garden-setup'],
  [/terrace/i, 'terrace-garden-setup'],
  [/kitchen/i, 'kitchen-garden-setup'],
  [/vertical/i, 'vertical-garden'],
  [/lawn.*(maint|care)|maintenance.*lawn/i, 'lawn-maintenance'],
  [/lawn/i, 'lawn-installation'],
  [/repott/i, 'plant-repotting'],
  [/reshift|shifting/i, 'plant-shifting'],
  [/pest/i, 'plant-pest-control'],
  [/doctor/i, 'plant-doctor'],
  [/office/i, 'office-plant-maintenance'],
  [/society/i, 'society-garden-maintenance'],
  [/one-time|plant care/i, 'one-time-plant-care'],
];

function serviceTypeFromNotes(notes) {
  const first = String(notes || '').split('\n')[0] || '';
  const m = first.match(/^\s*Service:\s*(.+)$/i);
  if (!m) return null;
  const label = m[1].split('·').pop().trim() || m[1];
  for (const [re, slug] of LABEL_RULES) if (re.test(label)) return slug;
  for (const [re, slug] of LABEL_RULES) if (re.test(m[1])) return slug;
  return null;
}

module.exports = { DEFAULT_SERVICE_TYPE, SERVICE_TYPES, isServiceType, serviceTypeFromNotes };
