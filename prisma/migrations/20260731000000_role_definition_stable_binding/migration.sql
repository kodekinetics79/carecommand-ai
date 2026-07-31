-- Stable, tenant-scoped authorization binding for editable role definitions.
-- Existing exact built-in display names are backfilled; custom catalogue rows
-- remain unbound and therefore cannot influence UserRole authorization.
ALTER TABLE "RoleDefinition" ADD COLUMN "roleKey" "UserRole";

UPDATE "RoleDefinition"
SET "roleKey" = CASE "name"
  WHEN 'Owner' THEN 'OWNER'::"UserRole"
  WHEN 'Admin' THEN 'ADMIN'::"UserRole"
  WHEN 'Branch Manager' THEN 'MANAGER'::"UserRole"
  WHEN 'Billing' THEN 'BILLING'::"UserRole"
  WHEN 'Provider' THEN 'PROVIDER'::"UserRole"
  WHEN 'Front Desk' THEN 'FRONT_DESK'::"UserRole"
  WHEN 'Analyst' THEN 'ANALYST'::"UserRole"
  WHEN 'Compliance Officer' THEN 'COMPLIANCE_OFFICER'::"UserRole"
  WHEN 'Auditor' THEN 'AUDITOR'::"UserRole"
  ELSE NULL
END;

CREATE UNIQUE INDEX "RoleDefinition_tenantId_roleKey_key"
  ON "RoleDefinition"("tenantId", "roleKey");

CREATE OR REPLACE FUNCTION app_role_definition_binding_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."roleKey" IS DISTINCT FROM NEW."roleKey" THEN
    RAISE EXCEPTION 'RoleDefinition.roleKey is immutable once created'
      USING ERRCODE = '23514';
  END IF;

  -- A bound definition must not disappear while its tenant exists because
  -- deletion would silently restore the code defaults. Tenant deletion remains
  -- possible through the existing ON DELETE CASCADE lifecycle.
  IF TG_OP = 'DELETE' AND OLD."roleKey" IS NOT NULL
     AND EXISTS (SELECT 1 FROM "Tenant" WHERE "id" = OLD."tenantId") THEN
    RAISE EXCEPTION 'A bound RoleDefinition cannot be deleted'
      USING ERRCODE = '23503';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION app_role_definition_binding_guard() FROM PUBLIC;

CREATE TRIGGER "RoleDefinition_binding_guard"
BEFORE UPDATE OR DELETE ON "RoleDefinition"
FOR EACH ROW EXECUTE FUNCTION app_role_definition_binding_guard();
