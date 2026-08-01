-- Intake lifecycle integrity: immutable submitted revisions, monotone states,
-- and one active packet per target. Existing duplicates are deterministically
-- retired before the forward-only partial unique indexes are installed.

ALTER TABLE "PatientIntakePacket"
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "reopenedFromPacketId" UUID;

ALTER TABLE "PatientIntakePacket"
  ADD CONSTRAINT "PatientIntakePacket_revision_check" CHECK ("revision" > 0),
  ADD CONSTRAINT "PatientIntakePacket_readiness_check" CHECK ("readinessScore" BETWEEN 0 AND 100),
  ADD CONSTRAINT "PatientIntakePacket_status_check" CHECK ("status" IN (
    'draft', 'sent', 'in_progress', 'submitted', 'needs_review',
    'approved', 'rejected', 'cancelled', 'expired'
  )),
  ADD CONSTRAINT "PatientIntakePacket_reopenedFromPacketId_fkey"
    FOREIGN KEY ("reopenedFromPacketId") REFERENCES "PatientIntakePacket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "PatientIntakePacket_tenantId_patientId_revision_idx"
  ON "PatientIntakePacket"("tenantId", "patientId", "revision");
CREATE INDEX "PatientIntakePacket_reopenedFromPacketId_idx"
  ON "PatientIntakePacket"("reopenedFromPacketId");

-- Keep the newest active row per exact target. Older duplicates remain as
-- auditable history but can no longer carry a usable public token.
WITH ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "tenantId", "appointmentId"
    ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" DESC
  ) AS rn
  FROM "PatientIntakePacket"
  WHERE "appointmentId" IS NOT NULL
    AND "status" IN ('draft','sent','in_progress','submitted','needs_review')
)
UPDATE "PatientIntakePacket" p
SET "status" = 'cancelled', "publicTokenHash" = NULL, "tokenExpiresAt" = NULL,
    "metadata" = coalesce(p."metadata", '{}'::jsonb) || '{"retiredByLifecycleMigration":true}'::jsonb
FROM ranked r WHERE p."id" = r."id" AND r.rn > 1;

WITH ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "tenantId", "appointmentRequestId"
    ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" DESC
  ) AS rn
  FROM "PatientIntakePacket"
  WHERE "appointmentId" IS NULL AND "appointmentRequestId" IS NOT NULL
    AND "status" IN ('draft','sent','in_progress','submitted','needs_review')
)
UPDATE "PatientIntakePacket" p
SET "status" = 'cancelled', "publicTokenHash" = NULL, "tokenExpiresAt" = NULL,
    "metadata" = coalesce(p."metadata", '{}'::jsonb) || '{"retiredByLifecycleMigration":true}'::jsonb
FROM ranked r WHERE p."id" = r."id" AND r.rn > 1;

WITH ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "tenantId", "patientId"
    ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" DESC
  ) AS rn
  FROM "PatientIntakePacket"
  WHERE "appointmentId" IS NULL AND "appointmentRequestId" IS NULL AND "patientId" IS NOT NULL
    AND "status" IN ('draft','sent','in_progress','submitted','needs_review')
)
UPDATE "PatientIntakePacket" p
SET "status" = 'cancelled', "publicTokenHash" = NULL, "tokenExpiresAt" = NULL,
    "metadata" = coalesce(p."metadata", '{}'::jsonb) || '{"retiredByLifecycleMigration":true}'::jsonb
FROM ranked r WHERE p."id" = r."id" AND r.rn > 1;

CREATE UNIQUE INDEX "PatientIntakePacket_one_active_appointment_key"
  ON "PatientIntakePacket"("tenantId", "appointmentId")
  WHERE "appointmentId" IS NOT NULL AND "status" IN ('draft','sent','in_progress','submitted','needs_review');
CREATE UNIQUE INDEX "PatientIntakePacket_one_active_request_key"
  ON "PatientIntakePacket"("tenantId", "appointmentRequestId")
  WHERE "appointmentId" IS NULL AND "appointmentRequestId" IS NOT NULL
    AND "status" IN ('draft','sent','in_progress','submitted','needs_review');
CREATE UNIQUE INDEX "PatientIntakePacket_one_active_patient_key"
  ON "PatientIntakePacket"("tenantId", "patientId")
  WHERE "appointmentId" IS NULL AND "appointmentRequestId" IS NULL AND "patientId" IS NOT NULL
    AND "status" IN ('draft','sent','in_progress','submitted','needs_review');

CREATE OR REPLACE FUNCTION "enforce_intake_packet_transition"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."status" = NEW."status" THEN RETURN NEW; END IF;
  IF (OLD."status" = 'draft' AND NEW."status" IN ('sent','in_progress','submitted','needs_review','cancelled','expired'))
     OR (OLD."status" = 'sent' AND NEW."status" IN ('in_progress','submitted','needs_review','cancelled','expired'))
     OR (OLD."status" = 'in_progress' AND NEW."status" IN ('submitted','needs_review','cancelled','expired'))
     OR (OLD."status" = 'submitted' AND NEW."status" IN ('needs_review','approved','rejected'))
     OR (OLD."status" = 'needs_review' AND NEW."status" IN ('approved','rejected')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid_intake_packet_transition:%->%', OLD."status", NEW."status" USING ERRCODE = '23514';
END
$fn$;

CREATE TRIGGER "PatientIntakePacket_transition_guard"
BEFORE UPDATE OF "status" ON "PatientIntakePacket"
FOR EACH ROW EXECUTE FUNCTION "enforce_intake_packet_transition"();

CREATE OR REPLACE FUNCTION "guard_final_intake_section_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE packet_status TEXT;
BEGIN
  SELECT "status" INTO packet_status FROM "PatientIntakePacket"
    WHERE "id" = coalesce(NEW."packetId", OLD."packetId") FOR SHARE;
  IF packet_status IN ('submitted','needs_review','approved','rejected','cancelled','expired') THEN
    RAISE EXCEPTION 'intake_packet_read_only:%', packet_status USING ERRCODE = '55000';
  END IF;
  RETURN coalesce(NEW, OLD);
END
$fn$;

CREATE TRIGGER "PatientIntakeSection_final_guard"
BEFORE UPDATE OR DELETE ON "PatientIntakeSection"
FOR EACH ROW EXECUTE FUNCTION "guard_final_intake_section_mutation"();

-- A valid public token must retain read-only access after submission so the
-- patient can see the final/review status. Preserve the surrounding hardened
-- actor checks while narrowing only the legacy status exclusion.
DO $fn$
DECLARE function_definition TEXT;
BEGIN
  SELECT pg_get_functiondef('app_rls_tenant_allowed(uuid)'::regprocedure) INTO function_definition;
  function_definition := replace(
    function_definition,
    'AND p.status NOT IN (''submitted'', ''cancelled'', ''expired'', ''approved'')',
    'AND p.status NOT IN (''cancelled'', ''expired'')'
  );
  IF function_definition LIKE '%NOT IN (''submitted'', ''cancelled'', ''expired'', ''approved'')%' THEN
    RAISE EXCEPTION 'intake RLS final-read upgrade did not replace legacy predicate';
  END IF;
  EXECUTE function_definition;
END
$fn$;

CREATE OR REPLACE FUNCTION app_resolve_intake_token(lookup_value text)
RETURNS TABLE(tenant_id uuid, resource_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT p."tenantId", p.id
  FROM public."PatientIntakePacket" p
  JOIN public."Tenant" t ON t.id = p."tenantId" AND t.status = 'active'
  WHERE lookup_value IS NOT NULL AND length(lookup_value) >= 3
    AND p."publicTokenHash" = lookup_value
    AND p."tokenExpiresAt" > statement_timestamp()
    AND p.status NOT IN ('cancelled', 'expired')
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION app_resolve_intake_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_intake_token(text) TO app_rls;
