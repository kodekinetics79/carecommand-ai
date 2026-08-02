-- Close the compliance evidence three-valued-logic bypass and make terminal
-- compliance workflows immutable at the database boundary.

-- A pre-guard database could contain chains that cannot be trusted because a
-- nullable actor (or another malformed chain component) defeated ordinary SQL
-- comparisons. Preserve an explicit audit receipt, reset the parent evidence
-- to pending, and remove the untrustworthy chain before enforcing NOT NULL.
CREATE TEMP TABLE compliance_invalid_evidence_streams AS
WITH ordered AS (
  SELECT
    version_row.*,
    row_number() OVER (
      PARTITION BY version_row."evidenceId"
      ORDER BY version_row.version, version_row."createdAt", version_row.id
    ) AS expected_version,
    lag(version_row."rowHash") OVER (
      PARTITION BY version_row."evidenceId"
      ORDER BY version_row.version, version_row."createdAt", version_row.id
    ) AS expected_prev_hash
  FROM "ComplianceEvidenceVersion" version_row
), checked AS (
  SELECT
    ordered.*,
    encode(digest(
      ordered."tenantId"::text || '|' || ordered."evidenceId"::text || '|' || ordered.version::text || '|' ||
      ordered."changeType" || '|' || ordered."contentHash" || '|' || COALESCE(ordered."prevHash", '') || '|' ||
      ordered."actorUserId"::text,
      'sha256'
    ), 'hex') AS expected_row_hash
  FROM ordered
)
SELECT
  checked."tenantId",
  checked."evidenceId",
  count(*)::integer AS version_count,
  jsonb_agg(checked.id::text ORDER BY checked.version, checked."createdAt", checked.id) AS version_ids
FROM checked
WHERE checked."actorUserId" IS NULL
   OR checked.version <> checked.expected_version
   OR checked."changeType" = ''
   OR checked."contentHash" !~ '^[0-9a-f]{64}$'
   OR checked."rowHash" !~ '^[0-9a-f]{64}$'
   OR (checked."prevHash" IS NOT NULL AND checked."prevHash" !~ '^[0-9a-f]{64}$')
   OR checked."prevHash" IS DISTINCT FROM checked.expected_prev_hash
   OR checked."rowHash" IS DISTINCT FROM checked.expected_row_hash
GROUP BY checked."tenantId", checked."evidenceId";

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", metadata, "occurredAt"
)
SELECT
  gen_random_uuid(), invalid."tenantId",
  'compliance.evidenceVersion.invalid_chain_reset',
  'complianceEvidence', invalid."evidenceId"::text,
  jsonb_build_object(
    'reason', 'pre_guard_chain_failed_integrity_validation',
    'removedVersionCount', invalid.version_count,
    'removedVersionIds', invalid.version_ids,
    'reviewStatusResetTo', 'PENDING'
  ),
  now()
FROM compliance_invalid_evidence_streams invalid;

UPDATE "ComplianceEvidence" evidence
SET "reviewStatus" = 'PENDING', "reviewedAt" = NULL, "updatedAt" = now()
FROM compliance_invalid_evidence_streams invalid
WHERE evidence.id = invalid."evidenceId"
  AND evidence."tenantId" = invalid."tenantId";

DELETE FROM "ComplianceEvidenceVersion" version_row
USING compliance_invalid_evidence_streams invalid
WHERE version_row."evidenceId" = invalid."evidenceId"
  AND version_row."tenantId" = invalid."tenantId";

DROP TABLE compliance_invalid_evidence_streams;

ALTER TABLE "ComplianceEvidenceVersion"
  ALTER COLUMN "actorUserId" SET NOT NULL;

-- The snapshot digest is derived from the database-current evidence row and
-- its sorted control links. The writer cannot substitute an arbitrary
-- 64-character digest and merely recompute the outer row hash around it.
CREATE OR REPLACE FUNCTION compliance_evidence_snapshot_hash(
  p_tenant_id uuid,
  p_evidence_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  snapshot_hash text;
BEGIN
  IF NOT public.app_rls_tenant_allowed(p_tenant_id) THEN
    RAISE EXCEPTION 'Compliance evidence snapshot tenant context denied' USING ERRCODE = '42501';
  END IF;

  SELECT encode(digest(convert_to(
    'tenantId=' || evidence."tenantId"::text || E'\n' ||
    'evidenceId=' || evidence.id::text || E'\n' ||
    'title=hex:' || encode(convert_to(evidence.title, 'UTF8'), 'hex') || E'\n' ||
    'description=' || CASE WHEN evidence.description IS NULL THEN 'null' ELSE 'hex:' || encode(convert_to(evidence.description, 'UTF8'), 'hex') END || E'\n' ||
    'ownerUserId=' || COALESCE(evidence."ownerUserId"::text, 'null') || E'\n' ||
    'reviewStatus=' || evidence."reviewStatus"::text || E'\n' ||
    'sourceType=hex:' || encode(convert_to(evidence."sourceType", 'UTF8'), 'hex') || E'\n' ||
    'externalUrl=' || CASE WHEN evidence."externalUrl" IS NULL THEN 'null' ELSE 'hex:' || encode(convert_to(evidence."externalUrl", 'UTF8'), 'hex') END || E'\n' ||
    'artifactContentHash=' || COALESCE('hex:' || encode(convert_to(evidence."contentHash", 'UTF8'), 'hex'), 'null') || E'\n' ||
    'auditorNotes=' || CASE WHEN evidence."auditorNotes" IS NULL THEN 'null' ELSE 'hex:' || encode(convert_to(evidence."auditorNotes", 'UTF8'), 'hex') END || E'\n' ||
    'expiresAt=' || CASE WHEN evidence."expiresAt" IS NULL THEN 'null' ELSE to_char(evidence."expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END || E'\n' ||
    'reviewedAt=' || CASE WHEN evidence."reviewedAt" IS NULL THEN 'null' ELSE to_char(evidence."reviewedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END || E'\n' ||
    'deletedAt=' || CASE WHEN evidence."deletedAt" IS NULL THEN 'null' ELSE to_char(evidence."deletedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END || E'\n' ||
    'controlIds=' || COALESCE((
      SELECT string_agg(link."controlId"::text, ',' ORDER BY link."controlId"::text)
      FROM public."ComplianceControlEvidence" link
      WHERE link."tenantId" = p_tenant_id
        AND link."evidenceId" = p_evidence_id
    ), '')
  , 'UTF8'), 'sha256'), 'hex')
  INTO snapshot_hash
  FROM public."ComplianceEvidence" evidence
  WHERE evidence.id = p_evidence_id
    AND evidence."tenantId" = p_tenant_id;

  IF snapshot_hash IS NULL THEN
    RAISE EXCEPTION 'Compliance evidence snapshot parent not found' USING ERRCODE = '23514';
  END IF;

  RETURN snapshot_hash;
END
$fn$;
REVOKE ALL ON FUNCTION compliance_evidence_snapshot_hash(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance_evidence_snapshot_hash(uuid, uuid) TO app_rls;

-- Replace the original trigger body. Every hash-bound value is now either
-- non-null by schema or explicitly validated before any concatenation.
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
  expected_snapshot_hash text;
  expected_row_hash text;
  context_actor text := NULLIF(current_setting('app.current_actor_id', true), '');
BEGIN
  IF NOT public.app_rls_tenant_allowed(NEW."tenantId") THEN
    RAISE EXCEPTION 'Compliance evidence version tenant context denied' USING ERRCODE = '42501';
  END IF;
  IF NEW."actorUserId" IS NULL THEN
    RAISE EXCEPTION 'Compliance evidence version actor is required' USING ERRCODE = '23502';
  END IF;
  IF context_actor IS NULL
     OR context_actor !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NEW."actorUserId"::text <> lower(context_actor) THEN
    RAISE EXCEPTION 'Compliance evidence version actor context mismatch' USING ERRCODE = '42501';
  END IF;
  IF NEW.version < 1
     OR NEW."changeType" IS NULL OR NEW."changeType" = ''
     OR NEW."contentHash" IS NULL OR NEW."contentHash" !~ '^[0-9a-f]{64}$'
     OR NEW."rowHash" IS NULL OR NEW."rowHash" !~ '^[0-9a-f]{64}$'
     OR (NEW."prevHash" IS NOT NULL AND NEW."prevHash" !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'Compliance evidence version hash input malformed' USING ERRCODE = '23514';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('compliance-evidence:' || NEW."evidenceId"::text, 0));
  SELECT "tenantId" INTO parent_tenant
  FROM public."ComplianceEvidence"
  WHERE id = NEW."evidenceId";
  IF parent_tenant IS NULL OR parent_tenant <> NEW."tenantId" THEN
    RAISE EXCEPTION 'Compliance evidence version tenant mismatch' USING ERRCODE = '23514';
  END IF;

  SELECT version, "rowHash" INTO prior_version, prior_hash
  FROM public."ComplianceEvidenceVersion"
  WHERE "evidenceId" = NEW."evidenceId"
  ORDER BY version DESC
  LIMIT 1;
  IF NEW.version <> COALESCE(prior_version, 0) + 1
     OR NEW."prevHash" IS DISTINCT FROM prior_hash THEN
    RAISE EXCEPTION 'Compliance evidence version chain conflict' USING ERRCODE = '40001';
  END IF;

  expected_snapshot_hash := public.compliance_evidence_snapshot_hash(NEW."tenantId", NEW."evidenceId");
  IF NEW."contentHash" IS DISTINCT FROM expected_snapshot_hash THEN
    RAISE EXCEPTION 'Compliance evidence version snapshot hash mismatch' USING ERRCODE = '23514';
  END IF;

  expected_row_hash := encode(digest(
    NEW."tenantId"::text || '|' || NEW."evidenceId"::text || '|' || NEW.version::text || '|' ||
    NEW."changeType" || '|' || NEW."contentHash" || '|' || COALESCE(NEW."prevHash", '') || '|' ||
    NEW."actorUserId"::text,
    'sha256'
  ), 'hex');
  IF NEW."rowHash" IS DISTINCT FROM expected_row_hash THEN
    RAISE EXCEPTION 'Compliance evidence version row hash mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION enforce_compliance_evidence_version_chain() FROM PUBLIC;

-- Completed/canceled remediation tasks, resolved incidents, and
-- completed/canceled access reviews are evidence records, not editable state.
-- Cascaded tenant deletion remains possible for explicit lifecycle disposal.
CREATE OR REPLACE FUNCTION reject_terminal_compliance_workflow_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  terminal boolean := false;
BEGIN
  IF TG_TABLE_NAME = 'ComplianceTask' THEN
    terminal := OLD.status::text IN ('COMPLETED', 'CANCELED');
  ELSIF TG_TABLE_NAME = 'SecurityIncident' THEN
    terminal := OLD.status = 'resolved';
  ELSIF TG_TABLE_NAME = 'AccessReview' THEN
    terminal := OLD.status IN ('completed', 'canceled');
  END IF;

  IF terminal THEN
    IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% terminal row is immutable', TG_TABLE_NAME USING ERRCODE = '55000';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$fn$;
REVOKE ALL ON FUNCTION reject_terminal_compliance_workflow_mutation() FROM PUBLIC;

CREATE TRIGGER "ComplianceTask_terminal_immutable"
BEFORE UPDATE OR DELETE ON "ComplianceTask"
FOR EACH ROW EXECUTE FUNCTION reject_terminal_compliance_workflow_mutation();

CREATE TRIGGER "SecurityIncident_terminal_immutable"
BEFORE UPDATE OR DELETE ON "SecurityIncident"
FOR EACH ROW EXECUTE FUNCTION reject_terminal_compliance_workflow_mutation();

CREATE TRIGGER "AccessReview_terminal_immutable"
BEFORE UPDATE OR DELETE ON "AccessReview"
FOR EACH ROW EXECUTE FUNCTION reject_terminal_compliance_workflow_mutation();
