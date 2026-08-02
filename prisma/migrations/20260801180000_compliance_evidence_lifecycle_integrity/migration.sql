-- Compliance evidence and lifecycle integrity.
-- Runtime version history is append-only, cross-tenant relationships are
-- rejected at the database boundary, and string lifecycle states are bounded.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

ALTER TABLE "DataRetentionPolicy"
  ADD COLUMN "approvedByUserId" UUID,
  ADD COLUMN "approvedAt" TIMESTAMP(3);

-- Preserve every legacy access-review row while making the period key
-- deterministic and unique. Renamed rows remain visibly marked as legacy.
WITH ranked AS (
  SELECT id, "tenantId", period,
         row_number() OVER (PARTITION BY "tenantId", period ORDER BY "createdAt", id) AS ordinal
  FROM "AccessReview"
), repaired AS (
  UPDATE "AccessReview" review
  SET period = left(review.period, 20) || '-legacy-' || review.id::text
  FROM ranked
  WHERE review.id = ranked.id AND ranked.ordinal > 1
  RETURNING review.id, review."tenantId", review.period
)
INSERT INTO "AuditEvent" (id, "tenantId", action, resource, "resourceId", metadata, "occurredAt")
SELECT gen_random_uuid(), "tenantId", 'compliance.accessReview.legacy_period_repaired',
       'accessReview', id::text, jsonb_build_object('period', period, 'repair', 'duplicate_period_preserved'), now()
FROM repaired;

CREATE UNIQUE INDEX "AccessReview_tenantId_period_key"
  ON "AccessReview"("tenantId", period);

-- Existing free-form values are normalized conservatively before constraints
-- are installed. These repairs change labels, never evidence payloads.
UPDATE "ComplianceRisk" SET likelihood = 'medium' WHERE likelihood NOT IN ('low', 'medium', 'high', 'critical');
UPDATE "ComplianceRisk" SET impact = 'medium' WHERE impact NOT IN ('low', 'medium', 'high', 'critical');
UPDATE "VendorRisk" SET "baaStatus" = 'unknown' WHERE "baaStatus" NOT IN ('unknown', 'not_required', 'pending', 'signed');
UPDATE "VendorRisk" SET "riskTier" = 'medium' WHERE "riskTier" NOT IN ('low', 'medium', 'high');
UPDATE "VendorRisk" SET status = 'under_review' WHERE status NOT IN ('active', 'under_review', 'restricted', 'inactive');
UPDATE "VendorRisk" SET "nextReviewAt" = NULL WHERE "lastReviewedAt" IS NOT NULL AND "nextReviewAt" IS NOT NULL AND "nextReviewAt" <= "lastReviewedAt";
UPDATE "SecurityIncident" SET severity = 'low' WHERE severity NOT IN ('low', 'medium', 'high', 'critical');
UPDATE "SecurityIncident" SET status = 'investigating' WHERE status NOT IN ('open', 'investigating', 'contained', 'resolved');
UPDATE "SecurityIncident" SET "resolvedAt" = COALESCE("resolvedAt", "updatedAt") WHERE status = 'resolved' AND "resolvedAt" IS NULL;
UPDATE "SecurityIncident" SET "resolvedAt" = NULL WHERE status <> 'resolved' AND "resolvedAt" IS NOT NULL;
UPDATE "AccessReview" SET status = 'pending' WHERE status NOT IN ('pending', 'in_progress', 'completed', 'canceled');
UPDATE "AccessReview" SET "completedAt" = COALESCE("completedAt", "updatedAt") WHERE status = 'completed' AND "completedAt" IS NULL;
UPDATE "AccessReview" SET "completedAt" = NULL WHERE status <> 'completed' AND "completedAt" IS NOT NULL;
UPDATE "ComplianceException" SET status = 'active' WHERE status NOT IN ('active', 'revoked', 'expired');
UPDATE "ComplianceException" SET status = 'expired' WHERE status = 'active' AND ("expiresAt" IS NULL OR "expiresAt" <= now());
UPDATE "CompliancePolicy" SET status = 'draft' WHERE status NOT IN ('draft', 'in_review', 'approved', 'retired');
UPDATE "CompliancePolicy" SET status = 'in_review' WHERE status = 'approved' AND ("approvedByUserId" IS NULL OR "effectiveAt" IS NULL);
UPDATE "DataRetentionPolicy" SET status = 'active' WHERE status NOT IN ('active', 'inactive');
UPDATE "DataRetentionPolicy" SET "retentionDays" = greatest(1, least("retentionDays", 36500));

ALTER TABLE "ComplianceRisk"
  ADD CONSTRAINT "ComplianceRisk_likelihood_allowed" CHECK (likelihood IN ('low', 'medium', 'high', 'critical')),
  ADD CONSTRAINT "ComplianceRisk_impact_allowed" CHECK (impact IN ('low', 'medium', 'high', 'critical'));
ALTER TABLE "VendorRisk"
  ADD CONSTRAINT "VendorRisk_baaStatus_allowed" CHECK ("baaStatus" IN ('unknown', 'not_required', 'pending', 'signed')),
  ADD CONSTRAINT "VendorRisk_riskTier_allowed" CHECK ("riskTier" IN ('low', 'medium', 'high')),
  ADD CONSTRAINT "VendorRisk_status_allowed" CHECK (status IN ('active', 'under_review', 'restricted', 'inactive')),
  ADD CONSTRAINT "VendorRisk_review_order" CHECK ("lastReviewedAt" IS NULL OR "nextReviewAt" IS NULL OR "nextReviewAt" > "lastReviewedAt");
ALTER TABLE "SecurityIncident"
  ADD CONSTRAINT "SecurityIncident_severity_allowed" CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  ADD CONSTRAINT "SecurityIncident_status_allowed" CHECK (status IN ('open', 'investigating', 'contained', 'resolved')),
  ADD CONSTRAINT "SecurityIncident_resolution_consistent" CHECK ((status = 'resolved') = ("resolvedAt" IS NOT NULL));
ALTER TABLE "AccessReview"
  ADD CONSTRAINT "AccessReview_status_allowed" CHECK (status IN ('pending', 'in_progress', 'completed', 'canceled')),
  ADD CONSTRAINT "AccessReview_completion_consistent" CHECK ((status = 'completed') = ("completedAt" IS NOT NULL));
ALTER TABLE "ComplianceException"
  ADD CONSTRAINT "ComplianceException_status_allowed" CHECK (status IN ('active', 'revoked', 'expired')),
  ADD CONSTRAINT "ComplianceException_active_has_future_expiry" CHECK (status <> 'active' OR "expiresAt" IS NOT NULL);
ALTER TABLE "CompliancePolicy"
  ADD CONSTRAINT "CompliancePolicy_status_allowed" CHECK (status IN ('draft', 'in_review', 'approved', 'retired')),
  ADD CONSTRAINT "CompliancePolicy_approval_consistent" CHECK (status <> 'approved' OR ("approvedByUserId" IS NOT NULL AND "effectiveAt" IS NOT NULL));
ALTER TABLE "DataRetentionPolicy"
  ADD CONSTRAINT "DataRetentionPolicy_status_allowed" CHECK (status IN ('active', 'inactive')),
  ADD CONSTRAINT "DataRetentionPolicy_days_positive" CHECK ("retentionDays" BETWEEN 1 AND 36500),
  ADD CONSTRAINT "DataRetentionPolicy_approval_consistent" CHECK (("approvedAt" IS NULL) = ("approvedByUserId" IS NULL));

-- Composite uniqueness supplies tenant-consistent FK targets. These redundant
-- keys are migration-owned because Prisma does not need them for API access.
CREATE UNIQUE INDEX "ComplianceFramework_tenantId_id_key" ON "ComplianceFramework"("tenantId", id);
CREATE UNIQUE INDEX "ComplianceControl_tenantId_id_key" ON "ComplianceControl"("tenantId", id);
CREATE UNIQUE INDEX "ComplianceEvidence_tenantId_id_key" ON "ComplianceEvidence"("tenantId", id);
CREATE UNIQUE INDEX "ComplianceRisk_tenantId_id_key" ON "ComplianceRisk"("tenantId", id);

ALTER TABLE "ComplianceControl"
  ADD CONSTRAINT "ComplianceControl_tenantId_frameworkId_fkey"
  FOREIGN KEY ("tenantId", "frameworkId") REFERENCES "ComplianceFramework"("tenantId", id) ON DELETE CASCADE NOT VALID;
ALTER TABLE "ComplianceControlEvidence"
  ADD CONSTRAINT "ComplianceControlEvidence_tenantId_controlId_fkey"
  FOREIGN KEY ("tenantId", "controlId") REFERENCES "ComplianceControl"("tenantId", id) ON DELETE CASCADE NOT VALID,
  ADD CONSTRAINT "ComplianceControlEvidence_tenantId_evidenceId_fkey"
  FOREIGN KEY ("tenantId", "evidenceId") REFERENCES "ComplianceEvidence"("tenantId", id) ON DELETE CASCADE NOT VALID;
ALTER TABLE "ComplianceEvidenceVersion"
  ADD CONSTRAINT "ComplianceEvidenceVersion_tenantId_evidenceId_fkey"
  FOREIGN KEY ("tenantId", "evidenceId") REFERENCES "ComplianceEvidence"("tenantId", id) ON DELETE CASCADE NOT VALID;
ALTER TABLE "ComplianceTask"
  ADD CONSTRAINT "ComplianceTask_tenantId_controlId_fkey"
  FOREIGN KEY ("tenantId", "controlId") REFERENCES "ComplianceControl"("tenantId", id) ON DELETE SET NULL ("controlId") NOT VALID,
  ADD CONSTRAINT "ComplianceTask_tenantId_riskId_fkey"
  FOREIGN KEY ("tenantId", "riskId") REFERENCES "ComplianceRisk"("tenantId", id) ON DELETE SET NULL ("riskId") NOT VALID;
ALTER TABLE "ComplianceException"
  ADD CONSTRAINT "ComplianceException_tenantId_controlId_fkey"
  FOREIGN KEY ("tenantId", "controlId") REFERENCES "ComplianceControl"("tenantId", id) ON DELETE SET NULL ("controlId") NOT VALID;

ALTER TABLE "ComplianceControl" VALIDATE CONSTRAINT "ComplianceControl_tenantId_frameworkId_fkey";
ALTER TABLE "ComplianceControlEvidence" VALIDATE CONSTRAINT "ComplianceControlEvidence_tenantId_controlId_fkey";
ALTER TABLE "ComplianceControlEvidence" VALIDATE CONSTRAINT "ComplianceControlEvidence_tenantId_evidenceId_fkey";
ALTER TABLE "ComplianceEvidenceVersion" VALIDATE CONSTRAINT "ComplianceEvidenceVersion_tenantId_evidenceId_fkey";
ALTER TABLE "ComplianceTask" VALIDATE CONSTRAINT "ComplianceTask_tenantId_controlId_fkey";
ALTER TABLE "ComplianceTask" VALIDATE CONSTRAINT "ComplianceTask_tenantId_riskId_fkey";
ALTER TABLE "ComplianceException" VALIDATE CONSTRAINT "ComplianceException_tenantId_controlId_fkey";

-- Version evidence is append-only for the least-privilege tenant runtime.
REVOKE UPDATE, DELETE ON TABLE "ComplianceEvidenceVersion" FROM app_rls;

-- Enforce the chain at insertion time as well as in application code. The
-- trigger serializes each evidence stream and validates its tenant, sequence,
-- previous hash and deterministic row hash.
CREATE OR REPLACE FUNCTION enforce_compliance_evidence_version_chain()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  parent_tenant uuid;
  prior_version integer;
  prior_hash text;
  expected_hash text;
BEGIN
  -- BEFORE triggers run ahead of RLS WITH CHECK. Fail the runtime role at the
  -- same tenant-authority boundary first so a cross-tenant insert cannot use
  -- chain-conflict differences as an existence oracle.
  -- This SECURITY DEFINER trigger observes the function owner as current_user,
  -- so authorization must be derived from the validated transaction-local
  -- context itself for every caller (including administrative tooling).
  IF NOT public.app_rls_tenant_allowed(NEW."tenantId") THEN
    RAISE EXCEPTION 'Compliance evidence version tenant context denied' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('compliance-evidence:' || NEW."evidenceId"::text, 0));
  SELECT "tenantId" INTO parent_tenant FROM public."ComplianceEvidence" WHERE id = NEW."evidenceId";
  IF parent_tenant IS NULL OR parent_tenant <> NEW."tenantId" THEN
    RAISE EXCEPTION 'Compliance evidence version tenant mismatch' USING ERRCODE = '23514';
  END IF;
  SELECT version, "rowHash" INTO prior_version, prior_hash
  FROM public."ComplianceEvidenceVersion"
  WHERE "evidenceId" = NEW."evidenceId"
  ORDER BY version DESC LIMIT 1;
  IF NEW.version <> COALESCE(prior_version, 0) + 1 OR NEW."prevHash" IS DISTINCT FROM prior_hash THEN
    RAISE EXCEPTION 'Compliance evidence version chain conflict' USING ERRCODE = '40001';
  END IF;
  expected_hash := encode(digest(
    NEW."tenantId"::text || '|' || NEW."evidenceId"::text || '|' || NEW.version::text || '|' ||
    NEW."changeType" || '|' || NEW."contentHash" || '|' || COALESCE(NEW."prevHash", '') || '|' || NEW."actorUserId"::text,
    'sha256'
  ), 'hex');
  IF NEW."rowHash" <> expected_hash THEN
    RAISE EXCEPTION 'Compliance evidence version row hash mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION enforce_compliance_evidence_version_chain() FROM PUBLIC;

DROP TRIGGER IF EXISTS "ComplianceEvidenceVersion_chain_guard" ON "ComplianceEvidenceVersion";
CREATE TRIGGER "ComplianceEvidenceVersion_chain_guard"
BEFORE INSERT ON "ComplianceEvidenceVersion"
FOR EACH ROW EXECUTE FUNCTION enforce_compliance_evidence_version_chain();

CREATE INDEX "AuditEvent_tenantId_occurredAt_id_idx"
  ON "AuditEvent"("tenantId", "occurredAt" DESC, id DESC);
