// ─────────────────────────────────────────────────────────────────────────────
// Demo gardener accounts, one per engagement model (founder request, 16 Dec
// 2026). They log in to the gardener app with the fixed test OTP (see
// auth.controller isTestPhone; TEST_LOGIN_DISABLED=true switches all test
// logins off, these included).
//
// Created once at boot if the phone is unused. An existing account is never
// touched, so admin edits stick.
//
// Safety: a demo login is public knowledge, so these gardeners must never get
// real customer jobs (an accepted job reveals the customer's phone). Job offers
// are paused on creation. An admin can clear the pause for a supervised demo
// (Dispatch → Cancellations → paused gardeners) and should pause it again after.
// ─────────────────────────────────────────────────────────────────────────────

const DEMO_GARDENERS = [
  { phone: '9333333301', name: 'Demo Gardener Salaried', model: 'SALARIED' },
  { phone: '9333333302', name: 'Demo Gardener Commission', model: 'COMMISSION' },
  { phone: '9333333303', name: 'Demo Gardener Day Based', model: 'DAY_BASED' },
];
const DEMO_PHONES = DEMO_GARDENERS.map((d) => d.phone);
const PAUSE_REASON = 'Demo account: no real customer jobs';

async function ensureDemoGardeners() {
  const { User, GardenerProfile, GardenerZone, Geofence } = require('../models');
  const cfg = await require('./gardenerPolicy.service').getPolicy();
  const zone = await Geofence.findOne({ where: { is_active: true }, order: [['id', 'ASC']] }).catch(() => null);
  const created = [];
  for (const d of DEMO_GARDENERS) {
    if (await User.findOne({ where: { phone: d.phone }, attributes: ['id'] })) continue;
    const now = new Date();
    const user = await User.create({
      name: d.name, phone: d.phone, role: 'gardener', is_active: true, is_approved: true,
      referral_code: `GKM${d.phone.slice(-6)}`,
      ...(zone ? { geofence_id: zone.id } : {}),
    });
    await GardenerProfile.create({
      user_id: user.id, experience_years: 2, bio: 'Demo account',
      engagement_model: d.model, engagement_status: 'ACTIVE', activated_at: now,
      monthly_salary_paise: d.model === 'SALARIED' ? cfg.salaried.salary_min_paise : null,
      available_days: d.model === 'DAY_BASED' ? ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'] : null,
      is_available: true,
      tnc_version: cfg.tnc_version, tnc_accepted_at: now,
      fee_status: 'waived', phone_verified_at: now, preferred_language: 'en',
      offers_paused_at: now, offers_paused_reason: PAUSE_REASON,
    });
    if (zone && GardenerZone) await GardenerZone.create({ gardener_id: user.id, geofence_id: zone.id }).catch(() => {});
    created.push(d.phone);
  }
  if (created.length) console.log(`[demo] created demo gardeners: ${created.join(', ')}`);
  return created;
}

module.exports = { DEMO_GARDENERS, DEMO_PHONES, ensureDemoGardeners };
