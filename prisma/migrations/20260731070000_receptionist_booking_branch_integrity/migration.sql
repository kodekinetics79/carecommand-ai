-- A tenant RLS policy is not branch authorization. Bind the clinical objects
-- used by receptionist reconciliation to the same tenant+branch tuple so an
-- application regression cannot attach a request to another branch's patient,
-- provider, or appointment.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "Appointment" appointment
    JOIN "Patient" patient
      ON patient."tenantId" = appointment."tenantId" AND patient.id = appointment."patientId"
    WHERE patient."branchId" <> appointment."branchId"
  ) THEN
    RAISE EXCEPTION 'Appointment patient branch mismatch blocks receptionist branch-integrity deployment';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "Appointment" appointment
    JOIN "ProviderProfile" provider
      ON provider."tenantId" = appointment."tenantId" AND provider.id = appointment."providerProfileId"
    WHERE provider."branchId" <> appointment."branchId"
  ) THEN
    RAISE EXCEPTION 'Appointment provider branch mismatch blocks receptionist branch-integrity deployment';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "AppointmentRequest" request
    JOIN "Patient" patient
      ON patient."tenantId" = request."tenantId" AND patient.id = request."patientId"
    WHERE request."branchId" IS NOT NULL AND patient."branchId" <> request."branchId"
  ) THEN
    RAISE EXCEPTION 'AppointmentRequest patient branch mismatch blocks receptionist branch-integrity deployment';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "AppointmentRequest" request
    JOIN "Appointment" appointment
      ON appointment."tenantId" = request."tenantId" AND appointment.id = request."bookedAppointmentId"
    WHERE request."branchId" IS NOT NULL AND appointment."branchId" <> request."branchId"
  ) THEN
    RAISE EXCEPTION 'AppointmentRequest booked appointment branch mismatch blocks receptionist branch-integrity deployment';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "AppointmentRequest" request
    JOIN "Patient" patient
      ON patient."tenantId" = request."tenantId" AND patient.id = request."patientId"
    JOIN "Appointment" appointment
      ON appointment."tenantId" = request."tenantId" AND appointment.id = request."bookedAppointmentId"
    WHERE patient."branchId" <> appointment."branchId"
  ) THEN
    RAISE EXCEPTION 'AppointmentRequest patient and booked appointment disagree on branch';
  END IF;
END
$$;

-- Backfill only deterministic clinical bindings. Requests with no patient or
-- booked appointment remain NULL and therefore require tenant-wide manual data
-- repair; the API never exposes them to a branch-restricted user.
UPDATE "AppointmentRequest" request
SET "branchId" = patient."branchId"
FROM "Patient" patient
WHERE request."branchId" IS NULL
  AND request."tenantId" = patient."tenantId"
  AND request."patientId" = patient.id;

UPDATE "AppointmentRequest" request
SET "branchId" = appointment."branchId"
FROM "Appointment" appointment
WHERE request."branchId" IS NULL
  AND request."tenantId" = appointment."tenantId"
  AND request."bookedAppointmentId" = appointment.id;

CREATE UNIQUE INDEX "Patient_tenantId_branchId_id_key"
  ON "Patient"("tenantId", "branchId", "id");
CREATE UNIQUE INDEX "Appointment_tenantId_branchId_id_key"
  ON "Appointment"("tenantId", "branchId", "id");
CREATE UNIQUE INDEX "ProviderProfile_tenantId_branchId_id_key"
  ON "ProviderProfile"("tenantId", "branchId", "id");

ALTER TABLE "Appointment" DROP CONSTRAINT "Appointment_patientId_fkey";
ALTER TABLE "Appointment" DROP CONSTRAINT "Appointment_providerProfileId_fkey";
ALTER TABLE "AppointmentRequest" DROP CONSTRAINT "AppointmentRequest_patientId_fkey";
ALTER TABLE "AppointmentRequest" DROP CONSTRAINT "AppointmentRequest_tenantId_bookedAppointmentId_fkey";

ALTER TABLE "Appointment"
  ADD CONSTRAINT "Appointment_patientId_fkey"
  FOREIGN KEY ("tenantId", "branchId", "patientId")
  REFERENCES "Patient"("tenantId", "branchId", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "Appointment"
  ADD CONSTRAINT "Appointment_providerProfileId_fkey"
  FOREIGN KEY ("tenantId", "branchId", "providerProfileId")
  REFERENCES "ProviderProfile"("tenantId", "branchId", "id")
  MATCH SIMPLE
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "AppointmentRequest"
  ADD CONSTRAINT "AppointmentRequest_patient_requires_branch_check"
  CHECK ("patientId" IS NULL OR "branchId" IS NOT NULL);
ALTER TABLE "AppointmentRequest"
  ADD CONSTRAINT "AppointmentRequest_booking_requires_branch_check"
  CHECK ("bookedAppointmentId" IS NULL OR "branchId" IS NOT NULL);

ALTER TABLE "AppointmentRequest"
  ADD CONSTRAINT "AppointmentRequest_patientId_fkey"
  FOREIGN KEY ("tenantId", "branchId", "patientId")
  REFERENCES "Patient"("tenantId", "branchId", "id")
  MATCH SIMPLE
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "AppointmentRequest"
  ADD CONSTRAINT "AppointmentRequest_bookedAppointmentId_fkey"
  FOREIGN KEY ("tenantId", "branchId", "bookedAppointmentId")
  REFERENCES "Appointment"("tenantId", "branchId", "id")
  MATCH SIMPLE
  ON DELETE RESTRICT ON UPDATE RESTRICT;
