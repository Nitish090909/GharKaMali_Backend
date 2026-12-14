// ─────────────────────────────────────────────────────────────────────────────
// Lead sheet sync — pulls the marketing lead sheet (a Google Sheet) into the
// `leads` table so the admin panel can track and manage every lead (contacted,
// not connected, follow-up, booked …) without anyone editing the sheet itself.
//
// How it works:
//   • The sheet must be link-viewable (Share → Anyone with the link → Viewer).
//     We read its CSV export — no Google API key or service account needed.
//   • Every sheet column is kept verbatim in `raw` (header → value), and the
//     common fields (name/phone/email/city/service/source/date) are mapped by
//     header heuristics so the sheet's exact wording doesn't matter.
//   • Rows are upserted by a stable key (normalised phone, else a content
//     hash). Sheet edits update the sheet-derived fields; the admin-managed
//     fields (status / notes / follow-up) are NEVER touched by a sync, and
//     rows deleted from the sheet are kept here (an audit trail of leads).
//   • Config lives in SystemSetting 'leads_sheet_config' { sheet_id, gid,
//     sheet_url } — the admin can point it at a different sheet/tab anytime.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const axios = require('axios');

const SETTING_KEY = 'leads_sheet_config';
// The lead sheet this was set up with (overridable from the admin panel).
const DEFAULT_CONFIG = {
  sheet_id: '1M3rwNSQq4wqjYTlotwmAqa38efFTOR7WjkUkpoLAikw',
  gid: '1280718891',
};
const SYNC_COOLDOWN_MS = 2 * 60 * 1000; // auto-sync at most every 2 minutes
const MAX_ROWS = 10000;                  // sanity cap per sync

let lastSync = { at: 0, ok: null, error: null, added: 0, updated: 0, total: 0 };

// ── Config ───────────────────────────────────────────────────────────────────

// Accepts a full Google Sheets URL (with optional #gid=…) or a bare sheet id.
function parseSheetUrl(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const idMatch = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/) || s.match(/^([a-zA-Z0-9-_]{20,})$/);
  if (!idMatch) return null;
  const gidMatch = s.match(/[#&?]gid=(\d+)/);
  return { sheet_id: idMatch[1], gid: gidMatch ? gidMatch[1] : '0' };
}

async function getConfig() {
  try {
    const { SystemSetting } = require('../models');
    const row = await SystemSetting.findOne({ where: { key: SETTING_KEY } });
    if (row && row.value) {
      const v = JSON.parse(row.value);
      if (v && v.sheet_id) return v;
    }
  } catch (e) { console.error('[leads] config read failed:', e.message); }
  return { ...DEFAULT_CONFIG };
}

// Two connection modes:
//   • { sheet_url }                    → the sheet's CSV export; needs the sheet
//                                        shared as "Anyone with the link → Viewer".
//   • { webapp_url, token, gid? }      → a tiny Apps Script Web App deployed ON
//                                        the (fully private) sheet returns the
//                                        rows as JSON; the token is our shared
//                                        secret. The sheet needs NO link sharing.
async function saveConfig(input) {
  const body = input && typeof input === 'object' ? input : { sheet_url: input };
  let value;
  if (body.webapp_url) {
    const url = String(body.webapp_url).trim();
    if (!/^https:\/\/script\.google(?:usercontent)?\.com\//.test(url)) {
      const e = new Error('That does not look like an Apps Script Web App URL (it starts with https://script.google.com/macros/…/exec).');
      e.httpStatus = 400;
      throw e;
    }
    const token = String(body.token || '').trim();
    if (token.length < 8) {
      const e = new Error('Paste the same access token you put inside the Apps Script (min 8 characters).');
      e.httpStatus = 400;
      throw e;
    }
    const prev = await getConfig();
    value = { webapp_url: url, token, gid: String(body.gid || prev.gid || '0'), sheet_url: prev.sheet_url || null, sheet_id: prev.sheet_id || null };
  } else {
    const parsed = parseSheetUrl(body.sheet_url);
    if (!parsed) {
      const e = new Error('That does not look like a Google Sheets link. Paste the full sheet URL.');
      e.httpStatus = 400;
      throw e;
    }
    value = { ...parsed, sheet_url: String(body.sheet_url).trim() };
  }
  const { SystemSetting } = require('../models');
  const [row, created] = await SystemSetting.findOrCreate({
    where: { key: SETTING_KEY }, defaults: { value: JSON.stringify(value) },
  });
  if (!created) await row.update({ value: JSON.stringify(value) });
  lastSync = { at: 0, ok: null, error: null, added: 0, updated: 0, total: 0 }; // force next sync
  return value;
}

// ── CSV ──────────────────────────────────────────────────────────────────────

// Minimal RFC-4180 parser: quoted fields, embedded commas/quotes/newlines.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const src = String(text || '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

async function fetchSheetRows(config) {
  if (config.webapp_url) return fetchViaWebApp(config);
  const url = `https://docs.google.com/spreadsheets/d/${config.sheet_id}/export?format=csv&gid=${config.gid || '0'}`;
  let res;
  try {
    res = await axios.get(url, {
      responseType: 'text', maxRedirects: 5, timeout: 20000,
      // Google answers HTML login pages with 200 sometimes; keep errors as errors.
      validateStatus: (s) => s >= 200 && s < 300,
    });
  } catch (err) {
    const status = err.response && err.response.status;
    if (status === 401 || status === 403) {
      const e = new Error("The Google Sheet is private. Open it → Share → General access → 'Anyone with the link' → Viewer, then sync again.");
      e.httpStatus = 409;
      throw e;
    }
    if (status === 404) {
      const e = new Error('Sheet not found — check the sheet link in the Leads settings.');
      e.httpStatus = 409;
      throw e;
    }
    const e = new Error(`Could not reach Google Sheets (${status || err.code || err.message}). Try again in a minute.`);
    e.httpStatus = 502;
    throw e;
  }
  const body = String(res.data || '');
  if (/<html/i.test(body.slice(0, 200))) {
    const e = new Error("Google returned a sign-in page — the sheet is private. Share it as 'Anyone with the link → Viewer' and sync again.");
    e.httpStatus = 409;
    throw e;
  }
  return parseCsv(body);
}

// The private-sheet path: a one-function Apps Script Web App deployed on the
// sheet ("Execute as: me", "Access: anyone with the link") returns
// { values: [[...], ...] } when called with the right token. The sheet itself
// stays completely private — only the script's owner account can read it.
async function fetchViaWebApp(config) {
  const sep = config.webapp_url.includes('?') ? '&' : '?';
  const url = `${config.webapp_url}${sep}token=${encodeURIComponent(config.token || '')}&gid=${encodeURIComponent(config.gid || '')}`;
  let res;
  try {
    res = await axios.get(url, { responseType: 'text', maxRedirects: 5, timeout: 25000 });
  } catch (err) {
    const e = new Error(`Could not reach the Apps Script endpoint (${(err.response && err.response.status) || err.code || err.message}). Check the Web App URL in Leads settings.`);
    e.httpStatus = 502;
    throw e;
  }
  const body = String(res.data || '').trim();
  if (/unauthorized/i.test(body) && body.length < 100) {
    const e = new Error('The Apps Script rejected our token. Make sure the TOKEN inside the script matches the one saved in Leads settings.');
    e.httpStatus = 409;
    throw e;
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch { parsed = null; }
  if (!parsed || !Array.isArray(parsed.values)) {
    const e = new Error("The Apps Script endpoint didn't return sheet data. Re-deploy it with access set to 'Anyone' and 'Execute as: Me', then save the new URL.");
    e.httpStatus = 409;
    throw e;
  }
  return parsed.values.map((row) => (Array.isArray(row) ? row.map((c) => String(c ?? '')) : []));
}

// ── Header mapping ───────────────────────────────────────────────────────────

const HEADER_MAP = [
  ['name',    /^(full ?name|name|customer|client|lead name)/i],
  ['phone',   /phone|mobile|whats ?app|contact ?(no|number)?$|number/i],
  ['email',   /e-?mail/i],
  ['city',    /city|location|area|locality|address|pincode|zone/i],
  ['service', /service|interest|plan|requirement|package|looking|product|type/i],
  ['source',  /source|campaign|platform|medium|utm|channel|ad ?set/i],
  ['date',    /time ?stamp|date|created|submitted|entry/i],
];

// header index per mapped field: first header that matches and isn't taken.
function mapHeaders(headers) {
  const picked = {};
  const used = new Set();
  for (const [field, re] of HEADER_MAP) {
    const idx = headers.findIndex((h, i) => !used.has(i) && re.test(String(h || '').trim()));
    if (idx >= 0) { picked[field] = idx; used.add(idx); }
  }
  return picked;
}

const normPhone = (v) => {
  const digits = String(v || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
};

// Sheet dates: "20/11/2026" (Indian DD/MM/YYYY — what our lead sheet uses),
// optionally with a time, or ISO "2026-11-25". When both slash parts could be
// a month we read DD/MM, falling back to MM/DD only when DD/MM is impossible.
function parseSheetDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (slash) {
    const a = +slash[1], b = +slash[2];
    const [day, month] = b > 12 ? [b, a] : [a, b]; // default DD/MM; flip only if MM/DD is the only valid read
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(+slash[3], month - 1, day, +(slash[4] || 12), +(slash[5] || 0), +(slash[6] || 0)));
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') : s);
  return isNaN(d.getTime()) ? null : d;
}

// ── Seeding the panel status from the sheet's own tracking columns ──────────
// The lead sheet carries Status / Disposition / Lead Contacted / Next Followup
// columns the team already fills. A NEW lead starts from them so nobody
// re-triages old leads; after that, the panel owns these fields and a sync
// never touches them again.
function rawField(raw, re) {
  const k = Object.keys(raw).find((h) => re.test(h));
  return k ? String(raw[k] || '').trim() : '';
}

function seedStatus(raw) {
  const txt = `${rawField(raw, /^status/i)} ${rawField(raw, /^disposition/i)}`.toLowerCase();
  if (/complete|service ?done|delivered/.test(txt)) return 'completed';
  if (/book|converted|\bwon\b(?!')/.test(txt)) return 'booked'; // "won" but not "won't pick up"
  if (/not ?interest|lost|dead|dnd/.test(txt)) return 'not_interested';
  if (/invalid|wrong ?number|junk|spam|^test/.test(txt)) return 'invalid';
  if (/callback|follow/.test(txt)) return 'follow_up';
  if (/not ?connect|could ?n.?t ?connect|no ?answer|not ?answer|not ?reachable|unreachable|switch(ed)? ?off|\brnr\b|ringing|n.?t ?pick|no ?response|not ?respond|busy/.test(txt)) return 'not_connected';
  if (/^y(es)?$/i.test(rawField(raw, /contacted/i)) || /contacted|responded|spoke/.test(txt)) return 'contacted';
  return 'new';
}

function seedFollowUp(raw) {
  const s = rawField(raw, /next ?follow ?-? ?up/i);
  const d = parseSheetDate(s);
  if (!d) return { date: null, time: null };
  // Only keep a time when the sheet actually wrote one ("22/11/2026 17:00");
  // parseSheetDate fills 12:00 for date-only strings, which is not a real time.
  const t = s.match(/(\d{1,2}):(\d{2})/);
  return {
    date: d.toISOString().slice(0, 10),
    time: t && +t[1] < 24 && +t[2] < 60 ? `${t[1].padStart(2, '0')}:${t[2]}:00` : null,
  };
}

// ── Sync ─────────────────────────────────────────────────────────────────────

async function syncLeads({ force = false } = {}) {
  if (!force && Date.now() - lastSync.at < SYNC_COOLDOWN_MS) return lastSync;

  const config = await getConfig();
  try {
    const rows = await fetchSheetRows(config);
    if (rows.length < 1) throw Object.assign(new Error('The sheet looks empty.'), { httpStatus: 409 });
    const headers = rows[0].map((h) => String(h || '').trim());
    const map = mapHeaders(headers);
    const { Lead } = require('../models');

    // One-time cleanup: drop untouched rows from the short-lived first key
    // scheme (plain ph:<10 digits>) so the per-enquiry keys don't duplicate
    // them. Rows an admin already worked on are never deleted.
    try {
      const { Op } = require('sequelize');
      await Lead.destroy({ where: { sheet_key: { [Op.regexp]: '^ph:[0-9]{10}$' }, status: 'new', notes: null } });
    } catch (_) { /* best-effort */ }

    let added = 0, updated = 0;
    const seen = new Set();
    for (const cells of rows.slice(1, MAX_ROWS + 1)) {
      const raw = {};
      headers.forEach((h, i) => { if (h) raw[h] = String(cells[i] ?? '').trim(); });
      const get = (f) => (map[f] !== undefined ? String(cells[map[f]] ?? '').trim() : '');
      const phone = normPhone(get('phone'));
      const name = get('name');
      const email = get('email');
      // Stable identity: the same person can enquire more than once, so the
      // key is phone + booking id when the row has one, else phone + the
      // row's timestamp (one lead per person per day) — these never get
      // edited, so sheet edits to other columns can't duplicate the lead.
      // Phoneless rows fall back to a content hash.
      const bookingId = rawField(raw, /booking ?(id|no)/i);
      const key = phone
        ? `ph:${phone}:${crypto.createHash('sha1').update((bookingId || get('date')).toLowerCase()).digest('hex').slice(0, 12)}`
        : `h:${crypto.createHash('sha1').update([name, email, get('date'), get('city')].join('|').toLowerCase()).digest('hex')}`;
      if (seen.has(key)) continue; // duplicate row in the sheet → first one wins
      seen.add(key);

      const sheetFields = {
        name: name.slice(0, 200) || null,
        phone: phone || null,
        email: email.slice(0, 200) || null,
        city: get('city').slice(0, 120) || null,
        service: get('service').slice(0, 200) || null,
        source: get('source').slice(0, 120) || null,
        sheet_date: parseSheetDate(get('date')),
        raw: JSON.stringify(raw),
      };
      const existing = await Lead.findOne({ where: { sheet_key: key } });
      if (existing) {
        // Only rewrite when something from the sheet actually changed.
        const changed = Object.keys(sheetFields).some((k) => {
          const a = k === 'sheet_date'
            ? (existing[k] ? new Date(existing[k]).getTime() : null)
            : (existing[k] ?? null);
          const b = k === 'sheet_date'
            ? (sheetFields[k] ? sheetFields[k].getTime() : null)
            : (sheetFields[k] ?? null);
          return String(a) !== String(b);
        });
        if (changed) { await existing.update(sheetFields); updated++; }
      } else {
        const fu = seedFollowUp(raw);
        await Lead.create({
          sheet_key: key,
          status: seedStatus(raw),
          follow_up_on: fu.date,
          follow_up_time: fu.time,
          ...sheetFields,
        });
        added++;
      }
    }
    lastSync = { at: Date.now(), ok: true, error: null, added, updated, total: rows.length - 1 };
  } catch (err) {
    lastSync = { at: Date.now(), ok: false, error: err.message, added: 0, updated: 0, total: 0 };
    console.error('[leads] sync failed:', err.message);
  }
  return lastSync;
}

// ── Auto-assignment to sales people ──────────────────────────────────────────
// Rules live in SystemSetting 'lead_assignment_rules' so the split can be
// changed without a deploy. Defaults: Green Makeover → Rupali; everything
// else 70% Poulami Kayal / 30% Sanya. The split is self-balancing: each new
// lead goes to whoever is currently furthest below their target share, so
// the ratio holds over time instead of depending on randomness.
const ASSIGN_KEY = 'lead_assignment_rules';
const DEFAULT_ASSIGN_RULES = {
  // "green makeover" / "greenmakeover" / "green make over" — NOT any other
  // makeover service; the bare word would route balcony makeovers etc. here.
  service_rules: [{ pattern: 'green\\s*make\\s*over', assignee: 'Rupali Mohan' }],
  split: [
    { assignee: 'Poulami Kayal', weight: 70 },
    { assignee: 'GKM-Saniya', weight: 30 },
  ],
  // Untouched leads older than this go to the super admin, not the sales
  // split — they are stale backlog, not fresh work.
  stale_before: '2026-11-30',
};

// The super admin's display name (first active admin account).
async function superAdminName() {
  try {
    const { User } = require('../models');
    const admin = await User.findOne({ where: { role: 'admin', is_active: true }, order: [['id', 'ASC']] });
    if (admin && (admin.name || admin.phone)) return admin.name || admin.phone;
  } catch (e) { /* fall through */ }
  return 'Super Admin';
}

async function getAssignmentRules() {
  try {
    const { SystemSetting } = require('../models');
    const row = await SystemSetting.findOne({ where: { key: ASSIGN_KEY } });
    if (row && row.value) {
      const v = JSON.parse(row.value);
      if (Array.isArray(v.split) && v.split.length) return { ...DEFAULT_ASSIGN_RULES, ...v };
    }
  } catch (e) { /* fall through to defaults */ }
  return DEFAULT_ASSIGN_RULES;
}

// Persistent intake tally for the weighted split: how many fresh leads the
// split has GIVEN each person, counted at assignment time. Recounting the DB
// (the old approach) broke whenever leads later moved — the 11:30 late
// check-in sweep or a manual reassignment deflated someone's held count and
// the balancer then funnelled ALL new leads to them to "catch up". The tally
// only ever grows, so later moves never distort the 70/30 flow.
const SPLIT_TALLY_KEY = 'lead_split_tally';

async function loadSplitTally() {
  try {
    const { SystemSetting } = require('../models');
    const row = await SystemSetting.findOne({ where: { key: SPLIT_TALLY_KEY } });
    if (row && row.value) {
      const v = JSON.parse(row.value);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    }
  } catch (e) { console.error('[leads] split tally read failed:', e.message); }
  return null;
}

async function saveSplitTally(tally) {
  try {
    const { SystemSetting } = require('../models');
    const json = JSON.stringify(tally);
    const [row, created] = await SystemSetting.findOrCreate({ where: { key: SPLIT_TALLY_KEY }, defaults: { value: json } });
    if (!created) await row.update({ value: json });
  } catch (e) { console.error('[leads] split tally save failed:', e.message); }
}

async function assignUnassigned() {
  const { Lead } = require('../models');
  const rules = await getAssignmentRules();
  const unassigned = await Lead.findAll({ where: { assigned_to_name: null }, order: [['id', 'ASC']] });
  if (!unassigned.length) return { assigned: 0 };

  const totalWeight = rules.split.reduce((n, s) => n + (s.weight || 0), 0) || 1;

  // Intake tally — only leads the split itself distributed. Handler/service/
  // stale assignments never consume anyone's quota — 10 fresh leads land 7/3
  // regardless of what people already hold or where leads moved later.
  let tally = await loadSplitTally();
  if (!tally) {
    // First run after the upgrade (or tally lost): seed ratio-neutral at the
    // current pool size, so the next leads flow exactly per the weights with
    // no catch-up burst in either direction.
    const poolSize = await Lead.count({ where: { assigned_via: 'split' } });
    tally = {};
    for (const s of rules.split) tally[s.assignee] = Math.round(poolSize * ((s.weight || 0) / totalWeight));
  }
  // Only the current split assignees take part in the ratio; names from an
  // older config stay in the stored tally but out of the math.
  const counts = {};
  for (const s of rules.split) counts[s.assignee] = Number.isFinite(tally[s.assignee]) ? tally[s.assignee] : 0;
  const staleBefore = rules.stale_before || null;
  const adminName = staleBefore ? await superAdminName() : null;

  let assigned = 0;
  let splitAssigned = 0;
  for (const lead of unassigned) {
    let name = null;
    // A lead someone has already worked on belongs to that person — the
    // service rules and the 70/30 split apply only to untouched leads.
    if (lead.status_updated_by_name) {
      await lead.update({ assigned_to_name: lead.status_updated_by_name, assigned_at: new Date(), assigned_by_name: null, assigned_via: 'handler' });
      assigned += 1;
      continue;
    }
    // Stale backlog nobody touched → super admin, not the sales split.
    const leadDate = lead.sheet_date || lead.createdAt || lead.created_at;
    const dateKey = leadDate ? new Date(leadDate).toISOString().slice(0, 10) : null;
    if (staleBefore && dateKey && dateKey < staleBefore) {
      await lead.update({ assigned_to_name: adminName, assigned_at: new Date(), assigned_by_name: null, assigned_via: 'stale' });
      assigned += 1;
      continue;
    }
    for (const r of rules.service_rules || []) {
      let re;
      try { re = new RegExp(r.pattern, 'i'); } catch { continue; }
      // Match ONLY the service column — never the raw row, whose ad headline
      // mentions "green makeover" on leads for other services.
      if (re.test(lead.service || '')) { name = r.assignee; break; }
    }
    let via = 'service';
    if (!name) {
      via = 'split';
      const poolTotal = Object.values(counts).reduce((a, b) => a + b, 0) + 1;
      let bestDeficit = -Infinity;
      for (const s of rules.split) {
        const deficit = (s.weight || 0) / totalWeight - counts[s.assignee] / poolTotal;
        if (deficit > bestDeficit) { bestDeficit = deficit; name = s.assignee; }
      }
      counts[name] += 1;
      splitAssigned += 1;
    }
    await lead.update({ assigned_to_name: name, assigned_at: new Date(), assigned_by_name: null, assigned_via: via });
    assigned += 1;
  }
  if (splitAssigned) await saveSplitTally({ ...tally, ...counts });
  return { assigned };
}

// ── One-time day rebalance ───────────────────────────────────────────────────
// Redistributes ONE IST day's split-assigned leads back to the configured
// weights (largest-remainder targets). Only untouched leads move — status
// still 'new' and never worked by anyone — so nobody loses a lead they have
// already called. Moved leads keep assigned_via 'split' and their original
// assigned_at; the persistent intake tally is not touched (it was seeded
// ratio-neutral, which this correction restores in the data).
async function rebalanceSplitDay(dayIST) {
  const { Op } = require('sequelize');
  const { Lead, LeadActivity } = require('../models');
  const rules = await getAssignmentRules();
  const totalWeight = rules.split.reduce((n, s) => n + (s.weight || 0), 0) || 1;
  const names = rules.split.map((s) => s.assignee);
  if (names.length < 2) return { moved: 0, reason: 'single-assignee split' };

  const start = new Date(`${dayIST}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);
  const leads = await Lead.findAll({
    where: { assigned_via: 'split', assigned_to_name: names, assigned_at: { [Op.gte]: start, [Op.lt]: end } },
    order: [['assigned_at', 'ASC'], ['id', 'ASC']],
  });
  if (!leads.length) return { moved: 0, total: 0 };

  const held = Object.fromEntries(names.map((n) => [n, 0]));
  for (const l of leads) held[l.assigned_to_name] += 1;

  // Largest-remainder targets for the day's pool.
  const total = leads.length;
  const exact = rules.split.map((s) => ({ name: s.assignee, exact: (total * (s.weight || 0)) / totalWeight }));
  const targets = Object.fromEntries(exact.map((e) => [e.name, Math.floor(e.exact)]));
  let left = total - Object.values(targets).reduce((a, b) => a + b, 0);
  for (const e of exact.sort((a, b) => (b.exact % 1) - (a.exact % 1))) {
    if (left <= 0) break;
    targets[e.name] += 1; left -= 1;
  }

  const over = names.filter((n) => held[n] > targets[n]);
  const under = names.filter((n) => held[n] < targets[n]);
  let moved = 0;
  for (const from of over) {
    // Newest untouched leads first — the oldest stay with whoever got them.
    const movable = leads
      .filter((l) => l.assigned_to_name === from && l.status === 'new' && !l.status_updated_by_name)
      .reverse();
    for (const lead of movable) {
      if (held[from] <= targets[from]) break;
      const to = under.find((n) => held[n] < targets[n]);
      if (!to) break;
      await lead.update({ assigned_to_name: to, assigned_by_name: 'Rebalance (70/30)' });
      held[from] -= 1; held[to] += 1; moved += 1;
      try {
        await LeadActivity.create({
          lead_id: lead.id, user_id: null, user_name: 'System', action: 'assign',
          notes: `rebalanced from ${from} to ${to} (70/30 correction for ${dayIST})`,
        });
      } catch (e) { /* trail is best-effort */ }
    }
  }
  const result = { total, moved, targets, after: held };
  console.log(`[leads] ${dayIST} split rebalance:`, JSON.stringify(result));
  return result;
}

// ── Late check-in sweep ──────────────────────────────────────────────────────
// After 11:30 AM IST, open leads (not yet booked/completed/closed) held by
// active sales people who have NOT checked in today are redistributed equally
// (fewest-moved-first round robin) among the sales people who HAVE checked in.
// Runs lazily from GET /admin/leads, throttled; repeat runs are harmless —
// once someone checks in, their remaining leads stay put. Each move is
// stamped on the lead (assigned_via 'late_checkin') and logged as a 'System'
// LeadActivity so the trail survives, without crediting anyone's report.
const SWEEP_CUTOFF_MIN = 11 * 60 + 30; // 11:30 IST
const SWEEP_THROTTLE_MS = 5 * 60 * 1000;
let lastSweepAt = 0;

async function reassignLateCheckins() {
  const now = Date.now();
  const ist = new Date(now + 330 * 60 * 1000);
  if (ist.getUTCHours() * 60 + ist.getUTCMinutes() < SWEEP_CUTOFF_MIN) return { moved: 0 };
  if (now - lastSweepAt < SWEEP_THROTTLE_MS) return { moved: 0 };
  lastSweepAt = now;

  const { Lead, User, StaffAttendance, LeadActivity } = require('../models');
  const today = ist.toISOString().slice(0, 10);
  const sales = await User.findAll({ where: { role: 'sales', is_active: true }, attributes: ['id', 'name', 'phone'] });
  if (sales.length < 2) return { moved: 0 }; // nobody to split with

  const att = await StaffAttendance.findAll({ where: { work_date: today, user_id: sales.map((u) => u.id) } });
  const checkedIn = new Set(att.filter((a) => a.check_in).map((a) => a.user_id));
  const present = sales.filter((u) => checkedIn.has(u.id)).map((u) => u.name || u.phone);
  const absent = sales.filter((u) => !checkedIn.has(u.id)).map((u) => u.name || u.phone);
  if (!present.length || !absent.length) return { moved: 0 };

  const OPEN_STATUSES = ['new', 'contacted', 'follow_up', 'not_connected'];
  const leads = await Lead.findAll({
    where: { assigned_to_name: absent, status: OPEN_STATUSES },
    order: [['id', 'ASC']],
  });
  if (!leads.length) return { moved: 0 };

  const counts = Object.fromEntries(present.map((n) => [n, 0]));
  let moved = 0;
  for (const lead of leads) {
    const from = lead.assigned_to_name;
    let name = present[0];
    for (const p of present) if (counts[p] < counts[name]) name = p;
    counts[name] += 1;
    await lead.update({
      assigned_to_name: name, assigned_at: new Date(),
      assigned_by_name: 'Auto (no check-in)', assigned_via: 'late_checkin',
    });
    try {
      await LeadActivity.create({
        lead_id: lead.id, user_id: null, user_name: 'System', action: 'assign',
        notes: `auto-reassigned from ${from} to ${name} (no check-in by 11:30 AM)`,
      });
    } catch (e) { /* audit trail is best-effort */ }
    moved += 1;
  }
  if (moved) console.log(`[leads] late-checkin sweep: moved ${moved} lead(s) from [${absent.join(', ')}] to [${present.join(', ')}]`);
  return { moved };
}

module.exports = {
  getConfig, saveConfig, parseSheetUrl, syncLeads, parseCsv, SETTING_KEY,
  lastSyncInfo: () => lastSync,
  assignUnassigned, getAssignmentRules, reassignLateCheckins, rebalanceSplitDay,
  // Pure helpers, exported for tests/dry-runs.
  mapHeaders, parseSheetDate, seedStatus, seedFollowUp, normPhone, fetchSheetRows,
};
