-- Every evidence-version stream present before database-derived snapshot
-- binding is unprovable: the former trigger validated only the outer row hash,
-- so a fabricated 64-character snapshot could be wrapped in a valid digest.
-- Reset all such streams fail-closed and retain deterministic audit receipts.

CREATE TEMP TABLE compliance_unproven_legacy_evidence_streams AS
SELECT
  version_row."tenantId",
  version_row."evidenceId",
  count(*)::integer AS version_count,
  jsonb_agg(version_row.id::text ORDER BY version_row.version, version_row."createdAt", version_row.id) AS version_ids,
  min(version_row."createdAt") AS first_version_at,
  max(version_row."createdAt") AS last_version_at
FROM "ComplianceEvidenceVersion" version_row
WHERE to_regprocedure('public.compliance_legacy_chain_reset_applied()') IS NULL
GROUP BY version_row."tenantId", version_row."evidenceId";

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", metadata, "occurredAt"
)
SELECT
  (
    substr(receipt_hash.value, 1, 8) || '-' ||
    substr(receipt_hash.value, 9, 4) || '-' ||
    substr(receipt_hash.value, 13, 4) || '-' ||
    substr(receipt_hash.value, 17, 4) || '-' ||
    substr(receipt_hash.value, 21, 12)
  )::uuid,
  legacy."tenantId",
  'compliance.evidenceVersion.pre_snapshot_guard_chain_reset',
  'complianceEvidence',
  legacy."evidenceId"::text,
  jsonb_build_object(
    'reason', 'stream_predates_database_snapshot_binding_and_cannot_be_independently_proven',
    'removedVersionCount', legacy.version_count,
    'removedVersionIds', legacy.version_ids,
    'firstVersionAt', legacy.first_version_at,
    'lastVersionAt', legacy.last_version_at,
    'reviewStatusResetTo', 'PENDING'
  ),
  now()
FROM compliance_unproven_legacy_evidence_streams legacy
CROSS JOIN LATERAL (
  SELECT encode(digest(
    convert_to('compliance-pre-snapshot-reset:' || legacy."tenantId"::text || ':' || legacy."evidenceId"::text, 'UTF8'),
    'sha256'
  ), 'hex') AS value
) receipt_hash;

UPDATE "ComplianceEvidence" evidence
SET "reviewStatus" = 'PENDING', "reviewedAt" = NULL, "updatedAt" = now()
FROM compliance_unproven_legacy_evidence_streams legacy
WHERE evidence.id = legacy."evidenceId"
  AND evidence."tenantId" = legacy."tenantId";

DELETE FROM "ComplianceEvidenceVersion" version_row
USING compliance_unproven_legacy_evidence_streams legacy
WHERE version_row."evidenceId" = legacy."evidenceId"
  AND version_row."tenantId" = legacy."tenantId";

DROP TABLE compliance_unproven_legacy_evidence_streams;

-- A persistent, privilege-restricted marker makes an intentional SQL replay a
-- no-op for streams created after the trusted snapshot boundary.
CREATE OR REPLACE FUNCTION compliance_legacy_chain_reset_applied()
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT true
$fn$;
REVOKE ALL ON FUNCTION compliance_legacy_chain_reset_applied() FROM PUBLIC;
