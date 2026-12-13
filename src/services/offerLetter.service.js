// ─────────────────────────────────────────────────────────────────────────────
// Offer-letter generator (HR module). Produces the detailed GharKaMali /
// Plantura Care offer letters: cover letter + Annexure A (salary/stipend) +
// Annexure B (roles & responsibilities) + Annexure C (terms & conditions),
// dual signature blocks, branded header/footer with page numbers.
// Four templates: supervisor, sales, operations, intern. Candidate details
// come from the admin panel form; anything left blank prints as a
// fill-in-by-hand placeholder so the letter is always usable.
// ─────────────────────────────────────────────────────────────────────────────
const path = require('path');
const PDFDocument = require('pdfkit');
const { COMPANY } = require('../config/invoice.config');

const ASSETS = path.join(__dirname, '..', 'assets');
const LOGO = path.join(ASSETS, 'logo.png');
const SIGN = path.join(ASSETS, 'sign.png');
const FONT_REG = path.join(ASSETS, 'fonts', 'DejaVuSans.ttf');
const FONT_BOLD = path.join(ASSETS, 'fonts', 'DejaVuSans-Bold.ttf');

const DASH = '–'; // en dash
const MDASH = '—';
const DOT = '·';
const RS = '₹';
const BRAND = `${COMPANY.brand}`; // GharKaMali
const CO = 'Plantura Care Pvt. Ltd.';

const GREEN = '#14532d';
const GOLD = '#b8860b';
const INK = '#1f2937';
const MUTED = '#6b7280';
const LINE = '#d1d5db';
const ROWBG = '#f3f6f3';

const L = 48, R = 547;
const W = R - L;
const BOTTOM = 762; // flow limit; footer zone below

const inr = (n) => Number(n || 0).toLocaleString('en-IN');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(v) {
  if (!v) return null;
  const d = new Date(`${String(v).slice(0, 10)}T00:00:00`);
  if (isNaN(d.getTime())) return null;
  return `${String(d.getDate()).padStart(2, '0')}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
}

// ── low-level helpers ────────────────────────────────────────────────────────
function makeDoc(stream) {
  const doc = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 40, left: L, right: 595 - R }, bufferPages: true });
  doc.registerFont('R', FONT_REG);
  doc.registerFont('B', FONT_BOLD);
  doc.pipe(stream);
  return doc;
}

function ensureSpace(doc, needed) {
  if (doc.y + needed > BOTTOM) { doc.addPage(); doc.y = 72; doc.x = L; }
}

function para(doc, text, opts = {}) {
  ensureSpace(doc, 26);
  doc.font(opts.bold ? 'B' : 'R').fontSize(opts.size || 9).fillColor(opts.color || INK)
    .text(text, opts.x || L, doc.y, { width: opts.width || W, align: opts.align || 'left', lineGap: 2 });
  doc.y += opts.gap === undefined ? 8 : opts.gap;
}

function section(doc, num, title) {
  ensureSpace(doc, 34);
  doc.y += 3;
  doc.font('B').fontSize(9.2).fillColor(GREEN).text(`${num}.  ${title.toUpperCase()}`, L, doc.y, { width: W });
  doc.y += 5;
}

function bullets(doc, items, opts = {}) {
  items.forEach((t) => {
    ensureSpace(doc, 26);
    doc.font('R').fontSize(opts.size || 9).fillColor(INK);
    doc.circle(L + 10, doc.y + 4.3, 1.3).fill(GREEN);
    doc.fillColor(INK).text(t, L + 22, doc.y, { width: W - 22, lineGap: 1.8 });
    doc.y += 5;
  });
  doc.y += 3;
}

function subclauses(doc, prefix, items) {
  items.forEach((t, i) => {
    ensureSpace(doc, 26);
    doc.font('R').fontSize(9).fillColor(INK);
    const tag = `${prefix}.${i + 1}`;
    doc.text(tag, L + 6, doc.y, { width: 26 });
    doc.text(t, L + 36, doc.y - doc.heightOfString(tag, { width: 26 }), { width: W - 36, lineGap: 1.8 });
    doc.y += 6;
  });
  doc.y += 2;
}

function firstHeader(doc) {
  try { doc.image(LOGO, L, 38, { fit: [118, 60] }); } catch {}
  let y = 38;
  doc.font('B').fontSize(12.5).fillColor(GREEN).text(COMPANY.legalName, L + 140, y, { width: W - 140, align: 'right' });
  y = doc.y + 1;
  doc.font('B').fontSize(8.2).fillColor(GOLD).text(`Brand: ${BRAND} ${MDASH} ${COMPANY.brandTagline}`, L + 140, y, { width: W - 140, align: 'right' });
  y = doc.y + 2;
  doc.font('R').fontSize(7.8).fillColor(MUTED);
  for (const line of COMPANY.addressLines) { doc.text(line, L + 140, y, { width: W - 140, align: 'right' }); y = doc.y; }
  doc.text(`CIN: ${COMPANY.cin}`, L + 140, y + 1, { width: W - 140, align: 'right' });
  y = doc.y;
  doc.text(`${COMPANY.phone}  ${DOT}  ${COMPANY.email}  ${DOT}  ${COMPANY.website}`, L + 140, y + 1, { width: W - 140, align: 'right' });
  doc.y = Math.max(doc.y, 104) + 10;
  doc.x = L;
}

function titleStrip(doc, text) {
  ensureSpace(doc, 40);
  const y = doc.y;
  doc.rect(L, y, W, 21).fill(GREEN);
  doc.font('B').fontSize(10).fillColor('#ffffff').text(text.toUpperCase(), L, y + 5.5, { width: W, align: 'center', characterSpacing: 1.1 });
  doc.y = y + 31;
  doc.x = L;
}

function annexTitle(doc, label, subtitle) {
  doc.addPage();
  doc.y = 72;
  doc.font('B').fontSize(11.5).fillColor(GREEN).text(`Annexure ${DASH} ${label}`, L, doc.y, { width: W, align: 'center' });
  doc.y += 4;
  doc.font('B').fontSize(10).fillColor(INK).text(subtitle, L, doc.y, { width: W, align: 'center' });
  doc.y += 16;
  doc.x = L;
}

// Dual signature block: company left, candidate right.
function signDual(doc, acceptText) {
  ensureSpace(doc, 170);
  doc.y += 8;
  const colW = (W - 30) / 2;
  const x1 = L, x2 = L + colW + 30;
  const yTop = doc.y;

  doc.font('B').fontSize(9).fillColor(INK).text(`For, ${CO}`, x1, yTop, { width: colW });
  doc.font('R').fontSize(9).fillColor(INK).text(acceptText, x2, yTop, { width: colW, lineGap: 1.6 });
  let y1 = yTop + 34;
  try { doc.image(SIGN, x1, y1 - 6, { fit: [95, 36] }); } catch {}
  y1 += 36;
  doc.lineWidth(0.7).strokeColor(INK).moveTo(x1, y1).lineTo(x1 + 150, y1).stroke();
  doc.font('R').fontSize(8).fillColor(MUTED).text('Signature', x1, y1 + 3);
  doc.font('B').fontSize(9).fillColor(INK).text('Megha', x1, y1 + 16);
  doc.font('R').fontSize(8.5).fillColor(MUTED).text(`HR ${MDASH} ${CO}`, x1, y1 + 28);

  let y2 = Math.max(doc.heightOfString(acceptText, { width: colW }) + yTop + 26, yTop + 56);
  const lines = ['Signature', 'Candidate Name', 'Date (DD-Mon-YYYY)', 'PAN Number', 'Aadhaar Number'];
  for (const lbl of lines) {
    doc.lineWidth(0.7).strokeColor(INK).moveTo(x2 + 108, y2 + 9).lineTo(x2 + colW, y2 + 9).stroke();
    doc.font('R').fontSize(8.5).fillColor(INK).text(lbl, x2, y2, { width: 106 });
    y2 += 24;
  }
  doc.y = Math.max(y1 + 42, y2) + 4;
  doc.x = L;
}

// Per-page chrome: footer on all pages, small logo on pages 2+.
function chrome(doc, docName) {
  const range = doc.bufferedPageRange();
  const total = range.count;
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    if (i > 0) { try { doc.image(LOGO, R - 92, 26, { fit: [92, 40] }); } catch {} }
    doc.lineWidth(0.8).strokeColor(GREEN).moveTo(L, 788).lineTo(R, 788).stroke();
    doc.font('B').fontSize(7).fillColor(GREEN).text(
      `${COMPANY.legalName} | ${COMPANY.email} | ${COMPANY.website} | CIN: ${COMPANY.cin}`,
      L, 793, { width: W, align: 'center', lineBreak: false, height: 10 });
    doc.font('R').fontSize(6.8).fillColor(MUTED).text(
      `Corporate Office: ${COMPANY.addressLines.join(' ').replace(/,\s*$/, '')}`,
      L, 803, { width: W, align: 'center', lineBreak: false, height: 10 });
    doc.font('R').fontSize(6.8).fillColor(MUTED).text(docName, L, 813, { width: W / 2, lineBreak: false, height: 10 });
    doc.font('R').fontSize(6.8).fillColor(MUTED).text(`Page ${i + 1} of ${total}`, L + W / 2, 813, { width: W / 2, align: 'right', lineBreak: false, height: 10 });
  }
}

function salaryTable(doc, rows, { title = 'Salary Breakup' } = {}) {
  const colW = [W - 220, 110, 110];
  const rowH = 18;
  ensureSpace(doc, rowH * (rows.length + 1) + 34);
  let y = doc.y + 2;
  doc.font('B').fontSize(9.2).fillColor(GREEN).text(title, L, y);
  y = doc.y + 5;
  doc.rect(L, y, W, rowH).fill(GREEN);
  doc.font('B').fontSize(8.3).fillColor('#ffffff');
  doc.text('Components', L + 8, y + 5, { width: colW[0] - 12 });
  doc.text(`Monthly (${RS})`, L + colW[0], y + 5, { width: colW[1] - 8, align: 'right' });
  doc.text(`Yearly (${RS})`, L + colW[0] + colW[1], y + 5, { width: colW[2] - 8, align: 'right' });
  y += rowH;
  rows.forEach((r, i) => {
    if (i % 2 === 0) doc.rect(L, y, W, rowH).fill(ROWBG);
    doc.font(r.bold ? 'B' : 'R').fontSize(8.3).fillColor(r.bold ? GREEN : INK);
    doc.text(r.label, L + 8, y + 5, { width: colW[0] - 12, lineBreak: false });
    doc.text(r.monthly, L + colW[0], y + 5, { width: colW[1] - 8, align: 'right' });
    doc.text(r.yearly, L + colW[0] + colW[1], y + 5, { width: colW[2] - 8, align: 'right' });
    y += rowH;
  });
  doc.lineWidth(0.8).strokeColor(LINE).rect(L, y - rowH * (rows.length + 1), W, rowH * (rows.length + 1)).stroke();
  doc.y = y + 10;
  doc.x = L;
}

// ── shared long-form content ─────────────────────────────────────────────────
const ACCEPT_EMP = 'I agree to accept employment on the terms and conditions mentioned.';
const ACCEPT_INT = 'I agree to accept the internship on the terms and conditions mentioned.';

function annexureA_salary(doc, { rows, hasVariables, pliNote }) {
  annexTitle(doc, 'A', 'Salary Breakup');
  para(doc, '1.  Compensation Details:', { bold: true, gap: 4 });
  salaryTable(doc, rows);
  if (pliNote) para(doc, pliNote, { size: 8.2, color: MUTED });
  if (hasVariables) {
    para(doc, '2.  Eligibility Criteria for all Variables (Incentives, Bonuses, etc.):', { bold: true, gap: 4 });
    bullets(doc, [
      'All incentives/bonuses are calculated on a prorated basis if the date of joining falls after the beginning of the financial year.',
      'You are eligible for payment of any incentive/bonus only if you are on the rolls of the Company, and have not resigned, as on the actual date of payment.',
      'The application and interpretation of any determinations related to incentives and bonuses are at the sole discretion of the Company.',
    ]);
  }
  para(doc, `${hasVariables ? 3 : 2}.  Statutory Deductions:`, { bold: true, gap: 4 });
  bullets(doc, [
    "Employee's and employer's contributions to Provident Fund and ESIC, where applicable, shall be deducted and deposited with the respective authorities as per statutory requirements.",
    'Professional Tax and all incidences of Income Tax (including TDS) will be borne by the employee as per the applicable tax rules.',
    'You will be entitled to payment of Gratuity after five (5) years of continuous service with the Company, in accordance with the Payment of Gratuity Act, 1972.',
  ]);
  signDual(doc, ACCEPT_EMP);
}

function annexureB_rnr(doc, roleTitle, duties) {
  annexTitle(doc, 'B', `Roles & Responsibilities ${MDASH} ${roleTitle}`);
  para(doc, `As ${roleTitle.match(/^[AEIOU]/i) ? 'an' : 'a'} ${roleTitle} at ${CO} (brand: ${BRAND}), your key roles and responsibilities will include, but are not limited to, the following. The Company may add to or modify these responsibilities from time to time based on business needs.`, { gap: 10 });
  bullets(doc, duties);
  doc.y += 4;
  para(doc, 'You will also perform any other tasks and duties assigned to you by your Reporting Manager or the management from time to time, in line with the needs of the business.', { color: MUTED, size: 8.5 });
}

function annexureC_terms(doc) {
  annexTitle(doc, 'C', 'Employment Terms and Conditions');

  section(doc, 1, 'Personal Particulars');
  para(doc, `As an employee of ${CO} ("the Company"), you will provide your accurate and latest residential address, family status, emergency contacts, the name and address of your legal nominee, and any other requested relevant particulars. You will immediately inform the Company of any change in these details.`);

  section(doc, 2, 'Work Location, Attendance and Working Hours');
  para(doc, `Your normal work location will be the Company's Corporate Office at Noida Extension. Depending on your role, your duties may also require you to work at customer sites, project locations and other field locations within the Company's service areas. The normal weekly schedule consists of six working days, Monday through Saturday; office hours are 9:30 AM ${DASH} 6:30 PM. Working days and hours may vary depending on the needs of a particular department or the management. You are required to mark your attendance daily through the Company's admin panel check-in / check-out system, and to follow the prevailing attendance and working-hours policy unless an exception is approved by your supervisor.`);

  section(doc, 3, 'Commitment');
  subclauses(doc, 3, [
    'You shall not engage yourself in any other gainful or commercial employment, business or activity, part-time or full-time, directly or indirectly, while employed in the services of the Company. Any failure to comply would render your services liable for termination notwithstanding any other conditions of the appointment.',
    "You are bound by the commitments made by the Company to its customers in respect of services, visits and timelines. You agree to honour such commitments, not to abandon any assignment prior to its completion, and to perform your tasks in a manner ensuring no disruption of the Company's services.",
    'You shall obtain prior permission from the management before joining any professional or educational course during your employment, and shall declare any courses in which you are currently enrolled.',
  ]);

  section(doc, 4, 'Fidelity and Discipline');
  para(doc, 'During the period of your service you will be subject to the disciplinary control of the supervisor, manager and/or officers under whom you work and will be amenable to the rules, regulations and discipline of the Company in force from time to time. You will obey all lawful directions given to you by the management and will use your best endeavours to promote the interests of the Company. You will not do anything which causes loss or damage to the Company or lowers its reputation, goodwill or business. In the event of any serious allegation related to your professional conduct ' + MDASH + ' including misrepresentation, misbehaviour, harassment, dishonesty, embezzlement, theft, breach of confidentiality, solicitation of customers or staff, or any other adverse action or violation of the terms of employment ' + MDASH + ' the Company has the right to place you on unpaid leave and/or terminate your employment immediately on disciplinary grounds without any further financial or other obligation.');

  section(doc, 5, 'Liability');
  para(doc, 'You shall be liable to compensate the Company for loss suffered to its business and goodwill in the event of: (a) indulging in activities or statements highly prejudicial to the interests of the Company; (b) overriding or misusing the powers of your position for personal profit or gain; (c) stealing, misusing or misappropriating Company property, customer payments or funds handled by you; or (d) incurring expenses without the prior approval process in place from time to time.');

  section(doc, 6, 'Relocation / Transfer');
  para(doc, 'Your services are liable to be transferred to any affiliate, subsidiary, branch or place of business of the Company, whether existing or acquired later, anywhere in India, on the same terms and conditions of employment, at the sole discretion of the management.');

  section(doc, 7, 'Perquisites and Activities');
  para(doc, 'The Company may, at its sole discretion, extend certain optional perquisites/benefits during your employment, and may alter, modify or withdraw them at its discretion. The Company may conduct optional activities and events for recreation and team building; you are expected to be aware of the risks involved, and the Company assumes no responsibility for mishaps during such optional events.');

  section(doc, 8, 'Evaluation');
  para(doc, 'You are eligible for evaluation and review during the current financial-year-end cycle if your date of joining is on or before 31st December of that financial year; otherwise you will be eligible from the next financial-year-end cycle.');

  section(doc, 9, 'Probationary Period');
  para(doc, 'You will be on probation for the first three (3) months. If your performance does not meet expectations, the probation period may be extended, or your employment may be terminated at any time during probation with immediate effect for non-performance; the Company is not liable to pay any financial benefits on such termination during probation. If your performance is found to be exceeding expectations, the probation period may be shortened. All decisions, including confirmation and termination, will be communicated to you in writing. If you resign during the probationary period, you are required to serve the tenure necessary to complete transition and knowledge transfer, as decided by your supervisor.');

  section(doc, 10, 'Leave and Holidays');
  para(doc, 'You will be entitled to twelve (12) working days of paid leave each year, prorated from your joining date and credited monthly, in addition to the holidays declared by the Company every year. Leave requires the prior approval of your Reporting Manager; in a personal emergency, inform and obtain approval at the earliest opportunity. Leave and holidays will be governed by the prevailing policies of the Company.');

  section(doc, 11, 'Absenteeism');
  para(doc, 'If you absent yourself without leave, or remain absent beyond the period of leave originally granted or subsequently extended, you shall be considered as having voluntarily relinquished your employment without notice, unless you return to work within five (5) days of the commencement of such absence and give an explanation to the satisfaction of the Company.');

  section(doc, 12, 'Termination of Service');
  subclauses(doc, 12, [
    'During probation: the management has the right to terminate your employment with immediate effect for unsatisfactory performance.',
    'After confirmation: the management may terminate your appointment by giving one (1) month’s notice or salary in lieu thereof, and in such case you will have no right to claim any compensation or damages. Should you wish to resign, you are required to serve one (1) full month of notice, excluding vacations, medical leaves and time off.',
    'The Company reserves the right to release you before the effective release date at its sole discretion in case you resign, without any financial or other obligation past the date of such release.',
  ]);

  section(doc, 13, 'Limited Authority');
  para(doc, `You are not authorised to make any commitments, agreements, price concessions or arrangements on behalf of ${CO}, nor to modify any principles, policies or procedures of the Company, without prior written approval of the management. Failure to adhere to these limitations may be considered a serious breach of Company policy and may result in disciplinary action, including immediate termination.`);

  section(doc, 14, 'Return of Properties');
  para(doc, 'You will be responsible for the safe return of all properties of the Company ' + MDASH + ' including tools, equipment, uniforms, devices, documents, customer lists, lead data, records, files and any reproduction thereof ' + MDASH + ' provided to you or in your custody during your employment. On expiry or earlier termination of employment you shall immediately hand over all such property, and on the last working day you shall sign an Exit Declaration confirming that all Company property, data and confidential information have been returned. The Company may assess and recover the value of any unreturned property, and payments may be withheld until Company property is returned.');

  section(doc, 15, 'Confidentiality / Intellectual Property');
  bullets(doc, [
    'You shall keep confidential all information and material relating to the business, dealings, customers, leads, suppliers, pricing, processes and affairs of the Company that comes to your knowledge during your employment, except as required to perform your duties. This obligation survives the termination of your employment. You shall also keep your employment terms strictly confidential.',
    'Any material, content, process, database, tool or other intellectual property developed by you during the course of your employment shall be regarded as made under a contract of service and shall be the exclusive property of the Company, and you hereby assign all rights, titles and interests therein to the Company, perpetually, worldwide and royalty-free.',
    'All customers, customer relationships, leads, business opportunities and accounts introduced to, developed, handled or serviced by you during your employment shall remain the sole and exclusive property of the Company, and you shall not use such relationships for personal benefit or for the benefit of any other person or organisation, during or after your employment.',
  ]);

  section(doc, 16, 'Non-Compete');
  para(doc, `You agree that during your employment and for a period of one (1) year from its expiration or termination, you shall not directly or indirectly own, manage, control, participate in, consult with, render services for, or engage in any business competing with the business of the Company ${MDASH} including gardening and plant-care services, landscaping/green-makeover services, plant and gardening-product retail, and allied services ${MDASH} within the territories in which the Company operates.`);

  section(doc, 17, 'Non-Disclosure');
  para(doc, "You will keep your knowledge of every aspect of the business of the Company, its staff, customers, partners and business associates in the strictest confidence. All information and material (including but not limited to business plans, pricing, customer or lead data, vendor details, designs and financial data) relating to the Company or its customers are confidential and must not be copied, used or disclosed to any third party without written authorisation.");

  section(doc, 18, 'Non-Solicitation');
  para(doc, 'You agree that during your employment and for two (2) years following its termination, you will not, directly or indirectly, solicit, refer or offer employment to any employee, gardener, supervisor or contractor of the Company, nor solicit or divert any customer, lead or business relationship of the Company for yourself or any third party.');

  section(doc, 19, 'Indemnification');
  para(doc, 'You agree that after your last working day you will not raise any claims against the Company, its affiliates, officers, directors, employees and/or agents for breach of contract, compensation for loss of office, resignation, termination of employment, unpaid remuneration (except pro-rated salary and leave encashment as applicable) or any other ground whatsoever; any such claims arising after the last working day are hereby relinquished and waived.');

  section(doc, 20, 'Other Policies');
  subclauses(doc, 20, [
    'Your continuance of employment is subject to your background check, reference check, and maintaining clean criminal and financial records.',
    'Breach of any of these terms and conditions can cause termination of your employment without notice or compensation thereof.',
    "The above terms, conditions and benefits are based on the Company's current policies, procedures and rules, and are subject to amendment from time to time; you will be governed by the rules of the Company as in force from time to time.",
  ]);

  section(doc, 21, 'Governing Law and Dispute Resolution');
  para(doc, `This agreement shall be governed by and construed in accordance with the laws of India. The courts at Gautam Buddha Nagar, Uttar Pradesh shall have exclusive jurisdiction over all disputes arising out of this agreement. This agreement, together with its annexures, constitutes the entire terms and conditions governing your employment with ${CO}.`);

  doc.y += 4;
  para(doc, 'If the terms and conditions of this agreement are understood and accepted, please sign and return the attached copy of this letter.', { bold: true });
  signDual(doc, ACCEPT_EMP);
}

// ── cover letter ─────────────────────────────────────────────────────────────
function coverLetter(doc, { roleTitle, annexures, c }) {
  firstHeader(doc);
  titleStrip(doc, `${roleTitle} ${MDASH} Offer Letter`);
  para(doc, `Date: ${c.letterDate || '____________________'}`, { gap: 10 });
  para(doc, 'To,', { gap: 2 });
  para(doc, c.name, { bold: true, gap: 2 });
  para(doc, c.address1, { gap: 2 });
  para(doc, c.address2, { gap: 12 });
  para(doc, `Sub: ${roleTitle} ${MDASH} Offer Letter`, { bold: true, gap: 10 });
  para(doc, `Dear ${c.name},`, { gap: 8 });
  para(doc, `We are pleased to offer you an appointment as ${roleTitle} at ${CO}, the company operating the brand "${BRAND}", with effect from ${c.joiningDate}. You will be based at our Corporate Office, Noida Extension, and will initially report to ${c.manager}. Based on the needs of the Company, your reporting supervisor and/or work location may be changed later.`, { gap: 8 });
  bullets(doc, annexures);
  para(doc, 'You are requested to furnish your original documents (identity, address, qualification and experience proofs) for verification on the Date of Joining.', { gap: 8 });
  para(doc, 'Please sign and return a duplicate copy of this letter as your acceptance.', { gap: 8 });
  para(doc, 'We congratulate you on your appointment and wish you a long and successful career with us. We assure you of our support for your professional development and growth.', { gap: 6 });
  signDual(doc, ACCEPT_EMP);
}

// ── role-specific duties (GharKaMali) ────────────────────────────────────────
const DUTIES = {
  supervisor: [
    'Supervise and manage the team of gardeners assigned to you; plan their daily visit schedules and routes across your service zone.',
    'Ensure every scheduled customer visit (on-demand bookings as well as monthly-plan visits) is completed on time and to the quality standard of GharKaMali.',
    'Carry out on-site quality checks and plant-health audits; guide gardeners on pruning, potting, pest control, manuring and seasonal care.',
    'Mark and verify attendance of your gardeners, and record visit completion, visit photos and customer feedback in the Company admin panel.',
    'Manage material requirements for your team ' + MDASH + ' compost, pots, soil, tools and consumables ' + MDASH + ' and account for their usage.',
    'Handle on-site customer queries and escalations promptly and professionally; escalate unresolved issues to the operations team.',
    'Train new gardeners on Company processes, safety practices and customer etiquette.',
    'Identify upsell opportunities (monthly plans, green makeovers, products) during visits and pass qualified leads to the sales team.',
    'Ensure safety of the team and customer property at every site, and compliance with Company policies during field work.',
    'Share daily work reports with the operations team and participate in review meetings.',
  ],
  sales: [
    'Handle leads assigned to you in the Company admin panel ' + MDASH + ' call, qualify and follow up every lead promptly, and keep its status, notes and follow-up dates updated after every interaction.',
    'Convert enquiries into bookings for one-time services, monthly maintenance plans, green makeovers and product orders.',
    'Achieve the monthly sales and conversion targets assigned to you; your performance will be tracked through the Company’s sales performance reports.',
    'Make follow-up calls on due dates without fail; no assigned lead should remain unattended.',
    'Coordinate with the operations team for scheduling of booked services and keep customers informed.',
    'Drive renewals of monthly plans before their due dates, and upsell/cross-sell suitable services and products to existing customers.',
    'Maintain complete, honest records: only genuine conversations and outcomes are to be recorded against leads.',
    'Handle customer queries and after-sales support calls courteously; protect the reputation of the brand in every interaction.',
    'Share daily activity reports with your Reporting Manager and participate in sales reviews.',
    'Maintain strict confidentiality of lead data, customer contact details and pricing; sharing them outside the Company is strictly prohibited.',
  ],
  operations: [
    'Plan and coordinate daily service operations across zones: visit schedules, gardener and supervisor allocation, and route planning.',
    'Monitor live operations in the Company admin panel ' + MDASH + ' bookings, monthly-plan visits, attendance and visit completion ' + MDASH + ' and resolve bottlenecks during the day.',
    'Manage the monthly-plans operations: visits due, visits completed, upcoming schedules, renewals and customer communication.',
    'Coordinate between the sales, supervisor and gardener teams so that every booked service is delivered on the promised date and time.',
    'Manage inventory and procurement of operational materials (compost, soil, pots, tools, consumables) and maintain usage records.',
    'Handle customer escalations end-to-end: acknowledge, assign, follow through to resolution, and record the outcome.',
    'Track service quality metrics (on-time %, completion %, complaints, ratings) and drive corrective actions.',
    'Support onboarding of new gardeners and supervisors, including documentation and training coordination.',
    'Prepare daily/weekly operational reports (MIS) for the management.',
    'Suggest and implement process improvements to increase the efficiency and quality of service delivery.',
  ],
  intern: [
    'Learn and work on the Company’s lead-management process: calling assigned leads, qualifying requirements, recording statuses, notes and follow-up dates in the admin panel.',
    'Make follow-up calls on schedule under the guidance of your mentor/Reporting Manager.',
    'Assist the sales team in converting enquiries into bookings for services, monthly plans and products.',
    'Assist in customer-support calls: service scheduling updates, feedback collection and basic query resolution.',
    'Prepare and maintain trackers and reports assigned to you.',
    'Participate in training sessions, team reviews and process-improvement discussions.',
    'Maintain professional conduct and strict confidentiality of all customer and lead data.',
  ],
};

// Simple-structure salary rows (supervisor / sales): one gross amount.
function simpleSalaryRows(monthly) {
  const m = inr(monthly), y = inr(monthly * 12);
  return [
    { label: 'Basic Salary', monthly: m, yearly: y },
    { label: 'Gross Salary (A)', monthly: m, yearly: y, bold: true },
    { label: 'Cost To Company (CTC)', monthly: m, yearly: y, bold: true },
    { label: 'Net Payable / In-hand Salary (excl. TDS, if any)', monthly: m, yearly: y },
  ];
}

// Structured rows (operations): basic 75% + special allowance + yearly PLI.
function opsSalaryRows(gross, pli) {
  const basic = Math.round(gross * 0.75);
  const special = gross - basic;
  return [
    { label: 'Basic Salary', monthly: inr(basic), yearly: inr(basic * 12) },
    { label: 'HRA', monthly: '0', yearly: '0' },
    { label: 'Special Allowance', monthly: inr(special), yearly: inr(special * 12) },
    { label: 'Gross Salary (A)', monthly: inr(gross), yearly: inr(gross * 12), bold: true },
    { label: 'PLI (Performance-Linked Incentive)**', monthly: '0', yearly: inr(pli) },
    { label: 'Cost To Company (CTC)', monthly: inr(gross), yearly: inr(gross * 12 + pli), bold: true },
    { label: 'Net Payable / In-hand Salary (excl. TDS, if any)', monthly: inr(gross), yearly: inr(gross * 12) },
  ];
}

const TEMPLATES = {
  supervisor: { title: 'Supervisor', duties: DUTIES.supervisor, defaultSalary: 20000, hasVariables: false },
  sales: { title: 'Sales Executive', duties: DUTIES.sales, defaultSalary: 20000, hasVariables: true },
  operations: { title: 'Operations Executive', duties: DUTIES.operations, defaultSalary: 28000, defaultPli: 150000, hasVariables: true },
  intern: { title: 'Sales Executive Intern', duties: DUTIES.intern, defaultStipend: 11000 },
};

// ── public API ───────────────────────────────────────────────────────────────
// params: { template, candidate_name, address1, address2, letter_date,
//           joining_date, completion_date, reporting_manager,
//           monthly_salary, pli, stipend, duration_months }
// Writes the finished PDF into `stream` (an Express response works).
// Returns { filename }.
function generateOfferLetter(params, stream) {
  const t = TEMPLATES[params.template];
  if (!t) throw new Error(`Unknown template "${params.template}" — use one of: ${Object.keys(TEMPLATES).join(', ')}`);

  const c = {
    name: String(params.candidate_name || '').trim() || '[Candidate Name]',
    address1: String(params.address1 || '').trim() || '[Address Line 1]',
    address2: String(params.address2 || '').trim() || `[City, State ${DASH} PIN]`,
    letterDate: fmtDate(params.letter_date),
    joiningDate: fmtDate(params.joining_date) || '[Date of Joining]',
    completionDate: fmtDate(params.completion_date) || '[Date of Completion]',
    manager: String(params.reporting_manager || '').trim() || '[Reporting Manager]',
  };
  const safe = (c.name.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') || 'Candidate').slice(0, 60);
  const filename = `GKM-Offer-Letter-${t.title.replace(/\s+/g, '-')}-${safe}.pdf`;

  const doc = makeDoc(stream);

  if (params.template === 'intern') {
    const stipend = Math.max(0, parseInt(params.stipend, 10) || t.defaultStipend);
    const months = Math.max(1, parseInt(params.duration_months, 10) || 6);
    const monthWord = months === 1 ? 'month' : 'months';
    firstHeader(doc);
    titleStrip(doc, `${t.title} ${MDASH} Internship Offer Letter`);
    para(doc, `Date: ${c.letterDate || '____________________'}`, { gap: 10 });
    para(doc, 'To,', { gap: 2 });
    para(doc, c.name, { bold: true, gap: 2 });
    para(doc, c.address1, { gap: 2 });
    para(doc, c.address2, { gap: 12 });
    para(doc, `Sub: ${t.title} ${MDASH} Internship Offer Letter`, { bold: true, gap: 10 });
    para(doc, `Dear ${c.name},`, { gap: 8 });
    para(doc, `We are pleased to offer you an internship with ${CO}, the company operating the brand "${BRAND}", as a ${t.title} in the Sales and Customer Support department, with effect from ${c.joiningDate}. You will be based at our Corporate Office, Noida Extension, and will report to ${c.manager}.`, { gap: 8 });
    bullets(doc, [
      `Your stipend and internship details are given in Annexure ${DASH} A.`,
      `Your roles and responsibilities are detailed in Annexure ${DASH} B.`,
      `Your internship will be governed by the Internship Terms & Conditions as detailed in Annexure ${DASH} C.`,
    ]);
    para(doc, 'Please sign and return a duplicate copy of this letter as your acceptance.', { gap: 8 });
    para(doc, 'We welcome you to the Plantura Care family and wish you a productive and rewarding learning experience with us.', { gap: 6 });
    signDual(doc, ACCEPT_INT);

    annexTitle(doc, 'A', 'Internship Details & Stipend');
    para(doc, '1.  Internship Details:', { bold: true, gap: 4 });
    bullets(doc, [
      `Position: ${t.title}`,
      'Department: Sales and Customer Support',
      `Internship Duration: ${months} ${monthWord}`,
      `Date of Joining: ${c.joiningDate}`,
      `Date of Completion: ${c.completionDate}`,
      `Stipend: ${RS} ${inr(stipend)}/- per month, payable monthly.`,
    ]);
    para(doc, '2.  Other Benefits & Notes:', { bold: true, gap: 4 });
    bullets(doc, [
      'The stipend is a fixed consolidated amount; no other allowances, PF/ESIC contributions or statutory benefits apply to this internship.',
      'All applicable taxes, if any, on the stipend shall be borne by you.',
      'Upon successful completion of the internship, an Internship Completion Certificate may be issued, subject to satisfactory performance and fulfilment of assigned responsibilities.',
      "Based on your performance and the Company's business requirements, you may be considered for a full-time role on or after completion of the internship; however, the internship does not constitute an offer or guarantee of employment.",
    ]);
    signDual(doc, ACCEPT_INT);

    annexureB_rnr(doc, t.title, t.duties);

    annexTitle(doc, 'C', 'Internship Terms and Conditions');
    section(doc, 1, 'Conduct and Discipline');
    para(doc, 'You are expected to maintain professional conduct, discipline and punctuality, and to comply with all policies and procedures of the Company. You will mark your attendance daily through the Company’s admin panel check-in / check-out system. The normal weekly schedule consists of six working days, Monday through Saturday; office hours are 9:30 AM ' + DASH + ' 6:30 PM, and may vary per the needs of the department or management.');
    section(doc, 2, 'Assignments');
    para(doc, 'You shall perform the tasks and responsibilities assigned by your Reporting Manager sincerely and efficiently, and shall not abandon any assigned work prior to its completion. Your performance and conduct will be reviewed periodically during the internship.');
    section(doc, 3, 'Confidentiality and Intellectual Property');
    para(doc, 'You must maintain strict confidentiality regarding all Company information, business operations, customer and lead details, pricing, vendor details and other sensitive data, during and after the internship. Any documents, resources, data, material or intellectual property accessed or created by you during the internship shall remain the exclusive property of the Company, and you shall not use or disclose them in any personal capacity at any time.');
    section(doc, 4, 'Leave');
    para(doc, 'You will be entitled to one (1) day of paid leave per completed month of internship, subject to the prior approval of your Reporting Manager, in addition to the holidays declared by the Company. Unapproved absence may lead to proportionate stipend deduction and, on repetition, termination of the internship.');
    section(doc, 5, 'Termination');
    para(doc, 'Either party may terminate the internship by giving fifteen (15) days’ written notice. The Company may terminate the internship with immediate effect in case of misconduct, breach of confidentiality, prolonged unapproved absence or unsatisfactory performance, without any further obligation beyond the stipend accrued up to the last working day. On completion or earlier termination, you shall return all Company property, data and documents in your possession.');
    section(doc, 6, 'Status');
    para(doc, 'This internship is a traineeship for learning and exposure; it does not create an employer-employee relationship, and the provisions applicable to regular employees (PF, ESIC, gratuity, paid annual leave, etc.) do not apply to it.');
    section(doc, 7, 'Governing Law');
    para(doc, 'These terms shall be governed by the laws of India, and the courts at Gautam Buddha Nagar, Uttar Pradesh shall have exclusive jurisdiction over any dispute arising out of this internship.');
    doc.y += 4;
    para(doc, 'If the terms and conditions are understood and accepted, please sign and return the attached copy of this letter.', { bold: true });
    signDual(doc, ACCEPT_INT);

    chrome(doc, `${t.title} ${DASH} Internship Offer Letter ${DASH} ${BRAND}`);
    doc.end();
    return { filename };
  }

  // Employment letters (supervisor / sales / operations)
  const monthly = Math.max(0, parseInt(params.monthly_salary, 10) || t.defaultSalary);
  const rows = params.template === 'operations'
    ? opsSalaryRows(monthly, Math.max(0, parseInt(params.pli, 10) || t.defaultPli))
    : simpleSalaryRows(monthly);
  const pliNote = params.template === 'operations'
    ? "** The Performance-Linked Incentive (PLI) is linked to your performance and achievement of assigned KRAs and KPIs, as per the Company's performance assessment format."
    : null;

  coverLetter(doc, {
    roleTitle: t.title,
    c,
    annexures: [
      `Your remuneration is detailed in Annexure ${DASH} A.`,
      `Your roles and responsibilities are detailed in Annexure ${DASH} B.`,
      `Your employment with us will be governed by the Employment Terms & Conditions as detailed in Annexure ${DASH} C.`,
    ],
  });
  annexureA_salary(doc, { rows, hasVariables: t.hasVariables, pliNote });
  annexureB_rnr(doc, t.title, t.duties);
  annexureC_terms(doc);
  chrome(doc, `${t.title} ${DASH} Offer Letter ${DASH} ${BRAND}`);
  doc.end();
  return { filename };
}

module.exports = { generateOfferLetter, TEMPLATES };
