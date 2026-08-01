-- PartnerReport is a workflow/document registry, not a laboratory result or
-- EHR. Close its stored state vocabulary and prevent backwards/fabricated
-- review transitions even when a caller bypasses the HTTP route.

UPDATE "PartnerReport"
SET status = 'ordered', "reviewedAt" = NULL, "reviewedByUserId" = NULL
WHERE status NOT IN ('ordered', 'sample-collected', 'pending-result', 'result-received', 'doctor-reviewed');

UPDATE "PartnerReport"
SET urgency = 'routine'
WHERE urgency NOT IN ('routine', 'urgent', 'stat');

UPDATE "PartnerReport"
SET "reviewedAt" = NULL, "reviewedByUserId" = NULL
WHERE status <> 'doctor-reviewed';

-- A legacy row with no review timestamp has no durable review evidence.
UPDATE "PartnerReport"
SET status = 'result-received', "reviewedByUserId" = NULL
WHERE status = 'doctor-reviewed' AND "reviewedAt" IS NULL;

ALTER TABLE "PartnerReport"
  ADD CONSTRAINT "PartnerReport_status_closed" CHECK (status IN ('ordered', 'sample-collected', 'pending-result', 'result-received', 'doctor-reviewed')),
  ADD CONSTRAINT "PartnerReport_urgency_closed" CHECK (urgency IN ('routine', 'urgent', 'stat')),
  ADD CONSTRAINT "PartnerReport_review_state_consistent" CHECK (
    (status = 'doctor-reviewed' AND "reviewedAt" IS NOT NULL)
    OR (status <> 'doctor-reviewed' AND "reviewedAt" IS NULL AND "reviewedByUserId" IS NULL)
  );

CREATE OR REPLACE FUNCTION enforce_partner_report_lifecycle()
RETURNS trigger AS $$
DECLARE
  old_rank integer;
  new_rank integer;
BEGIN
  old_rank := CASE OLD.status
    WHEN 'ordered' THEN 1 WHEN 'sample-collected' THEN 2
    WHEN 'pending-result' THEN 3 WHEN 'result-received' THEN 4
    WHEN 'doctor-reviewed' THEN 5 ELSE 0 END;
  new_rank := CASE NEW.status
    WHEN 'ordered' THEN 1 WHEN 'sample-collected' THEN 2
    WHEN 'pending-result' THEN 3 WHEN 'result-received' THEN 4
    WHEN 'doctor-reviewed' THEN 5 ELSE 0 END;

  IF new_rank < old_rank THEN
    RAISE EXCEPTION 'PartnerReport status cannot move backwards';
  END IF;
  IF NEW.status = 'doctor-reviewed' AND OLD.status <> 'result-received' THEN
    RAISE EXCEPTION 'PartnerReport must be received before review';
  END IF;
  IF OLD.status = 'doctor-reviewed' AND (
    NEW.status IS DISTINCT FROM OLD.status OR
    NEW."reviewedAt" IS DISTINCT FROM OLD."reviewedAt" OR
    NEW.summary IS DISTINCT FROM OLD.summary OR
    NEW."patientId" IS DISTINCT FROM OLD."patientId" OR
    NEW."providerRef" IS DISTINCT FROM OLD."providerRef" OR
    NEW."branchId" IS DISTINCT FROM OLD."branchId" OR
    NEW."reportType" IS DISTINCT FROM OLD."reportType" OR
    NEW.partner IS DISTINCT FROM OLD.partner OR
    NEW.urgency IS DISTINCT FROM OLD.urgency OR
    NEW."orderedAt" IS DISTINCT FROM OLD."orderedAt"
  ) THEN
    RAISE EXCEPTION 'Reviewed PartnerReport evidence is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "PartnerReport_lifecycle_integrity"
BEFORE UPDATE ON "PartnerReport"
FOR EACH ROW EXECUTE FUNCTION enforce_partner_report_lifecycle();
