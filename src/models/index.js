const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

// ─── USER MODEL ───────────────────────────────────────────────────────────────
const User = sequelize.define('User', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  phone: { type: DataTypes.STRING(15), allowNull: false, unique: true },
  email: { type: DataTypes.STRING(100), unique: true },
  password: { type: DataTypes.STRING(255) },
  // admin = Super Admin; supervisor = Operations; accounts/sales/business/hr
  // are RBAC-governed panel roles (see services/rbac.service.js). A plain
  // string (not an ENUM) so the Super Admin can add custom panel roles
  // (panel_roles table) — built-in values are unchanged.
  role: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'customer' },
  // Per-user RBAC overrides: { "module:action": true|false } on top of the role matrix.
  permissions: { type: DataTypes.JSON },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  // ── Session / account security (panel accounts) ──
  // Bumped on password change, deactivation, suspension, role change and 2FA
  // reset: every token minted before carries the old value and is rejected.
  token_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  password_changed_at: { type: DataTypes.DATE },
  // Suspended ≠ deactivated: a suspended account cannot log in but is shown
  // separately (temporary hold); is_active=false is the permanent off switch.
  suspended_at: { type: DataTypes.DATE },
  suspended_reason: { type: DataTypes.STRING(300) },
  // Invite flow: sha256 of a one-time set-password token (never the token).
  invite_token_hash: { type: DataTypes.STRING(64) },
  invite_expires_at: { type: DataTypes.DATE },
  // TOTP 2FA (RFC 6238). Secret stored AES-GCM encrypted (services/totp.service).
  totp_secret: { type: DataTypes.STRING(255) },
  totp_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  is_approved: { type: DataTypes.BOOLEAN, defaultValue: false },
  profile_image: { type: DataTypes.STRING(500) },
  fcm_token: { type: DataTypes.STRING(500) },
  otp: { type: DataTypes.STRING(10) },
  otp_expires_at: { type: DataTypes.DATE },
  last_login: { type: DataTypes.DATE },
  latitude: { type: DataTypes.DECIMAL(10, 8) },
  longitude: { type: DataTypes.DECIMAL(11, 8) },
  address: { type: DataTypes.TEXT },
  city: { type: DataTypes.STRING(100) },
  state: { type: DataTypes.STRING(100) },
  pincode: { type: DataTypes.STRING(10) },
  wallet_balance: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  total_spent: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  referral_code: { type: DataTypes.STRING(20), unique: true },
  referred_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  service_zone_id: { type: DataTypes.INTEGER, references: { model: 'service_zones', key: 'id' } }
}, { tableName: 'users' });

// ─── GARDENER PROFILE ─────────────────────────────────────────────────────────
const GardenerProfile = sequelize.define('GardenerProfile', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  supervisor_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  experience_years: { type: DataTypes.INTEGER, defaultValue: 0 },
  bio: { type: DataTypes.TEXT },
  id_proof_type: { type: DataTypes.STRING(50) },
  // Private file: serialised as a short-lived signed link (privateFiles.service).
  id_proof_image: { type: DataTypes.STRING(500), get() { return require('../services/privateFiles.service').signedUrl(this.getDataValue('id_proof_image')); } },
  id_proof_number: { type: DataTypes.STRING(50) },
  bank_account: { type: DataTypes.STRING(30) },
  bank_ifsc: { type: DataTypes.STRING(15) },
  bank_name: { type: DataTypes.STRING(100) },
  rating: { type: DataTypes.DECIMAL(3, 2), defaultValue: 5.0 },
  total_jobs: { type: DataTypes.INTEGER, defaultValue: 0 },
  completed_jobs: { type: DataTypes.INTEGER, defaultValue: 0 },
  cancelled_jobs: { type: DataTypes.INTEGER, defaultValue: 0 },
  total_earnings: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  pending_earnings: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  is_available: { type: DataTypes.BOOLEAN, defaultValue: true },
  current_latitude: { type: DataTypes.DECIMAL(10, 8) },
  current_longitude: { type: DataTypes.DECIMAL(11, 8) },
  last_location_update: { type: DataTypes.DATE },
  // ── Gardener policy v1.1: engagement model + onboarding state ──
  // NULL engagement_model/status = legacy gardener not yet on the policy.
  engagement_model: { type: DataTypes.ENUM('SALARIED', 'COMMISSION', 'DAY_BASED') },
  engagement_status: { type: DataTypes.ENUM('PENDING', 'ACTIVE', 'SUSPENDED', 'EXITED') },
  monthly_salary_paise: { type: DataTypes.INTEGER },          // Model A, within policy min–max
  available_days: { type: DataTypes.JSON },                    // Model C: ['mon','sun',...]
  model_selected_at: { type: DataTypes.DATE },
  model_policy_version: { type: DataTypes.INTEGER },           // policy version at selection
  tnc_version: { type: DataTypes.STRING(20) },
  tnc_accepted_at: { type: DataTypes.DATE },
  fee_status: { type: DataTypes.ENUM('unpaid', 'partial', 'paid', 'waived'), defaultValue: 'unpaid' },
  fee_paid_paise: { type: DataTypes.INTEGER, defaultValue: 0 },
  // ── Onboarding (policy 12a / 12h, Onboarding Pack) ──
  preferred_language: { type: DataTypes.STRING(5) },           // en | hi — screens + Terms language
  upi_id: { type: DataTypes.STRING(100) },
  phone_verified_at: { type: DataTypes.DATE },                 // OTP-verified at registration
  // Duplicate ID / bank / UPI across gardeners (12h: block and send to ops):
  // { status: 'flagged'|'cleared', matches: [{ field, gardener_id }], flagged_at, cleared_by, cleared_at, note }
  identity_review: { type: DataTypes.JSON },
  activated_at: { type: DataTypes.DATE },
  // Policy 5.7: offers paused pending ops review (3rd cancellation in a month,
  // or a manual ops pause). NULL = receiving offers. Cleared only by ops.
  offers_paused_at: { type: DataTypes.DATE },
  offers_paused_reason: { type: DataTypes.STRING(255) }
}, { tableName: 'gardener_profiles' });

// ─── GARDENER CONSENT LOG (policy 12a.5) ─────────────────────────────────────
// One row per acceptance: who, which T&C version, model, language, device,
// server timestamp (created_at). Never updated or deleted.
const GardenerConsent = sequelize.define('GardenerConsent', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  consent_type: { type: DataTypes.STRING(30), defaultValue: 'tnc' },
  tnc_version: { type: DataTypes.STRING(20) },
  engagement_model: { type: DataTypes.STRING(20) },
  policy_version: { type: DataTypes.INTEGER },
  language: { type: DataTypes.STRING(10) },
  device: { type: DataTypes.STRING(200) },
  ip: { type: DataTypes.STRING(45) },
  // Onboarding Pack part B: the separately-ticked boxes (terms, conduct,
  // deductions, data consent) and the OTP e-signature reference.
  scopes: { type: DataTypes.JSON },
  otp_reference: { type: DataTypes.STRING(50) },
  otp_verified_at: { type: DataTypes.DATE },
  scrolled_to_end: { type: DataTypes.BOOLEAN },
  copy_sent_at: { type: DataTypes.DATE },
  copy_channel: { type: DataTypes.STRING(20) }                  // whatsapp | in_app
}, { tableName: 'gardener_consents', underscored: true });

// ─── GARDENER FEE LEDGER (policy §6) ─────────────────────────────────────────
// Registration-fee money trail: payments, refunds, waivers. Amounts in paise.
const GardenerFeeLedger = sequelize.define('GardenerFeeLedger', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  entry_type: { type: DataTypes.ENUM('payment', 'refund', 'waiver'), allowNull: false },
  amount_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  method: { type: DataTypes.STRING(30) },                      // cash | upi | bank | razorpay
  reference: { type: DataTypes.STRING(100) },
  instalment_no: { type: DataTypes.INTEGER },
  notes: { type: DataTypes.TEXT },
  recorded_by: { type: DataTypes.INTEGER },
  recorded_by_name: { type: DataTypes.STRING(100) }
}, { tableName: 'gardener_fee_ledger', underscored: true });

// ─── VISIT CHECKLIST RESPONSE (Visit Report spec §3/§9) ───────────────────────
// One row per visit: the gardener's structured answers against the service
// type's ChecklistTemplate. Locked at visit completion; admin can unlock.
const VisitChecklistResponse = sequelize.define('VisitChecklistResponse', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, unique: true, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  // [{ key, label, status: 'done'|'not_required'|'no', note? }]
  items: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
  next_action: { type: DataTypes.STRING(255) },          // recommended next visit/action
  next_action_date: { type: DataTypes.DATEONLY },
  submitted_at: { type: DataTypes.DATE },
  locked: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  reminder_sent_at: { type: DataTypes.DATE }             // next_action_date due-soon reminder sent
}, { tableName: 'visit_checklist_responses', underscored: true });

// ─── CUSTOMER REQUEST (Visit Report spec §6: add-ons with status workflow) ────
const CustomerRequest = sequelize.define('CustomerRequest', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  customer_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  booking_id: { type: DataTypes.INTEGER, references: { model: 'bookings', key: 'id' } },  // visit it was raised on, if any
  category: {
    type: DataTypes.ENUM('flowers', 'pots_planters', 'plant_stands', 'new_plants', 'soil_compost',
      'repotting', 'pest_control', 'garden_lawn_work', 'balcony_terrace_setup', 'other'),
    allowNull: false
  },
  details: { type: DataTypes.TEXT },
  status: {
    type: DataTypes.ENUM('requested', 'acknowledged', 'quoted', 'approved', 'completed', 'rejected'),
    allowNull: false, defaultValue: 'requested'
  },
  quote_amount_paise: { type: DataTypes.INTEGER },
  created_role: { type: DataTypes.STRING(20), defaultValue: 'customer' },  // customer | gardener
  created_by: { type: DataTypes.INTEGER },
  handled_by: { type: DataTypes.INTEGER },
  admin_notes: { type: DataTypes.TEXT },
  status_history: { type: DataTypes.JSON, defaultValue: [] },  // [{status, at, by}]
  // Conversion into a sales lead and/or an ops follow-up task (spec §11).
  lead_id: { type: DataTypes.INTEGER },
  task_id: { type: DataTypes.INTEGER },
  converted_to: { type: DataTypes.STRING(10) },               // lead | task
  converted_at: { type: DataTypes.DATE },
  converted_by: { type: DataTypes.INTEGER }
}, { tableName: 'customer_requests', underscored: true });

// ─── TOOLS & ASSETS (Visit Report spec §20) ───────────────────────────────────
// Company-owned tools, machines and uniforms issued to gardeners, with full
// allocation / return / transfer / maintenance history and an audit trail.
const Asset = sequelize.define('Asset', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  asset_code: { type: DataTypes.STRING(30), allowNull: false, unique: true },  // GKM-TOOL-0001
  name: { type: DataTypes.STRING(100), allowNull: false },
  category: { type: DataTypes.STRING(60), allowNull: false },                  // khurpi, pruner, uniform, …
  is_consumable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  status: {
    // allocated = issued, not yet acknowledged; in_use = gardener acknowledged receipt
    type: DataTypes.ENUM('available', 'allocated', 'in_use', 'maintenance', 'damaged', 'lost', 'retired'),
    allowNull: false, defaultValue: 'available'
  },
  condition: { type: DataTypes.STRING(20), defaultValue: 'new' },              // new | good | fair | damaged
  purchase_cost_paise: { type: DataTypes.INTEGER },
  purchase_date: { type: DataTypes.DATEONLY },
  photo_url: { type: DataTypes.STRING(500) },
  last_service_date: { type: DataTypes.DATEONLY },
  next_service_due: { type: DataTypes.DATEONLY },
  operating_hours: { type: DataTypes.DECIMAL(10, 1) },                        // machine hour meter, last reading
  notes: { type: DataTypes.TEXT }
}, { tableName: 'assets', underscored: true });

const AssetAllocation = sequelize.define('AssetAllocation', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  asset_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'assets', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },    // >1 only for consumables
  status: {
    type: DataTypes.ENUM('issued', 'returned', 'transferred', 'lost', 'replaced'),
    allowNull: false, defaultValue: 'issued'
  },
  issued_by: { type: DataTypes.INTEGER },
  issued_at: { type: DataTypes.DATE },
  condition_at_issue: { type: DataTypes.STRING(20) },
  issue_photo_url: { type: DataTypes.STRING(500) },
  expected_return_date: { type: DataTypes.DATEONLY },
  acknowledged_at: { type: DataTypes.DATE },                                   // gardener accepted receipt
  returned_at: { type: DataTypes.DATE },
  received_by: { type: DataTypes.INTEGER },
  condition_at_return: { type: DataTypes.STRING(20) },                         // good | damaged | broken | missing
  return_photo_url: { type: DataTypes.STRING(500) },
  notes: { type: DataTypes.TEXT },
  approved_by: { type: DataTypes.INTEGER },                                    // high-value issue approver (supervisor/admin)
  approved_at: { type: DataTypes.DATE },
  replaced_by_allocation_id: { type: DataTypes.INTEGER }                       // set when status = replaced
}, { tableName: 'asset_allocations', underscored: true });

const AssetEvent = sequelize.define('AssetEvent', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  asset_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'assets', key: 'id' } },
  allocation_id: { type: DataTypes.INTEGER },
  event: {
    type: DataTypes.ENUM('created', 'updated', 'issued', 'acknowledged', 'returned', 'transferred',
      'damage_reported', 'lost_reported', 'maintenance', 'status_change', 'replaced'),
    allowNull: false
  },
  actor_id: { type: DataTypes.INTEGER },
  actor_role: { type: DataTypes.STRING(20) },
  note: { type: DataTypes.TEXT },
  details: { type: DataTypes.JSON }
}, { tableName: 'asset_events', underscored: true, updatedAt: false });

const AssetMaintenance = sequelize.define('AssetMaintenance', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  asset_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'assets', key: 'id' } },
  service_date: { type: DataTypes.DATEONLY, allowNull: false },
  next_due_date: { type: DataTypes.DATEONLY },
  cost_paise: { type: DataTypes.INTEGER },
  vendor: { type: DataTypes.STRING(100) },
  notes: { type: DataTypes.TEXT },
  recorded_by: { type: DataTypes.INTEGER },
  service_type: { type: DataTypes.STRING(20) },                                // service | repair
  operating_hours: { type: DataTypes.DECIMAL(10, 1) }                          // hour-meter reading at service
}, { tableName: 'asset_maintenance', underscored: true });

// ─── GARDENER EARNINGS LEDGER (Policy v1.1 pay models) ───────────────────────
// One row per earning/deduction event, accrued as work happens and rolled into
// a monthly GardenerStatement on the policy's statement day. amount_paise is
// signed: deductions are negative. The unique (gardener, type, source) index
// makes every automatic accrual idempotent — hooks and sweeps can re-run.
const GardenerEarning = sequelize.define('GardenerEarning', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  period: { type: DataTypes.STRING(7), allowNull: false },     // IST month 'YYYY-MM' it accrues to
  // job_share | compost_commission | partner_commission | no_show_share |
  // day_pay | partial_day | milestone_bonus | salary | overtime | petrol |
  // referral_m1 | referral_m6 | rating_deduction | refund_reversal |
  // compost_reversal | adjustment | carry_forward | tds
  // (VARCHAR, not ENUM, so new pay lines never need an enum migration.)
  entry_type: { type: DataTypes.STRING(30), allowNull: false },
  amount_paise: { type: DataTypes.INTEGER, allowNull: false },
  source_type: { type: DataTypes.STRING(20) },                 // booking | attendance | referral | statement | period
  source_id: { type: DataTypes.INTEGER },
  statement_id: { type: DataTypes.INTEGER },                   // set when rolled into a statement
  notes: { type: DataTypes.STRING(255) },
  meta: { type: DataTypes.JSON },
  created_by: { type: DataTypes.INTEGER },                     // admin, for manual adjustments
  policy_version: { type: DataTypes.INTEGER }
}, {
  tableName: 'gardener_earnings',
  underscored: true,
  indexes: [
    { unique: true, fields: ['gardener_id', 'entry_type', 'source_type', 'source_id'], name: 'uniq_gardener_earning_source' },
    { fields: ['gardener_id', 'period'], name: 'idx_gardener_earning_period' }
  ]
});

// ─── GARDENER MONTHLY STATEMENT ───────────────────────────────────────────────
// Payout cadence (policy.payout): claims close on the 2nd, statement issued on
// the 4th for the previous month, payment made by the 7th (ops marks paid).
const GardenerStatement = sequelize.define('GardenerStatement', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  period: { type: DataTypes.STRING(7), allowNull: false },     // 'YYYY-MM'
  engagement_model: { type: DataTypes.STRING(20) },
  gross_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  deduction_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },  // positive number
  net_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  rating_avg: { type: DataTypes.DECIMAL(3, 2) },               // 90-day window at issue time
  rating_count: { type: DataTypes.INTEGER, defaultValue: 0 },
  // Policy 8.1 outcome of this month's rating check: none | warning | deduction.
  rating_action: { type: DataTypes.STRING(12) },
  breakdown: { type: DataTypes.JSON },                         // totals per entry_type + counts
  // Policy 9.2 ordered payout lines: [{ group, type, label, count, amount_paise }]
  // base → commissions → overtime → petrol → referral → penalties/reversals → TDS.
  lines: { type: DataTypes.JSON },
  tds_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },        // positive number
  carried_in_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 }, // negative balance brought in (positive number)
  // 9.4: a negative balance is not paid as a negative net — net is 0 and this
  // amount is recovered on the next statement (a carry_forward ledger entry).
  carry_forward_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  status: { type: DataTypes.ENUM('issued', 'paid'), allowNull: false, defaultValue: 'issued' },
  issued_at: { type: DataTypes.DATE },
  paid_at: { type: DataTypes.DATE },
  paid_by: { type: DataTypes.INTEGER },
  payment_reference: { type: DataTypes.STRING(100) },
  policy_version: { type: DataTypes.INTEGER }
}, {
  tableName: 'gardener_statements',
  underscored: true,
  indexes: [{ unique: true, fields: ['gardener_id', 'period'], name: 'uniq_gardener_statement_period' }]
});

// ─── MODEL SWITCH REQUEST (policy §10) ───────────────────────────────────────
// A gardener asks to change engagement model (A SALARIED / B COMMISSION /
// C DAY_BASED). Every request needs ops approval (ruling 16 Dec 2026). Once in
// min_gap_months, notice_days ahead, effective on the 1st (mid-month only by
// exception). Moving to A: ops confirms a vacancy and sets the salary.
// Applied rows double as the model timeline used to pro-rate pay per model.
const ModelSwitchRequest = sequelize.define('ModelSwitchRequest', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  from_model: { type: DataTypes.STRING(20) },
  to_model: { type: DataTypes.STRING(20), allowNull: false },
  available_days: { type: DataTypes.JSON },                    // to DAY_BASED
  effective_date: { type: DataTypes.DATEONLY, allowNull: false },
  mid_month: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  reason: { type: DataTypes.TEXT },
  source: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'gardener' }, // gardener | admin
  status: {
    type: DataTypes.ENUM('pending', 'approved', 'rejected', 'cancelled', 'applied'),
    allowNull: false, defaultValue: 'pending'
  },
  monthly_salary_paise: { type: DataTypes.INTEGER },           // set by approver for A
  vacancy_confirmed: { type: DataTypes.BOOLEAN },
  reviewer_id: { type: DataTypes.INTEGER },
  reviewer_name: { type: DataTypes.STRING(100) },
  decision_reason: { type: DataTypes.TEXT },
  decided_at: { type: DataTypes.DATE },
  hold_reason: { type: DataTypes.STRING(255) },                 // approved but blocked (open jobs)
  held_alerted_on: { type: DataTypes.DATEONLY },
  applied_at: { type: DataTypes.DATE },
  history: { type: DataTypes.JSON },
}, {
  tableName: 'model_switch_requests',
  underscored: true,
  indexes: [{ fields: ['gardener_id', 'status'] }, { fields: ['status', 'effective_date'] }]
});

// ─── RATING WARNING (policy 8.1 / 8.3) ───────────────────────────────────────
// Written warning issued at the month-end rating check when the 90-day average
// first drops below the warn threshold. Valid 90 days; a deduction needs a
// valid warning AND a second consecutive month below the threshold.
const RatingWarning = sequelize.define('RatingWarning', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  period: { type: DataTypes.STRING(7), allowNull: false },     // month assessed 'YYYY-MM'
  statement_id: { type: DataTypes.INTEGER },
  rating_avg: { type: DataTypes.DECIMAL(3, 2) },
  rating_count: { type: DataTypes.INTEGER },
  band: { type: DataTypes.STRING(10) },                        // 'mid' (3.50–3.99) | 'low' (< 3.50)
  message: { type: DataTypes.STRING(500) },
  valid_until: { type: DataTypes.DATEONLY, allowNull: false },
}, {
  tableName: 'rating_warnings',
  underscored: true,
  indexes: [{ unique: true, fields: ['gardener_id', 'period'], name: 'uniq_rating_warning_period' }]
});

// ─── RATING APPEAL (policy 8.2 / 8.3) ────────────────────────────────────────
// A gardener disputes one customer rating (→ excluded from the average if
// upheld) or a month's rating deduction (amount held; refunded if upheld).
// Filed within appeal_days of the rating / statement; an uninvolved reviewer
// decides within the same number of days (overdue ones escalate daily).
const RatingAppeal = sequelize.define('RatingAppeal', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  kind: { type: DataTypes.ENUM('rating', 'deduction'), allowNull: false },
  booking_id: { type: DataTypes.INTEGER },                     // kind = rating
  statement_id: { type: DataTypes.INTEGER },                   // kind = deduction
  category: { type: DataTypes.STRING(20) },                    // abusive | unrelated | incorrect | other
  reason: { type: DataTypes.TEXT, allowNull: false },
  amount_paise: { type: DataTypes.INTEGER },                   // held deduction (kind = deduction)
  rating_value: { type: DataTypes.INTEGER },                   // the disputed rating, frozen
  status: { type: DataTypes.ENUM('pending', 'upheld', 'rejected'), allowNull: false, defaultValue: 'pending' },
  due_at: { type: DataTypes.DATE, allowNull: false },
  reviewer_id: { type: DataTypes.INTEGER },
  reviewer_name: { type: DataTypes.STRING(100) },
  decision_reason: { type: DataTypes.TEXT },
  decided_at: { type: DataTypes.DATE },
  refund_earning_id: { type: DataTypes.INTEGER },              // upheld deduction → adjustment row
  escalated_on: { type: DataTypes.DATEONLY },                  // last overdue alert (one a day)
  history: { type: DataTypes.JSON },                           // [{at, by, action, note}]
}, {
  tableName: 'rating_appeals',
  underscored: true,
  indexes: [
    { unique: true, fields: ['kind', 'booking_id'], name: 'uniq_rating_appeal_booking' },
    { unique: true, fields: ['kind', 'statement_id'], name: 'uniq_rating_appeal_statement' },
    { fields: ['status'] },
    { fields: ['gardener_id'] },
  ]
});

// ─── GARDENER REFERRAL (₹ bonus at month 1 and month 6, 9-month window) ──────
const GardenerReferral = sequelize.define('GardenerReferral', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  referrer_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  referred_id: { type: DataTypes.INTEGER, allowNull: false, unique: true, references: { model: 'users', key: 'id' } },
  referred_joined_at: { type: DataTypes.DATEONLY, allowNull: false },
  // held = a fraud check (7.6) failed; ops reviews, nothing accrues meanwhile.
  status: { type: DataTypes.ENUM('active', 'held', 'completed', 'cancelled'), allowNull: false, defaultValue: 'active' },
  m1_paid_at: { type: DataTypes.DATE },
  m6_paid_at: { type: DataTypes.DATE },
  first_job_date: { type: DataTypes.DATEONLY },                // 7.4: the 30 days run from here
  successful_months: { type: DataTypes.JSON },                 // 7.3 months met: ['YYYY-MM', ...]
  hold_reason: { type: DataTypes.STRING(255) },
  notes: { type: DataTypes.STRING(255) },
  created_by: { type: DataTypes.INTEGER }
}, { tableName: 'gardener_referrals', underscored: true });

// ─── DISPATCH OFFER ───────────────────────────────────────────────────────────
// One row per job offer pushed to one gardener during wave dispatch. A booking
// accumulates offers across waves (1..N within a round) and rounds (a round
// restarts after a gardener cancels an accepted job). Status lifecycle:
//   offered → accepted | declined | expired | revoked (sibling lost / ops assigned)
//   accepted → cancelled (gardener backed out after accepting)
const DispatchOffer = sequelize.define('DispatchOffer', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  round: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  wave: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  status: {
    type: DataTypes.ENUM('offered', 'accepted', 'declined', 'expired', 'revoked', 'cancelled'),
    allowNull: false, defaultValue: 'offered'
  },
  offered_at: { type: DataTypes.DATE },
  expires_at: { type: DataTypes.DATE },
  responded_at: { type: DataTypes.DATE },
  reminded_at: { type: DataTypes.DATE },               // halfway "expiring soon" push sent
  distance_km: { type: DataTypes.DECIMAL(6, 2) },      // null = no coordinates, zone-roster fallback
  score: { type: DataTypes.DECIMAL(8, 4) },
  policy_version: { type: DataTypes.INTEGER },
  // Notification result per offer (policy 12c.6): push = sent | failed | no_token;
  // fallback = WhatsApp/SMS result when the push could not be delivered.
  push_status: { type: DataTypes.STRING(20) },
  push_error: { type: DataTypes.STRING(255) },
  fallback_status: { type: DataTypes.STRING(20) },
  // Cancellation after acceptance (policy 5.7). A verified emergency, or a
  // release because the customer moved the visit, never counts as a warning.
  cancel_reason: { type: DataTypes.STRING(300) },
  emergency_status: { type: DataTypes.ENUM('claimed', 'verified', 'rejected') },
  emergency_note: { type: DataTypes.STRING(300) },
  emergency_reviewed_by: { type: DataTypes.INTEGER },
  emergency_reviewed_at: { type: DataTypes.DATE },
  cancel_exempt: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }
}, { tableName: 'dispatch_offers', underscored: true });

// ─── CUSTOMER CONTACT ATTEMPT ─────────────────────────────────────────────────
// Logged by the gardener at the door when the customer can't be reached. The
// customer-no-show rule (policy 4.4 + dispatch spec §8) needs the wait period
// AND the required number of attempts before the visit can be closed as
// customer_no_show.
const ContactAttempt = sequelize.define('ContactAttempt', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  channel: { type: DataTypes.STRING(20), allowNull: false },   // call | whatsapp | sms | doorbell | in_app
  note: { type: DataTypes.STRING(300) }
}, { tableName: 'booking_contact_attempts', underscored: true, indexes: [{ fields: ['booking_id'] }] });

// ─── GARDENER NO-SHOW (policy 5.7 conduct breach; founder decision 7) ─────────
// An accepted job the gardener neither started travel for nor arrived at by
// start + grace (or that ops marked). No money is deducted. Counted no-shows in
// a rolling window escalate: 1st warning, 2nd offers paused, 3rd SUSPENDED
// pending a hearing. 'excused' rows never count.
const GardenerNoShow = sequelize.define('GardenerNoShow', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  detected_by: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'system' }, // system | ops
  scheduled_start: { type: DataTypes.DATE },
  note: { type: DataTypes.STRING(300) },
  status: { type: DataTypes.ENUM('counted', 'excused'), allowNull: false, defaultValue: 'counted' },
  action: { type: DataTypes.STRING(20) },                 // warning | offers_paused | suspended
  prior_engagement_status: { type: DataTypes.STRING(12) },
  reviewed_by: { type: DataTypes.INTEGER },
  reviewed_at: { type: DataTypes.DATE },
  review_note: { type: DataTypes.STRING(300) },
  hearing_outcome: { type: DataTypes.STRING(12) },        // reinstated | terminated
  hearing_note: { type: DataTypes.STRING(500) },
  hearing_by: { type: DataTypes.INTEGER },
  hearing_at: { type: DataTypes.DATE }
}, { tableName: 'gardener_no_shows', underscored: true, indexes: [{ fields: ['gardener_id', 'created_at'] }, { unique: true, fields: ['booking_id', 'gardener_id'] }] });

// ─── SERVICE ZONE ─────────────────────────────────────────────────────────────
const ServiceZone = sequelize.define('ServiceZone', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  city: { type: DataTypes.STRING(100), allowNull: false },
  state: { type: DataTypes.STRING(100), allowNull: false },
  polygon_coordinates: { type: DataTypes.JSON },
  center_latitude: { type: DataTypes.DECIMAL(10, 8) },
  center_longitude: { type: DataTypes.DECIMAL(11, 8) },
  radius_km: { type: DataTypes.DECIMAL(5, 2) },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  base_price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  price_per_plant: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  min_plants: { type: DataTypes.INTEGER, defaultValue: 1 },
  product_markup: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  description: { type: DataTypes.TEXT }
}, { tableName: 'service_zones' });

// ─── GARDENER ZONE ASSIGNMENT ─────────────────────────────────────────────────
const GardenerZone = sequelize.define('GardenerZone', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  geofence_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'geofences', key: 'id' } },
  zone_id: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'service_zones', key: 'id' } }
}, { tableName: 'gardener_zones', underscored: true });

// ─── SERVICE PLAN ─────────────────────────────────────────────────────────────
const ServicePlan = sequelize.define('ServicePlan', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  slug: { type: DataTypes.STRING(120), unique: true },
  description: { type: DataTypes.TEXT },
  tagline: { type: DataTypes.STRING(255) },
  plan_type: { type: DataTypes.ENUM('subscription', 'ondemand'), defaultValue: 'subscription' },
  visits_per_month: { type: DataTypes.INTEGER, defaultValue: 8 },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  price_subtitle: { type: DataTypes.STRING(50), defaultValue: 'Every month' },
  plan_summary: { type: DataTypes.STRING(100) },
  price_per_visit: { type: DataTypes.DECIMAL(10, 2) },
  is_best_value: { type: DataTypes.BOOLEAN, defaultValue: false },
  button_text: { type: DataTypes.STRING(50), defaultValue: 'Select' },
  duration_days: { type: DataTypes.INTEGER, defaultValue: 30 },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  features: { type: DataTypes.JSON },
  max_plants: { type: DataTypes.INTEGER, defaultValue: 20 },
  is_weekend_included: { type: DataTypes.BOOLEAN, defaultValue: false },
  weekend_surge_price: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 }
}, { tableName: 'service_plans' });

// ─── SUBSCRIPTION ─────────────────────────────────────────────────────────────
const Subscription = sequelize.define('Subscription', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  customer_id: { type: DataTypes.INTEGER, allowNull: false },
  plan_id: { type: DataTypes.INTEGER, allowNull: false },
  zone_id: { type: DataTypes.INTEGER },
  preferred_gardener_id: { type: DataTypes.INTEGER },
  status: { type: DataTypes.ENUM('pending', 'active', 'paused', 'cancelled', 'expired'), defaultValue: 'active' },
  start_date: { type: DataTypes.DATEONLY, allowNull: false },
  end_date: { type: DataTypes.DATEONLY, allowNull: false },
  auto_renew: { type: DataTypes.BOOLEAN, defaultValue: true },
  visits_used: { type: DataTypes.INTEGER, defaultValue: 0 },
  visits_total: { type: DataTypes.INTEGER, allowNull: false },
  amount_paid: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  service_address: { type: DataTypes.TEXT },
  service_latitude: { type: DataTypes.DECIMAL(10, 8) },
  service_longitude: { type: DataTypes.DECIMAL(11, 8) },
  plant_count: { type: DataTypes.INTEGER, defaultValue: 1 },
  notes: { type: DataTypes.TEXT },
  payment_id: { type: DataTypes.STRING(100) },
  // Coupon applied at purchase. amount_paid is stored POST-discount.
  coupon_code: { type: DataTypes.STRING(40) },
  discount_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  // Monthly 3-step matrix flow (Oct 2026 spec): recurring weekday preferences,
  // the generated first-month dates (bookings are created from these when the
  // payment activates the subscription), the weekend surcharge collected, and
  // a frozen snapshot of the matrix cell the customer bought.
  preferred_weekdays: { type: DataTypes.JSON },
  planned_dates: { type: DataTypes.JSON },
  weekend_surcharge: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  plan_snapshot: { type: DataTypes.JSON }
}, { tableName: 'subscriptions' });

// ─── SUBSCRIPTION RENEWAL (monthly matrix plans) ─────────────────────────────
// One row per upcoming billing period. Created a few days before the period
// starts with the next month's dates (already availability-checked) and the
// amount at the current matrix price; charged from the wallet first, then the
// customer's autopay mandate. Unique per (subscription, period_start) so the
// daily jobs can re-run safely.
const SubscriptionRenewal = sequelize.define('SubscriptionRenewal', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  subscription_id: { type: DataTypes.INTEGER, allowNull: false },
  customer_id: { type: DataTypes.INTEGER, allowNull: false },
  period_start: { type: DataTypes.DATEONLY, allowNull: false },
  period_end: { type: DataTypes.DATEONLY, allowNull: false },
  visit_dates: { type: DataTypes.JSON },
  unavailable_dates: { type: DataTypes.JSON },     // dates kept despite no capacity (ops follow-up)
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  quote: { type: DataTypes.JSON },
  status: {
    type: DataTypes.ENUM('scheduled', 'charging', 'failed', 'paid', 'expired', 'cancelled'),
    defaultValue: 'scheduled'
  },
  method: { type: DataTypes.STRING(20) },          // wallet | autopay
  payment_id: { type: DataTypes.INTEGER },
  attempts: { type: DataTypes.INTEGER, defaultValue: 0 },
  last_attempt_at: { type: DataTypes.DATE },
  last_error: { type: DataTypes.STRING(255) },
  notice_sent_at: { type: DataTypes.DATE },
  reminder_sent_on: { type: DataTypes.DATEONLY },  // last recharge reminder (one a day)
  paid_at: { type: DataTypes.DATE },
  // The subscription's billing fields just BEFORE this renewal overwrote them,
  // so the earlier period's tax invoice keeps printing what was actually billed.
  prior_period: { type: DataTypes.JSON }
}, {
  tableName: 'subscription_renewals',
  indexes: [{ unique: true, fields: ['subscription_id', 'period_start'] }, { fields: ['status'] }]
});

// ─── AUTOPAY MANDATE (Razorpay recurring token) ──────────────────────────────
// Card / UPI Autopay token used to charge a renewal when the wallet can't
// cover it. Created 'pending' when the customer starts setup; 'active' once
// Razorpay confirms the token (immediately for cards, via webhook for UPI).
const AutopayMandate = sequelize.define('AutopayMandate', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false },
  razorpay_customer_id: { type: DataTypes.STRING(40), allowNull: false },
  auth_order_id: { type: DataTypes.STRING(40), unique: true },
  token_id: { type: DataTypes.STRING(40) },
  method: { type: DataTypes.STRING(20) },          // upi | card
  status: {
    type: DataTypes.ENUM('pending', 'active', 'paused', 'cancelled', 'failed'),
    defaultValue: 'pending'
  },
  max_amount_paise: { type: DataTypes.INTEGER },
  expires_at: { type: DataTypes.DATE },
  details: { type: DataTypes.JSON },               // { vpa } or { last4, network }
  last_used_at: { type: DataTypes.DATE }
}, { tableName: 'autopay_mandates', indexes: [{ fields: ['user_id', 'status'] }] });

// ─── BOOKING / JOB ────────────────────────────────────────────────────────────
const Booking = sequelize.define('Booking', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_number: { type: DataTypes.STRING(20), unique: true },
  customer_id: { type: DataTypes.INTEGER, allowNull: false },
  gardener_id: { type: DataTypes.INTEGER },
  subscription_id: { type: DataTypes.INTEGER },
  zone_id: { type: DataTypes.INTEGER },
  booking_type: { type: DataTypes.ENUM('subscription', 'ondemand'), defaultValue: 'ondemand' },
  // Instant on-demand bookings — dispatched within zone.instant_eta_minutes.
  // Distinguishes "Book Now" from scheduled on-demand bookings.
  is_instant: { type: DataTypes.BOOLEAN, defaultValue: false },
  status: {
    // customer_no_show: gardener arrived, waited and made the required contact
    // attempts (policy 4.4) — distinct from 'failed' (visit could not be done).
    type: DataTypes.ENUM('pending', 'assigned', 'en_route', 'arrived', 'in_progress', 'completed', 'cancelled', 'failed', 'customer_no_show'),
    defaultValue: 'pending'
  },
  scheduled_date: { type: DataTypes.DATEONLY, allowNull: false },
  scheduled_time: { type: DataTypes.TIME },
  otp: { type: DataTypes.STRING(6) },
  otp_verified: { type: DataTypes.BOOLEAN, defaultValue: false },
  otp_verified_at: { type: DataTypes.DATE },
  assigned_at: { type: DataTypes.DATE },
  en_route_at: { type: DataTypes.DATE },
  started_at: { type: DataTypes.DATE },
  completed_at: { type: DataTypes.DATE },
  gardener_arrived_at: { type: DataTypes.DATE },
  service_address: { type: DataTypes.TEXT, allowNull: false },
  // Nullable: admin/offline bookings may have no coordinates. Customer-app
  // bookings always supply them. Null simply means "not plottable on a map".
  service_latitude: { type: DataTypes.DECIMAL(10, 8) },
  service_longitude: { type: DataTypes.DECIMAL(11, 8) },
  plant_count: { type: DataTypes.INTEGER, defaultValue: 1 },
  extra_plants: { type: DataTypes.INTEGER, defaultValue: 0 },
  base_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  extra_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  total_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  // One-time pricing line items, frozen at checkout (pre-GST). base_amount is
  // the gardening service charge; these sit beside it as separate lines.
  vermicompost_kg: { type: DataTypes.INTEGER, allowNull: true },
  vermicompost_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  surcharge_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  surcharge_details: { type: DataTypes.JSON, allowNull: true },  // [{id,name,reason,type,value,basis,amount}]
  pricing_snapshot: { type: DataTypes.JSON, allowNull: true },   // zone rates used for this booking
  // Coupon applied at booking. total_amount is stored POST-discount.
  coupon_code: { type: DataTypes.STRING(40) },
  discount_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  // Dec 2026 pricing (slab table, coupon BEFORE GST, per-line tax in
  // pricing_snapshot.lines). false = priced by the older engine, where the
  // coupon came off the GST-inclusive total — invoices branch on this.
  coupon_pre_tax: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // What was booked (config/serviceTypes.js slug). Picks the SAC on the
  // invoice (landscape design / setups = 998328) and, for pest control, the
  // catalogue price instead of the plant slab. NULL = gardening visit.
  service_type: { type: DataTypes.STRING(50), allowNull: true },
  // Store products (plants, pots, stands) bought with the visit, pre-GST.
  product_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  // Booking-specific surcharge change proposed by ops; the customer must
  // accept it before paying. { status, before_total, after_total, snapshot, ... }
  price_revision: { type: DataTypes.JSON, allowNull: true },
  payment_status: { type: DataTypes.ENUM('pending', 'paid', 'refunded'), defaultValue: 'pending' },
  before_image: { type: DataTypes.STRING(500) },
  after_image: { type: DataTypes.STRING(500) },
  gardener_notes: { type: DataTypes.TEXT },
  customer_notes: { type: DataTypes.TEXT },
  cancellation_reason: { type: DataTypes.TEXT },
  rating: { type: DataTypes.INTEGER },
  review: { type: DataTypes.TEXT },
  rating_tags: { type: DataTypes.JSON },                 // feedback reason tags (visit report spec §12)
  rated_at: { type: DataTypes.DATE },
  // Policy 8.2: a rating upheld on appeal as disputed/abusive/unrelated stays on
  // record but is left out of the gardener's average and deduction checks.
  rating_excluded: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // Total customer-requested time-extension on this visit (sum across all addons)
  extra_time_minutes: { type: DataTypes.INTEGER, defaultValue: 0 },
  extra_time_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  // Geo-verified check-in/out captured by the gardener app on 'arrived'/'completed'.
  // checkin_distance_m = metres between the arrival position and the booking's
  // service coordinates (null when either side has no usable coordinates).
  checkin_latitude: { type: DataTypes.DECIMAL(10, 8) },
  checkin_longitude: { type: DataTypes.DECIMAL(11, 8) },
  checkout_latitude: { type: DataTypes.DECIMAL(10, 8) },
  checkout_longitude: { type: DataTypes.DECIMAL(11, 8) },
  checkin_distance_m: { type: DataTypes.INTEGER },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  // Wave dispatch engine. NULL = never dispatched (admin/preferred/subscription
  // bookings). queued = waiting for working hours; offering = offers out;
  // assigned = a gardener accepted; manual = ops assigned by hand while offers
  // were out; unassigned = all waves exhausted, ops escalation.
  dispatch_state: { type: DataTypes.ENUM('queued', 'offering', 'assigned', 'manual', 'unassigned') },
  dispatch_started_at: { type: DataTypes.DATE },
  dispatch_alerted_at: { type: DataTypes.DATE },       // ops "taking too long" alert sent
  // One-shot alert markers { key: ISO time } so each dispatch/visit alert goes
  // out once: customer_30m, ops_urgent, ops_failed_offers, gardener_1h,
  // ops_no_travel, gardener_wait_over, ops_arrived_stuck.
  dispatch_alerts: { type: DataTypes.JSON }
}, { tableName: 'bookings' });

// ─── BOOKING TIME ADDON ───────────────────────────────────────────────────────
// Each row is one customer request to extend the on-demand visit by a fixed
// time block at the zone-configured price.
const BookingTimeAddon = sequelize.define('BookingTimeAddon', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  minutes: { type: DataTypes.INTEGER, allowNull: false },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  requested_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  status: { type: DataTypes.ENUM('pending', 'accepted', 'rejected'), defaultValue: 'pending' },
  payment_status: { type: DataTypes.ENUM('pending', 'paid', 'refunded'), defaultValue: 'pending' }
}, { tableName: 'booking_time_addons', underscored: true });

// ─── BOOKING EXTRA (visit extras, 16 Dec 2026) ────────────────────────────────
// Extra plants and/or extra time bought DURING a one-time visit. Started by the
// customer (pending_payment) or asked for by the gardener (requested → the
// customer pays or declines). Nothing touches the booking until it is paid;
// fulfilment (services/visitExtras.service.js) then applies it once.
const BookingExtra = sequelize.define('BookingExtra', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  requested_by: { type: DataTypes.INTEGER },
  requested_by_role: { type: DataTypes.ENUM('customer', 'gardener'), allowNull: false },
  extra_plants: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  time_blocks: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  plants_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 }, // pre-GST
  time_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },   // pre-GST (block price is GST-inclusive)
  gst_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  total_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  lines: { type: DataTypes.JSON },
  note: { type: DataTypes.STRING(300) },
  status: { type: DataTypes.ENUM('requested', 'pending_payment', 'paid', 'declined', 'expired', 'cancelled'), allowNull: false, defaultValue: 'pending_payment' },
  wallet_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  razorpay_order_id: { type: DataTypes.STRING(100) },
  payment_id: { type: DataTypes.STRING(100) },
  paid_at: { type: DataTypes.DATE },
  expires_at: { type: DataTypes.DATE },
}, {
  tableName: 'booking_extras', underscored: true,
  indexes: [{ fields: ['booking_id', 'status'] }, { fields: ['status', 'expires_at'] }],
});

// ─── BOOKING TRACKING ─────────────────────────────────────────────────────────
const BookingTracking = sequelize.define('BookingTracking', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  latitude: { type: DataTypes.DECIMAL(10, 8), allowNull: false },
  longitude: { type: DataTypes.DECIMAL(11, 8), allowNull: false },
  status: { type: DataTypes.STRING(50) },                  // booking status when recorded (en_route = travel)
  accuracy_m: { type: DataTypes.DECIMAL(8, 2) },           // device-reported accuracy, metres
  speed_mps: { type: DataTypes.DECIMAL(8, 2) },
  is_mocked: { type: DataTypes.BOOLEAN },
  recorded_at: { type: DataTypes.DATE }                    // device time of the fix (server time is created_at)
}, { tableName: 'booking_tracking' });

// ─── NOTIFICATION ─────────────────────────────────────────────────────────────
const Notification = sequelize.define('Notification', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: true },
  target_role: { type: DataTypes.ENUM('admin', 'customer', 'gardener', 'all', 'user'), defaultValue: 'user' },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  title: { type: DataTypes.STRING(200), allowNull: false },
  body: { type: DataTypes.TEXT, allowNull: false },
  type: { type: DataTypes.STRING(50) },
  data: { type: DataTypes.JSON },
  is_read: { type: DataTypes.BOOLEAN, defaultValue: false },
  read_at: { type: DataTypes.DATE }
}, { tableName: 'notifications', underscored: true });

// ─── REWARD / PENALTY ─────────────────────────────────────────────────────────
const RewardPenalty = sequelize.define('RewardPenalty', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  type: { type: DataTypes.ENUM('reward', 'penalty'), allowNull: false },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  reason: { type: DataTypes.STRING(200), allowNull: false },
  description: { type: DataTypes.TEXT },
  booking_id: { type: DataTypes.INTEGER },
  status: { type: DataTypes.ENUM('pending', 'applied', 'reversed'), defaultValue: 'pending' },
  applied_at: { type: DataTypes.DATE }
}, { tableName: 'reward_penalties' });

// ─── PLANT IDENTIFICATION ─────────────────────────────────────────────────────
const PlantIdentification = sequelize.define('PlantIdentification', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false },
  image_url: { type: DataTypes.STRING(500), allowNull: false },
  plant_name: { type: DataTypes.STRING(200) },
  scientific_name: { type: DataTypes.STRING(200) },
  description: { type: DataTypes.TEXT },
  care_instructions: { type: DataTypes.JSON },
  watering_schedule: { type: DataTypes.STRING(200) },
  fertilizer_tips: { type: DataTypes.TEXT },
  sunlight_requirement: { type: DataTypes.STRING(100) },
  confidence_score: { type: DataTypes.DECIMAL(5, 2) },
  raw_response: { type: DataTypes.JSON },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  // 'identify' (species lookup) or 'diagnose' (leaf disease scan)
  scan_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'identify' },
  disease_name: { type: DataTypes.STRING(200) },
  // healthy | diseased | uncertain | not_a_leaf
  health_status: { type: DataTypes.STRING(20) }
}, { tableName: 'plant_identifications' });

// ─── BLOG ─────────────────────────────────────────────────────────────────────
const Blog = sequelize.define('Blog', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  title: { type: DataTypes.STRING(300), allowNull: false },
  slug: { type: DataTypes.STRING(300), unique: true, allowNull: false },
  content: { type: DataTypes.TEXT('long'), allowNull: false },
  excerpt: { type: DataTypes.TEXT },
  featured_image: { type: DataTypes.STRING(500) },
  category: { type: DataTypes.STRING(100) },
  tags: { type: DataTypes.JSON },
  author_id: { type: DataTypes.INTEGER },
  status: { type: DataTypes.ENUM('draft', 'published', 'archived'), defaultValue: 'draft' },
  seo_title: { type: DataTypes.STRING(300) },
  seo_description: { type: DataTypes.TEXT },
  city_slug: { type: DataTypes.STRING(100) },
  views: { type: DataTypes.INTEGER, defaultValue: 0 },
  published_at: { type: DataTypes.DATE }
}, { tableName: 'blogs' });

// ─── CITY PAGE ────────────────────────────────────────────────────────────────
const CityPage = sequelize.define('CityPage', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  city_name: { type: DataTypes.STRING(100), allowNull: false },
  slug: { type: DataTypes.STRING(100), unique: true, allowNull: false },
  state: { type: DataTypes.STRING(100) },
  hero_title: { type: DataTypes.STRING(300) },
  hero_description: { type: DataTypes.TEXT },
  content: { type: DataTypes.TEXT('long') },
  seo_title: { type: DataTypes.STRING(300) },
  seo_description: { type: DataTypes.TEXT },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  total_gardeners: { type: DataTypes.INTEGER, defaultValue: 0 },
  total_customers: { type: DataTypes.INTEGER, defaultValue: 0 }
}, { tableName: 'city_pages' });

// ─── PAYMENT ──────────────────────────────────────────────────────────────────
const Payment = sequelize.define('Payment', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false },
  booking_id: { type: DataTypes.INTEGER },
  subscription_id: { type: DataTypes.INTEGER },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  // Rupees paid from the customer's wallet; the Razorpay order (if any) covers
  // amount − wallet_applied. Debited from the wallet ledger at fulfillment.
  wallet_applied: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  // booking_extra = extra plants/time paid during a one-time visit (booking_id
  // = the visit, notes = 'booking_extra:<id>'). Never a separate invoice.
  type: { type: DataTypes.ENUM('booking', 'subscription', 'refund', 'wallet_topup', 'order', 'booking_extra'), allowNull: false },
  status: { type: DataTypes.ENUM('pending', 'success', 'failed', 'refunded'), defaultValue: 'pending' },
  payment_method: { type: DataTypes.STRING(50) },
  transaction_id: { type: DataTypes.STRING(100) },
  txn_id: { type: DataTypes.STRING(100) },
  payment_for: { type: DataTypes.STRING(100) },
  gateway_response: { type: DataTypes.JSON },
  notes: { type: DataTypes.TEXT },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } }
}, { tableName: 'payments' });

// ─── PRICE HIKE LOG ───────────────────────────────────────────────────────────
const PriceHikeLog = sequelize.define('PriceHikeLog', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  zone_id: { type: DataTypes.INTEGER },
  plan_id: { type: DataTypes.INTEGER },
  old_price: { type: DataTypes.DECIMAL(10, 2) },
  new_price: { type: DataTypes.DECIMAL(10, 2) },
  hike_percentage: { type: DataTypes.DECIMAL(5, 2) },
  reason: { type: DataTypes.STRING(200) },
  applied_by: { type: DataTypes.INTEGER }
}, { tableName: 'price_hike_logs' });


// ─── PRICE HIKE SCHEDULE ──────────────────────────────────────────────────────
const PriceHikeSchedule = sequelize.define('PriceHikeSchedule', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100) },
  zone_ids: { type: DataTypes.JSON },
  plan_ids: { type: DataTypes.JSON },
  percentage: { type: DataTypes.DECIMAL(5, 2), allowNull: false },
  reason: { type: DataTypes.STRING(200) },
  scheduled_at: { type: DataTypes.DATE, allowNull: false },
  is_applied: { type: DataTypes.BOOLEAN, defaultValue: false },
  applied_at: { type: DataTypes.DATE },
  created_by: { type: DataTypes.INTEGER }
}, { tableName: 'price_hike_schedules' });


// ─── COMPLAINT ────────────────────────────────────────────────────────────────
const Complaint = sequelize.define('Complaint', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  ticket_number: { type: DataTypes.STRING(20), unique: true },
  subject: { type: DataTypes.STRING(255) },
  booking_id: { type: DataTypes.INTEGER, references: { model: 'bookings', key: 'id' } },
  customer_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  assigned_to: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  department_id: { type: DataTypes.INTEGER, references: { model: 'complaint_departments', key: 'id' } },
  type: { type: DataTypes.ENUM('service_quality', 'late_arrival', 'no_show', 'rude_behavior', 'billing', 'damage', 'other'), allowNull: false },
  description: { type: DataTypes.TEXT, allowNull: false },
  status: { type: DataTypes.ENUM('open', 'in_progress', 'awaiting_customer', 'in_review', 'resolved', 'closed', 'reopened'), defaultValue: 'open' },
  priority: { type: DataTypes.ENUM('low', 'medium', 'high'), defaultValue: 'medium' },
  due_date: { type: DataTypes.DATE },
  resolution_notes: { type: DataTypes.TEXT },
  resolved_at: { type: DataTypes.DATE },
  resolved_by: { type: DataTypes.INTEGER },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } }
}, { tableName: 'complaints' });

const ComplaintDepartment = sequelize.define('ComplaintDepartment', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(80), allowNull: false, unique: true },
  description: { type: DataTypes.STRING(255) },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
}, { tableName: 'complaint_departments' });

const ComplaintComment = sequelize.define('ComplaintComment', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  complaint_id: { type: DataTypes.INTEGER, allowNull: false },
  user_id: { type: DataTypes.INTEGER, allowNull: false },
  user_role: { type: DataTypes.ENUM('admin','supervisor','gardener','customer'), allowNull: false },
  comment: { type: DataTypes.TEXT, allowNull: false },
  is_internal: { type: DataTypes.BOOLEAN, defaultValue: false },
}, { tableName: 'complaint_comments' });

const ComplaintAttachment = sequelize.define('ComplaintAttachment', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  complaint_id: { type: DataTypes.INTEGER, allowNull: false },
  comment_id: { type: DataTypes.INTEGER },
  uploaded_by: { type: DataTypes.INTEGER, allowNull: false },
  file_url: { type: DataTypes.STRING(500), allowNull: false },
  file_name: { type: DataTypes.STRING(255), allowNull: false },
  file_type: { type: DataTypes.STRING(100) },
  file_size: { type: DataTypes.INTEGER },
}, { tableName: 'complaint_attachments', updatedAt: false });

const ComplaintStatusHistory = sequelize.define('ComplaintStatusHistory', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  complaint_id: { type: DataTypes.INTEGER, allowNull: false },
  from_status: { type: DataTypes.STRING(40) },
  to_status: { type: DataTypes.STRING(40), allowNull: false },
  changed_by: { type: DataTypes.INTEGER },
  note: { type: DataTypes.STRING(500) },
}, { tableName: 'complaint_status_history', updatedAt: false });


// ─── SLA CONFIG ───────────────────────────────────────────────────────────────
const SLAConfig = sequelize.define('SLAConfig', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  max_arrival_delay_mins: { type: DataTypes.INTEGER, defaultValue: 30 },
  max_service_duration_hrs: { type: DataTypes.DECIMAL(4, 1), defaultValue: 3.0 },
  response_time_hrs: { type: DataTypes.INTEGER, defaultValue: 24 },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  updated_by: { type: DataTypes.INTEGER }
}, { tableName: 'sla_configs' });

// ─── SLA BREACH ───────────────────────────────────────────────────────────────
const SLABreach = sequelize.define('SLABreach', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  gardener_id: { type: DataTypes.INTEGER },
  breach_type: { type: DataTypes.ENUM('late_arrival', 'service_overtime', 'no_start', 'no_completion'), allowNull: false },
  expected_by: { type: DataTypes.DATE },
  detected_at: { type: DataTypes.DATE },
  delay_minutes: { type: DataTypes.INTEGER },
  supervisor_notified: { type: DataTypes.BOOLEAN, defaultValue: false },
  is_resolved: { type: DataTypes.BOOLEAN, defaultValue: false },
  resolved_at: { type: DataTypes.DATE }
}, { tableName: 'sla_breaches' });


// ─── ADD-ON SERVICE ───────────────────────────────────────────────────────────
const AddOnService = sequelize.define('AddOnService', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  description: { type: DataTypes.TEXT },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  duration_mins: { type: DataTypes.INTEGER, defaultValue: 30 },
  icon: { type: DataTypes.STRING(10), defaultValue: '🌿' },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  category: { type: DataTypes.STRING(50) },
  // Service-specific terms shown before the customer proceeds (Booking FINAL §3).
  terms: { type: DataTypes.TEXT, allowNull: true },
  // Stable key the booking flow looks up (e.g. 'pest_control').
  service_key: { type: DataTypes.STRING(40), allowNull: true },
  // Price when booked as a standalone service (service_type on the booking);
  // NULL = same as the add-on price.
  standalone_price: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  max_quantity: { type: DataTypes.INTEGER, allowNull: true },   // NULL = 10
  unit: { type: DataTypes.STRING(20), allowNull: true },         // e.g. 'Visit', 'Pack'
  // GST master: SAC/HSN + rate for this line (NULL = gardening SAC at 18%).
  hsn_code: { type: DataTypes.STRING(10), allowNull: true },
  gst_rate: { type: DataTypes.INTEGER, allowNull: true }
}, { tableName: 'addon_services' });

// ─── BOOKING ADD-ON ───────────────────────────────────────────────────────────
const BookingAddOn = sequelize.define('BookingAddOn', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  addon_id: { type: DataTypes.INTEGER, allowNull: false },
  quantity: { type: DataTypes.INTEGER, defaultValue: 1 },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  status: { type: DataTypes.ENUM('pending', 'completed'), defaultValue: 'pending' }
}, { tableName: 'booking_addons' });

// ─── GEOFENCE ──────────────────────────────────────────────────────
const Geofence = sequelize.define('Geofence', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  city: { type: DataTypes.STRING(100), allowNull: false },
  state: { type: DataTypes.STRING(100) },
  // JSON string: array of [lat, lng] pairs forming the polygon
  polygon_coords: { type: DataTypes.TEXT('long'), allowNull: false },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  // One-time service pricing (services/oneTimePricing.js): base_price covers
  // the first 10 plants; plant_rate_intervals adds a progressive per-plant
  // rate for each quantity interval on top of it; vermicompost_prices holds
  // this zone's 1/5/10 kg add-on prices. NULL tables fall back to the spec
  // defaults. The old price_per_plant DB column sits unused.
  // Dec 2026: one-time visits are priced from plant_price_slabs (exact price
  // per plant-count range; NULL = the approved default table). base_price and
  // plant_rate_intervals are kept for history only — nothing prices from them.
  plant_price_slabs: { type: DataTypes.JSON, allowNull: true },
  base_price: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  plant_rate_intervals: { type: DataTypes.JSON, allowNull: true },
  vermicompost_prices: { type: DataTypes.JSON, allowNull: true },
  min_plants: { type: DataTypes.INTEGER, defaultValue: 1 },
  product_markup: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  surge_multiplier: { type: DataTypes.DECIMAL(4, 2), defaultValue: 1.00 },
  // Default duration of any garden visit in this zone (subscription or on-demand).
  // Gardener-app timer counts down from `visit_minutes + booking.extra_time_minutes`.
  visit_minutes: { type: DataTypes.INTEGER, defaultValue: 60 },
  // Time-extension addon (used when a customer wants to extend the on-demand visit)
  time_addon_minutes: { type: DataTypes.INTEGER, defaultValue: 30 },
  time_addon_price: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  created_by: { type: DataTypes.INTEGER }
}, { tableName: 'geofences', underscored: true });



// ─── PRODUCT CATEGORY ─────────────────────────────────────────────────────────
const ProductCategory = sequelize.define('ProductCategory', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false, unique: true },
  slug: { type: DataTypes.STRING(100), unique: true },
  icon: { type: DataTypes.STRING(50) },
  image_url: { type: DataTypes.STRING(500) },
  // Category-level GST slab (0/5/12/18/28). When set, it OVERRIDES every
  // product's own gst_rate in the category (Plants 0%, Pots 18%); NULL means
  // each product keeps its individually-set rate.
  gst_rate: { type: DataTypes.INTEGER, allowNull: true },
  hsn_code: { type: DataTypes.STRING(10), allowNull: true },   // default HSN for its products
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true }
}, { tableName: 'product_categories' });

// Auto-generate a URL slug from the name. A slug is only created when one isn't
// already set, so renaming a plan/category keeps its URL stable. An explicitly
// provided slug is normalized.
const { slugify: _slugify, uniqueSlug: _uniqueSlug } = require('../utils/slug');
function attachSlugHook(model) {
  model.beforeValidate(async (instance) => {
    if (instance.slug) {
      const normalized = _slugify(instance.slug);
      if (normalized !== instance.slug) instance.slug = normalized;
    } else if (instance.name) {
      instance.slug = await _uniqueSlug(model, instance.name, instance.id);
    }
  });
}
attachSlugHook(ServicePlan);
attachSlugHook(ProductCategory);

// ─── PRODUCT ──────────────────────────────────────────────────────────────────
const Product = sequelize.define('Product', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  category_id: { type: DataTypes.INTEGER, references: { model: 'product_categories', key: 'id' } },
  name: { type: DataTypes.STRING(200), allowNull: false },
  slug: { type: DataTypes.STRING(200), unique: true },
  description: { type: DataTypes.TEXT },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  mrp: { type: DataTypes.DECIMAL(10, 2) },
  stock_quantity: { type: DataTypes.INTEGER, defaultValue: 0 },
  images: { type: DataTypes.JSON }, // Array of image URLs
  icon_key: { type: DataTypes.STRING(50) }, // For SVG icons
  badge: { type: DataTypes.STRING(50) }, // e.g., 'Bestseller', 'New'
  rating: { type: DataTypes.DECIMAL(3, 2), defaultValue: 0 },
  review_count: { type: DataTypes.INTEGER, defaultValue: 0 },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  long_description: { type: DataTypes.TEXT },
  features: { type: DataTypes.JSON },
  faqs: { type: DataTypes.JSON },
  tags: { type: DataTypes.JSON },
  gst_rate: { type: DataTypes.INTEGER, defaultValue: 0 }, // 0, 12, or 18
  // GST master HSN. When set and the master row carries a rate, that rate
  // wins over the category/product rate (services/hsnMaster.service.js).
  hsn_code: { type: DataTypes.STRING(10), allowNull: true },
  available_geofence_ids: { type: DataTypes.JSON, defaultValue: null }
}, { tableName: 'products' });

// ─── ORDER ────────────────────────────────────────────────────────────────────
const Order = sequelize.define('Order', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  order_number: { type: DataTypes.STRING(50), unique: true },
  customer_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  zone_id: { type: DataTypes.INTEGER, references: { model: 'service_zones', key: 'id' } },
  total_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  status: {
    type: DataTypes.ENUM('pending', 'processing', 'shipped', 'delivered', 'cancelled', 'returned'),
    defaultValue: 'pending'
  },
  payment_status: { type: DataTypes.ENUM('pending', 'paid', 'failed', 'refunded'), defaultValue: 'pending' },
  payment_id: { type: DataTypes.STRING(100) },
  shipping_address: { type: DataTypes.TEXT, allowNull: false },
  shipping_city: { type: DataTypes.STRING(100) },
  shipping_pincode: { type: DataTypes.STRING(15) },
  service_latitude: { type: DataTypes.DECIMAL(10, 8) },
  service_longitude: { type: DataTypes.DECIMAL(11, 8) },
  tracking_number: { type: DataTypes.STRING(100) },
  tracking_url: { type: DataTypes.STRING(500) },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  notes: { type: DataTypes.TEXT },
  apply_gst: { type: DataTypes.BOOLEAN, defaultValue: false },
  gst_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  shipping_state: { type: DataTypes.STRING(100) },
  billing_gstin: { type: DataTypes.STRING(20) },
  billing_business_name: { type: DataTypes.STRING(200) },
  coupon_code: { type: DataTypes.STRING(40) },
  discount_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  // true = coupon taken off BEFORE GST (Dec 2026); false = legacy post-GST.
  coupon_pre_tax: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }
}, { tableName: 'orders' });

// ─── COUPON ───────────────────────────────────────────────────────────────────
const Coupon = sequelize.define('Coupon', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  code: { type: DataTypes.STRING(40), allowNull: false, unique: true },
  description: { type: DataTypes.STRING(255) },
  discount_type: { type: DataTypes.ENUM('percentage', 'fixed'), allowNull: false, defaultValue: 'percentage' },
  discount_value: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  // Minimum cart subtotal required to use the coupon (0 = no minimum).
  min_order_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  // Cap on the rupee discount for percentage coupons (null = uncapped).
  max_discount: { type: DataTypes.DECIMAL(10, 2) },
  // Total number of times the coupon may be redeemed (null = unlimited).
  usage_limit: { type: DataTypes.INTEGER },
  usage_count: { type: DataTypes.INTEGER, defaultValue: 0 },
  valid_from: { type: DataTypes.DATE },
  valid_to: { type: DataTypes.DATE },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  // What the coupon can be redeemed against: everything, shop products only,
  // monthly plans ('subscription') only, or one-time visits ('booking') only.
  applies_to: { type: DataTypes.ENUM('all', 'products', 'subscription', 'booking'), allowNull: false, defaultValue: 'all' },
  updated_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } }
}, { tableName: 'coupons', underscored: true });

// ─── VISITOR IP ───────────────────────────────────────────────────────────────
// One row per unique visitor IP — powers the IP-deduplicated live visitor count
// in social proof (same IP refreshing is not counted again).
const VisitorIp = sequelize.define('VisitorIp', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  ip: { type: DataTypes.STRING(45), allowNull: false },
  visit_date: { type: DataTypes.DATEONLY, allowNull: false }
}, {
  tableName: 'visitor_ips',
  underscored: true,
  // One row per IP per day → unique daily visitors, resetting each day.
  indexes: [{ unique: true, fields: ['visit_date', 'ip'], name: 'uniq_visit_date_ip' }]
});

// ─── ORDER ITEM ───────────────────────────────────────────────────────────────
const OrderItem = sequelize.define('OrderItem', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  order_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'orders', key: 'id' } },
  product_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'products', key: 'id' } },
  quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  // GST % snapshot at purchase time. Admin can change a product's gst_rate
  // later; a tax invoice must keep printing the rate the customer was charged.
  gst_rate: { type: DataTypes.INTEGER, allowNull: true }
}, { tableName: 'order_items', underscored: true });

// ─── WISHLIST ─────────────────────────────────────────────────────────────────
// A customer's saved shop products. One row per (user, product) — toggled from
// the app; the admin customer profile surfaces it so the business can track demand.
const Wishlist = sequelize.define('Wishlist', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  product_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'products', key: 'id' } }
}, {
  tableName: 'wishlists',
  underscored: true,
  indexes: [{ unique: true, fields: ['user_id', 'product_id'], name: 'uniq_user_product_wishlist' }]
});

// ─── TAGLINE ──────────────────────────────────────────────────────────────────
const Tagline = sequelize.define('Tagline', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  text: { type: DataTypes.TEXT, allowNull: false },
  image_url: { type: DataTypes.STRING(500) },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  display_order: { type: DataTypes.INTEGER, defaultValue: 0 }
}, { tableName: 'taglines', underscored: true });

// ─── BANNER (promotions on the app home screen and the website homepage) ─────
const Banner = sequelize.define('Banner', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  title: { type: DataTypes.STRING(200) },
  image_url: { type: DataTypes.STRING(500), allowNull: false }, // cropped to 12:5
  web_image_url: { type: DataTypes.STRING(500) },    // website hero on computers, 16:9
  mobile_image_url: { type: DataTypes.STRING(500) }, // website hero on phones, 9:16
  poster_url: { type: DataTypes.STRING(500) }, // ready-made design with its own text, 3:2: the app shows it whole
  original_url: { type: DataTypes.STRING(500) }, // uncropped upload, for re-cropping
  web_original_url: { type: DataTypes.STRING(500) },    // set when that crop uses its own photo
  mobile_original_url: { type: DataTypes.STRING(500) },
  cta_text: { type: DataTypes.STRING(40) }, // website hero button; empty = named after the link
  placement: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'app' }, // app | website | both
  // Tap target — see banner.controller. The default is what every banner did
  // before links existed: open the one-time booking.
  link_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'page' },
  link_value: { type: DataTypes.STRING(2000), defaultValue: 'book' },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  display_order: { type: DataTypes.INTEGER, defaultValue: 0 }
}, { tableName: 'banners', underscored: true });

// ─── TAG ──────────────────────────────────────────────────────────────────────
const Tag = sequelize.define('Tag', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false, unique: true },
  description: { type: DataTypes.TEXT },
  color: { type: DataTypes.STRING(7), defaultValue: '#22c55e' }, // Hex color
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true }
}, { tableName: 'tags', underscored: true });

// ─── FAQ MODEL ────────────────────────────────────────────────────────────────
const Faq = sequelize.define('Faq', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  question: { type: DataTypes.TEXT, allowNull: false },
  answer: { type: DataTypes.TEXT, allowNull: false },
  category: { type: DataTypes.STRING(100), defaultValue: 'General' },
  is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
  display_order: { type: DataTypes.INTEGER, defaultValue: 0 }
}, { tableName: 'faqs', underscored: true });

// ─── BOOKING LOG ──────────────────────────────────────────────────────────────
const BookingLog = sequelize.define('BookingLog', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  event_type: {
    type: DataTypes.ENUM('created', 'assigned', 'en_route', 'arrived', 'otp_sent', 'otp_accepted', 'in_progress', 'completed', 'cancelled', 'failed', 'reassigned', 'rescheduled', 'dispatched', 'visit_extra'),
    allowNull: false
  },
  actor_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  actor_role: { type: DataTypes.STRING(20) },
  meta: { type: DataTypes.JSON },
  description: { type: DataTypes.TEXT }
}, { tableName: 'booking_logs', underscored: true, updatedAt: false });

// ─── WITHDRAWAL REQUEST ───────────────────────────────────────────────────────
const WithdrawalRequest = sequelize.define('WithdrawalRequest', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  status: { type: DataTypes.ENUM('pending', 'approved', 'rejected', 'processed'), defaultValue: 'pending' },
  bank_account: { type: DataTypes.STRING(30) },
  bank_ifsc: { type: DataTypes.STRING(15) },
  bank_name: { type: DataTypes.STRING(100) },
  admin_notes: { type: DataTypes.TEXT },
  processed_at: { type: DataTypes.DATE },
  processed_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } }
}, { tableName: 'withdrawal_requests', underscored: true });

// ─── REVIEW ───────────────────────────────────────────────────────────────────
const Review = sequelize.define('Review', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  customer_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  booking_id: { type: DataTypes.INTEGER, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  rating: { type: DataTypes.INTEGER, allowNull: false },
  comment: { type: DataTypes.TEXT },
  status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), defaultValue: 'pending' },
  admin_notes: { type: DataTypes.TEXT },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } }
}, { tableName: 'reviews', underscored: true });

// ─── TIP (ONLINE ONLY — gateway-verified; no cash workflow) ───────────────────
// Extends the legacy wallet-tip table: `amount` (rupees) is kept for old rows,
// `amount_paise` is the authoritative integer amount for everything new. A tip
// is 'successful' only after server-side Razorpay verification.
const Tip = sequelize.define('Tip', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  customer_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false }, // rupees (legacy mirror)
  amount_paise: { type: DataTypes.INTEGER },                    // authoritative integer paise
  currency: { type: DataTypes.STRING(3), defaultValue: 'INR' },
  method: { type: DataTypes.ENUM('online'), defaultValue: 'online' }, // ONLINE ONLY by design
  status: { type: DataTypes.ENUM('pending', 'successful', 'failed', 'cancelled', 'refunded'), defaultValue: 'pending' },
  payment_gateway: { type: DataTypes.STRING(20), defaultValue: 'razorpay' },
  gateway_order_id: { type: DataTypes.STRING(64), unique: true },   // lookup key on verify/webhook
  gateway_payment_id: { type: DataTypes.STRING(64) },
  idempotency_key: { type: DataTypes.STRING(80), unique: true },    // kills duplicate creates on retries
  verified_at: { type: DataTypes.DATE },
  // Whole-tip payout allocation — set exactly once inside the payout-creation
  // transaction, which is what makes paying the same tip twice impossible.
  payout_id: { type: DataTypes.INTEGER, references: { model: 'tip_payouts', key: 'id' } },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } },
  // Gateway reconciliation — what Razorpay actually captured for this order.
  captured_amount_paise: { type: DataTypes.INTEGER },
  gateway_fee_paise: { type: DataTypes.INTEGER },
  gateway_tax_paise: { type: DataTypes.INTEGER },
  gateway_status: { type: DataTypes.STRING(20) },   // captured | authorized | failed | refunded …
  gateway_method: { type: DataTypes.STRING(20) },   // upi | card | netbanking | wallet …
  failure_reason: { type: DataTypes.STRING(255) },
  // Money arrived but was NOT credited automatically (captured amount ≠ tip
  // amount, or a second payment for an already-tipped visit). Finance
  // resolves it (usually a refund) from the admin panel.
  needs_review: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  review_reason: { type: DataTypes.STRING(255) },
  // Real gateway refund (decision 9b: only before the tip is paid out).
  refund_id: { type: DataTypes.STRING(64) },
  refund_status: { type: DataTypes.STRING(20) },    // requested | pending | processed | failed
  refund_amount_paise: { type: DataTypes.INTEGER },
  refunded_at: { type: DataTypes.DATE }
}, { tableName: 'tips', underscored: true });

// ─── PRODUCT ZONE PRICE ───────────────────────────────────────────────────────
const ProductZonePrice = sequelize.define('ProductZonePrice', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  product_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'products', key: 'id' } },
  geofence_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'geofences', key: 'id' } },
  price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  mrp: { type: DataTypes.DECIMAL(10, 2) },
  is_available: { type: DataTypes.BOOLEAN, defaultValue: true }
}, { tableName: 'product_zone_prices', underscored: true });

// ─── CONTACT MESSAGE ──────────────────────────────────────────────────────────
const ContactMessage = sequelize.define('ContactMessage', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  email: { type: DataTypes.STRING(100) },
  phone: { type: DataTypes.STRING(15) },
  message: { type: DataTypes.TEXT, allowNull: false },
  is_read: { type: DataTypes.BOOLEAN, defaultValue: false },
  geofence_id: { type: DataTypes.INTEGER, references: { model: 'geofences', key: 'id' } }
}, { tableName: 'contact_messages', underscored: true });

// ─── GARDENER DOCUMENT ────────────────────────────────────────────────────────
const GardenerDocument = sequelize.define('GardenerDocument', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  doc_type: { type: DataTypes.ENUM('aadhaar', 'pan', 'passbook', 'cancelled_cheque'), allowNull: false },
  // Private file: serialised as a short-lived signed link (privateFiles.service).
  image_url: { type: DataTypes.STRING(500), allowNull: false, get() { return require('../services/privateFiles.service').signedUrl(this.getDataValue('image_url')); } },
  original_name: { type: DataTypes.STRING(255) },
  status: { type: DataTypes.ENUM('pending', 'verified', 'rejected'), defaultValue: 'pending' },
  admin_notes: { type: DataTypes.TEXT }
}, { tableName: 'gardener_documents', underscored: true });

// ─── SYSTEM SETTING ───────────────────────────────────────────────────────────
// ─── ONE-TIME SERVICE SURCHARGES (admin rules) ───────────────────────────────
// Applied automatically to one-time bookings in the matching zones while
// active and (optionally) within the visit-date window. Shown to the customer
// as its own line item; stored on the booking in surcharge_details.
const Surcharge = sequelize.define('Surcharge', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  reason: { type: DataTypes.STRING(255) },
  type: { type: DataTypes.ENUM('fixed', 'percentage'), allowNull: false, defaultValue: 'fixed' },
  value: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  zone_scope: { type: DataTypes.ENUM('all', 'selected'), allowNull: false, defaultValue: 'all' },
  zone_ids: { type: DataTypes.JSON, allowNull: true },
  starts_on: { type: DataTypes.DATEONLY, allowNull: true },
  ends_on: { type: DataTypes.DATEONLY, allowNull: true },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.INTEGER },
  updated_by: { type: DataTypes.INTEGER },
}, { tableName: 'surcharges', underscored: true });

// Append-only history of pricing changes: zone rates/base/vermicompost and
// surcharges — who changed what, and when.
const PricingAudit = sequelize.define('PricingAudit', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  entity_type: { type: DataTypes.STRING(30), allowNull: false },   // zone_pricing | surcharge
  entity_id: { type: DataTypes.INTEGER },
  zone_id: { type: DataTypes.INTEGER },
  action: { type: DataTypes.STRING(30), allowNull: false },        // seed | update | copy | create | delete | enable | disable
  before_value: { type: DataTypes.JSON },
  after_value: { type: DataTypes.JSON },
  note: { type: DataTypes.STRING(255) },
  actor_id: { type: DataTypes.INTEGER },
}, { tableName: 'pricing_audits', underscored: true, indexes: [{ fields: ['entity_type', 'entity_id'] }, { fields: ['zone_id'] }] });
PricingAudit.belongsTo(User, { foreignKey: 'actor_id', as: 'actor', constraints: false });

// Store products (plants, pots, stands) bought together with a one-time visit
// (Booking FINAL §1 stage 2). Priced and taxed as their own invoice lines;
// stock is decremented when the booking is paid (stock_state pending →
// committed) and handed back if a paid booking is cancelled (→ released).
// An unpaid booking never touched stock (pending → void on cancel/abandon).
const BookingProduct = sequelize.define('BookingProduct', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  product_id: { type: DataTypes.INTEGER, allowNull: false },
  name: { type: DataTypes.STRING(200), allowNull: false },          // snapshot
  quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  unit_price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },  // pre-GST, zone markup included
  line_total: { type: DataTypes.DECIMAL(10, 2), allowNull: false },  // unit_price × quantity
  gst_rate: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  hsn_code: { type: DataTypes.STRING(10), allowNull: true },
  stock_state: { type: DataTypes.ENUM('pending', 'committed', 'short', 'released', 'void'), allowNull: false, defaultValue: 'pending' },
}, { tableName: 'booking_products', underscored: true, indexes: [{ fields: ['booking_id'] }] });

// Pincode / locality → service zone (Pricing Spec §10). Used when the map
// pin is missing or disagrees with the address, and for the public
// serviceability check. A pincode split between zones needs a locality.
const ZonePincode = sequelize.define('ZonePincode', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  pincode: { type: DataTypes.STRING(6), allowNull: false },
  locality: { type: DataTypes.STRING(120), allowNull: true },
  geofence_id: { type: DataTypes.INTEGER, allowNull: false },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.INTEGER },
}, { tableName: 'zone_pincodes', underscored: true, indexes: [{ fields: ['pincode'] }, { fields: ['geofence_id'] }] });

// GST / HSN / SAC master (admin-editable). Every invoice line takes its code
// from here: services via applies_to keys ('service:<slug>', 'service:default'),
// vermicompost via 'goods:vermicompost', products via their own hsn_code (or
// the category's). keywords = last-resort product-name match (logged).
// gst_rate NULL = the code carries no fixed rate (product/category rate used).
const HsnMaster = sequelize.define('HsnMaster', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  code: { type: DataTypes.STRING(10), allowNull: false, unique: true },
  description: { type: DataTypes.STRING(200), allowNull: false },
  kind: { type: DataTypes.ENUM('goods', 'service'), allowNull: false, defaultValue: 'goods' },
  gst_rate: { type: DataTypes.INTEGER, allowNull: true },
  unit: { type: DataTypes.STRING(20), allowNull: true },
  keywords: { type: DataTypes.TEXT, allowNull: true },     // comma-separated
  applies_to: { type: DataTypes.TEXT, allowNull: true },   // comma-separated keys
  sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 100 },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  updated_by: { type: DataTypes.INTEGER },
}, { tableName: 'hsn_master', underscored: true });

const SystemSetting = sequelize.define('SystemSetting', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  key: { type: DataTypes.STRING(100), allowNull: false, unique: true },
  value: { type: DataTypes.TEXT },
  updated_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } }
}, { tableName: 'system_settings', underscored: true });

// ─── ONLINE TIPS (customer → gardener, ONLINE ONLY — no cash workflow) ───────
// Amounts are integer PAISE (never floats). A tip counts as successful only
// after server-side Razorpay verification; the backend ledger is the single
// source of truth for totals in the customer app, gardener app and admin.
const TipPayout = sequelize.define('TipPayout', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  amount_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  currency: { type: DataTypes.STRING(3), defaultValue: 'INR' },
  status: { type: DataTypes.ENUM('draft', 'approved', 'processing', 'paid', 'failed', 'cancelled'), defaultValue: 'draft' },
  payment_method: { type: DataTypes.STRING(30) },     // bank_transfer | upi | …
  payout_reference: { type: DataTypes.STRING(100) },  // bank/UPI/provider reference
  initiated_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  approved_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  approved_at: { type: DataTypes.DATE },
  paid_at: { type: DataTypes.DATE },
  failure_reason: { type: DataTypes.TEXT },
  notes: { type: DataTypes.TEXT },
}, { tableName: 'tip_payouts', underscored: true });

// Append-only audit trail — completed transactions are never silently edited;
// corrections happen as new status transitions recorded here.
const TipAudit = sequelize.define('TipAudit', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  tip_id: { type: DataTypes.INTEGER, references: { model: 'tips', key: 'id' } },
  payout_id: { type: DataTypes.INTEGER, references: { model: 'tip_payouts', key: 'id' } },
  actor_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  action: { type: DataTypes.STRING(40), allowNull: false },
  from_status: { type: DataTypes.STRING(20) },
  to_status: { type: DataTypes.STRING(20) },
  reason: { type: DataTypes.TEXT },
}, { tableName: 'tip_audits', underscored: true });

// ─── WALLET LEDGER (cashback + top-ups, amounts in integer PAISE) ────────────
// Source of truth for customer wallet money. Each credit is a separate row so
// cashback can expire independently (expires_at NULL = never expires, e.g.
// top-ups). Spendable balance = SUM(remaining_paise) of unexpired credits.
// users.wallet_balance is kept as a display cache, synced by wallet.service.
const WalletCredit = sequelize.define('WalletCredit', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  type: { type: DataTypes.ENUM('cashback', 'topup', 'refund', 'admin', 'migration'), allowNull: false },
  amount_paise: { type: DataTypes.INTEGER, allowNull: false },
  remaining_paise: { type: DataTypes.INTEGER, allowNull: false },
  source_type: { type: DataTypes.STRING(20) },   // booking | subscription | order | payment
  source_id: { type: DataTypes.INTEGER },
  note: { type: DataTypes.STRING(255) },
  expires_at: { type: DataTypes.DATE },          // NULL = never expires
}, {
  tableName: 'wallet_credits',
  underscored: true,
  indexes: [
    { fields: ['user_id', 'expires_at'], name: 'idx_wallet_user_expiry' },
    // One cashback per paid entity — makes awarding idempotent across retries.
    { unique: true, fields: ['type', 'source_type', 'source_id'], name: 'uniq_wallet_cashback_source' },
  ],
});

// Every spend, logged for the customer-facing history. The actual money is
// consumed by decrementing remaining_paise on credits (soonest-expiring first).
const WalletDebit = sequelize.define('WalletDebit', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  amount_paise: { type: DataTypes.INTEGER, allowNull: false },
  purpose_type: { type: DataTypes.STRING(20) },  // booking | subscription | order | cart
  purpose_id: { type: DataTypes.INTEGER },
  note: { type: DataTypes.STRING(255) },
}, {
  tableName: 'wallet_debits',
  underscored: true,
  indexes: [{ fields: ['user_id', 'created_at'], name: 'idx_wallet_debit_user' }],
});

// ─── LEADS (synced from the marketing Google Sheet; see leads.service.js) ────
// Sheet-derived fields are overwritten on every sync; the management fields
// (status/notes/follow_up_on) belong to the admin panel and survive syncs.
const Lead = sequelize.define('Lead', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  sheet_key: { type: DataTypes.STRING(64), allowNull: false, unique: true }, // ph:<10 digits> or h:<sha1>
  name: { type: DataTypes.STRING(200) },
  phone: { type: DataTypes.STRING(20) },
  email: { type: DataTypes.STRING(200) },
  city: { type: DataTypes.STRING(120) },
  service: { type: DataTypes.STRING(200) },     // what they asked about
  source: { type: DataTypes.STRING(120) },      // campaign / platform
  sheet_date: { type: DataTypes.DATE },         // when the lead came in (from the sheet)
  raw: { type: DataTypes.TEXT('long') },        // the full sheet row, header → value
  status: { type: DataTypes.ENUM('new', 'contacted', 'follow_up', 'booked', 'completed', 'not_interested', 'invalid', 'not_connected'), defaultValue: 'new' },
  notes: { type: DataTypes.TEXT },
  follow_up_on: { type: DataTypes.DATEONLY },
  follow_up_time: { type: DataTypes.TIME },   // optional "17:00" — customer asked for a specific hour
  status_updated_at: { type: DataTypes.DATE },
  status_updated_by: { type: DataTypes.INTEGER },
  status_updated_by_name: { type: DataTypes.STRING(100) }, // panel user who last acted on this lead
  assigned_to_name: { type: DataTypes.STRING(100) },       // sales person this lead belongs to
  // Owner's user id — what record-level scoping uses (names can collide or
  // change). Kept in step with assigned_to_name by the beforeSave hook below
  // and backfilled from name matches at boot.
  assigned_to_id: { type: DataTypes.INTEGER },
  assigned_at: { type: DataTypes.DATE },
  assigned_by_name: { type: DataTypes.STRING(100) },       // admin who assigned manually; null = auto-assigned
  assigned_via: { type: DataTypes.STRING(20) },            // handler | stale | service | split | manual
}, {
  tableName: 'leads',
  underscored: true,
  indexes: [{ fields: ['status'] }, { fields: ['sheet_date'] }],
});
// Every code path that (re)assigns a lead writes assigned_to_name; resolve it
// to the owning panel account's id here so scoping never depends on names.
Lead.addHook('beforeSave', async (lead) => {
  if (!lead.changed('assigned_to_name') || lead.changed('assigned_to_id')) return;
  const name = lead.get('assigned_to_name');
  if (!name) { lead.set('assigned_to_id', null); return; }
  try {
    const { Op } = require('sequelize');
    const owner = await User.findOne({
      where: { name, role: { [Op.notIn]: ['customer', 'gardener'] } },
      order: [['is_active', 'DESC'], ['id', 'ASC']], attributes: ['id'],
    });
    lead.set('assigned_to_id', owner ? owner.id : null);
  } catch (e) { /* never block a lead save over the id lookup */ }
});

// Every save a panel user makes on a lead (status/notes/follow-up, or an
// admin reassignment). Append-only — this is what the sales activity report
// counts, so one lead worked three times in a day counts as three actions.
const LeadActivity = sequelize.define('LeadActivity', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  lead_id: { type: DataTypes.INTEGER, allowNull: false },
  user_id: { type: DataTypes.INTEGER },
  user_name: { type: DataTypes.STRING(100) },        // who did it
  action: { type: DataTypes.STRING(20) },            // update | assign
  old_status: { type: DataTypes.STRING(30) },
  new_status: { type: DataTypes.STRING(30) },
  follow_up_on: { type: DataTypes.DATEONLY },        // follow-up set in this save, if any
  notes: { type: DataTypes.TEXT },                   // notes saved / "assigned to X"
}, {
  tableName: 'lead_activities',
  underscored: true,
  indexes: [{ fields: ['user_name', 'created_at'] }, { fields: ['lead_id'] }],
});
LeadActivity.belongsTo(Lead, { foreignKey: 'lead_id', as: 'lead' });
Lead.hasMany(LeadActivity, { foreignKey: 'lead_id', as: 'activities' });

// Panel staff attendance — one row per user per day, written by the
// check-in / check-out buttons in the admin panel header. Only the Super
// Admin and business managers can list or correct entries (edited_by_name
// records who fixed a row manually).
const StaffAttendance = sequelize.define('StaffAttendance', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false },
  user_name: { type: DataTypes.STRING(100) },
  user_role: { type: DataTypes.STRING(20) },
  work_date: { type: DataTypes.DATEONLY, allowNull: false },   // IST day
  check_in: { type: DataTypes.DATE },
  check_out: { type: DataTypes.DATE },
  note: { type: DataTypes.STRING(300) },
  edited_by_name: { type: DataTypes.STRING(100) },             // null = untouched self check-in
}, {
  tableName: 'staff_attendance',
  underscored: true,
  indexes: [{ fields: ['user_id', 'work_date'], unique: true }, { fields: ['work_date'] }],
});

// ─── MANUAL MONTHLY PLANS (offline customers managed by ops, ex-Excel) ───────
// Offline/WhatsApp monthly-plan customers that never went through the app's
// subscription checkout. Ops records visits, next-visit and renewal dates here.
const ManualPlan = sequelize.define('ManualPlan', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  customer_name: { type: DataTypes.STRING(150), allowNull: false },
  phone: { type: DataTypes.STRING(20) },
  address: { type: DataTypes.STRING(500) },
  city: { type: DataTypes.STRING(80) },
  plan_label: { type: DataTypes.STRING(40) },        // raw plan size, e.g. "4+1"
  visits_per_month: { type: DataTypes.INTEGER },     // numeric part used for progress math
  price: { type: DataTypes.DECIMAL(10, 2) },         // monthly price
  payment_note: { type: DataTypes.STRING(200) },     // "full payment", "every visit 1000", …
  gardener_name: { type: DataTypes.STRING(100) },
  compost: { type: DataTypes.STRING(200) },          // what was given, e.g. "10KG"
  compost_note: { type: DataTypes.STRING(200) },     // used/when/status
  preferred_day: { type: DataTypes.STRING(40) },     // e.g. "Wednesday"
  plan_start: { type: DataTypes.DATEONLY },
  next_visit_on: { type: DataTypes.DATEONLY },
  next_visit_note: { type: DataTypes.STRING(150) },  // "will update", "customer will call"
  renew_on: { type: DataTypes.DATEONLY },            // when the plan must be renewed
  status: { type: DataTypes.ENUM('active', 'inactive'), defaultValue: 'active' },
  remark: { type: DataTypes.TEXT },
  feedback: { type: DataTypes.TEXT },
}, {
  tableName: 'manual_plans',
  underscored: true,
  indexes: [{ fields: ['status'] }, { fields: ['renew_on'] }, { fields: ['next_visit_on'] }],
});

const ManualPlanVisit = sequelize.define('ManualPlanVisit', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  plan_id: { type: DataTypes.INTEGER, allowNull: false },
  visited_on: { type: DataTypes.DATEONLY, allowNull: false },
  note: { type: DataTypes.STRING(200) },
}, {
  tableName: 'manual_plan_visits',
  underscored: true,
  indexes: [{ fields: ['plan_id', 'visited_on'] }],
});

ManualPlan.hasMany(ManualPlanVisit, { foreignKey: 'plan_id', as: 'visits', onDelete: 'CASCADE' });
ManualPlanVisit.belongsTo(ManualPlan, { foreignKey: 'plan_id', as: 'plan' });

// ─── AUDIT LOG (RBAC guard writes every admin-panel change here) ─────────────
// Append-only: there is no update/delete route for this table.
const AuditLog = sequelize.define('AuditLog', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  actor_id: { type: DataTypes.INTEGER },
  actor_name: { type: DataTypes.STRING(100) },
  actor_role: { type: DataTypes.STRING(20) },
  method: { type: DataTypes.STRING(10) },
  path: { type: DataTypes.STRING(500) },
  module: { type: DataTypes.STRING(40) },
  action: { type: DataTypes.STRING(20) },   // view|create|edit|delete|approve|export|login…
  body: { type: DataTypes.TEXT },           // sanitized request body snapshot
  ip: { type: DataTypes.STRING(64) },
  // Written AFTER the handler finishes (services/audit.service):
  entity_type: { type: DataTypes.STRING(40) },   // path segment before the id (bookings, coupons…)
  entity_id: { type: DataTypes.STRING(64) },     // id/key taken from the path
  status_code: { type: DataTypes.INTEGER },      // HTTP status the request ended with
  outcome: { type: DataTypes.STRING(20) },       // success | rejected | failed | pending_approval
  before_value: { type: DataTypes.TEXT },        // changed fields before (JSON) — updates only
  after_value: { type: DataTypes.TEXT },         // changed fields after (JSON)
  user_agent: { type: DataTypes.STRING(255) },
}, {
  tableName: 'audit_logs',
  underscored: true,
  updatedAt: false,
  indexes: [{ fields: ['actor_id', 'created_at'] }, { fields: ['module'] }],
});

// ─── INVOICE COUNTER (financial-year sequential numbering) ───────────────────
// One row per financial year ("25-26") holding the last issued sequence. Used to
// mint GST-compliant sequential invoice numbers like GKM/25-26/000123.
const InvoiceCounter = sequelize.define('InvoiceCounter', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  financial_year: { type: DataTypes.STRING(10), allowNull: false },
  // ONL = automatic invoices (bookings/subscriptions/orders), OFF = manual/offline.
  channel: { type: DataTypes.ENUM('ONL', 'OFF'), allowNull: false, defaultValue: 'ONL' },
  last_seq: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
}, {
  tableName: 'invoice_counters',
  underscored: true,
  indexes: [{ unique: true, fields: ['financial_year', 'channel'], name: 'uniq_fy_channel' }],
});

// ─── ISSUED INVOICE NUMBERS ──────────────────────────────────────────────────
// Persists the invoice number assigned to a given entity so re-downloading an
// invoice always returns the SAME number (a tax invoice number must be stable).
const IssuedInvoice = sequelize.define('IssuedInvoice', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  entity_type: { type: DataTypes.ENUM('booking', 'subscription', 'order', 'manual', 'renewal'), allowNull: false },
  entity_id: { type: DataTypes.INTEGER, allowNull: false },
  invoice_number: { type: DataTypes.STRING(40), allowNull: false, unique: true },
  financial_year: { type: DataTypes.STRING(10), allowNull: false },
  channel: { type: DataTypes.ENUM('ONL', 'OFF'), allowNull: false, defaultValue: 'ONL' },
  seq: { type: DataTypes.INTEGER, allowNull: false },
}, {
  tableName: 'issued_invoices',
  underscored: true,
  indexes: [{ unique: true, fields: ['entity_type', 'entity_id'] }],
});

// ─── MANUAL INVOICE (admin-created, for offline customers) ───────────────────
// One row per admin-generated invoice. May be pure invoice-only (no booking) or
// linked to a Booking / Subscription the admin also created from the same form.
const ManualInvoice = sequelize.define('ManualInvoice', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  invoice_number: { type: DataTypes.STRING(30), unique: true, allowNull: false },
  // Whether the customer has actually paid — admin chooses on the form and it
  // prints on the PDF ('PAID' / 'PENDING'). Default 'paid' preserves the old behavior.
  payment_status: { type: DataTypes.ENUM('paid', 'pending'), defaultValue: 'paid' },
  // 'ondemand' | 'plan' | 'products' | 'makeover' — what was billed.
  // 'makeover' = Green Makeover: quoted custom-priced services (balcony/terrace
  // garden setup, lawn installation, landscape design…), priced like the other
  // service invoices (pre-GST lines, total × 1.18, inclusive override_total).
  invoice_type: { type: DataTypes.ENUM('ondemand', 'plan', 'products', 'makeover'), defaultValue: 'ondemand' },
  // What the admin did with it: invoice_only | booking | subscription.
  outcome: { type: DataTypes.ENUM('invoice_only', 'booking', 'subscription'), defaultValue: 'invoice_only' },
  plan_id: { type: DataTypes.INTEGER, references: { model: 'service_plans', key: 'id' } },
  // Snapshot of customer details from the form (offline customers may not be users).
  customer_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  customer_name: { type: DataTypes.STRING(100), allowNull: false },
  customer_phone: { type: DataTypes.STRING(15) },
  customer_email: { type: DataTypes.STRING(100) },
  // Customer's GSTIN for B2B bills — prints under Bill To so they can claim
  // input credit (same convention as billing_gstin on shop orders).
  customer_gstin: { type: DataTypes.STRING(20) },
  service_address: { type: DataTypes.TEXT },
  city: { type: DataTypes.STRING(100) },
  state: { type: DataTypes.STRING(100) },
  pincode: { type: DataTypes.STRING(10) },
  scheduled_date: { type: DataTypes.DATEONLY },
  scheduled_time: { type: DataTypes.TIME },
  // Admin-chosen invoice date — what prints as "Invoice Date" on the PDF and
  // shows in Invoice History. NULL = use created_at (the old behavior).
  invoice_date: { type: DataTypes.DATEONLY },
  plant_count: { type: DataTypes.INTEGER, defaultValue: 0 },
  notes: { type: DataTypes.TEXT },
  // Line items snapshot: [{ name, amount }] for services;
  // [{ product_id, name, amount, qty, gst_rate, hsn, unit }] for 'products'
  // (amount = GST-EXCLUSIVE unit price, shop convention).
  line_items: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
  // GST slab the admin chose for SERVICE invoices (0/5/12/18/28; 0 = No GST).
  // Ignored for 'products' — those carry per-line gst_rate in line_items.
  gst_rate: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 18 },
  // Services: GST-INCLUSIVE total (booking/subscription convention); the split is
  // derived from it (total / (1 + gst_rate/100)) exactly like the invoice service.
  // Products: GST-EXCLUSIVE subtotal + per-line GST added on top (shop convention).
  subtotal: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  gst_amount: { type: DataTypes.DECIMAL(10, 2), defaultValue: 0 },
  total_amount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  is_up: { type: DataTypes.BOOLEAN, defaultValue: true },
  // Links populated when the admin also created a real record.
  booking_id: { type: DataTypes.INTEGER, references: { model: 'bookings', key: 'id' } },
  subscription_id: { type: DataTypes.INTEGER, references: { model: 'subscriptions', key: 'id' } },
  created_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  // Void instead of delete: the GST invoice number stays issued (never reused)
  // and the row is excluded from revenue/totals.
  is_void: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  void_reason: { type: DataTypes.STRING(500) },
  voided_at: { type: DataTypes.DATE },
  voided_by: { type: DataTypes.INTEGER },
}, { tableName: 'manual_invoices' });

// ─── CUSTOM PANEL ROLES ───────────────────────────────────────────────────────
// Roles the Super Admin adds on top of the built-in ones. The key is what
// users.role holds; the permission row lives in the RBAC matrix (rbac_config)
// under the same key. Default-deny until the matrix grants something.
const PanelRole = sequelize.define('PanelRole', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  key: { type: DataTypes.STRING(30), allowNull: false, unique: true },
  label: { type: DataTypes.STRING(80), allowNull: false },
  description: { type: DataTypes.STRING(300) },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.INTEGER },
}, { tableName: 'panel_roles', underscored: true });

// ─── APPROVAL REQUESTS (maker-checker) ───────────────────────────────────────
// An action above its configured threshold is parked here instead of running;
// a DIFFERENT user holding the module's approve permission runs it. payload
// keeps the original request so the approved action replays it unchanged.
const ApprovalRequest = sequelize.define('ApprovalRequest', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  request_type: { type: DataTypes.STRING(40), allowNull: false },   // wallet_credit | payout_adjustment | coupon | expense
  module: { type: DataTypes.STRING(40), allowNull: false },          // RBAC module whose approve permission decides
  amount_paise: { type: DataTypes.BIGINT },
  value_percent: { type: DataTypes.DECIMAL(6, 2) },
  summary: { type: DataTypes.STRING(300) },
  payload: { type: DataTypes.JSON },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' }, // pending|approved|rejected|cancelled|failed
  reason: { type: DataTypes.STRING(500) },          // requester's note
  decision_note: { type: DataTypes.STRING(500) },   // approver's reason
  requested_by: { type: DataTypes.INTEGER, allowNull: false },
  requested_by_name: { type: DataTypes.STRING(100) },
  decided_by: { type: DataTypes.INTEGER },
  decided_by_name: { type: DataTypes.STRING(100) },
  decided_at: { type: DataTypes.DATE },
  executed_at: { type: DataTypes.DATE },
  result: { type: DataTypes.JSON },
  entity_type: { type: DataTypes.STRING(40) },
  entity_id: { type: DataTypes.INTEGER },
}, { tableName: 'approval_requests', underscored: true, indexes: [{ fields: ['status'] }, { fields: ['request_type'] }] });

// ─── EXPENSES & VENDOR BILLS (Accounts) ──────────────────────────────────────
// draft → submitted → approved/rejected (via approval_requests) → paid.
const Expense = sequelize.define('Expense', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  kind: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'expense' }, // expense | vendor_bill
  expense_date: { type: DataTypes.DATEONLY, allowNull: false },
  vendor: { type: DataTypes.STRING(150) },
  bill_number: { type: DataTypes.STRING(60) },
  category: { type: DataTypes.STRING(60), allowNull: false },
  description: { type: DataTypes.STRING(500) },
  amount_paise: { type: DataTypes.BIGINT, allowNull: false },      // pre-GST
  gst_paise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
  total_paise: { type: DataTypes.BIGINT, allowNull: false },
  vendor_gstin: { type: DataTypes.STRING(20) },
  attachment_url: { type: DataTypes.STRING(500) },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'draft' }, // draft|submitted|approved|rejected|paid
  approval_id: { type: DataTypes.INTEGER },
  paid_at: { type: DataTypes.DATE },
  payment_reference: { type: DataTypes.STRING(100) },
  created_by: { type: DataTypes.INTEGER },
  created_by_name: { type: DataTypes.STRING(100) },
  decided_by: { type: DataTypes.INTEGER },
  decision_note: { type: DataTypes.STRING(500) },
}, { tableName: 'expenses', underscored: true, indexes: [{ fields: ['status'] }, { fields: ['expense_date'] }] });

// ─── VISIT PHOTO ──────────────────────────────────────────────────────────────
// Geo/time-stamped photos taken by the gardener during a visit (field-service
// proof of work). 'before'/'after' also mirror into Booking.before_image /
// after_image so existing admin/customer displays keep working.
const VisitPhoto = sequelize.define('VisitPhoto', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  type: { type: DataTypes.ENUM('before', 'after', 'problem', 'health'), allowNull: false },
  url: { type: DataTypes.STRING(500), allowNull: false },
  latitude: { type: DataTypes.DECIMAL(10, 8) },
  longitude: { type: DataTypes.DECIMAL(11, 8) },
  taken_at: { type: DataTypes.DATE },
  // Visit report spec §7: caption, photographer role, capture metadata.
  caption: { type: DataTypes.STRING(300) },
  uploader_role: { type: DataTypes.STRING(20) },           // gardener | supervisor | admin
  uploaded_by: { type: DataTypes.INTEGER },
  capture_source: { type: DataTypes.STRING(20) },          // camera | gallery | unknown
  accuracy_m: { type: DataTypes.DECIMAL(8, 2) },
  // Admin override: hidden photos stay on record but leave the customer report.
  hidden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  hidden_by: { type: DataTypes.INTEGER },
  hidden_reason: { type: DataTypes.STRING(300) },
  hidden_at: { type: DataTypes.DATE }
}, { tableName: 'visit_photos', underscored: true });

// ─── PLANT HEALTH REPORT ──────────────────────────────────────────────────────
// Gardener's per-visit plant condition report. `conditions` is a JSON array of
// strings from: healthy, needs_attention, pest_attack, overwatering,
// underwatering, yellow_leaves, root_problem, fungus, plant_dying, repotting_required.
const PlantHealthReport = sequelize.define('PlantHealthReport', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  conditions: { type: DataTypes.JSON },
  remarks: { type: DataTypes.TEXT },
  photo_url: { type: DataTypes.STRING(500) }
}, { tableName: 'plant_health_reports', underscored: true });

// ─── SERVICE LEAD ─────────────────────────────────────────────────────────────
// Upsell opportunity spotted by the gardener in the field (repotting, new_plants,
// pots, vermicompost, pest_control, lawn_service, balcony_makeover,
// terrace_garden, plant_replacement, other). Admin/supervisor approves or rejects.
const ServiceLead = sequelize.define('ServiceLead', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, references: { model: 'bookings', key: 'id' } },
  customer_id: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  type: { type: DataTypes.STRING(50), allowNull: false },
  note: { type: DataTypes.TEXT },
  status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), defaultValue: 'pending' },
  reviewed_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  reviewed_at: { type: DataTypes.DATE }
}, { tableName: 'service_leads', underscored: true });

// ─── VISIT MATERIAL ───────────────────────────────────────────────────────────
// Materials the gardener used/needs on a visit (e.g. "Vermicompost", "2", "kg").
const VisitMaterial = sequelize.define('VisitMaterial', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  item: { type: DataTypes.STRING(100), allowNull: false },
  quantity: { type: DataTypes.STRING(50) },
  unit: { type: DataTypes.STRING(20) },
  // Visit report spec §5: compost/fertilizer service history
  material_type: { type: DataTypes.STRING(30) },        // compost | vermicompost | manure | fertilizer | pest_control | other
  next_due_date: { type: DataTypes.DATEONLY },          // next recommended application
  area_treated: { type: DataTypes.STRING(255) },        // plants/area treated (spec §5)
  note: { type: DataTypes.TEXT },                       // gardener note
  applied_at: { type: DataTypes.DATE },                 // application date/time (automatic)
  checklist_key: { type: DataTypes.STRING(60) },        // checklist item it details ("if Done" record)
  reminder_sent_at: { type: DataTypes.DATE }            // due-soon reminder sent
}, { tableName: 'visit_materials', underscored: true });

// ─── ATTENDANCE ───────────────────────────────────────────────────────────────
// One row per gardener per day — check-in/out with GPS and computed hours.
const Attendance = sequelize.define('Attendance', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  date: { type: DataTypes.DATEONLY, allowNull: false },
  checkin_at: { type: DataTypes.DATE },
  checkin_lat: { type: DataTypes.DECIMAL(10, 8) },
  checkin_lng: { type: DataTypes.DECIMAL(11, 8) },
  checkout_at: { type: DataTypes.DATE },
  checkout_lat: { type: DataTypes.DECIMAL(10, 8) },
  checkout_lng: { type: DataTypes.DECIMAL(11, 8) },
  hours: { type: DataTypes.DECIMAL(5, 2) },
  // Policy 12d / 12h: GPS quality, distance + lateness flags, ops corrections.
  checkin_accuracy_m: { type: DataTypes.DECIMAL(8, 2) },
  checkout_accuracy_m: { type: DataTypes.DECIMAL(8, 2) },
  checkin_mocked: { type: DataTypes.BOOLEAN },
  checkout_mocked: { type: DataTypes.BOOLEAN },
  checkin_distance_m: { type: DataTypes.INTEGER },      // to nearest job / start point
  late_minutes: { type: DataTypes.INTEGER },            // past shift_start + grace
  flags: { type: DataTypes.JSON },                      // ['far_checkin','late','mock_location','weak_gps','no_checkout_geo','missing_checkout','corrected']
  needs_review: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  original: { type: DataTypes.JSON },                   // the record as first captured, before any correction
  corrections: { type: DataTypes.JSON },                // [{at, by, by_name, reason, before, after}]
  corrected_by: { type: DataTypes.INTEGER },
  corrected_at: { type: DataTypes.DATE },
  checkout_reminder_sent_at: { type: DataTypes.DATE },
  missing_checkout_reported_at: { type: DataTypes.DATE }
}, {
  tableName: 'attendance',
  underscored: true,
  indexes: [{ unique: true, fields: ['gardener_id', 'date'], name: 'uniq_gardener_date_attendance' }]
});

// ─── LEAVE REQUEST ────────────────────────────────────────────────────────────
const LeaveRequest = sequelize.define('LeaveRequest', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  from_date: { type: DataTypes.DATEONLY, allowNull: false },
  to_date: { type: DataTypes.DATEONLY, allowNull: false },
  reason: { type: DataTypes.STRING(300) },
  status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), defaultValue: 'pending' },
  reviewed_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  reviewed_at: { type: DataTypes.DATE }
}, { tableName: 'leave_requests', underscored: true });

// ─── ESCALATION ───────────────────────────────────────────────────────────────
// Field problem raised by the gardener (customer_unavailable, access_problem,
// plant_emergency, accident_damage, material_required, customer_complaint,
// need_assistance) — routed to their supervisor + admins.
const Escalation = sequelize.define('Escalation', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, references: { model: 'bookings', key: 'id' } },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  type: { type: DataTypes.STRING(50), allowNull: false },
  note: { type: DataTypes.TEXT },
  photo_url: { type: DataTypes.STRING(500) },
  status: { type: DataTypes.ENUM('open', 'resolved'), defaultValue: 'open' },
  resolved_by: { type: DataTypes.INTEGER, references: { model: 'users', key: 'id' } },
  resolved_at: { type: DataTypes.DATE }
}, { tableName: 'escalations', underscored: true });

// ─── CHECKLIST TEMPLATE ───────────────────────────────────────────────────────
// One row per service type — the task checklist shown in the gardener app.
// `items` is a JSON array of { key, label, required: boolean }.
const ChecklistTemplate = sequelize.define('ChecklistTemplate', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  service_type: { type: DataTypes.ENUM('ondemand', 'subscription'), allowNull: false, unique: true },
  items: { type: DataTypes.JSON, allowNull: false, defaultValue: [] }
}, { tableName: 'checklist_templates', underscored: true });

// ─── VISIT REPORT META (Visit Report spec §4, §8, §9, §15) ────────────────────
// One row per visit for everything the report needs beyond the booking row:
// the overall plant-health category, gardener notes draft, GPS/KM results and
// quality flags, review / follow-up state, customer view + confirmation.
const VisitReport = sequelize.define('VisitReport', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false, unique: true },
  // excellent | good | needs_attention | pest_disease_suspected | critical | not_assessable
  plant_health_category: { type: DataTypes.STRING(30) },
  plant_health_note: { type: DataTypes.TEXT },
  plant_health_set_by: { type: DataTypes.INTEGER },
  plant_health_set_at: { type: DataTypes.DATE },
  gardener_notes: { type: DataTypes.TEXT },             // saved during the visit (completion copies into bookings.gardener_notes)
  // Visit start GPS (OTP verify) and end GPS accuracy.
  start_latitude: { type: DataTypes.DECIMAL(10, 8) },
  start_longitude: { type: DataTypes.DECIMAL(11, 8) },
  start_accuracy_m: { type: DataTypes.DECIMAL(8, 2) },
  end_accuracy_m: { type: DataTypes.DECIMAL(8, 2) },
  gps_events: { type: DataTypes.JSON },                 // [{at, status:'off'|'denied'|'on'|'weak', note}]
  // Computed at completion (and lazily for older visits).
  travel_km: { type: DataTypes.DECIMAL(8, 2) },         // en_route → arrival only
  service_km: { type: DataTypes.DECIMAL(8, 2) },        // movement during the service (info only)
  gps_status: { type: DataTypes.STRING(20) },           // ok | partial | unavailable
  flags: { type: DataTypes.JSON },                      // ['high_speed','gps_stale','long_idle','gps_unavailable','mock_location','abnormal_km','abnormal_duration','gallery_photo','customer_disputed', …]
  computed_at: { type: DataTypes.DATE },
  needs_review: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  review_reasons: { type: DataTypes.JSON },
  reviewed_by: { type: DataTypes.INTEGER },
  reviewed_at: { type: DataTypes.DATE },
  review_note: { type: DataTypes.TEXT },
  follow_up_required: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  follow_up_reason: { type: DataTypes.TEXT },
  follow_up_date: { type: DataTypes.DATEONLY },
  // Report lock: the report locks on completion; an admin reopen unlocks it.
  reopened_at: { type: DataTypes.DATE },
  reopened_by: { type: DataTypes.INTEGER },
  relocked_at: { type: DataTypes.DATE },
  customer_viewed_at: { type: DataTypes.DATE },
  customer_confirmation: { type: DataTypes.STRING(20) }, // confirmed | disputed (null = no response)
  customer_confirmation_note: { type: DataTypes.TEXT },
  customer_confirmed_at: { type: DataTypes.DATE }
}, { tableName: 'visit_reports', underscored: true });

// Every admin edit/override on a visit report (spec §11, §13 audit trail):
// who, when, what, before/after and why. Append-only.
const VisitReportAudit = sequelize.define('VisitReportAudit', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  entity: { type: DataTypes.STRING(30), allowNull: false },   // checklist | summary | plant_health | photo | material | health_report | report
  entity_id: { type: DataTypes.INTEGER },
  action: { type: DataTypes.STRING(20), allowNull: false },   // edit | hide | unhide | delete | create | reopen | lock | review
  before_value: { type: DataTypes.JSON },
  after_value: { type: DataTypes.JSON },
  reason: { type: DataTypes.TEXT },
  actor_id: { type: DataTypes.INTEGER },
  actor_name: { type: DataTypes.STRING(100) },
  actor_role: { type: DataTypes.STRING(20) }
}, { tableName: 'visit_report_audits', underscored: true, updatedAt: false, indexes: [{ fields: ['booking_id'] }] });

// Checklist version history: every save (gardener or admin) appends a row.
const VisitChecklistVersion = sequelize.define('VisitChecklistVersion', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  booking_id: { type: DataTypes.INTEGER, allowNull: false },
  version: { type: DataTypes.INTEGER, allowNull: false },
  items: { type: DataTypes.JSON },
  next_action: { type: DataTypes.STRING(255) },
  next_action_date: { type: DataTypes.DATEONLY },
  saved_by: { type: DataTypes.INTEGER },
  saved_role: { type: DataTypes.STRING(20) },
  reason: { type: DataTypes.TEXT }
}, { tableName: 'visit_checklist_versions', underscored: true, updatedAt: false, indexes: [{ fields: ['booking_id', 'version'] }] });

// Ops follow-up task (spec §11/§12): low ratings, converted customer
// requests, disputes, follow-ups, missing check-outs. source_key makes
// automatic creation idempotent.
const OpsTask = sequelize.define('OpsTask', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  type: { type: DataTypes.STRING(30), allowNull: false },     // low_rating | customer_request | follow_up | visit_dispute | visit_review | missing_checkout
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'open' }, // open | in_progress | done | cancelled
  title: { type: DataTypes.STRING(200), allowNull: false },
  description: { type: DataTypes.TEXT },
  booking_id: { type: DataTypes.INTEGER },
  customer_id: { type: DataTypes.INTEGER },
  gardener_id: { type: DataTypes.INTEGER },
  customer_request_id: { type: DataTypes.INTEGER },
  attendance_id: { type: DataTypes.INTEGER },
  due_date: { type: DataTypes.DATEONLY },
  assigned_to: { type: DataTypes.INTEGER },
  created_by: { type: DataTypes.INTEGER },                     // null = system
  resolved_by: { type: DataTypes.INTEGER },
  resolved_at: { type: DataTypes.DATE },
  resolution_note: { type: DataTypes.TEXT },
  source_key: { type: DataTypes.STRING(80), unique: true }
}, { tableName: 'ops_tasks', underscored: true, indexes: [{ fields: ['status'] }, { fields: ['type'] }] });

// Gardener tool request (spec §20.4): saved and tracked through approval and
// fulfilment (fulfilment issues an asset → allocation).
const AssetRequest = sequelize.define('AssetRequest', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  gardener_id: { type: DataTypes.INTEGER, allowNull: false },
  category: { type: DataTypes.STRING(60) },
  note: { type: DataTypes.TEXT, allowNull: false },
  replaces_allocation_id: { type: DataTypes.INTEGER },        // a replacement for a tool they hold
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' }, // pending | approved | rejected | fulfilled
  reviewed_by: { type: DataTypes.INTEGER },
  reviewed_at: { type: DataTypes.DATE },
  review_note: { type: DataTypes.TEXT },
  fulfilled_allocation_id: { type: DataTypes.INTEGER },
  fulfilled_at: { type: DataTypes.DATE }
}, { tableName: 'asset_requests', underscored: true });

// ─── ASSOCIATIONS ─────────────────────────────────────────────────────────────
Tip.belongsTo(TipPayout, { foreignKey: 'payout_id', as: 'payout' });
TipPayout.hasMany(Tip, { foreignKey: 'payout_id', as: 'allocations' });
TipPayout.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
TipAudit.belongsTo(User, { foreignKey: 'actor_id', as: 'actor' });
Tip.hasMany(TipAudit, { foreignKey: 'tip_id', as: 'audits' });

// Wallet ledger
WalletCredit.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
WalletDebit.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

Product.belongsTo(ProductCategory, { foreignKey: 'category_id', as: 'category' });
ProductCategory.hasMany(Product, { foreignKey: 'category_id', as: 'products' });

Order.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
Order.hasMany(OrderItem, { foreignKey: 'order_id', as: 'items' });
OrderItem.belongsTo(Order, { foreignKey: 'order_id', as: 'order' });
OrderItem.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });

Wishlist.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
Wishlist.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(Wishlist, { foreignKey: 'user_id', as: 'wishlists' });

GardenerProfile.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
GardenerProfile.belongsTo(User, { foreignKey: 'supervisor_id', as: 'supervisor' });
User.hasOne(GardenerProfile, { foreignKey: 'user_id', as: 'gardenerProfile' });
User.hasMany(GardenerProfile, { foreignKey: 'supervisor_id', as: 'team' });

Booking.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
Booking.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Booking.belongsTo(Subscription, { foreignKey: 'subscription_id', as: 'subscription' });
Booking.belongsTo(ServiceZone, { foreignKey: 'zone_id', as: 'zone' });
Booking.hasMany(BookingTracking, { foreignKey: 'booking_id', as: 'tracking' });
Booking.hasMany(DispatchOffer, { foreignKey: 'booking_id', as: 'dispatchOffers' });
DispatchOffer.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
DispatchOffer.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Booking.hasMany(ContactAttempt, { foreignKey: 'booking_id', as: 'contactAttempts', constraints: false });
GardenerNoShow.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking', constraints: false });
GardenerNoShow.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
GardenerEarning.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
GardenerEarning.belongsTo(GardenerStatement, { foreignKey: 'statement_id', as: 'statement' });
GardenerStatement.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
GardenerStatement.hasMany(GardenerEarning, { foreignKey: 'statement_id', as: 'entries' });
GardenerReferral.belongsTo(User, { foreignKey: 'referrer_id', as: 'referrer' });
GardenerReferral.belongsTo(User, { foreignKey: 'referred_id', as: 'referred' });
VisitChecklistResponse.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
Booking.hasOne(VisitChecklistResponse, { foreignKey: 'booking_id', as: 'checklistResponse' });
CustomerRequest.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
CustomerRequest.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
Booking.hasMany(CustomerRequest, { foreignKey: 'booking_id', as: 'customerRequests' });
Asset.hasMany(AssetAllocation, { foreignKey: 'asset_id', as: 'allocations' });
AssetAllocation.belongsTo(Asset, { foreignKey: 'asset_id', as: 'asset' });
AssetAllocation.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Asset.hasMany(AssetEvent, { foreignKey: 'asset_id', as: 'events' });
AssetEvent.belongsTo(User, { foreignKey: 'actor_id', as: 'actor' });
Asset.hasMany(AssetMaintenance, { foreignKey: 'asset_id', as: 'maintenance' });
Booking.hasOne(VisitReport, { foreignKey: 'booking_id', as: 'visitReport', constraints: false });
VisitReport.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking', constraints: false });
OpsTask.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking', constraints: false });
OpsTask.belongsTo(User, { foreignKey: 'customer_id', as: 'customer', constraints: false });
OpsTask.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
AssetRequest.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });

Subscription.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
Subscription.belongsTo(ServicePlan, { foreignKey: 'plan_id', as: 'plan' });
Subscription.belongsTo(User, { foreignKey: 'preferred_gardener_id', as: 'gardener' });
Subscription.hasMany(Booking, { foreignKey: 'subscription_id', as: 'bookings' });
Subscription.hasMany(SubscriptionRenewal, { foreignKey: 'subscription_id', as: 'renewals', constraints: false });
SubscriptionRenewal.belongsTo(Subscription, { foreignKey: 'subscription_id', as: 'subscription', constraints: false });
SubscriptionRenewal.belongsTo(User, { foreignKey: 'customer_id', as: 'customer', constraints: false });
AutopayMandate.belongsTo(User, { foreignKey: 'user_id', as: 'user', constraints: false });

GardenerZone.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
GardenerZone.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
User.hasMany(GardenerZone, { foreignKey: 'gardener_id', as: 'assignedGeofences' });
Geofence.hasMany(GardenerZone, { foreignKey: 'geofence_id', as: 'gardenerAssignments' });

RewardPenalty.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Notification.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

// Payment associations
Payment.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
Payment.belongsTo(Booking, { foreignKey: 'booking_id', as: 'bookingRef' });
Payment.belongsTo(Subscription, { foreignKey: 'subscription_id', as: 'subscriptionRef' });

// Blog associations
Blog.belongsTo(User, { foreignKey: 'author_id', as: 'author' });

// Complaint associations
Complaint.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
Complaint.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Complaint.belongsTo(User, { foreignKey: 'assigned_to', as: 'assignedTo' });
Complaint.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
Complaint.belongsTo(ComplaintDepartment, { foreignKey: 'department_id', as: 'department' });
Complaint.hasMany(ComplaintComment, { foreignKey: 'complaint_id', as: 'comments' });
Complaint.hasMany(ComplaintAttachment, { foreignKey: 'complaint_id', as: 'attachments' });
Complaint.hasMany(ComplaintStatusHistory, { foreignKey: 'complaint_id', as: 'history' });
ComplaintComment.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
ComplaintComment.belongsTo(Complaint, { foreignKey: 'complaint_id', as: 'complaint' });
ComplaintComment.hasMany(ComplaintAttachment, { foreignKey: 'comment_id', as: 'attachments' });
ComplaintAttachment.belongsTo(User, { foreignKey: 'uploaded_by', as: 'uploader' });
ComplaintAttachment.belongsTo(ComplaintComment, { foreignKey: 'comment_id', as: 'comment' });
ComplaintStatusHistory.belongsTo(User, { foreignKey: 'changed_by', as: 'changedBy' });

SLABreach.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
SLABreach.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
BookingAddOn.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
BookingAddOn.belongsTo(AddOnService, { foreignKey: 'addon_id', as: 'addon' });
Booking.hasMany(BookingAddOn, { foreignKey: 'booking_id', as: 'addons' });
BookingProduct.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking', constraints: false });
BookingProduct.belongsTo(Product, { foreignKey: 'product_id', as: 'product', constraints: false });
Booking.hasMany(BookingProduct, { foreignKey: 'booking_id', as: 'products', constraints: false });
ZonePincode.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'zone', constraints: false });

BookingTimeAddon.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
BookingTimeAddon.belongsTo(User, { foreignKey: 'requested_by', as: 'requester' });
Booking.hasMany(BookingTimeAddon, { foreignKey: 'booking_id', as: 'timeAddons' });
BookingExtra.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
Booking.hasMany(BookingExtra, { foreignKey: 'booking_id', as: 'visitExtras' });

PlantIdentification.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
User.hasMany(PlantIdentification, { foreignKey: 'user_id', as: 'plantIdentifications' });

User.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
User.belongsTo(ServiceZone, { foreignKey: 'service_zone_id', as: 'serviceZone' });

Booking.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofenceRef' });
Subscription.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofenceRef' });
Order.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofenceRef' });

// BookingLog associations
BookingLog.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
BookingLog.belongsTo(User, { foreignKey: 'actor_id', as: 'actor' });
Booking.hasMany(BookingLog, { foreignKey: 'booking_id', as: 'logs' });

// WithdrawalRequest associations
WithdrawalRequest.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
WithdrawalRequest.belongsTo(User, { foreignKey: 'processed_by', as: 'processor' });

// Review associations
Review.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
Review.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Review.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });

// Tip associations
Tip.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
Tip.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
Tip.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });

Review.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
Tip.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
Complaint.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
Payment.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
PlantIdentification.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });
// ─── USER ADDRESS ────────────────────────────────────────────────────────────
const UserAddress = sequelize.define('UserAddress', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
  label: { type: DataTypes.STRING(50), defaultValue: 'Home' }, // Home, Office, etc.
  flat_no: { type: DataTypes.STRING(100) },
  building: { type: DataTypes.STRING(255) },
  area: { type: DataTypes.TEXT },
  landmark: { type: DataTypes.STRING(255) },
  city: { type: DataTypes.STRING(100) },
  state: { type: DataTypes.STRING(100) },
  pincode: { type: DataTypes.STRING(15) },
  latitude: { type: DataTypes.DECIMAL(10, 8), allowNull: false },
  longitude: { type: DataTypes.DECIMAL(11, 8), allowNull: false },
  is_default: { type: DataTypes.BOOLEAN, defaultValue: false }
}, { tableName: 'user_addresses', underscored: true });

// ... existing code ...
ContactMessage.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'geofence' });

GardenerDocument.belongsTo(User, { foreignKey: 'user_id', as: 'gardener' });
User.hasMany(GardenerDocument, { foreignKey: 'user_id', as: 'documents' });

User.hasMany(UserAddress, { foreignKey: 'user_id', as: 'addresses' });
UserAddress.belongsTo(User, { foreignKey: 'user_id', as: 'user' });

// ProductZonePrice associations
ProductZonePrice.belongsTo(Product, { foreignKey: 'product_id', as: 'product' });
ProductZonePrice.belongsTo(Geofence, { foreignKey: 'geofence_id', as: 'zone' });
Product.hasMany(ProductZonePrice, { foreignKey: 'product_id', as: 'zonePrices' });
Geofence.hasMany(ProductZonePrice, { foreignKey: 'geofence_id', as: 'productPrices' });

// Field-service associations
VisitPhoto.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
VisitPhoto.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Booking.hasMany(VisitPhoto, { foreignKey: 'booking_id', as: 'visitPhotos' });

PlantHealthReport.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
PlantHealthReport.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Booking.hasMany(PlantHealthReport, { foreignKey: 'booking_id', as: 'healthReports' });

ServiceLead.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
ServiceLead.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
ServiceLead.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
ServiceLead.belongsTo(User, { foreignKey: 'reviewed_by', as: 'reviewer' });

VisitMaterial.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
VisitMaterial.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Booking.hasMany(VisitMaterial, { foreignKey: 'booking_id', as: 'materials' });

Attendance.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });

LeaveRequest.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
LeaveRequest.belongsTo(User, { foreignKey: 'reviewed_by', as: 'reviewer' });

Escalation.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
Escalation.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener' });
Escalation.belongsTo(User, { foreignKey: 'resolved_by', as: 'resolver' });

ManualInvoice.belongsTo(User, { foreignKey: 'customer_id', as: 'customer' });
ManualInvoice.belongsTo(User, { foreignKey: 'created_by', as: 'creator' });
ManualInvoice.belongsTo(ServicePlan, { foreignKey: 'plan_id', as: 'plan' });
ManualInvoice.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking' });
ManualInvoice.belongsTo(Subscription, { foreignKey: 'subscription_id', as: 'subscription' });

RatingAppeal.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
RatingAppeal.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking', constraints: false });
RatingAppeal.belongsTo(GardenerStatement, { foreignKey: 'statement_id', as: 'statement', constraints: false });
RatingWarning.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
ModelSwitchRequest.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });

// Gardener pay: day outcomes, overtime/petrol claims, pay events, misconduct.
const gardenerPayModels = require('./gardenerPay.models')(sequelize, DataTypes, { User, Booking });

module.exports = {
  ...gardenerPayModels,
  PanelRole,
  ApprovalRequest,
  Expense,
  ModelSwitchRequest,
  RatingWarning,
  RatingAppeal,
  SubscriptionRenewal,
  AutopayMandate,
  DispatchOffer,
  VisitChecklistResponse,
  CustomerRequest,
  Asset,
  AssetAllocation,
  AssetEvent,
  AssetMaintenance,
  GardenerEarning,
  GardenerStatement,
  GardenerReferral,
  ManualInvoice,
  InvoiceCounter,
  IssuedInvoice,
  Product,
  ProductCategory,
  Order,
  OrderItem,
  AddOnService,
  BookingAddOn,
  BookingProduct,
  ZonePincode,
  HsnMaster,
  BookingTimeAddon,
  BookingExtra,
  SLAConfig,
  SLABreach,
  Complaint,
  ComplaintDepartment,
  ComplaintComment,
  ComplaintAttachment,
  ComplaintStatusHistory,
  PriceHikeSchedule,
  Geofence,
  sequelize,
  User,
  GardenerProfile,
  ServiceZone,
  GardenerZone,
  ServicePlan,
  Subscription,
  Booking,
  BookingTracking,
  Notification,
  RewardPenalty,
  PlantIdentification,
  Blog,
  CityPage,
  Payment,
  PriceHikeLog,
  Tagline,
  Banner,
  GardenerConsent,
  GardenerFeeLedger,
  Tag,
  Faq,
  BookingLog,
  WithdrawalRequest,
  Review,
  Tip,
  ProductZonePrice,
  ContactMessage,
  SystemSetting,
  Surcharge,
  PricingAudit,
  Tip, TipPayout, TipAudit,
  WalletCredit, WalletDebit, Lead, LeadActivity, AuditLog, ManualPlan, ManualPlanVisit, StaffAttendance,
  UserAddress,
  GardenerDocument,
  Coupon,
  VisitorIp,
  Wishlist,
  VisitPhoto,
  PlantHealthReport,
  ServiceLead,
  VisitMaterial,
  Attendance,
  LeaveRequest,
  Escalation,
  ChecklistTemplate,
  VisitReport,
  VisitReportAudit,
  VisitChecklistVersion,
  OpsTask,
  AssetRequest,
  ContactAttempt,
  GardenerNoShow
};

// Gardener onboarding: phone OTPs, Terms versions, kit issue, fee refunds,
// exits & settlement, grievances, SOS, status events.
Object.assign(module.exports, require('./gardenerOnboarding.models')(sequelize, DataTypes, { User }));

