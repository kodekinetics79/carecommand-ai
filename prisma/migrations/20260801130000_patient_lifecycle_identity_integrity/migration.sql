-- Patient lifecycle/identity integrity.
-- Refuse deployment over ambiguous active canonical identities so the database
-- uniqueness contract is never enabled by silently merging clinical records.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Patient"
    WHERE "deletedAt" IS NULL AND email IS NOT NULL AND btrim(email) <> ''
    GROUP BY "tenantId", lower(btrim("firstName")), lower(btrim("lastName")), lower(btrim(email)) HAVING count(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM "Patient"
    WHERE "deletedAt" IS NULL AND phone IS NOT NULL
      AND regexp_replace(phone, '[^0-9]', '', 'g') <> ''
    GROUP BY "tenantId", lower(btrim("firstName")), lower(btrim("lastName")), regexp_replace(phone, '[^0-9]', '', 'g') HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'patient canonical identity duplicates require explicit resolution before migration';
  END IF;
END $$;

CREATE UNIQUE INDEX "Patient_active_canonical_email_key"
  ON "Patient" ("tenantId", lower(btrim("firstName")), lower(btrim("lastName")), lower(btrim(email)))
  WHERE "deletedAt" IS NULL AND email IS NOT NULL AND btrim(email) <> '';

CREATE UNIQUE INDEX "Patient_active_canonical_phone_key"
  ON "Patient" ("tenantId", lower(btrim("firstName")), lower(btrim("lastName")), regexp_replace(phone, '[^0-9]', '', 'g'))
  WHERE "deletedAt" IS NULL AND phone IS NOT NULL
    AND regexp_replace(phone, '[^0-9]', '', 'g') <> '';

CREATE OR REPLACE FUNCTION carecommand_lock_active_patient_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  patient_deleted_at timestamp(3);
  patient_branch_id uuid;
  lock_key text;
BEGIN
  IF NEW."patientId" IS NULL THEN RETURN NEW; END IF;

  -- Appointment history does not prevent archive. Only active future bookings
  -- and unresolved current/future requests participate in this lifecycle fence.
  IF TG_TABLE_NAME = 'Appointment' THEN
    IF NOT (
      NEW."deletedAt" IS NULL
      AND NEW.status::text NOT IN ('CANCELED', 'NO_SHOW', 'COMPLETED')
      AND NEW."startsAt" >= CURRENT_TIMESTAMP
    ) THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'AppointmentRequest' THEN
    IF NOT (
      NEW.status::text IN ('PENDING_REVIEW', 'MISSING_INFO')
      AND (NEW."requestedDateTime" IS NULL OR NEW."requestedDateTime" >= CURRENT_TIMESTAMP)
    ) THEN RETURN NEW; END IF;
  ELSE
    RAISE EXCEPTION 'unsupported patient lifecycle guard table';
  END IF;

  PERFORM set_config('lock_timeout', '5000ms', true);
  lock_key := 'patient-lifecycle:' || NEW."tenantId"::text || ':' || NEW."patientId"::text;
  PERFORM pg_advisory_xact_lock(hashtextextended(lock_key, 0));
  SELECT "deletedAt", "branchId" INTO patient_deleted_at, patient_branch_id
    FROM "Patient"
    WHERE id = NEW."patientId" AND "tenantId" = NEW."tenantId"
    FOR UPDATE;
  IF NOT FOUND OR patient_deleted_at IS NOT NULL OR patient_branch_id IS DISTINCT FROM NEW."branchId" THEN
    RAISE EXCEPTION 'patient_inactive_or_scope_mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Appointment_patient_lifecycle_guard"
  BEFORE INSERT OR UPDATE OF "patientId", "branchId", "startsAt", status, "deletedAt"
  ON "Appointment" FOR EACH ROW EXECUTE FUNCTION carecommand_lock_active_patient_lifecycle();

CREATE TRIGGER "AppointmentRequest_patient_lifecycle_guard"
  BEFORE INSERT OR UPDATE OF "patientId", "branchId", "requestedDateTime", status
  ON "AppointmentRequest" FOR EACH ROW EXECUTE FUNCTION carecommand_lock_active_patient_lifecycle();
