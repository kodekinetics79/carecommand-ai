-- Least-privilege platform session revocation boundary. The platform runtime
-- cannot update tenant users directly; this capability is deliberately narrow,
-- actor-gated, tenant-scoped, and callable only from app_platform.
CREATE OR REPLACE FUNCTION public.app_platform_revoke_tenant_refresh_tokens(target_tenant_id uuid)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $function$
DECLARE
  affected_rows bigint;
BEGIN
  IF target_tenant_id IS NULL THEN
    RAISE EXCEPTION 'target tenant is required' USING ERRCODE = '22023';
  END IF;

  IF NOT public.app_platform_actor_allowed(ARRAY['PLATFORM_ADMIN']::text[]) THEN
    RAISE EXCEPTION 'active platform administrator context is required' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public."Tenant" tenant WHERE tenant.id = target_tenant_id) THEN
    RAISE EXCEPTION 'target tenant does not exist' USING ERRCODE = '22023';
  END IF;

  UPDATE public."User"
     SET "refreshTokenHash" = NULL,
         "refreshTokenExpiresAt" = NULL,
         "updatedAt" = statement_timestamp()
   WHERE "tenantId" = target_tenant_id
     AND "refreshTokenHash" IS NOT NULL;

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows;
END
$function$;

REVOKE ALL ON FUNCTION public.app_platform_revoke_tenant_refresh_tokens(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_platform_revoke_tenant_refresh_tokens(uuid) TO app_platform;

-- Password-reset confirmation is a public ingress boundary: no tenant request
-- actor exists until the opaque credential has been resolved. Keep resolution,
-- one-time consumption, the password/session mutation, and mandatory evidence
-- in one owner-executed statement rather than fabricating an RLS actor.
CREATE OR REPLACE FUNCTION public.app_consume_password_reset(
  input_token_hash text,
  input_password_hash text,
  input_request_id text,
  input_ip_address text,
  input_user_agent text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $function$
DECLARE
  reset_record record;
  consumed_rows bigint;
  reset_occurred_at timestamptz := statement_timestamp();
BEGIN
  IF input_token_hash IS NULL OR input_token_hash !~ '^[0-9a-f]{64}$'
     OR input_password_hash IS NULL OR length(input_password_hash) NOT BETWEEN 32 AND 1000
     OR length(COALESCE(input_request_id, '')) > 200
     OR length(COALESCE(input_ip_address, '')) > 128
     OR length(COALESCE(input_user_agent, '')) > 1000 THEN
    RETURN false;
  END IF;

  SELECT token.id, token."tenantId", token."userId"
    INTO reset_record
    FROM public."PasswordResetToken" token
    JOIN public."Tenant" tenant
      ON tenant.id = token."tenantId" AND tenant.status = 'active'
    JOIN public."User" reset_user
      ON reset_user.id = token."userId"
     AND reset_user."tenantId" = token."tenantId"
     AND reset_user.active
   WHERE token."tokenHash" = input_token_hash
     AND token."usedAt" IS NULL
     AND token."expiresAt" > statement_timestamp()
  ;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Match the application-side ordering used by reset issuance and login:
  -- user fence first, credential row second. This prevents request/confirm
  -- races without creating an advisory-lock/row-lock cycle.
  PERFORM pg_advisory_xact_lock(hashtextextended('auth-user:' || reset_record."userId"::text, 0));
  SELECT token.id, token."tenantId", token."userId"
    INTO reset_record
    FROM public."PasswordResetToken" token
    JOIN public."Tenant" tenant
      ON tenant.id = token."tenantId" AND tenant.status = 'active'
    JOIN public."User" reset_user
      ON reset_user.id = token."userId"
     AND reset_user."tenantId" = token."tenantId"
     AND reset_user.active
   WHERE token.id = reset_record.id
     AND token."tokenHash" = input_token_hash
     AND token."usedAt" IS NULL
     AND token."expiresAt" > statement_timestamp()
   FOR UPDATE OF token;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public."PasswordResetToken"
     SET "usedAt" = reset_occurred_at
   WHERE id = reset_record.id
     AND "tokenHash" = input_token_hash
     AND "usedAt" IS NULL
     AND "expiresAt" > statement_timestamp();
  GET DIAGNOSTICS consumed_rows = ROW_COUNT;
  IF consumed_rows <> 1 THEN
    RETURN false;
  END IF;

  UPDATE public."User"
     SET "passwordHash" = input_password_hash,
         "passwordChangedAt" = reset_occurred_at,
         "failedLoginCount" = 0,
         "lockedUntil" = NULL,
         "refreshTokenHash" = NULL,
         "refreshTokenExpiresAt" = NULL,
         "updatedAt" = reset_occurred_at
   WHERE id = reset_record."userId"
     AND "tenantId" = reset_record."tenantId"
     AND active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'password reset target became unavailable' USING ERRCODE = 'P0001';
  END IF;

  -- The canonical per-user revocation epoch invalidates every access JWT that
  -- predates this reset. Clearing the refresh credential alone is insufficient
  -- because an already-issued access token remains independently valid.
  INSERT INTO public."AuditEvent" (
    id, "tenantId", "actorUserId", action, resource, "resourceId",
    "requestId", "ipAddress", "userAgent", metadata, "occurredAt"
  ) VALUES (
    gen_random_uuid(), reset_record."tenantId", reset_record."userId",
    'controlPlane.session.revoked', 'session', reset_record."userId"::text,
    NULLIF(input_request_id, ''), NULLIF(input_ip_address, ''),
    NULLIF(input_user_agent, ''), '{"reason":"password_reset"}'::jsonb,
    reset_occurred_at
  ), (
    gen_random_uuid(), reset_record."tenantId", reset_record."userId",
    'auth.password.reset.completed', 'session', reset_record."userId"::text,
    NULLIF(input_request_id, ''), NULLIF(input_ip_address, ''),
    NULLIF(input_user_agent, ''), NULL, reset_occurred_at
  );

  RETURN true;
END
$function$;

REVOKE ALL ON FUNCTION public.app_consume_password_reset(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_consume_password_reset(text, text, text, text, text) TO app_rls;
