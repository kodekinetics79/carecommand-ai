-- Subscription plans, their included features, and add-ons are required
-- platform-global reference data.  They deliberately live in a migration so
-- every production, disposable, and platform-plane database starts from the
-- same catalog without creating any tenant subscription or entitlement.
--
-- Stable UUIDs and conflict updates make this safe to replay during recovery
-- while preserving foreign keys that may already point at a catalog row.

INSERT INTO "SubscriptionPlan" (
  "id", "key", "name", "description", "tier", "monthlyPrice", "active", "createdAt", "updatedAt"
)
VALUES
  (md5('carecommand:subscription-plan:starter')::uuid, 'starter', 'Starter', 'Core scheduling and CRM for a single clinic.', 1, NULL, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-plan:growth')::uuid, 'growth', 'Growth', 'Revenue tools and automation for growing clinics.', 2, NULL, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-plan:command')::uuid, 'command', 'Command', 'AI front desk, advanced reporting, and compliance readiness.', 3, NULL, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-plan:enterprise')::uuid, 'enterprise', 'Enterprise', 'Full platform with integrations, eligibility, and API access.', 4, NULL, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET
  "name" = EXCLUDED."name",
  "description" = EXCLUDED."description",
  "tier" = EXCLUDED."tier",
  "active" = EXCLUDED."active",
  "updatedAt" = CURRENT_TIMESTAMP;

WITH canonical_features (plan_key, feature_key, limit_value, note) AS (
  VALUES
    ('starter', 'appointments', NULL::integer, NULL::text),
    ('starter', 'patient_crm', NULL::integer, NULL::text),
    ('starter', 'basic_reports', NULL::integer, NULL::text),

    ('growth', 'appointments', NULL::integer, NULL::text),
    ('growth', 'patient_crm', NULL::integer, NULL::text),
    ('growth', 'basic_reports', NULL::integer, NULL::text),
    ('growth', 'payments_deposits', NULL::integer, NULL::text),
    ('growth', 'revenue_protection', NULL::integer, NULL::text),
    ('growth', 'campaign_automation', NULL::integer, NULL::text),
    ('growth', 'multi_location', 2, 'Up to 2 locations'),

    ('command', 'appointments', NULL::integer, NULL::text),
    ('command', 'patient_crm', NULL::integer, NULL::text),
    ('command', 'basic_reports', NULL::integer, NULL::text),
    ('command', 'payments_deposits', NULL::integer, NULL::text),
    ('command', 'revenue_protection', NULL::integer, NULL::text),
    ('command', 'campaign_automation', NULL::integer, NULL::text),
    ('command', 'multi_location', 5, 'Up to 5 locations'),
    ('command', 'ai_receptionist', NULL::integer, NULL::text),
    ('command', 'advanced_reports', NULL::integer, NULL::text),
    ('command', 'staff_kpis', NULL::integer, NULL::text),
    ('command', 'compliance_readiness', NULL::integer, NULL::text),

    ('enterprise', 'appointments', NULL::integer, NULL::text),
    ('enterprise', 'patient_crm', NULL::integer, NULL::text),
    ('enterprise', 'basic_reports', NULL::integer, NULL::text),
    ('enterprise', 'payments_deposits', NULL::integer, NULL::text),
    ('enterprise', 'revenue_protection', NULL::integer, NULL::text),
    ('enterprise', 'campaign_automation', NULL::integer, NULL::text),
    ('enterprise', 'ai_receptionist', NULL::integer, NULL::text),
    ('enterprise', 'advanced_reports', NULL::integer, NULL::text),
    ('enterprise', 'staff_kpis', NULL::integer, NULL::text),
    ('enterprise', 'compliance_readiness', NULL::integer, NULL::text),
    ('enterprise', 'multi_location', NULL::integer, 'Unlimited locations'),
    ('enterprise', 'device_integration', NULL::integer, NULL::text),
    ('enterprise', 'insurance_eligibility', NULL::integer, NULL::text),
    ('enterprise', 'api_access', NULL::integer, NULL::text),
    ('enterprise', 'custom_integrations', NULL::integer, NULL::text)
)
INSERT INTO "SubscriptionPlanFeature" (
  "id", "planId", "featureKey", "included", "limitValue", "note"
)
SELECT
  md5('carecommand:subscription-plan-feature:' || canonical_features.plan_key || ':' || canonical_features.feature_key)::uuid,
  plans."id",
  canonical_features.feature_key,
  true,
  canonical_features.limit_value,
  canonical_features.note
FROM canonical_features
JOIN "SubscriptionPlan" AS plans ON plans."key" = canonical_features.plan_key
ON CONFLICT ("planId", "featureKey") DO UPDATE SET
  "included" = EXCLUDED."included",
  "limitValue" = EXCLUDED."limitValue",
  "note" = EXCLUDED."note";

INSERT INTO "SubscriptionAddon" (
  "id", "key", "name", "description", "featureKey", "active", "createdAt", "updatedAt"
)
VALUES
  (md5('carecommand:subscription-addon:ai_receptionist')::uuid, 'ai_receptionist', 'AI Receptionist', 'Voice/SMS AI front desk and receptionist studio.', 'ai_receptionist', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:device_integration')::uuid, 'device_integration', 'Device Integration Center', 'Connect clinical and front-desk devices.', 'device_integration', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:insurance_eligibility')::uuid, 'insurance_eligibility', 'Insurance Eligibility', 'Real-time eligibility and benefits checks.', 'insurance_eligibility', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:advanced_reports')::uuid, 'advanced_reports', 'Advanced Reports', 'Advanced analytics and custom reporting.', 'advanced_reports', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:extra_location')::uuid, 'extra_location', 'Extra Location', 'Add additional clinic locations.', 'multi_location', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:extra_users')::uuid, 'extra_users', 'Extra Users', 'Add additional user seats.', NULL, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:campaign_automation')::uuid, 'campaign_automation', 'Campaign Automation', 'Automated multi-channel patient campaigns.', 'campaign_automation', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (md5('carecommand:subscription-addon:compliance_readiness')::uuid, 'compliance_readiness', 'Compliance Readiness Center', 'SOC 2 Readiness and HIPAA Alignment tooling.', 'compliance_readiness', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET
  "name" = EXCLUDED."name",
  "description" = EXCLUDED."description",
  "featureKey" = EXCLUDED."featureKey",
  "active" = EXCLUDED."active",
  "updatedAt" = CURRENT_TIMESTAMP;
