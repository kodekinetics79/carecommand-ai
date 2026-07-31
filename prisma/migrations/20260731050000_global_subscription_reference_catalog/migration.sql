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
  "updatedAt" = CURRENT_TIMESTAMP
WHERE ("SubscriptionPlan"."name", "SubscriptionPlan"."description", "SubscriptionPlan"."tier", "SubscriptionPlan"."active")
  IS DISTINCT FROM (EXCLUDED."name", EXCLUDED."description", EXCLUDED."tier", EXCLUDED."active");

-- Preserve legacy plan IDs and TenantSubscription foreign keys, but remove
-- non-canonical plans from every active commercial surface.
UPDATE "SubscriptionPlan"
SET "active" = false, "updatedAt" = CURRENT_TIMESTAMP
WHERE "active"
  AND "key" NOT IN ('starter', 'growth', 'command', 'enterprise');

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
  "note" = EXCLUDED."note"
WHERE ("SubscriptionPlanFeature"."included", "SubscriptionPlanFeature"."limitValue", "SubscriptionPlanFeature"."note")
  IS DISTINCT FROM (EXCLUDED."included", EXCLUDED."limitValue", EXCLUDED."note");

-- Plan-feature rows are not referenced by tenant records. Remove drift from
-- canonical active plans so catalog APIs cannot expose an invented feature.
WITH canonical_features (plan_key, feature_key) AS (
  VALUES
    ('starter', 'appointments'), ('starter', 'patient_crm'), ('starter', 'basic_reports'),
    ('growth', 'appointments'), ('growth', 'patient_crm'), ('growth', 'basic_reports'),
    ('growth', 'payments_deposits'), ('growth', 'revenue_protection'), ('growth', 'campaign_automation'), ('growth', 'multi_location'),
    ('command', 'appointments'), ('command', 'patient_crm'), ('command', 'basic_reports'),
    ('command', 'payments_deposits'), ('command', 'revenue_protection'), ('command', 'campaign_automation'),
    ('command', 'multi_location'), ('command', 'ai_receptionist'), ('command', 'advanced_reports'),
    ('command', 'staff_kpis'), ('command', 'compliance_readiness'),
    ('enterprise', 'appointments'), ('enterprise', 'patient_crm'), ('enterprise', 'basic_reports'),
    ('enterprise', 'payments_deposits'), ('enterprise', 'revenue_protection'), ('enterprise', 'campaign_automation'),
    ('enterprise', 'ai_receptionist'), ('enterprise', 'advanced_reports'), ('enterprise', 'staff_kpis'),
    ('enterprise', 'compliance_readiness'), ('enterprise', 'multi_location'), ('enterprise', 'device_integration'),
    ('enterprise', 'insurance_eligibility'), ('enterprise', 'api_access'), ('enterprise', 'custom_integrations')
)
DELETE FROM "SubscriptionPlanFeature" AS feature
USING "SubscriptionPlan" AS plan
WHERE feature."planId" = plan."id"
  AND plan."key" IN ('starter', 'growth', 'command', 'enterprise')
  AND NOT EXISTS (
    SELECT 1
    FROM canonical_features
    WHERE canonical_features.plan_key = plan."key"
      AND canonical_features.feature_key = feature."featureKey"
  );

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
  "updatedAt" = CURRENT_TIMESTAMP
WHERE ("SubscriptionAddon"."name", "SubscriptionAddon"."description", "SubscriptionAddon"."featureKey", "SubscriptionAddon"."active")
  IS DISTINCT FROM (EXCLUDED."name", EXCLUDED."description", EXCLUDED."featureKey", EXCLUDED."active");

-- TenantSubscriptionAddon references remain valid while legacy add-ons stop
-- appearing as available commercial options.
UPDATE "SubscriptionAddon"
SET "active" = false, "updatedAt" = CURRENT_TIMESTAMP
WHERE "active"
  AND "key" NOT IN (
    'ai_receptionist', 'device_integration', 'insurance_eligibility', 'advanced_reports',
    'extra_location', 'extra_users', 'campaign_automation', 'compliance_readiness'
  );
