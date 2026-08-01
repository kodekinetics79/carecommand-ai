CREATE OR REPLACE FUNCTION carecommand_external_identifier_has_ambiguous_character(value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM regexp_split_to_table(value, '') AS character
    CROSS JOIN LATERAL (SELECT ascii(character) AS codepoint) AS decoded
    WHERE codepoint BETWEEN 0 AND 31
       OR codepoint BETWEEN 127 AND 159
       OR codepoint IN (173, 1564, 1757, 1807, 2274, 6158, 65279, 65529, 65530, 65531, 69821, 69837, 917505)
       OR codepoint BETWEEN 1536 AND 1541
       OR codepoint BETWEEN 2192 AND 2193
       OR codepoint BETWEEN 8203 AND 8207
       OR codepoint BETWEEN 8234 AND 8238
       OR codepoint BETWEEN 8288 AND 8292
       OR codepoint BETWEEN 8294 AND 8303
       OR codepoint BETWEEN 78896 AND 78911
       OR codepoint BETWEEN 113824 AND 113827
       OR codepoint BETWEEN 119155 AND 119162
       OR codepoint BETWEEN 917536 AND 917631
  )
$fn$;

CREATE OR REPLACE FUNCTION carecommand_canonical_external_identifier(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public
AS $fn$
  SELECT normalize(btrim(value, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'), NFC)
$fn$;

REVOKE ALL ON FUNCTION carecommand_external_identifier_has_ambiguous_character(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION carecommand_canonical_external_identifier(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION carecommand_external_identifier_has_ambiguous_character(text) TO app_rls;
GRANT EXECUTE ON FUNCTION carecommand_canonical_external_identifier(text) TO app_rls;

CREATE TEMP TABLE enrollment_external_ref_plan AS
WITH canonical AS (
  SELECT enrollment.id,
         enrollment."tenantId",
         enrollment."patientId",
         enrollment."providerKey",
         enrollment.status,
         enrollment."externalRef" AS raw_ref,
         carecommand_canonical_external_identifier(enrollment."externalRef") AS canonical_ref,
         carecommand_external_identifier_has_ambiguous_character(enrollment."externalRef") AS has_ambiguous_character
  FROM "PatientDeviceEnrollment" AS enrollment
  WHERE enrollment."externalRef" IS NOT NULL
), classified AS (
  SELECT canonical.*,
         canonical.canonical_ref = ''
           OR char_length(canonical.canonical_ref) > 120
           OR canonical.has_ambiguous_character AS invalid,
         count(*) FILTER (
           WHERE canonical.status <> 'ended'
             AND canonical.canonical_ref <> ''
             AND char_length(canonical.canonical_ref) <= 120
             AND NOT canonical.has_ambiguous_character
         ) OVER (PARTITION BY canonical."tenantId", canonical."providerKey", canonical.canonical_ref) AS live_equivalent_count
  FROM canonical
)
SELECT *,
       status <> 'ended' AND NOT invalid AND live_equivalent_count > 1 AS collision
FROM classified;

-- Migration-owned append-only evidence stores hashes and disposition only;
-- the raw provider identifier is never copied into logs or audit metadata.
INSERT INTO "AuditEvent" (id, "tenantId", action, resource, "resourceId", metadata, "occurredAt")
SELECT gen_random_uuid(), plan."tenantId",
       'connectedcare.enrollment.external_ref_migration',
       'patientDeviceEnrollment', plan.id::text,
       jsonb_build_object(
         'providerKey', plan."providerKey",
         'rawRefSha256', encode(sha256(convert_to(plan.raw_ref, 'UTF8')), 'hex'),
         'canonicalRefSha256', CASE WHEN plan.invalid THEN NULL ELSE encode(sha256(convert_to(plan.canonical_ref, 'UTF8')), 'hex') END,
         'outcome', CASE WHEN plan.invalid THEN 'quarantined_invalid' WHEN plan.collision THEN 'quarantined_collision' ELSE 'canonicalized' END,
         'reason', CASE WHEN plan.invalid THEN 'invalid_bounded_nfc_identifier' WHEN plan.collision THEN 'canonical_identity_collision' ELSE 'nfc_canonicalization' END
       ),
       now()
FROM enrollment_external_ref_plan AS plan
WHERE plan.invalid OR plan.collision OR plan.raw_ref IS DISTINCT FROM plan.canonical_ref;

UPDATE "PatientDeviceEnrollment" AS enrollment
SET "externalRef" = CASE WHEN plan.invalid OR plan.collision THEN NULL ELSE plan.canonical_ref END,
    status = CASE WHEN plan.invalid OR plan.collision THEN 'ended' ELSE enrollment.status END,
    "endedAt" = CASE WHEN plan.invalid OR plan.collision THEN COALESCE(enrollment."endedAt", now()) ELSE enrollment."endedAt" END,
    "updatedAt" = now()
FROM enrollment_external_ref_plan AS plan
WHERE enrollment.id = plan.id;

ALTER TABLE "PatientDeviceEnrollment"
  ADD CONSTRAINT "PatientDeviceEnrollment_externalRef_canonical_check"
  CHECK (
    "externalRef" IS NULL OR (
      "externalRef" = carecommand_canonical_external_identifier("externalRef")
      AND "externalRef" <> ''
      AND char_length("externalRef") <= 120
      AND NOT carecommand_external_identifier_has_ambiguous_character("externalRef")
    )
  );

CREATE UNIQUE INDEX "PatientDeviceEnrollment_live_externalRef_key"
  ON "PatientDeviceEnrollment"("tenantId", "providerKey", "externalRef")
  WHERE "externalRef" IS NOT NULL AND status <> 'ended';

DROP TABLE enrollment_external_ref_plan;
