// ─── GARDENER PAY: claims, day outcomes, pay events, misconduct ──────────────
// Gardener Policy v1.1 §4, §7, §9, §12d. Kept in their own file so the pay
// tables can evolve without touching the big models/index.js. All money is
// integer paise. Every table here is NEW (created by sync()), so no
// ensureSchema ALTERs are needed for them.
module.exports = (sequelize, DataTypes, { User, Booking }) => {
  // ── Model C day outcome (rule 4.3.4 / 4.4 / 12f) ──────────────────────────
  // One row per day-based gardener per day worked: the inputs to the
  // "successful day" test and its result. Recomputed whenever the day changes
  // (check-out, a job completes, ops override, misconduct recorded).
  //   outcome: successful | partial | open (day still running)
  //          | needs_review (no check-out, can't be decided — ops sets it)
  //          | absent (no check-in)
  const GardenerDayOutcome = sequelize.define('GardenerDayOutcome', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    attendance_id: { type: DataTypes.INTEGER },
    selected: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    on_time: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    stayed_full: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    jobs_assigned: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    jobs_done: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    last_job_end_at: { type: DataTypes.DATE },
    worked_minutes: { type: DataTypes.INTEGER },
    misconduct: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    outcome: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'open' },
    reason: { type: DataTypes.STRING(40) },          // why not successful: late | left_early | not_selected | misconduct | missing_checkout
    amount_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    // Ops decision (12g.2: decide corrections with a reason). 'successful'
    // approves a late arrival / early leave; 'partial' pays worked hours.
    ops_override: { type: DataTypes.STRING(12) },
    override_hours: { type: DataTypes.DECIMAL(4, 2) },
    override_reason: { type: DataTypes.STRING(255) },
    overridden_by: { type: DataTypes.INTEGER },
    overridden_at: { type: DataTypes.DATE },
    review_alerted_at: { type: DataTypes.DATE },
  }, {
    tableName: 'gardener_day_outcomes',
    underscored: true,
    indexes: [
      { unique: true, fields: ['gardener_id', 'date'], name: 'uniq_gardener_day_outcome' },
      { fields: ['outcome'] },
    ],
  });

  // ── Overtime claim (4.3.6, 12d.2–3) ───────────────────────────────────────
  // Raised automatically when a day-based gardener's LAST job of the day ends
  // after shift end. Paid only once ops approves; counted in completed blocks.
  const OvertimeClaim = sequelize.define('OvertimeClaim', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    attendance_id: { type: DataTypes.INTEGER },
    last_booking_id: { type: DataTypes.INTEGER },
    last_job_end_at: { type: DataTypes.DATE },
    claimed_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    claimed_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), allowNull: false, defaultValue: 'pending' },
    approved_minutes: { type: DataTypes.INTEGER },
    approved_paise: { type: DataTypes.INTEGER },
    decided_by: { type: DataTypes.INTEGER },
    decided_by_name: { type: DataTypes.STRING(100) },
    decision_reason: { type: DataTypes.STRING(500) },
    decided_at: { type: DataTypes.DATE },
    due_at: { type: DataTypes.DATE },                // 2 working days to review
    escalated_on: { type: DataTypes.DATEONLY },
    earning_id: { type: DataTypes.INTEGER },
  }, {
    tableName: 'overtime_claims',
    underscored: true,
    indexes: [
      { unique: true, fields: ['gardener_id', 'date'], name: 'uniq_overtime_claim_day' },
      { fields: ['status'] },
    ],
  });

  // ── Petrol reimbursement claim (4.1.2 A, 4.3.7 C; none for B) ─────────────
  const PetrolClaim = sequelize.define('PetrolClaim', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    claim_date: { type: DataTypes.DATEONLY, allowNull: false },
    km: { type: DataTypes.DECIMAL(7, 2) },
    amount_paise: { type: DataTypes.INTEGER, allowNull: false },
    receipt_url: { type: DataTypes.STRING(500) },
    notes: { type: DataTypes.STRING(500) },
    status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), allowNull: false, defaultValue: 'pending' },
    approved_paise: { type: DataTypes.INTEGER },
    decided_by: { type: DataTypes.INTEGER },
    decided_by_name: { type: DataTypes.STRING(100) },
    decision_reason: { type: DataTypes.STRING(500) },
    decided_at: { type: DataTypes.DATE },
    earning_id: { type: DataTypes.INTEGER },
  }, {
    tableName: 'petrol_claims',
    underscored: true,
    indexes: [{ fields: ['gardener_id', 'claim_date'] }, { fields: ['status'] }],
  });

  // ── Pay events recorded by ops (4.2.2, 4.4) ───────────────────────────────
  //   refund          booking refund to the customer → B job share re-based to
  //                   35% of the amount retained (excess recovered next cycle)
  //   no_show_charge  charge collected after a customer no-show → B gets 35%
  //   compost_return  compost returned → 10% commission reversed
  //   partner_sale    partner-product sale credited to a gardener → B gets 5%
  //   compost_sale    compost sold outside a booking → 10% (all models)
  const GardenerPayEvent = sequelize.define('GardenerPayEvent', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    kind: { type: DataTypes.STRING(20), allowNull: false },
    booking_id: { type: DataTypes.INTEGER },
    sale_event_id: { type: DataTypes.INTEGER },      // compost_return of an off-booking compost_sale
    value_paise: { type: DataTypes.INTEGER, allowNull: false },   // refunded / collected / returned / sold value (pre-GST)
    event_date: { type: DataTypes.DATEONLY, allowNull: false },
    product_name: { type: DataTypes.STRING(200) },
    reference: { type: DataTypes.STRING(100) },
    reason: { type: DataTypes.STRING(500) },
    company_error: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    engagement_model: { type: DataTypes.STRING(20) },
    earning_paise: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },  // ledger effect (signed)
    earning_id: { type: DataTypes.INTEGER },
    created_by: { type: DataTypes.INTEGER },
    created_by_name: { type: DataTypes.STRING(100) },
  }, {
    tableName: 'gardener_pay_events',
    underscored: true,
    indexes: [{ fields: ['gardener_id'] }, { fields: ['booking_id'] }, { fields: ['kind'] }],
  });

  // ── Upheld misconduct (4.3.4, 7.3) ────────────────────────────────────────
  // A day with upheld misconduct is not a successful day; a month with one is
  // not a successful month for referral milestones.
  const GardenerMisconduct = sequelize.define('GardenerMisconduct', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    gardener_id: { type: DataTypes.INTEGER, allowNull: false },
    incident_date: { type: DataTypes.DATEONLY, allowNull: false },
    booking_id: { type: DataTypes.INTEGER },
    category: { type: DataTypes.STRING(40) },
    description: { type: DataTypes.TEXT, allowNull: false },
    status: { type: DataTypes.ENUM('upheld', 'withdrawn'), allowNull: false, defaultValue: 'upheld' },
    recorded_by: { type: DataTypes.INTEGER },
    recorded_by_name: { type: DataTypes.STRING(100) },
    withdrawn_reason: { type: DataTypes.STRING(500) },
    withdrawn_by: { type: DataTypes.INTEGER },
    withdrawn_at: { type: DataTypes.DATE },
  }, {
    tableName: 'gardener_misconduct',
    underscored: true,
    indexes: [{ fields: ['gardener_id', 'incident_date'] }],
  });

  const g = { foreignKey: 'gardener_id', as: 'gardener', constraints: false };
  for (const M of [GardenerDayOutcome, OvertimeClaim, PetrolClaim, GardenerPayEvent, GardenerMisconduct]) M.belongsTo(User, g);
  OvertimeClaim.belongsTo(Booking, { foreignKey: 'last_booking_id', as: 'lastBooking', constraints: false });
  GardenerPayEvent.belongsTo(Booking, { foreignKey: 'booking_id', as: 'booking', constraints: false });

  return { GardenerDayOutcome, OvertimeClaim, PetrolClaim, GardenerPayEvent, GardenerMisconduct };
};
