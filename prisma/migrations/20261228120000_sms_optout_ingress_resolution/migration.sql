-- Inbound SMS STOP arrives with no tenant. This returns only the ids of tenants
-- that hold the sender's number, so the webhook can record the opt-out inside
-- each tenant's own context. One Twilio number serves every tenant, so more than
-- one match is expected and all of them are returned. A 10-digit number and its
-- +1 form are treated as the same number (US first).
CREATE OR REPLACE FUNCTION app_resolve_sms_optout_tenants(sender_digits text)
RETURNS TABLE(tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $fn$
  SELECT n."tenantId"
  FROM (
    SELECT p."tenantId", regexp_replace(p.phone, '\D', '', 'g') AS digits FROM public."Patient" p WHERE p.phone IS NOT NULL
    UNION ALL
    SELECT l."tenantId", regexp_replace(l.phone, '\D', '', 'g') FROM public."Lead" l WHERE l.phone IS NOT NULL
    UNION ALL
    SELECT a."tenantId", regexp_replace(a."collectedPhone", '\D', '', 'g') FROM public."AppointmentRequest" a WHERE a."collectedPhone" IS NOT NULL
  ) n
  WHERE length(sender_digits) >= 7
    AND CASE WHEN length(n.digits) = 10 THEN '1' || n.digits ELSE n.digits END = sender_digits
  GROUP BY n."tenantId";
$fn$;

REVOKE ALL ON FUNCTION app_resolve_sms_optout_tenants(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_sms_optout_tenants(text) TO app_rls;
