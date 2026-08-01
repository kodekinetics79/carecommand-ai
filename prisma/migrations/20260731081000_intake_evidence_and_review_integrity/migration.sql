-- Intake evidence and review integrity follow-up. Forward-only correction for
-- lifecycle-authority duplicate selection, deterministic revision evidence,
-- explicit required/waived sections, and immutable final-state child records.

ALTER TABLE "PatientIntakeSection"
  ADD COLUMN "required" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "waivedAt" TIMESTAMP(3),
  ADD COLUMN "waivedByUserId" UUID,
  ADD COLUMN "waiverReason" TEXT,
  ADD COLUMN "gapDisposition" TEXT;

ALTER TABLE "PatientConsentRecord"
  ADD COLUMN "templateId" TEXT,
  ADD COLUMN "contentHash" TEXT;

UPDATE "PatientConsentRecord"
SET "templateId" = 'payment_policy:v1', version = 'v1',
    "consentTextSnapshot" = 'I have reviewed and accept the clinic payment and deposit policy presented for this intake.',
    "contentHash" = '610b6ecc6d043faeeb04c25c332c4eebf8fd6dc30d1bb389985cb84714609504'
WHERE "consentType" = 'payment_policy' AND "templateId" IS NULL;

UPDATE "PatientConsentRecord"
SET "templateId" = 'estimate_acknowledgement:v1', version = 'v1',
    "consentTextSnapshot" = 'I understand the patient responsibility amount presented is an estimate, not a guarantee, and may change after insurer adjudication.',
    "contentHash" = '833fee147554235211e274bf2702c9ac54cdb5df0b5b3c924cf290a9a0bb68c6'
WHERE "consentType" = 'estimate_acknowledgement' AND "templateId" IS NULL;

ALTER TABLE "PatientConsentRecord"
  ADD CONSTRAINT "PatientConsentRecord_template_evidence_check" CHECK (
    "consentType" NOT IN ('payment_policy', 'estimate_acknowledgement', 'consent_forms')
    OR ("templateId" IS NOT NULL AND length(trim(version)) > 0
      AND "contentHash" ~ '^[0-9a-f]{64}$' AND "consentTextSnapshot" IS NOT NULL)
  );

ALTER TABLE "PatientIntakeSection"
  ADD CONSTRAINT "PatientIntakeSection_waiver_evidence_check" CHECK (
    (status <> 'waived' AND "waivedAt" IS NULL AND "waivedByUserId" IS NULL
      AND "waiverReason" IS NULL AND "gapDisposition" IS NULL)
    OR
    (status = 'waived' AND "waivedAt" IS NOT NULL AND "waivedByUserId" IS NOT NULL
      AND length(trim("waiverReason")) >= 5
      AND "gapDisposition" IN ('waived_by_staff', 'deferred_to_visit', 'not_applicable'))
  );

-- The preceding migration could retain a newer draft and retire an older
-- submitted packet because it ranked by timestamps alone. Reconstruct the
-- retired row's strongest provable lifecycle state from durable timestamps,
-- choose by lifecycle authority first, and record every correction without PHI.
CREATE TEMP TABLE intake_authority_decisions AS
WITH candidates AS (
  SELECT
    p.id,
    p."tenantId",
    p.status AS original_status,
    CASE
      WHEN p.status = 'cancelled'
        AND coalesce((p.metadata->>'retiredByLifecycleMigration')::boolean, false)
        AND p."submittedAt" IS NOT NULL
        THEN CASE WHEN p."reviewedAt" IS NOT NULL THEN 'needs_review' ELSE 'submitted' END
      WHEN p.status = 'cancelled'
        AND coalesce((p.metadata->>'retiredByLifecycleMigration')::boolean, false)
        AND p."startedAt" IS NOT NULL THEN 'in_progress'
      WHEN p.status = 'cancelled'
        AND coalesce((p.metadata->>'retiredByLifecycleMigration')::boolean, false) THEN 'draft'
      ELSE p.status
    END AS effective_status,
    CASE
      WHEN p."appointmentId" IS NOT NULL THEN 'appointment'
      WHEN p."appointmentRequestId" IS NOT NULL THEN 'request'
      ELSE 'patient'
    END AS target_kind,
    coalesce(p."appointmentId", p."appointmentRequestId", p."patientId") AS target_id,
    p."updatedAt",
    p."createdAt"
  FROM "PatientIntakePacket" p
  WHERE coalesce(p."appointmentId", p."appointmentRequestId", p."patientId") IS NOT NULL
    AND (
      p.status IN ('draft','sent','in_progress','submitted','needs_review')
      OR coalesce((p.metadata->>'retiredByLifecycleMigration')::boolean, false)
    )
), ranked AS (
  SELECT c.*,
    count(*) OVER (PARTITION BY "tenantId", target_kind, target_id) AS candidate_count,
    row_number() OVER (
      PARTITION BY "tenantId", target_kind, target_id
      ORDER BY CASE effective_status
        WHEN 'needs_review' THEN 50 WHEN 'submitted' THEN 40
        WHEN 'in_progress' THEN 30 WHEN 'sent' THEN 20 ELSE 10 END DESC,
        "updatedAt" DESC, "createdAt" DESC, id DESC
    ) AS authority_rank
  FROM candidates c
)
SELECT *, CASE WHEN authority_rank = 1 THEN effective_status ELSE 'cancelled' END AS decided_status
FROM ranked WHERE candidate_count > 1;

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt"
)
SELECT gen_random_uuid(), d."tenantId", 'intake.migration.lifecycle_authority_corrected',
  'patientIntake', d.id::text, 'intake-integrity-migration',
  jsonb_build_object(
    'migration', '20260731081000_intake_evidence_and_review_integrity',
    'fromStatus', d.original_status, 'toStatus', d.decided_status,
    'authorityRank', d.authority_rank, 'targetKind', d.target_kind
  ), statement_timestamp()
FROM intake_authority_decisions d
WHERE d.original_status IS DISTINCT FROM d.decided_status;

ALTER TABLE "PatientIntakePacket" DISABLE TRIGGER "PatientIntakePacket_transition_guard";

UPDATE "PatientIntakePacket" p
SET status = 'cancelled', "publicTokenHash" = NULL, "tokenExpiresAt" = NULL,
    metadata = coalesce(p.metadata, '{}'::jsonb)
      || '{"retiredByAuthorityCorrection":true}'::jsonb
FROM intake_authority_decisions d
WHERE p.id = d.id;

UPDATE "PatientIntakePacket" p
SET status = d.effective_status,
    metadata = coalesce(p.metadata, '{}'::jsonb)
      || '{"preservedByLifecycleAuthority":true}'::jsonb
FROM intake_authority_decisions d
WHERE p.id = d.id AND d.authority_rank = 1;

ALTER TABLE "PatientIntakePacket" ENABLE TRIGGER "PatientIntakePacket_transition_guard";

-- Historical revisions are numbered oldest-to-newest inside the same exact
-- appointment/request/patient chain. IDs break timestamp ties deterministically.
CREATE TEMP TABLE intake_revision_backfill AS
SELECT id, "tenantId", revision AS old_revision,
  row_number() OVER (
    PARTITION BY "tenantId",
      CASE WHEN "appointmentId" IS NOT NULL THEN 'appointment'
           WHEN "appointmentRequestId" IS NOT NULL THEN 'request' ELSE 'patient' END,
      coalesce("appointmentId", "appointmentRequestId", "patientId")
    ORDER BY "createdAt", id
  )::integer AS new_revision
FROM "PatientIntakePacket"
WHERE coalesce("appointmentId", "appointmentRequestId", "patientId") IS NOT NULL;

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", "userAgent", metadata, "occurredAt"
)
SELECT gen_random_uuid(), r."tenantId", 'intake.migration.revision_backfilled',
  'patientIntake', r.id::text, 'intake-integrity-migration',
  jsonb_build_object(
    'migration', '20260731081000_intake_evidence_and_review_integrity',
    'fromRevision', r.old_revision, 'toRevision', r.new_revision
  ), statement_timestamp()
FROM intake_revision_backfill r
WHERE r.old_revision <> r.new_revision;

UPDATE "PatientIntakePacket" p SET revision = r.new_revision
FROM intake_revision_backfill r WHERE p.id = r.id;

CREATE UNIQUE INDEX "PatientIntakePacket_appointment_revision_key"
  ON "PatientIntakePacket"("tenantId", "appointmentId", revision)
  WHERE "appointmentId" IS NOT NULL;
CREATE UNIQUE INDEX "PatientIntakePacket_request_revision_key"
  ON "PatientIntakePacket"("tenantId", "appointmentRequestId", revision)
  WHERE "appointmentId" IS NULL AND "appointmentRequestId" IS NOT NULL;
CREATE UNIQUE INDEX "PatientIntakePacket_patient_revision_key"
  ON "PatientIntakePacket"("tenantId", "patientId", revision)
  WHERE "appointmentId" IS NULL AND "appointmentRequestId" IS NULL AND "patientId" IS NOT NULL;

-- Guard inserts as well as updates/deletes for every packet-owned evidence row.
CREATE OR REPLACE FUNCTION guard_final_intake_child_mutation() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE old_packet_id UUID; new_packet_id UUID; final_status TEXT;
DECLARE override_packet TEXT := NULLIF(current_setting('app.intake_review_override_packet_id', true), '');
DECLARE actor_role TEXT := NULLIF(current_setting('app.current_actor_role', true), '');
BEGIN
  -- Cascading parent/tenant cleanup is an owner-controlled retention operation,
  -- not a direct application mutation of evidence.
  IF pg_trigger_depth() > 1 THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP <> 'INSERT' THEN old_packet_id := OLD."packetId"; END IF;
  IF TG_OP <> 'DELETE' THEN new_packet_id := NEW."packetId"; END IF;
  IF override_packet IS NOT NULL
     AND actor_role IN ('OWNER','ADMIN','MANAGER','PROVIDER')
     AND override_packet IN (old_packet_id::text, new_packet_id::text) THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  SELECT p.status INTO final_status FROM "PatientIntakePacket" p
  WHERE p.id IN (old_packet_id, new_packet_id)
    AND p.status IN ('submitted','needs_review','approved','rejected','cancelled','expired')
  LIMIT 1 FOR SHARE;
  IF final_status IS NOT NULL THEN
    RAISE EXCEPTION 'intake_packet_read_only:%', final_status USING ERRCODE = '55000';
  END IF;
  RETURN coalesce(NEW, OLD);
END
$fn$;

DROP TRIGGER IF EXISTS "PatientIntakeSection_final_guard" ON "PatientIntakeSection";
CREATE TRIGGER "PatientIntakeSection_final_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "PatientIntakeSection"
FOR EACH ROW EXECUTE FUNCTION guard_final_intake_child_mutation();

CREATE TRIGGER "PatientIntakeDocument_final_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "PatientIntakeDocument"
FOR EACH ROW EXECUTE FUNCTION guard_final_intake_child_mutation();

CREATE TRIGGER "PatientConsentRecord_final_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "PatientConsentRecord"
FOR EACH ROW EXECUTE FUNCTION guard_final_intake_child_mutation();

-- Consent evidence is append-only through the application. Superseding a
-- decision creates another record; it never edits or deletes prior evidence.
CREATE OR REPLACE FUNCTION guard_intake_consent_evidence_immutability() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN coalesce(NEW, OLD); END IF;
  IF coalesce(OLD."packetId", NEW."packetId") IS NOT NULL THEN
    RAISE EXCEPTION 'intake_consent_evidence_immutable' USING ERRCODE = '55000';
  END IF;
  RETURN coalesce(NEW, OLD);
END
$fn$;

CREATE TRIGGER "PatientConsentRecord_intake_immutable"
BEFORE UPDATE OR DELETE ON "PatientConsentRecord"
FOR EACH ROW EXECUTE FUNCTION guard_intake_consent_evidence_immutability();

-- Insurance reconciliation has no packet foreign key because a policy remains
-- a patient-level record. Bind the public-intake mutation path to its actor
-- packet so a final token cannot alter insurance through a lower-level query.
CREATE OR REPLACE FUNCTION guard_public_intake_insurance_mutation() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE actor_role TEXT := NULLIF(current_setting('app.current_actor_role', true), '');
DECLARE actor_id TEXT := NULLIF(current_setting('app.current_actor_id', true), '');
DECLARE packet_status TEXT;
BEGIN
  IF actor_role = 'PUBLIC_INTAKE' AND actor_id IS NOT NULL
     AND actor_id ~* '^[0-9a-f-]{36}$' THEN
    SELECT status INTO packet_status FROM "PatientIntakePacket"
      WHERE id = actor_id::uuid FOR SHARE;
    IF packet_status IN ('submitted','needs_review','approved','rejected','cancelled','expired') THEN
      RAISE EXCEPTION 'intake_packet_read_only:%', packet_status USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END
$fn$;

CREATE TRIGGER "PatientInsurancePolicy_public_intake_final_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "PatientInsurancePolicy"
FOR EACH ROW EXECUTE FUNCTION guard_public_intake_insurance_mutation();
