-- Close the remaining tenant/branch integrity gap on AppointmentRequest.branchId.
--
-- Upgrade strategy:
--   * fail when durable clinical evidence disagrees (automatic repair is unsafe),
--   * backfill a missing branch from one deterministic patient/appointment source,
--   * quarantine a branch-only cross-tenant assignment by clearing it and returning
--     a non-terminal request to MISSING_INFO for audited administrator remediation,
--   * enforce the tenant+branch tuple for every future write.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "AppointmentRequest" request
    JOIN "Patient" patient
      ON patient."tenantId" = request."tenantId" AND patient.id = request."patientId"
    JOIN "Appointment" appointment
      ON appointment."tenantId" = request."tenantId" AND appointment.id = request."bookedAppointmentId"
    WHERE patient."branchId" <> appointment."branchId"
  ) THEN
    RAISE EXCEPTION 'AppointmentRequest durable branch evidence disagrees; manual clinical review required';
  END IF;
END
$$;

UPDATE "AppointmentRequest" request
SET "branchId" = patient."branchId"
FROM "Patient" patient
WHERE request."tenantId" = patient."tenantId"
  AND request."patientId" = patient.id;

UPDATE "AppointmentRequest" request
SET "branchId" = appointment."branchId"
FROM "Appointment" appointment
WHERE request."tenantId" = appointment."tenantId"
  AND request."bookedAppointmentId" = appointment.id;

-- The old single-column FK proves that the branch exists, but not that it is
-- owned by the request tenant. Rows without a clinical binding can be safely
-- quarantined for the explicit OWNER/ADMIN repair workflow.
UPDATE "AppointmentRequest" request
SET "branchId" = NULL,
    status = CASE
      WHEN request.status IN ('PENDING_REVIEW', 'MISSING_INFO') THEN 'MISSING_INFO'::"AppointmentRequestStatus"
      ELSE request.status
    END,
    "outcomeReason" = CASE
      WHEN request.status IN ('PENDING_REVIEW', 'MISSING_INFO')
        THEN COALESCE(request."outcomeReason", 'Branch assignment requires administrator verification.')
      ELSE request."outcomeReason"
    END
WHERE request."branchId" IS NOT NULL
  AND request."patientId" IS NULL
  AND request."bookedAppointmentId" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "Branch" branch
    WHERE branch."tenantId" = request."tenantId"
      AND branch.id = request."branchId"
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "AppointmentRequest" request
    LEFT JOIN "Branch" branch
      ON branch."tenantId" = request."tenantId" AND branch.id = request."branchId"
    WHERE request."branchId" IS NOT NULL AND branch.id IS NULL
  ) THEN
    RAISE EXCEPTION 'AppointmentRequest branch scope remains invalid after deterministic repair';
  END IF;
END
$$;

ALTER TABLE "AppointmentRequest" DROP CONSTRAINT "AppointmentRequest_branchId_fkey";

-- The RLS tenant-integrity migration generated a hash-named composite companion
-- for the legacy id-only FK. Replace that implementation detail with one stable
-- schema-owned constraint instead of retaining two duplicate tuple FKs.
DO $$
DECLARE duplicate record;
BEGIN
  FOR duplicate IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class parent ON parent.oid = con.confrelid
    WHERE con.conrelid = '"AppointmentRequest"'::regclass
      AND con.contype = 'f'
      AND parent.relname = 'Branch'
  LOOP
    EXECUTE format('ALTER TABLE "AppointmentRequest" DROP CONSTRAINT %I', duplicate.conname);
  END LOOP;
END
$$;

ALTER TABLE "AppointmentRequest"
  ADD CONSTRAINT "AppointmentRequest_branchId_fkey"
  FOREIGN KEY ("tenantId", "branchId")
  REFERENCES "Branch"("tenantId", "id")
  MATCH SIMPLE
  ON DELETE RESTRICT ON UPDATE RESTRICT;
