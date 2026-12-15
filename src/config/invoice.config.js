// ─────────────────────────────────────────────────────────────────────────────
// Invoice configuration — company constants, HSN/SAC mapping, GST state codes.
// These are legal/company-fixed values that don't belong in the database.
// Override any of them via env vars in production.
// ─────────────────────────────────────────────────────────────────────────────

const COMPANY = {
  legalName: process.env.INVOICE_COMPANY || 'Plantura Care Private Limited',
  brand: process.env.INVOICE_BRAND || 'GharKaMali',
  brandTagline: process.env.INVOICE_BRAND_TAGLINE || 'Plants. People. Purpose.',
  cin: process.env.INVOICE_CIN || 'U72900DL2023PTC425123',
  gstin: process.env.INVOICE_GSTIN || '09AAQCP7633P1ZD',
  addressLines: (process.env.INVOICE_ADDRESS_LINES || 'T3, A20, UGF, NX One, Tech Zone 4,|Noida Extension, Gautam Buddha Nagar,|Uttar Pradesh - 201306, India').split('|'),
  phone: process.env.INVOICE_PHONE || '+91 96437 01701',
  email: process.env.INVOICE_EMAIL || 'info@gharkamali.com',
  website: process.env.INVOICE_WEBSITE || 'www.gharkamali.com',
};

const BANK = {
  name: process.env.INVOICE_BANK_NAME || 'Kotak Mahindra Bank',
  accountName: process.env.INVOICE_BANK_AC_NAME || 'Plantura Care Private Limited',
  accountNumber: process.env.INVOICE_BANK_AC_NO || '6054995972',
  ifsc: process.env.INVOICE_BANK_IFSC || 'KKBK0000181',
  branch: process.env.INVOICE_BANK_BRANCH || 'Noida-Sector 18',
  // No UPI ID provided yet — leave empty so the invoice renders WITHOUT a
  // "Scan & Pay" QR / UPI line until INVOICE_UPI is configured. Printing a
  // wrong UPI handle would route customer payments to a stranger.
  upi: process.env.INVOICE_UPI || '',
};

const TERMS = (process.env.INVOICE_TERMS || [
  'Payment is non-refundable once the service is completed.',
  'Monthly maintenance plans are valid for the mentioned period only.',
  'Extra visits or additional plants will be charged separately.',
  'Goods once sold will not be taken back.',
].join('|')).split('|');

const FOOTER_BADGES = [
  'WE CARE FOR YOUR PLANTS',
  'EXPERT GARDENERS',
  'QUALITY PRODUCTS',
  'ON-TIME SERVICE',
];

// ── HSN / SAC codes ──────────────────────────────────────────────────────────
// Source of truth: "GharKaMali GST/HSN/SAC Master for Developers" (CA-approved),
// now held in the admin-editable `hsn_master` table — see
// services/hsnMaster.service.js (services by service type, vermicompost
// 31010099 at 0%, products by their own / their category's hsn_code).
// These two constants are only last-resort fallbacks for that service.
const SERVICE_SAC = '998597';          // Gardening / plant maintenance (on-demand + plans)
const LANDSCAPE_SAC = '998328';        // Landscape design consultancy (design / setups / Green Makeover)

// Kept for older callers: HSN + unit for a product name via the GST master.
// No silent "live plants" default any more — an unmatched name returns ''
// and is logged so the code gets set in admin.
function hsnForProduct(productName = '', categoryName = '') {
  const r = require('../services/hsnMaster.service').productHsn({ name: productName, category: { name: categoryName } });
  return { hsn: r.hsn, unit: r.unit };
}

// ── GST state codes (Place of Supply) ────────────────────────────────────────
const STATE_CODES = {
  'jammu and kashmir': '01', 'himachal pradesh': '02', 'punjab': '03', 'chandigarh': '04',
  'uttarakhand': '05', 'haryana': '06', 'delhi': '07', 'rajasthan': '08',
  'uttar pradesh': '09', 'bihar': '10', 'sikkim': '11', 'arunachal pradesh': '12',
  'nagaland': '13', 'manipur': '14', 'mizoram': '15', 'tripura': '16',
  'meghalaya': '17', 'assam': '18', 'west bengal': '19', 'jharkhand': '20',
  'odisha': '21', 'chhattisgarh': '22', 'madhya pradesh': '23', 'gujarat': '24',
  'maharashtra': '27', 'karnataka': '29', 'goa': '30', 'kerala': '32',
  'tamil nadu': '33', 'puducherry': '34', 'telangana': '36', 'andhra pradesh': '37',
};

const HOME_STATE = (process.env.INVOICE_HOME_STATE || 'uttar pradesh').toLowerCase();

// "Uttar Pradesh (09)" — falls back to the raw state when unknown.
function placeOfSupply(state) {
  const s = String(state || '').trim();
  if (!s) return `${title(HOME_STATE)} (${STATE_CODES[HOME_STATE]})`;
  const code = STATE_CODES[s.toLowerCase()];
  return code ? `${title(s)} (${code})` : title(s);
}

const title = (s) => String(s).replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

// ── Amount in words (Indian numbering) ───────────────────────────────────────
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigits(n) {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? '-' + ONES[n % 10] : ''}`;
}

function threeDigits(n) {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', rest ? twoDigits(rest) : ''].filter(Boolean).join(' ');
}

// 3855.02 -> "Three Thousand Eight Hundred Fifty-Five Rupees and Two Paise Only"
function amountInWords(amount) {
  const num = Math.abs(Number(amount) || 0);
  const rupees = Math.floor(num);
  const paise = Math.round((num - rupees) * 100);

  if (rupees === 0 && paise === 0) return 'Zero Rupees Only';

  const parts = [];
  const crore = Math.floor(rupees / 10000000);
  const lakh = Math.floor((rupees % 10000000) / 100000);
  const thousand = Math.floor((rupees % 100000) / 1000);
  const hundred = rupees % 1000;

  if (crore) parts.push(`${threeDigits(crore)} Crore`);
  if (lakh) parts.push(`${threeDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${threeDigits(thousand)} Thousand`);
  if (hundred) parts.push(threeDigits(hundred));

  let words = parts.filter(Boolean).join(' ').trim();
  words = words ? `${words} Rupees` : 'Zero Rupees';
  if (paise) words += ` and ${twoDigits(paise)} Paise`;
  return `${words} Only`;
}

// ── Financial-year invoice numbering ─────────────────────────────────────────
// Indian FY runs Apr 1 → Mar 31. April 2025 → "25-26".
function financialYear(date = new Date()) {
  const d = new Date(date);
  const y = d.getFullYear();
  const startYear = d.getMonth() >= 3 ? y : y - 1; // month 3 = April
  return `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;
}

// Two independent GST series (both legal — each must simply be consecutive):
//   GKM/ONL/2627/123  — online (automatic) invoices: bookings, subscriptions, shop orders
//   GKM/OFF/2627/123  — offline (manual) invoices created from the admin panel
// The GST portal caps invoice numbers at 16 characters; this format is exactly
// 16: prefix(3) + '/' + channel(3) + '/' + fy(4, no dash) + '/' + seq(3).
// The 3-character sequence covers a full FY series without ever growing:
//   1–999     → zero-padded decimal        001 … 999
//   1000–3599 → letter bucket + 2 digits   A00 (=1000) … Z99 (=3599)
// Letter-first vs digit-first keeps the two ranges collision-free.
function encodeSeq(seq) {
  const n = Number(seq) || 0;
  if (n <= 999) return String(n).padStart(3, '0');
  if (n <= 3599) return String.fromCharCode(65 + Math.floor((n - 1000) / 100)) + String((n - 1000) % 100).padStart(2, '0');
  return String(n); // >3599 would exceed 16 chars — revisit capacity before this is ever reached
}

// From the parts stored on an issued_invoices row (fy like '26-27').
function formatInvoiceNumberFromParts(fy, seq, channel = 'ONL', prefix = process.env.INVOICE_PREFIX || 'GKM') {
  return `${prefix}/${channel}/${String(fy).replace(/-/g, '')}/${encodeSeq(seq)}`;
}

function formatInvoiceNumber(seq, date = new Date(), channel = 'ONL', prefix) {
  return formatInvoiceNumberFromParts(financialYear(date), seq, channel, prefix);
}

module.exports = {
  COMPANY, BANK, TERMS, FOOTER_BADGES,
  SERVICE_SAC, LANDSCAPE_SAC, hsnForProduct,
  STATE_CODES, placeOfSupply, title,
  amountInWords, financialYear, formatInvoiceNumber, formatInvoiceNumberFromParts,
};
