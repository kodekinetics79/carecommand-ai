-- Login hardening. Additive only.
--
-- 1. totpLastCounter: the last accepted TOTP time step, so a code is single-use.
-- 2. refreshFamilyId: links the refresh tokens of one sign-in, for reuse detection.
-- 3. Tenants provisioned from the platform console now start with MFA required
--    and failed-login lockout on. Existing tenant policies are NOT changed.

ALTER TABLE "User" ADD COLUMN "totpLastCounter" INTEGER;
ALTER TABLE "User" ADD COLUMN "refreshFamilyId" TEXT;
ALTER TABLE "PlatformUser" ADD COLUMN "totpLastCounter" INTEGER;

CREATE OR REPLACE FUNCTION app_platform_provision_tenant(
  clinic_name text,
  clinic_slug text,
  owner_name text,
  owner_email_input text,
  owner_password_hash text,
  branch_name_input text,
  branch_timezone text,
  plan_key text,
  trial_days integer
)
RETURNS TABLE(
  tenant_id uuid, tenant_name text, tenant_slug text,
  owner_id uuid, owner_email text,
  branch_id uuid, branch_name text,
  subscription_status text, trial_ends_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  resolved_plan_id uuid;
  created_tenant_id uuid := gen_random_uuid();
  created_branch_id uuid := gen_random_uuid();
  created_owner_id uuid := gen_random_uuid();
  trial_end timestamptz := statement_timestamp() + make_interval(days => trial_days);
BEGIN
  IF NOT app_platform_actor_allowed(ARRAY['PLATFORM_ADMIN']) THEN
    RAISE EXCEPTION 'platform_admin_required' USING ERRCODE = '42501';
  END IF;
  IF clinic_slug !~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$' THEN RAISE EXCEPTION 'platform_invalid_slug'; END IF;
  IF trial_days < 1 OR trial_days > 365 THEN RAISE EXCEPTION 'platform_invalid_trial_days'; END IF;
  IF EXISTS (SELECT 1 FROM public."Tenant" t WHERE t.slug = clinic_slug) THEN RAISE EXCEPTION 'platform_slug_taken'; END IF;
  IF EXISTS (SELECT 1 FROM public."User" u WHERE lower(u.email) = lower(owner_email_input)) THEN RAISE EXCEPTION 'platform_email_taken'; END IF;
  SELECT p.id INTO resolved_plan_id FROM public."SubscriptionPlan" p WHERE p.key = plan_key AND p.active;
  IF resolved_plan_id IS NULL THEN RAISE EXCEPTION 'platform_plan_unavailable'; END IF;

  INSERT INTO public."Tenant" (id, name, slug, status, "createdAt", "updatedAt")
    VALUES (created_tenant_id, clinic_name, clinic_slug, 'active', statement_timestamp(), statement_timestamp());
  INSERT INTO public."Branch" (id, "tenantId", name, location, timezone, active, "createdAt", "updatedAt")
    VALUES (created_branch_id, created_tenant_id, branch_name_input, clinic_name, branch_timezone, true, statement_timestamp(), statement_timestamp());
  INSERT INTO public."User" (id, "tenantId", "branchId", email, "displayName", role, "passwordHash", "passwordChangedAt", active, "createdAt", "updatedAt")
    VALUES (created_owner_id, created_tenant_id, created_branch_id, lower(owner_email_input), owner_name, 'OWNER', owner_password_hash, statement_timestamp(), true, statement_timestamp(), statement_timestamp());
  INSERT INTO public."TenantSubscription" (id, "tenantId", "planId", status, "trialEndsAt", "currentPeriodEnd", "startedAt", "createdAt", "updatedAt")
    VALUES (gen_random_uuid(), created_tenant_id, resolved_plan_id, 'TRIAL', trial_end, trial_end, statement_timestamp(), statement_timestamp(), statement_timestamp());
  INSERT INTO public."TenantSecurityPolicy" (id, "tenantId", "requireMfa", "sessionTimeoutMinutes", "failedLoginLockout", "allowedIpRanges", "dataRetentionDays", "backupFrequency", "evidenceReviewFrequency", "createdAt", "updatedAt")
    VALUES (gen_random_uuid(), created_tenant_id, true, 15, true, ARRAY[]::text[], 2555, 'daily', 'quarterly', statement_timestamp(), statement_timestamp());
  INSERT INTO public."AuditEvent" (id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt") VALUES
    (gen_random_uuid(), created_tenant_id, 'tenant.created', 'tenant', created_tenant_id::text, 'platform-console', jsonb_build_object('slug', clinic_slug, 'plan', plan_key, 'status', 'TRIAL'), statement_timestamp()),
    (gen_random_uuid(), created_tenant_id, 'tenant.owner.created', 'user', created_owner_id::text, 'platform-console', jsonb_build_object('email', lower(owner_email_input)), statement_timestamp());

  RETURN QUERY SELECT created_tenant_id, clinic_name, clinic_slug, created_owner_id, lower(owner_email_input),
    created_branch_id, branch_name_input, 'TRIAL'::text, trial_end;
END
$fn$;
