// ─── GARDENER ONBOARDING, T&C, KIT, EXIT, SAFETY & GRIEVANCES ────────────────
// Gardener Policy v1.1 §3, §6, §11, §12a, §12h and the Onboarding Pack (Terms,
// Part B acceptance, §14 safety, §19 grievances). Kept in their own file so
// these tables can evolve without touching the big models/index.js. Every
// table here is NEW (created by sync()), so no ensureSchema ALTERs are needed
// for them. Money is integer paise.
module.exports = (sequelize, DataTypes, { User }) => {
  // ── Phone OTPs that are not logins ────────────────────────────────────────
  // purpose: gardener_register (phone check before an account exists) |
  // tnc_sign (the OTP e-signature on the Terms, Onboarding Pack part B).
  // The code is stored hashed; `reference` is what the app echoes back and
  // what the consent row keeps as its otp_reference.
  const PhoneOtp = sequelize.define('PhoneOtp', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    phone: { type: DataTypes.STRING(15), allowNull: false },
    purpose: { type: DataTypes.STRING(30), allowNull: false },
    user_id: { type: DataTypes.INTEGER },
    reference: { type: DataTypes.STRING(40), allowNull: false, unique: true },
    otp_hash: { type: DataTypes.STRING(64), allowNull: false },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    verified_at: { type: DataTypes.DATE },
    consumed_at: { type: DataTypes.DATE },
    ip: { type: DataTypes.STRING(64) },
  }, { tableName: 'phone_otps', underscored: true, indexes: [{ fields: ['phone', 'purpose'] }] });

  // ── Terms text, versioned per language (Onboarding Pack Part A + Annexure B)
  // A version is editable while it is a draft; publishing it makes it the
  // policy's tnc_version, and every gardener must accept it again (Terms §21).
  const GardenerTncDocument = sequelize.define('GardenerTncDocument', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    version: { type: DataTypes.STRING(20), allowNull: false },
    language: { type: DataTypes.STRING(5), allowNull: false },          // en | hi
    title: { type: DataTypes.STRING(200), allowNull: false },
    // [{ heading, body }] — sections in order; the app renders them and
    // requires a scroll to the end before the tick boxes unlock.
    sections: { type: DataTypes.JSON, allowNull: false },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'draft' }, // draft | published
    published_at: { type: DataTypes.DATE },
    updated_by: { type: DataTypes.INTEGER },
  }, { tableName: 'gardener_tnc_documents', underscored: true, indexes: [{ unique: true, fields: ['version', 'language'] }] });

  // ── Registration-fee kit issue (policy 6.1 / 6.2) ─────────────────────────
  // One per gardener. Its date drives the 6.2 refund window (full refund if
  // the kit is not issued within fees.kit_issue_days of payment).
  const GardenerKitIssue = sequelize.define('GardenerKitIssue', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false, unique: true },
    items: { type: DataTypes.JSON, allowNull: false },                 // [{ item, qty }]
    issued_at: { type: DataTypes.DATE, allowNull: false },
    issued_by: { type: DataTypes.INTEGER },
    issued_by_name: { type: DataTypes.STRING(100) },
    notes: { type: DataTypes.TEXT },
    acknowledged_at: { type: DataTypes.DATE },                         // gardener confirmed receipt in the app
    ack_device: { type: DataTypes.STRING(200) },
    ack_ip: { type: DataTypes.STRING(64) },
  }, { tableName: 'gardener_kit_issues', underscored: true });

  // ── Registration-fee refund requests (policy 6.2) ─────────────────────────
  // reason_code: company_rejected | withdrew_before_kit | kit_not_issued_in_time
  // `eligible` is the server's 6.2 check at request time; an approved request
  // writes a 'refund' row to gardener_fee_ledger (ledger_entry_id).
  const GardenerFeeRefund = sequelize.define('GardenerFeeRefund', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    reason_code: { type: DataTypes.STRING(30), allowNull: false },
    note: { type: DataTypes.TEXT },
    requested_by: { type: DataTypes.INTEGER },
    requested_role: { type: DataTypes.STRING(20) },
    eligible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    eligibility_note: { type: DataTypes.STRING(255) },
    amount_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'pending' }, // pending | approved | rejected
    decided_by: { type: DataTypes.INTEGER },
    decided_at: { type: DataTypes.DATE },
    decision_note: { type: DataTypes.TEXT },
    override: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    ledger_entry_id: { type: DataTypes.INTEGER },
    exit_id: { type: DataTypes.INTEGER },
  }, { tableName: 'gardener_fee_refunds', underscored: true });

  // ── Exit & final settlement (policy §3 notice, 6.4 tool return, 11.3) ─────
  // exit_type: resignation (gardener, notice by model) | company_exit (ops,
  // notice by model) | termination (proven misconduct after a hearing, 11.3).
  // status: scheduled → exited → settled; or cancelled before the exit date.
  const GardenerExit = sequelize.define('GardenerExit', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    exit_type: { type: DataTypes.STRING(20), allowNull: false },
    reason: { type: DataTypes.TEXT },
    hearing_notes: { type: DataTypes.TEXT },
    engagement_model: { type: DataTypes.STRING(20) },
    notice_days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    notice_waived: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    requested_at: { type: DataTypes.DATE, allowNull: false },
    exit_date: { type: DataTypes.DATEONLY, allowNull: false },          // last working day (IST); EXITED from the next run on/after it
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'scheduled' },
    initiated_by: { type: DataTypes.INTEGER },
    initiated_role: { type: DataTypes.STRING(20) },
    exited_at: { type: DataTypes.DATE },
    offers_revoked: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    jobs_released: { type: DataTypes.JSON },                           // [{ booking_id, booking_number, scheduled_date, action }]
    // Settlement
    settlement_status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'pending' }, // pending | blocked | settled
    settlement_block_reason: { type: DataTypes.STRING(255) },
    outstanding_assets: { type: DataTypes.JSON },
    final_statement_id: { type: DataTypes.INTEGER },
    final_earnings_paise: { type: DataTypes.INTEGER },
    fee_refund_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    settlement_total_paise: { type: DataTypes.INTEGER },
    settlement: { type: DataTypes.JSON },                              // full breakdown snapshot
    settled_by: { type: DataTypes.INTEGER },
    settled_at: { type: DataTypes.DATE },
    cancelled_by: { type: DataTypes.INTEGER },
    cancelled_at: { type: DataTypes.DATE },
    history: { type: DataTypes.JSON },                                 // [{ at, by, role, action, note }]
  }, { tableName: 'gardener_exits', underscored: true, indexes: [{ fields: ['gardener_id'] }, { fields: ['status', 'exit_date'] }] });

  // ── Gardener grievances (Terms §19, policy 11.6) ──────────────────────────
  // level: ops → grievance_officer (the gardener may escalate); acknowledge
  // within grievance_ack_hours, resolve within grievance_resolve_days.
  const GardenerGrievance = sequelize.define('GardenerGrievance', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    ticket_no: { type: DataTypes.STRING(30), unique: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    category: { type: DataTypes.STRING(30), allowNull: false },
    subject: { type: DataTypes.STRING(200), allowNull: false },
    description: { type: DataTypes.TEXT, allowNull: false },
    booking_id: { type: DataTypes.INTEGER },
    status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'open' }, // open | acknowledged | in_progress | resolved | closed
    level: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'ops' },
    ack_due_at: { type: DataTypes.DATE },
    resolve_due_at: { type: DataTypes.DATE },
    acknowledged_at: { type: DataTypes.DATE },
    resolved_at: { type: DataTypes.DATE },
    resolution: { type: DataTypes.TEXT },
    assigned_to: { type: DataTypes.INTEGER },
    messages: { type: DataTypes.JSON },                                // [{ at, by, role, name, message }]
    overdue_alerted_at: { type: DataTypes.DATE },
  }, { tableName: 'gardener_grievances', underscored: true, indexes: [{ fields: ['gardener_id'] }, { fields: ['status'] }] });

  // ── One-tap SOS (Terms §14) — usable on or off a job ──────────────────────
  const GardenerSosAlert = sequelize.define('GardenerSosAlert', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    booking_id: { type: DataTypes.INTEGER },
    latitude: { type: DataTypes.DECIMAL(10, 8) },
    longitude: { type: DataTypes.DECIMAL(11, 8) },
    accuracy_m: { type: DataTypes.INTEGER },
    note: { type: DataTypes.TEXT },
    status: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'open' }, // open | acknowledged | resolved
    acknowledged_by: { type: DataTypes.INTEGER },
    acknowledged_at: { type: DataTypes.DATE },
    resolved_by: { type: DataTypes.INTEGER },
    resolved_at: { type: DataTypes.DATE },
    resolution_note: { type: DataTypes.TEXT },
  }, { tableName: 'gardener_sos_alerts', underscored: true, indexes: [{ fields: ['status'] }] });

  // ── Engagement status changes (policy 12g.2/12g.3: who, old, new, reason) ──
  // Append-only. override=true marks a Super Admin activation that skipped
  // unmet onboarding conditions (listed in `missing`).
  const GardenerStatusEvent = sequelize.define('GardenerStatusEvent', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    from_status: { type: DataTypes.STRING(12) },
    to_status: { type: DataTypes.STRING(12) },
    reason: { type: DataTypes.TEXT },
    override: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    missing: { type: DataTypes.JSON },
    actor_id: { type: DataTypes.INTEGER },
    actor_name: { type: DataTypes.STRING(100) },
    actor_role: { type: DataTypes.STRING(20) },
    source: { type: DataTypes.STRING(30) },                            // admin | exit | system
  }, { tableName: 'gardener_status_events', underscored: true, updatedAt: false, indexes: [{ fields: ['gardener_id'] }] });

  GardenerExit.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
  GardenerGrievance.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
  GardenerSosAlert.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
  GardenerFeeRefund.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });
  GardenerKitIssue.belongsTo(User, { foreignKey: 'gardener_id', as: 'gardener', constraints: false });

  return {
    PhoneOtp, GardenerTncDocument, GardenerKitIssue, GardenerFeeRefund,
    GardenerExit, GardenerGrievance, GardenerSosAlert, GardenerStatusEvent,
  };
};
