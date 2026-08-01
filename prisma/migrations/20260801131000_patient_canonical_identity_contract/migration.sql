-- Canonical patient identity contract shared with server/lib/patientIdentity.ts.
-- The explicit whitespace set avoids database-locale-dependent \s semantics.
CREATE OR REPLACE FUNCTION carecommand_canonical_patient_text(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
RETURNS NULL ON NULL INPUT
SET search_path = pg_catalog
AS $$
  SELECT lower(btrim(regexp_replace(
    normalize(value, NFKC),
    U&'[\0009-\000D\0020\0085\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+',
    ' ',
    'g'
  )));
$$;

CREATE OR REPLACE FUNCTION carecommand_canonical_patient_phone(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
RETURNS NULL ON NULL INPUT
SET search_path = pg_catalog
AS $$
  SELECT nullif(regexp_replace(normalize(value, NFKC), '[^0-9]', '', 'g'), '');
$$;

-- Fail closed on newly-visible NFKC/whitespace duplicates. This migration does
-- not choose a clinical survivor or silently rewrite any patient record.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Patient"
    WHERE "deletedAt" IS NULL
      AND carecommand_canonical_patient_text(email) <> ''
    GROUP BY "tenantId",
      carecommand_canonical_patient_text("firstName"),
      carecommand_canonical_patient_text("lastName"),
      carecommand_canonical_patient_text(email)
    HAVING count(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM "Patient"
    WHERE "deletedAt" IS NULL
      AND carecommand_canonical_patient_phone(phone) IS NOT NULL
    GROUP BY "tenantId",
      carecommand_canonical_patient_text("firstName"),
      carecommand_canonical_patient_text("lastName"),
      carecommand_canonical_patient_phone(phone)
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'patient canonical identity duplicates require explicit manual resolution before migration';
  END IF;
END $$;

DROP INDEX IF EXISTS "Patient_active_canonical_email_key";
DROP INDEX IF EXISTS "Patient_active_canonical_phone_key";

CREATE UNIQUE INDEX "Patient_active_canonical_email_key"
  ON "Patient" (
    "tenantId",
    carecommand_canonical_patient_text("firstName"),
    carecommand_canonical_patient_text("lastName"),
    carecommand_canonical_patient_text(email)
  )
  WHERE "deletedAt" IS NULL
    AND carecommand_canonical_patient_text(email) <> '';

CREATE UNIQUE INDEX "Patient_active_canonical_phone_key"
  ON "Patient" (
    "tenantId",
    carecommand_canonical_patient_text("firstName"),
    carecommand_canonical_patient_text("lastName"),
    carecommand_canonical_patient_phone(phone)
  )
  WHERE "deletedAt" IS NULL
    AND carecommand_canonical_patient_phone(phone) IS NOT NULL;
