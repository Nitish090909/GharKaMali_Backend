// ─────────────────────────────────────────────────────────────────────────────
// Startup schema guard — applies small, idempotent ALTERs that new model
// attributes depend on. Plain sequelize.sync() only CREATES missing tables; it
// never adds columns to existing ones, so a deploy that adds a model attribute
// breaks every query on that model ("Unknown column 'Booking.coupon_code'")
// until someone remembers to hit /admin/maintenance/sync-db. Running this at
// boot removes that manual step. Every statement is safe to re-run:
// "Duplicate column" is expected on subsequent boots and stays silent; any
// other failure is logged loudly but never blocks startup.
// ─────────────────────────────────────────────────────────────────────────────
const { DEFAULT_INTERVALS, DEFAULT_VERMICOMPOST } = require('../services/oneTimePricing');
const sqlJson = (v) => JSON.stringify(v).replace(/'/g, "''");

const STATEMENTS = [
  // Shop order line items remember the GST rate they were charged at.
  "ALTER TABLE order_items ADD COLUMN gst_rate INT NULL",
  // Admin manual invoices for shop-product sales + Green Makeover services.
  "ALTER TABLE manual_invoices MODIFY COLUMN invoice_type ENUM('ondemand','plan','products','makeover') DEFAULT 'ondemand'",
  // Coupon scoping + coupons on service bookings / subscriptions.
  "ALTER TABLE coupons ADD COLUMN applies_to ENUM('all','products','subscription','booking') NOT NULL DEFAULT 'all'",
  "ALTER TABLE bookings ADD COLUMN coupon_code VARCHAR(40) NULL",
  "ALTER TABLE bookings ADD COLUMN discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0",
  "ALTER TABLE subscriptions ADD COLUMN coupon_code VARCHAR(40) NULL",
  "ALTER TABLE subscriptions ADD COLUMN discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0",
  // Manual invoices: admin chooses Paid / Unpaid on the Create Invoice form.
  "ALTER TABLE manual_invoices ADD COLUMN payment_status ENUM('paid','pending') NOT NULL DEFAULT 'paid'",
  // Manual SERVICE invoices: admin-chosen GST slab (0 = No GST). Products keep per-line rates.
  "ALTER TABLE manual_invoices ADD COLUMN gst_rate INT NOT NULL DEFAULT 18",
  // Manual invoices: admin-chosen invoice date (prints on the PDF; falls back to created_at).
  "ALTER TABLE manual_invoices ADD COLUMN invoice_date DATE NULL",
  // Category-level GST: when set it overrides per-product gst_rate (Plants 0%, Pots 18%).
  "ALTER TABLE product_categories ADD COLUMN gst_rate INT NULL",
  // Manual invoices: customer's GSTIN for B2B input-credit claims.
  "ALTER TABLE manual_invoices ADD COLUMN customer_gstin VARCHAR(20) NULL",
  // Online tips: extend the legacy wallet-tip table with the gateway-verified
  // ledger columns. Legacy rows (wallet-paid) are grandfathered as successful.
  "ALTER TABLE tips ADD COLUMN amount_paise INT NULL",
  "ALTER TABLE tips ADD COLUMN currency VARCHAR(3) NOT NULL DEFAULT 'INR'",
  "ALTER TABLE tips ADD COLUMN method ENUM('online') NOT NULL DEFAULT 'online'",
  "ALTER TABLE tips ADD COLUMN status ENUM('pending','successful','failed','cancelled','refunded') NOT NULL DEFAULT 'successful'",
  "ALTER TABLE tips ADD COLUMN payment_gateway VARCHAR(20) NOT NULL DEFAULT 'razorpay'",
  "ALTER TABLE tips ADD COLUMN gateway_order_id VARCHAR(64) NULL",
  "ALTER TABLE tips ADD COLUMN gateway_payment_id VARCHAR(64) NULL",
  "ALTER TABLE tips ADD COLUMN idempotency_key VARCHAR(80) NULL",
  "ALTER TABLE tips ADD COLUMN verified_at DATETIME NULL",
  "ALTER TABLE tips ADD COLUMN payout_id INT NULL",
  "ALTER TABLE tips ADD UNIQUE INDEX uniq_tip_gateway_order (gateway_order_id)",
  "ALTER TABLE tips ADD UNIQUE INDEX uniq_tip_idempotency (idempotency_key)",
  "UPDATE tips SET amount_paise = ROUND(amount * 100) WHERE amount_paise IS NULL",
  "UPDATE tips SET verified_at = created_at WHERE verified_at IS NULL AND status = 'successful'",
  // Online tips (audit 16 Dec): gateway reconciliation (captured amount, fee,
  // tax, gateway status/method), failure reason, review flag (amount mismatch
  // or duplicate visit payment → never credited automatically) and the real
  // Razorpay refund record.
  "ALTER TABLE tips ADD COLUMN captured_amount_paise INT NULL",
  "ALTER TABLE tips ADD COLUMN gateway_fee_paise INT NULL",
  "ALTER TABLE tips ADD COLUMN gateway_tax_paise INT NULL",
  "ALTER TABLE tips ADD COLUMN gateway_status VARCHAR(20) NULL",
  "ALTER TABLE tips ADD COLUMN gateway_method VARCHAR(20) NULL",
  "ALTER TABLE tips ADD COLUMN failure_reason VARCHAR(255) NULL",
  "ALTER TABLE tips ADD COLUMN needs_review TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE tips ADD COLUMN review_reason VARCHAR(255) NULL",
  "ALTER TABLE tips ADD COLUMN refund_id VARCHAR(64) NULL",
  "ALTER TABLE tips ADD COLUMN refund_status VARCHAR(20) NULL",
  "ALTER TABLE tips ADD COLUMN refund_amount_paise INT NULL",
  "ALTER TABLE tips ADD COLUMN refunded_at DATETIME NULL",
  "ALTER TABLE tips ADD INDEX idx_tip_booking_status (booking_id, status)",
  // City/zone filters key off tips.geofence_id — fill it for older rows.
  "UPDATE tips t JOIN bookings b ON b.id = t.booking_id SET t.geofence_id = b.geofence_id WHERE t.geofence_id IS NULL AND b.geofence_id IS NOT NULL",
  // Legacy zone FK: bookings.zone_id still pointed at the RETIRED service_zones
  // table, but the app writes GEOFENCE ids into zone_id (mirror of geofence_id).
  // A geofence id with no same-numbered service_zones row made every booking
  // INSERT fail ("foreign key constraint fails bookings_ibfk_68") and killed
  // website checkout. geofence_id is the real reference — drop the stale FK.
  // (ER_CANT_DROP_FIELD_OR_KEY is ignorable, so this is a safe no-op once gone.)
  "ALTER TABLE bookings DROP FOREIGN KEY bookings_ibfk_68",
  // Split invoice number series: ONL (automatic) vs OFF (manual/offline).
  "ALTER TABLE invoice_counters ADD COLUMN channel ENUM('ONL','OFF') NOT NULL DEFAULT 'ONL'",
  "ALTER TABLE invoice_counters DROP INDEX financial_year",
  "ALTER TABLE invoice_counters ADD UNIQUE INDEX uniq_fy_channel (financial_year, channel)",
  "ALTER TABLE issued_invoices ADD COLUMN channel ENUM('ONL','OFF') NOT NULL DEFAULT 'ONL'",
  // Field-service MVP: geo-verified gardener check-in/out on a visit.
  "ALTER TABLE bookings ADD COLUMN checkin_latitude DECIMAL(10,8) NULL",
  "ALTER TABLE bookings ADD COLUMN checkin_longitude DECIMAL(11,8) NULL",
  "ALTER TABLE bookings ADD COLUMN checkout_latitude DECIMAL(10,8) NULL",
  "ALTER TABLE bookings ADD COLUMN checkout_longitude DECIMAL(11,8) NULL",
  "ALTER TABLE bookings ADD COLUMN checkin_distance_m INT NULL",
  // Wallet ledger: rupees paid out of the wallet on a split (wallet + Razorpay)
  // payment — debited from wallet_credits at fulfillment.
  "ALTER TABLE payments ADD COLUMN wallet_applied DECIMAL(10,2) NOT NULL DEFAULT 0",
  // One-time carry-over of the old flat users.wallet_balance into the ledger as
  // a never-expiring credit. Idempotent: skips anyone who already has ledger
  // rows (wallet_balance stays in place — it is now a display cache the wallet
  // service keeps in sync with the ledger).
  `INSERT INTO wallet_credits (user_id, type, amount_paise, remaining_paise, note, created_at, updated_at)
   SELECT u.id, 'migration', ROUND(u.wallet_balance * 100), ROUND(u.wallet_balance * 100), 'Existing wallet balance carried over', NOW(), NOW()
   FROM users u
   WHERE u.wallet_balance > 0
     AND NOT EXISTS (SELECT 1 FROM wallet_credits wc WHERE wc.user_id = u.id)`,
  // One-time service pricing (Word spec, Nov 2026): per-zone progressive
  // per-plant rates + vermicompost add-on prices; frozen line items on bookings.
  "ALTER TABLE geofences ADD COLUMN plant_rate_intervals JSON NULL",
  "ALTER TABLE geofences ADD COLUMN vermicompost_prices JSON NULL",
  "ALTER TABLE bookings ADD COLUMN vermicompost_kg INT NULL",
  "ALTER TABLE bookings ADD COLUMN vermicompost_amount DECIMAL(10,2) NOT NULL DEFAULT 0",
  "ALTER TABLE bookings ADD COLUMN surcharge_amount DECIMAL(10,2) NOT NULL DEFAULT 0",
  "ALTER TABLE bookings ADD COLUMN surcharge_details JSON NULL",
  "ALTER TABLE bookings ADD COLUMN pricing_snapshot JSON NULL",
  // One-time seed: every existing zone gets the spec's interval rates and
  // vermicompost prices. Zone base prices are NOT touched (a ₹499 zone still
  // starts at ₹499). Idempotent — only zones with no table yet are seeded,
  // and the audit row is written first for exactly those zones.
  `INSERT INTO pricing_audits (entity_type, entity_id, zone_id, action, before_value, after_value, note, created_at, updated_at)
   SELECT 'zone_pricing', id, id, 'seed', NULL,
          CONCAT('{"base_price":', COALESCE(base_price, 0), ',"intervals":${sqlJson(DEFAULT_INTERVALS)},"vermicompost":${sqlJson(DEFAULT_VERMICOMPOST)}}'),
          'Seeded with the approved one-time pricing rates (zone base price kept)', NOW(), NOW()
   FROM geofences WHERE plant_rate_intervals IS NULL`,
  `UPDATE geofences
     SET plant_rate_intervals = '${sqlJson(DEFAULT_INTERVALS)}',
         vermicompost_prices = COALESCE(vermicompost_prices, '${sqlJson(DEFAULT_VERMICOMPOST)}')
   WHERE plant_rate_intervals IS NULL`,
  // RBAC panel roles (accounts/sales/business) + per-user permission overrides.
  // MODIFY is idempotent — re-running it with the same enum is a no-op.
  // Since 16 Dec 2026 a VARCHAR, so custom panel roles (panel_roles table) fit;
  // MySQL keeps every existing ENUM value as the same string.
  "ALTER TABLE users MODIFY COLUMN role VARCHAR(30) NOT NULL DEFAULT 'customer'",
  'ALTER TABLE users ADD COLUMN permissions JSON NULL',
  // Leads: optional follow-up time ("call me tomorrow at 5 pm")
  'ALTER TABLE leads ADD COLUMN follow_up_time TIME NULL',
  // Leads: name of the panel user who last acted on the lead (shown in the panel)
  'ALTER TABLE leads ADD COLUMN status_updated_by_name VARCHAR(100) NULL',
  // Leads: 'completed' status for leads whose service has been delivered,
  // 'not_connected' for calls that didn't get through (RNR / switched off).
  // Keep this as ONE statement: an older MODIFY without a newer value would
  // run first on every boot and could blank the rows that use it.
  "ALTER TABLE leads MODIFY COLUMN status ENUM('new','contacted','follow_up','booked','completed','not_interested','invalid','not_connected') DEFAULT 'new'",
  // Leads: sales-person assignment (auto 70/30 split + service rules)
  'ALTER TABLE leads ADD COLUMN assigned_to_name VARCHAR(100) NULL',
  'ALTER TABLE leads ADD COLUMN assigned_at DATETIME NULL',
  'ALTER TABLE leads ADD COLUMN assigned_by_name VARCHAR(100) NULL',
  'ALTER TABLE leads ADD COLUMN assigned_via VARCHAR(20) NULL',
  // Gardener policy v1.1: engagement models (A/B/C), T&C consent and the
  // registration-fee state on the profile. NULL model/status = legacy gardener.
  "ALTER TABLE gardener_profiles ADD COLUMN engagement_model ENUM('SALARIED','COMMISSION','DAY_BASED') NULL",
  "ALTER TABLE gardener_profiles ADD COLUMN engagement_status ENUM('PENDING','ACTIVE','SUSPENDED','EXITED') NULL",
  'ALTER TABLE gardener_profiles ADD COLUMN monthly_salary_paise INT NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN available_days JSON NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN model_selected_at DATETIME NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN model_policy_version INT NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN tnc_version VARCHAR(20) NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN tnc_accepted_at DATETIME NULL',
  "ALTER TABLE gardener_profiles ADD COLUMN fee_status ENUM('unpaid','partial','paid','waived') NOT NULL DEFAULT 'unpaid'",
  'ALTER TABLE gardener_profiles ADD COLUMN fee_paid_paise INT NOT NULL DEFAULT 0',
  // Monthly 3-step matrix booking: recurring weekdays + generated schedule
  // frozen on the subscription, plus the matrix-cell snapshot.
  'ALTER TABLE subscriptions ADD COLUMN preferred_weekdays JSON NULL',
  'ALTER TABLE subscriptions ADD COLUMN planned_dates JSON NULL',
  'ALTER TABLE subscriptions ADD COLUMN weekend_surcharge DECIMAL(10,2) NOT NULL DEFAULT 0',
  'ALTER TABLE subscriptions ADD COLUMN plan_snapshot JSON NULL',

  // Gardener onboarding (policy 12a/12h, Onboarding Pack part B): language,
  // UPI, OTP-verified phone, duplicate-identity review, activation time; and
  // the T&C e-signature evidence on the consent log. (phone_otps,
  // gardener_tnc_documents, gardener_kit_issues, gardener_fee_refunds,
  // gardener_exits, gardener_grievances, gardener_sos_alerts and
  // gardener_status_events are new tables created by sync().)
  'ALTER TABLE gardener_profiles ADD COLUMN preferred_language VARCHAR(5) NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN upi_id VARCHAR(100) NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN phone_verified_at DATETIME NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN identity_review JSON NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN activated_at DATETIME NULL',
  'ALTER TABLE gardener_consents ADD COLUMN otp_verified_at DATETIME NULL',
  'ALTER TABLE gardener_consents ADD COLUMN scrolled_to_end TINYINT(1) NULL',
  'ALTER TABLE gardener_consents ADD COLUMN copy_sent_at DATETIME NULL',
  'ALTER TABLE gardener_consents ADD COLUMN copy_channel VARCHAR(20) NULL',

  // Wave dispatch engine (dispatch_offers table itself is created by sync()).
  "ALTER TABLE bookings ADD COLUMN dispatch_state ENUM('queued','offering','assigned','manual','unassigned') NULL",
  'ALTER TABLE bookings ADD COLUMN dispatch_started_at DATETIME NULL',
  'ALTER TABLE bookings ADD COLUMN dispatch_alerted_at DATETIME NULL',
  // Visit report spec: feedback reason tags + compost/fertilizer history fields.
  'ALTER TABLE bookings ADD COLUMN rating_tags JSON NULL',
  'ALTER TABLE visit_materials ADD COLUMN material_type VARCHAR(30) NULL',
  'ALTER TABLE visit_materials ADD COLUMN next_due_date DATE NULL',

  // 'dispatched' logs every dispatch-engine lifecycle event (details in meta);
  // 'visit_extra' every visit-extras event (16 Dec 2026). Keep the list
  // COMPLETE in this one statement: an older MODIFY without a newer value would
  // run first on every boot and blank the rows that use it.
  "ALTER TABLE booking_logs MODIFY COLUMN event_type ENUM('created','assigned','en_route','arrived','otp_sent','otp_accepted','in_progress','completed','cancelled','failed','reassigned','rescheduled','dispatched','visit_extra') NOT NULL",

  // Monthly-plan renewals: each paid renewal gets its own GST invoice number
  // (ONL series), and keeps the period it replaced for the earlier invoice.
  "ALTER TABLE issued_invoices MODIFY COLUMN entity_type ENUM('booking','subscription','order','manual','renewal') NOT NULL",
  'ALTER TABLE subscription_renewals ADD COLUMN prior_period JSON NULL',

  // Rating appeals (policy 8.2/8.3): excluded ratings + month-end rating outcome.
  // (rating_warnings / rating_appeals tables are created by sync().)
  'ALTER TABLE bookings ADD COLUMN rating_excluded TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE gardener_statements ADD COLUMN rating_action VARCHAR(12) NULL',

  // Gardener pay (policy v1.1 §4/§7/§9): ledger entry types become VARCHAR so
  // new pay lines (petrol, overtime approvals, reversals, TDS, carry-forward…)
  // need no enum migration; existing values are preserved by MODIFY.
  'ALTER TABLE gardener_earnings MODIFY COLUMN entry_type VARCHAR(30) NOT NULL',
  // 9.2 ordered payout lines, TDS line, 9.4 negative-balance carry-forward.
  'ALTER TABLE gardener_statements ADD COLUMN lines JSON NULL',
  'ALTER TABLE gardener_statements ADD COLUMN tds_paise INT NOT NULL DEFAULT 0',
  'ALTER TABLE gardener_statements ADD COLUMN carried_in_paise INT NOT NULL DEFAULT 0',
  'ALTER TABLE gardener_statements ADD COLUMN carry_forward_paise INT NOT NULL DEFAULT 0',
  // Referrals 7.3–7.6: first-job anchor, successful months, fraud hold.
  "ALTER TABLE gardener_referrals MODIFY COLUMN status ENUM('active','held','completed','cancelled') NOT NULL DEFAULT 'active'",
  'ALTER TABLE gardener_referrals ADD COLUMN first_job_date DATE NULL',
  'ALTER TABLE gardener_referrals ADD COLUMN successful_months JSON NULL',
  'ALTER TABLE gardener_referrals ADD COLUMN hold_reason VARCHAR(255) NULL',
  // Visit report hardening (16 Dec 2026). New tables (visit_reports,
  // visit_report_audits, visit_checklist_versions, ops_tasks, asset_requests)
  // are created by sync(); these extend existing tables.
  // GPS quality on tracking points (spec §8).
  'ALTER TABLE booking_tracking ADD COLUMN accuracy_m DECIMAL(8,2) NULL',
  'ALTER TABLE booking_tracking ADD COLUMN speed_mps DECIMAL(8,2) NULL',
  'ALTER TABLE booking_tracking ADD COLUMN is_mocked TINYINT(1) NULL',
  'ALTER TABLE booking_tracking ADD COLUMN recorded_at DATETIME NULL',
  // Photo metadata + admin hide (spec §7, §11).
  'ALTER TABLE visit_photos ADD COLUMN caption VARCHAR(300) NULL',
  'ALTER TABLE visit_photos ADD COLUMN uploader_role VARCHAR(20) NULL',
  'ALTER TABLE visit_photos ADD COLUMN uploaded_by INT NULL',
  'ALTER TABLE visit_photos ADD COLUMN capture_source VARCHAR(20) NULL',
  'ALTER TABLE visit_photos ADD COLUMN accuracy_m DECIMAL(8,2) NULL',
  'ALTER TABLE visit_photos ADD COLUMN hidden TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE visit_photos ADD COLUMN hidden_by INT NULL',
  'ALTER TABLE visit_photos ADD COLUMN hidden_reason VARCHAR(300) NULL',
  'ALTER TABLE visit_photos ADD COLUMN hidden_at DATETIME NULL',
  // Material history fields (spec §5) + checklist link + due-soon reminders.
  'ALTER TABLE visit_materials ADD COLUMN area_treated VARCHAR(255) NULL',
  'ALTER TABLE visit_materials ADD COLUMN note TEXT NULL',
  'ALTER TABLE visit_materials ADD COLUMN applied_at DATETIME NULL',
  'ALTER TABLE visit_materials ADD COLUMN checklist_key VARCHAR(60) NULL',
  'ALTER TABLE visit_materials ADD COLUMN reminder_sent_at DATETIME NULL',
  'UPDATE visit_materials SET applied_at = created_at WHERE applied_at IS NULL',
  'ALTER TABLE visit_checklist_responses ADD COLUMN reminder_sent_at DATETIME NULL',
  // Customer request → lead / task conversion.
  'ALTER TABLE customer_requests ADD COLUMN lead_id INT NULL',
  'ALTER TABLE customer_requests ADD COLUMN task_id INT NULL',
  'ALTER TABLE customer_requests ADD COLUMN converted_to VARCHAR(10) NULL',
  'ALTER TABLE customer_requests ADD COLUMN converted_at DATETIME NULL',
  'ALTER TABLE customer_requests ADD COLUMN converted_by INT NULL',
  // Field attendance (policy 12d / 12h).
  'ALTER TABLE attendance ADD COLUMN checkin_accuracy_m DECIMAL(8,2) NULL',
  'ALTER TABLE attendance ADD COLUMN checkout_accuracy_m DECIMAL(8,2) NULL',
  'ALTER TABLE attendance ADD COLUMN checkin_mocked TINYINT(1) NULL',
  'ALTER TABLE attendance ADD COLUMN checkout_mocked TINYINT(1) NULL',
  'ALTER TABLE attendance ADD COLUMN checkin_distance_m INT NULL',
  'ALTER TABLE attendance ADD COLUMN late_minutes INT NULL',
  'ALTER TABLE attendance ADD COLUMN flags JSON NULL',
  'ALTER TABLE attendance ADD COLUMN needs_review TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE attendance ADD COLUMN original JSON NULL',
  'ALTER TABLE attendance ADD COLUMN corrections JSON NULL',
  'ALTER TABLE attendance ADD COLUMN corrected_by INT NULL',
  'ALTER TABLE attendance ADD COLUMN corrected_at DATETIME NULL',
  'ALTER TABLE attendance ADD COLUMN checkout_reminder_sent_at DATETIME NULL',
  'ALTER TABLE attendance ADD COLUMN missing_checkout_reported_at DATETIME NULL',
  // Tools & assets (spec §20): in_use status, hour meter, approvals, replacement.
  "ALTER TABLE assets MODIFY COLUMN status ENUM('available','allocated','in_use','maintenance','damaged','lost','retired') NOT NULL DEFAULT 'available'",
  'ALTER TABLE assets ADD COLUMN operating_hours DECIMAL(10,1) NULL',
  'ALTER TABLE asset_allocations ADD COLUMN approved_by INT NULL',
  'ALTER TABLE asset_allocations ADD COLUMN approved_at DATETIME NULL',
  'ALTER TABLE asset_allocations ADD COLUMN replaced_by_allocation_id INT NULL',
  "ALTER TABLE asset_events MODIFY COLUMN event ENUM('created','updated','issued','acknowledged','returned','transferred','damage_reported','lost_reported','maintenance','status_change','replaced') NOT NULL",
  'ALTER TABLE asset_maintenance ADD COLUMN service_type VARCHAR(20) NULL',
  'ALTER TABLE asset_maintenance ADD COLUMN operating_hours DECIMAL(10,1) NULL',
  // Security (16 Dec 2026): session revocation, suspension, invites, TOTP 2FA.
  'ALTER TABLE users ADD COLUMN token_version INT NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN password_changed_at DATETIME NULL',
  'ALTER TABLE users ADD COLUMN suspended_at DATETIME NULL',
  'ALTER TABLE users ADD COLUMN suspended_reason VARCHAR(300) NULL',
  'ALTER TABLE users ADD COLUMN invite_token_hash VARCHAR(64) NULL',
  'ALTER TABLE users ADD COLUMN invite_expires_at DATETIME NULL',
  'ALTER TABLE users ADD COLUMN totp_secret VARCHAR(255) NULL',
  'ALTER TABLE users ADD COLUMN totp_enabled TINYINT(1) NOT NULL DEFAULT 0',
  // Audit rows are written after the handler with outcome + before/after.
  'ALTER TABLE audit_logs ADD COLUMN entity_type VARCHAR(40) NULL',
  'ALTER TABLE audit_logs ADD COLUMN entity_id VARCHAR(64) NULL',
  'ALTER TABLE audit_logs ADD COLUMN status_code INT NULL',
  'ALTER TABLE audit_logs ADD COLUMN outcome VARCHAR(20) NULL',
  'ALTER TABLE audit_logs ADD COLUMN before_value TEXT NULL',
  'ALTER TABLE audit_logs ADD COLUMN after_value TEXT NULL',
  'ALTER TABLE audit_logs ADD COLUMN user_agent VARCHAR(255) NULL',
  // Leads are scoped by owner id, not name (backfilled at boot from names).
  'ALTER TABLE leads ADD COLUMN assigned_to_id INT NULL',
  'ALTER TABLE leads ADD INDEX idx_leads_assigned_to_id (assigned_to_id)',
  // Manual invoices are voided with a reason, never deleted.
  'ALTER TABLE manual_invoices ADD COLUMN is_void TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE manual_invoices ADD COLUMN void_reason VARCHAR(500) NULL',
  'ALTER TABLE manual_invoices ADD COLUMN voided_at DATETIME NULL',
  'ALTER TABLE manual_invoices ADD COLUMN voided_by INT NULL',
  // ── One-time pricing, 16 Dec 2026 founder rulings ─────────────────────────
  // Slab table per zone (NULL = approved default table). base_price and
  // plant_rate_intervals stay for history; nothing prices from them.
  'ALTER TABLE geofences ADD COLUMN plant_price_slabs JSON NULL',
  // Coupon before GST (flag decides how old vs new records invoice), what was
  // booked (SAC + catalogue pricing), store products, ops price revisions.
  'ALTER TABLE bookings ADD COLUMN coupon_pre_tax TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE bookings ADD COLUMN service_type VARCHAR(50) NULL',
  'ALTER TABLE bookings ADD COLUMN product_amount DECIMAL(10,2) NOT NULL DEFAULT 0',
  'ALTER TABLE bookings ADD COLUMN price_revision JSON NULL',
  'ALTER TABLE orders ADD COLUMN coupon_pre_tax TINYINT(1) NOT NULL DEFAULT 0',
  // GST master: HSN on products / categories; SAC, GST rate, terms and
  // standalone price on the add-on (service) catalogue.
  'ALTER TABLE products ADD COLUMN hsn_code VARCHAR(10) NULL',
  'ALTER TABLE product_categories ADD COLUMN hsn_code VARCHAR(10) NULL',
  'ALTER TABLE addon_services ADD COLUMN terms TEXT NULL',
  'ALTER TABLE addon_services ADD COLUMN service_key VARCHAR(40) NULL',
  'ALTER TABLE addon_services ADD COLUMN standalone_price DECIMAL(10,2) NULL',
  'ALTER TABLE addon_services ADD COLUMN max_quantity INT NULL',
  'ALTER TABLE addon_services ADD COLUMN unit VARCHAR(20) NULL',
  'ALTER TABLE addon_services ADD COLUMN hsn_code VARCHAR(10) NULL',
  'ALTER TABLE addon_services ADD COLUMN gst_rate INT NULL',
  // Pest control (ruling D4): inspection is part of every visit; treatment is
  // the paid catalogue add-on, also bookable on its own. Tag the existing
  // catalogue row; create one (seed.js default price) only if none exists.
  "UPDATE addon_services SET service_key = 'pest_control' WHERE service_key IS NULL AND LOWER(name) LIKE '%pest%'",
  `INSERT INTO addon_services (name, description, price, duration_mins, is_active, category, service_key, unit, terms, created_at, updated_at)
   SELECT 'Pest Control Treatment', 'Eco-friendly spray treatment for common garden pests', 399, 60, 1, 'health', 'pest_control', 'Visit',
          'A pest inspection is part of every visit. Treatment is a separate paid service. Severe infestations may need a follow-up treatment, charged separately.',
          NOW(), NOW()
   FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM addon_services WHERE service_key = 'pest_control')`,
  // Vermicompost sold in the shop: unbranded organic manure, HSN 31010099 at
  // 0% (ruling D3) — the master rate applies once the product carries the code.
  "UPDATE products SET hsn_code = '31010099' WHERE hsn_code IS NULL AND LOWER(name) LIKE '%vermicompost%'",
  // Dispatch fixes (16 Dec 2026): customer no-show status, one-shot alert
  // markers, per-offer notification results, cancellation emergencies/exempt
  // releases, and the ops offer pause (policy 5.7). booking_contact_attempts
  // and gardener_no_shows are new tables created by sync().
  // Keep the bookings.status list COMPLETE in this one statement (a MODIFY that
  // drops a value in use would break those rows).
  "ALTER TABLE bookings MODIFY COLUMN status ENUM('pending','assigned','en_route','arrived','in_progress','completed','cancelled','failed','customer_no_show') DEFAULT 'pending'",
  'ALTER TABLE bookings ADD COLUMN dispatch_alerts JSON NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN push_status VARCHAR(20) NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN push_error VARCHAR(255) NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN fallback_status VARCHAR(20) NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN cancel_reason VARCHAR(300) NULL',
  "ALTER TABLE dispatch_offers ADD COLUMN emergency_status ENUM('claimed','verified','rejected') NULL",
  'ALTER TABLE dispatch_offers ADD COLUMN emergency_note VARCHAR(300) NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN emergency_reviewed_by INT NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN emergency_reviewed_at DATETIME NULL',
  'ALTER TABLE dispatch_offers ADD COLUMN cancel_exempt TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE gardener_profiles ADD COLUMN offers_paused_at DATETIME NULL',
  'ALTER TABLE gardener_profiles ADD COLUMN offers_paused_reason VARCHAR(255) NULL',
  // Visit extras (16 Dec 2026): booking_extras is a new table created by
  // sync(); its payments use their own type so they are never mistaken for the
  // booking's own payment (cancel / refund / reports). Keep the list COMPLETE.
  "ALTER TABLE payments MODIFY COLUMN type ENUM('booking','subscription','refund','wallet_topup','order','booking_extra') NOT NULL",
  // Banners: app / website placement, tap target, website crops, uncropped originals.
  'ALTER TABLE banners ADD COLUMN web_image_url VARCHAR(500) NULL',
  'ALTER TABLE banners ADD COLUMN mobile_image_url VARCHAR(500) NULL',
  'ALTER TABLE banners ADD COLUMN web_original_url VARCHAR(500) NULL',
  'ALTER TABLE banners ADD COLUMN mobile_original_url VARCHAR(500) NULL',
  'ALTER TABLE banners ADD COLUMN cta_text VARCHAR(40) NULL',
  'ALTER TABLE banners ADD COLUMN original_url VARCHAR(500) NULL',
  "ALTER TABLE banners ADD COLUMN placement VARCHAR(10) NOT NULL DEFAULT 'app'",
  "ALTER TABLE banners ADD COLUMN link_type VARCHAR(20) NOT NULL DEFAULT 'page'",
  "ALTER TABLE banners ADD COLUMN link_value VARCHAR(500) NULL DEFAULT 'book'",
  // Ready-made designs are shown whole; WhatsApp links carry a whole message.
  'ALTER TABLE banners ADD COLUMN poster_url VARCHAR(500) NULL',
  "ALTER TABLE banners MODIFY COLUMN link_value VARCHAR(2000) NULL DEFAULT 'book'",
  // Leaf disease scanner (POST /plants/diagnose): what was found on the leaf.
  "ALTER TABLE plant_identifications ADD COLUMN scan_type VARCHAR(20) NOT NULL DEFAULT 'identify'",
  'ALTER TABLE plant_identifications ADD COLUMN disease_name VARCHAR(200) NULL',
  'ALTER TABLE plant_identifications ADD COLUMN health_status VARCHAR(20) NULL',
];

const IGNORABLE = new Set(['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME', 'ER_CANT_DROP_FIELD_OR_KEY']);

async function ensureSchema(sequelize) {
  let applied = 0;
  for (const sql of STATEMENTS) {
    try {
      await sequelize.query(sql);
      applied++;
    } catch (e) {
      const code = e?.original?.code || e?.parent?.code || e?.code;
      if (IGNORABLE.has(code)) continue; // already applied on a previous boot
      console.error('⚠️  ensureSchema FAILED:', sql, '->', e.message);
    }
  }
  if (applied) console.log(`✅ ensureSchema: applied ${applied} schema statement(s)`);
}

module.exports = { ensureSchema, STATEMENTS };
