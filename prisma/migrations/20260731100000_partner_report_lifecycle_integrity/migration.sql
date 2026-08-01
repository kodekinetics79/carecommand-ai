-- PartnerReport is a workflow/document registry, not a laboratory result or
-- EHR. Unknown legacy semantics are quarantined with an append-only evidence
-- event; they are never silently relabelled as a known clinical workflow state.

-- Record bounded, non-PHI issue codes before normalization. The raw arbitrary
-- legacy strings are deliberately not copied into AuditEvent metadata.
INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", metadata, "occurredAt"
)
SELECT
  gen_random_uuid(), report."tenantId", 'partnerReport.legacyQuarantined',
  'partnerReport', report.id::text,
  jsonb_strip_nulls(jsonb_build_object(
    'statusOutsideAllowlist', report.status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed'),
    'urgencyOutsideAllowlist', report.urgency NOT IN ('routine','urgent','stat'),
    'reviewStateInconsistent',
      (report.status = 'doctor-reviewed' AND (report."reviewedAt" IS NULL OR report."reviewedByUserId" IS NULL))
      OR (report.status <> 'doctor-reviewed' AND (report."reviewedAt" IS NOT NULL OR report."reviewedByUserId" IS NOT NULL)),
    'reviewerTenantMismatch', report."reviewedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" reviewer
      WHERE reviewer.id = report."reviewedByUserId" AND reviewer."tenantId" = report."tenantId"
    ),
    'reconciliationRequired', true,
    'evidenceVersion', 'partner-report-legacy-quarantine-v1'
  )),
  CURRENT_TIMESTAMP
FROM "PartnerReport" report
WHERE report.status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed')
   OR report.urgency NOT IN ('routine','urgent','stat')
   OR (report.status = 'doctor-reviewed' AND (report."reviewedAt" IS NULL OR report."reviewedByUserId" IS NULL))
   OR (report.status <> 'doctor-reviewed' AND (report."reviewedAt" IS NOT NULL OR report."reviewedByUserId" IS NOT NULL))
   OR (report."reviewedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" reviewer
      WHERE reviewer.id = report."reviewedByUserId" AND reviewer."tenantId" = report."tenantId"
   ));

-- A single closed quarantine state replaces values that cannot safely be
-- interpreted. The AuditEvent above proves why reconciliation is required.
UPDATE "PartnerReport" report
SET status = 'legacy-quarantined', urgency = 'legacy-unclassified',
    "reviewedAt" = NULL, "reviewedByUserId" = NULL
WHERE report.status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed')
   OR report.urgency NOT IN ('routine','urgent','stat')
   OR (report.status = 'doctor-reviewed' AND (report."reviewedAt" IS NULL OR report."reviewedByUserId" IS NULL))
   OR (report.status <> 'doctor-reviewed' AND (report."reviewedAt" IS NOT NULL OR report."reviewedByUserId" IS NOT NULL))
   OR (report."reviewedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" reviewer
      WHERE reviewer.id = report."reviewedByUserId" AND reviewer."tenantId" = report."tenantId"
   ));

-- Bind reviewer provenance to the report tenant and prevent deletion from
-- erasing a final review attestation.
ALTER TABLE "PartnerReport"
  DROP CONSTRAINT IF EXISTS "PartnerReport_reviewedByUserId_fkey";

CREATE UNIQUE INDEX "PartnerReport_tenantId_id_key"
  ON "PartnerReport"("tenantId", id);

ALTER TABLE "PartnerReport"
  ADD CONSTRAINT "PartnerReport_status_closed" CHECK (status IN (
    'legacy-quarantined','ordered','sample-collected','pending-result','result-received','doctor-reviewed'
  )),
  ADD CONSTRAINT "PartnerReport_urgency_closed" CHECK (urgency IN (
    'legacy-unclassified','routine','urgent','stat'
  )),
  ADD CONSTRAINT "PartnerReport_review_state_consistent" CHECK (
    (status = 'doctor-reviewed' AND "reviewedAt" IS NOT NULL AND "reviewedByUserId" IS NOT NULL)
    OR (status <> 'doctor-reviewed' AND "reviewedAt" IS NULL AND "reviewedByUserId" IS NULL)
  ),
  ADD CONSTRAINT "PartnerReport_reviewedByUser_fkey"
    FOREIGN KEY ("tenantId", "reviewedByUserId") REFERENCES "User"("tenantId", id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE OR REPLACE FUNCTION enforce_partner_report_lifecycle()
RETURNS trigger AS $$
DECLARE
  old_rank integer;
  new_rank integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'doctor-reviewed' AND (NEW."reviewedAt" IS NULL OR NEW."reviewedByUserId" IS NULL) THEN
      RAISE EXCEPTION 'Reviewed PartnerReport requires reviewer identity and review time';
    END IF;
    IF NEW.status <> 'doctor-reviewed' AND (NEW."reviewedAt" IS NOT NULL OR NEW."reviewedByUserId" IS NOT NULL) THEN
      RAISE EXCEPTION 'Unreviewed PartnerReport cannot contain review evidence';
    END IF;
    RETURN NEW;
  END IF;

  -- Final evidence immutability is checked before the generic ordering rule so
  -- callers receive the accurate invariant and cannot mutate reviewer identity.
  IF OLD.status = 'doctor-reviewed' AND (
    NEW.status IS DISTINCT FROM OLD.status OR
    NEW."reviewedAt" IS DISTINCT FROM OLD."reviewedAt" OR
    NEW."reviewedByUserId" IS DISTINCT FROM OLD."reviewedByUserId" OR
    NEW.summary IS DISTINCT FROM OLD.summary OR
    NEW."patientId" IS DISTINCT FROM OLD."patientId" OR
    NEW."providerRef" IS DISTINCT FROM OLD."providerRef" OR
    NEW."branchId" IS DISTINCT FROM OLD."branchId" OR
    NEW."tenantId" IS DISTINCT FROM OLD."tenantId" OR
    NEW."reportType" IS DISTINCT FROM OLD."reportType" OR
    NEW.partner IS DISTINCT FROM OLD.partner OR
    NEW.urgency IS DISTINCT FROM OLD.urgency OR
    NEW."orderedAt" IS DISTINCT FROM OLD."orderedAt"
  ) THEN
    RAISE EXCEPTION 'Reviewed PartnerReport evidence is immutable';
  END IF;

  IF OLD.status = 'legacy-quarantined' AND NEW.status IS DISTINCT FROM OLD.status THEN
    IF current_setting('app.partner_report_reconciliation', true) IS DISTINCT FROM 'allowed'
       OR NEW.status <> 'ordered' OR NEW.urgency NOT IN ('routine','urgent','stat') THEN
      RAISE EXCEPTION 'Quarantined PartnerReport requires the audited reconciliation path';
    END IF;
  END IF;

  old_rank := CASE OLD.status
    WHEN 'legacy-quarantined' THEN 0 WHEN 'ordered' THEN 1
    WHEN 'sample-collected' THEN 2 WHEN 'pending-result' THEN 3
    WHEN 'result-received' THEN 4 WHEN 'doctor-reviewed' THEN 5 ELSE -1 END;
  new_rank := CASE NEW.status
    WHEN 'legacy-quarantined' THEN 0 WHEN 'ordered' THEN 1
    WHEN 'sample-collected' THEN 2 WHEN 'pending-result' THEN 3
    WHEN 'result-received' THEN 4 WHEN 'doctor-reviewed' THEN 5 ELSE -1 END;

  IF new_rank < old_rank THEN
    RAISE EXCEPTION 'PartnerReport status cannot move backwards';
  END IF;
  IF NEW.status = 'doctor-reviewed' AND OLD.status <> 'result-received' THEN
    RAISE EXCEPTION 'PartnerReport must be received before review';
  END IF;
  IF NEW.status = 'doctor-reviewed' AND (NEW."reviewedAt" IS NULL OR NEW."reviewedByUserId" IS NULL) THEN
    RAISE EXCEPTION 'Reviewed PartnerReport requires reviewer identity and review time';
  END IF;
  IF NEW.status <> 'doctor-reviewed' AND (NEW."reviewedAt" IS NOT NULL OR NEW."reviewedByUserId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Unreviewed PartnerReport cannot contain review evidence';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "PartnerReport_lifecycle_integrity"
BEFORE INSERT OR UPDATE ON "PartnerReport"
FOR EACH ROW EXECUTE FUNCTION enforce_partner_report_lifecycle();

-- Preserve historical appointment branch/timezone attribution when a provider
-- is reassigned. New/edited appointment assignments still must match the
-- provider's current branch, but changing ProviderProfile.branchId no longer
-- rewrites or blocks immutable historical Appointment.branchId values.
CREATE UNIQUE INDEX "ProviderProfile_tenantId_id_key"
  ON "ProviderProfile"("tenantId", id);

ALTER TABLE "Appointment"
  DROP CONSTRAINT "Appointment_providerProfileId_fkey",
  ADD CONSTRAINT "Appointment_providerProfileId_fkey"
    FOREIGN KEY ("tenantId", "providerProfileId") REFERENCES "ProviderProfile"("tenantId", id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE OR REPLACE FUNCTION enforce_appointment_provider_current_branch()
RETURNS trigger AS $$
BEGIN
  IF NEW."providerProfileId" IS NOT NULL AND (
    TG_OP = 'INSERT'
    OR NEW."providerProfileId" IS DISTINCT FROM OLD."providerProfileId"
    OR NEW."branchId" IS DISTINCT FROM OLD."branchId"
    OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
  ) AND NOT EXISTS (
    SELECT 1 FROM "ProviderProfile" provider
    WHERE provider.id = NEW."providerProfileId"
      AND provider."tenantId" = NEW."tenantId"
      AND provider."branchId" = NEW."branchId"
  ) THEN
    RAISE EXCEPTION 'Appointment provider must belong to the appointment tenant and current branch';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Appointment_provider_current_branch"
BEFORE INSERT OR UPDATE OF "providerProfileId", "branchId", "tenantId" ON "Appointment"
FOR EACH ROW EXECUTE FUNCTION enforce_appointment_provider_current_branch();
