-- Reputation records carry patient-linked workflow and external-publication
-- claims. Capture a minimized receipt of every legacy value changed, repair
-- branch authority, quarantine ambiguous response claims, and place runtime
-- response mutations behind audited database-authoritative primitives.

-- A short-lived rejected build used this different migration identity. If it
-- reached a database, applying this additive lineage would silently diverge
-- Prisma history even when some SQL happened to look similar. Stop before any
-- DDL and require an evidence-backed convergence procedure.
DO $history_preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public._prisma_migrations
    WHERE migration_name='20260801150000_reputation_lifecycle_integrity'
      AND finished_at IS NOT NULL AND rolled_back_at IS NULL
  ) THEN
    RAISE EXCEPTION USING ERRCODE='55000', MESSAGE=
      'Legacy applied migration 20260801150000_reputation_lifecycle_integrity detected. STOP: do not apply 20260802024000/20260802030000 and do not edit _prisma_migrations. Restore the release that owns 20260801150000, capture a database backup plus migration checksum/schema evidence, and execute a reviewed convergence migration/runbook before retrying.';
  END IF;
END
$history_preflight$;

ALTER TABLE "Review"
  ADD COLUMN "responseStatus" TEXT NOT NULL DEFAULT 'unresponded',
  ADD COLUMN "responseText" TEXT,
  ADD COLUMN "responseEvidenceReference" TEXT,
  ADD COLUMN "responseRecordedAt" TIMESTAMP(3),
  ADD COLUMN "sourceReferenceHash" TEXT;

CREATE INDEX "Review_tenantId_responseStatus_updatedAt_idx"
  ON "Review"("tenantId", "responseStatus", "updatedAt");
CREATE UNIQUE INDEX "Review_tenantId_platform_sourceReferenceHash_key"
  ON "Review"("tenantId", "platform", "sourceReferenceHash");

CREATE TABLE "ReputationLegacyIntegrityEvent" (
  id UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "resourceType" TEXT NOT NULL,
  "resourceId" UUID NOT NULL,
  "issueCode" TEXT NOT NULL,
  "receiptVersion" TEXT NOT NULL DEFAULT 'reputation-integrity-v2',
  "evidenceHash" TEXT NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReputationLegacyIntegrityEvent_pkey" PRIMARY KEY (id),
  CONSTRAINT "ReputationLegacyIntegrityEvent_bounded_check" CHECK (
    length("resourceType") BETWEEN 3 AND 80
    AND length("issueCode") BETWEEN 3 AND 100
    AND "receiptVersion" = 'reputation-integrity-v2'
    AND "evidenceHash" ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT "ReputationLegacyIntegrityEvent_tenant_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ReputationLegacyIntegrityEvent_resource_issue_key"
  ON "ReputationLegacyIntegrityEvent"("resourceType","resourceId","issueCode");
CREATE UNIQUE INDEX "ReputationLegacyIntegrityEvent_tenantId_id_key"
  ON "ReputationLegacyIntegrityEvent"("tenantId",id);
CREATE INDEX "ReputationLegacyIntegrityEvent_tenant_issue_idx"
  ON "ReputationLegacyIntegrityEvent"("tenantId","issueCode","observedAt" DESC);

-- jsonb has a deterministic key ordering. Text-bearing fields are represented
-- only by SHA-256 + byte length, producing a bounded canonical snapshot while
-- distinguishing NULL, empty, and non-empty values. Restricted identifiers,
-- hashes, lengths and timestamps remain regulated evidence in context.
WITH issues AS (
  SELECT
    r."tenantId", 'Review'::text AS resource_type, r.id AS resource_id,
    'response_state_reconciliation_required'::text AS issue_code,
    jsonb_build_object(
      'receiptVersion','reputation-integrity-v2',
      'resourceType','Review','issueCode','response_state_reconciliation_required',
      'tenantId',r."tenantId"::text,'id',r.id::text,
      'branchId',r."branchId"::text,'patientId',r."patientId"::text,
      'responseStatus',r."responseStatus",'responded',r.responded,
      'responseText',CASE WHEN r."responseText" IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
        'sha256',encode(sha256(convert_to(r."responseText",'UTF8')),'hex'),'octets',octet_length(r."responseText")) END,
      'responseEvidenceReference',CASE WHEN r."responseEvidenceReference" IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
        'sha256',encode(sha256(convert_to(r."responseEvidenceReference",'UTF8')),'hex'),'octets',octet_length(r."responseEvidenceReference")) END,
      'responseRecordedAt',to_char(r."responseRecordedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'aiDraftResponse',CASE WHEN r."aiDraftResponse" IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
        'sha256',encode(sha256(convert_to(r."aiDraftResponse",'UTF8')),'hex'),'octets',octet_length(r."aiDraftResponse")) END,
      'createdAt',to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'updatedAt',to_char(r."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
    ) AS snapshot
  FROM "Review" r
  WHERE r.responded=TRUE
     OR r."responseStatus" <> 'unresponded'
     OR r."responseText" IS NOT NULL
     OR r."responseEvidenceReference" IS NOT NULL
     OR r."responseRecordedAt" IS NOT NULL
     OR r."aiDraftResponse" IS NOT NULL

  UNION ALL
  SELECT
    r."tenantId", 'Review', r.id, 'patient_branch_rebound',
    jsonb_build_object(
      'receiptVersion','reputation-integrity-v2','resourceType','Review','issueCode','patient_branch_rebound',
      'tenantId',r."tenantId"::text,'id',r.id::text,
      'branchId',r."branchId"::text,'patientId',r."patientId"::text,
      'canonicalPatientBranchId',p."branchId"::text,
      'responseStatus',r."responseStatus",'responded',r.responded,
      'responseText',CASE WHEN r."responseText" IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
        'sha256',encode(sha256(convert_to(r."responseText",'UTF8')),'hex'),'octets',octet_length(r."responseText")) END,
      'responseEvidenceReference',CASE WHEN r."responseEvidenceReference" IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
        'sha256',encode(sha256(convert_to(r."responseEvidenceReference",'UTF8')),'hex'),'octets',octet_length(r."responseEvidenceReference")) END,
      'responseRecordedAt',to_char(r."responseRecordedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'aiDraftResponse',CASE WHEN r."aiDraftResponse" IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
        'sha256',encode(sha256(convert_to(r."aiDraftResponse",'UTF8')),'hex'),'octets',octet_length(r."aiDraftResponse")) END,
      'createdAt',to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'updatedAt',to_char(r."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )
  FROM "Review" r
  JOIN "Patient" p ON p."tenantId"=r."tenantId" AND p.id=r."patientId"
  WHERE r."branchId" IS DISTINCT FROM p."branchId"

  UNION ALL
  SELECT
    c."tenantId", 'ReputationCase', c.id, 'patient_branch_rebound',
    jsonb_build_object(
      'receiptVersion','reputation-integrity-v2','resourceType','ReputationCase','issueCode','patient_branch_rebound',
      'tenantId',c."tenantId"::text,'id',c.id::text,
      'branchId',c."branchId"::text,'patientId',c."patientId"::text,
      'canonicalPatientBranchId',p."branchId"::text,
      'workflowStatus',c."workflowStatus",
      'createdAt',to_char(c."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'updatedAt',to_char(c."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )
  FROM "ReputationCase" c
  JOIN "Patient" p ON p."tenantId"=c."tenantId" AND p.id=c."patientId"
  WHERE c."branchId" IS DISTINCT FROM p."branchId"

  UNION ALL
  SELECT
    c."tenantId", 'ReputationCase', c.id, 'workflow_status_normalized',
    jsonb_build_object(
      'receiptVersion','reputation-integrity-v2','resourceType','ReputationCase','issueCode','workflow_status_normalized',
      'tenantId',c."tenantId"::text,'id',c.id::text,
      'branchId',c."branchId"::text,'patientId',c."patientId"::text,
      'workflowStatus',c."workflowStatus",
      'createdAt',to_char(c."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'updatedAt',to_char(c."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )
  FROM "ReputationCase" c
  WHERE lower(btrim(c."workflowStatus")) IN
    ('new','open','acknowledged','escalated','resolved','dismissed','legacy-quarantined')
    AND c."workflowStatus" <> lower(btrim(c."workflowStatus"))

  UNION ALL
  SELECT
    c."tenantId", 'ReputationCase', c.id, 'workflow_status_quarantined',
    jsonb_build_object(
      'receiptVersion','reputation-integrity-v2','resourceType','ReputationCase','issueCode','workflow_status_quarantined',
      'tenantId',c."tenantId"::text,'id',c.id::text,
      'branchId',c."branchId"::text,'patientId',c."patientId"::text,
      'workflowStatus',c."workflowStatus",
      'createdAt',to_char(c."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'updatedAt',to_char(c."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )
  FROM "ReputationCase" c
  WHERE lower(btrim(c."workflowStatus")) NOT IN
    ('new','open','acknowledged','escalated','resolved','dismissed','legacy-quarantined')

  UNION ALL
  SELECT
    q."tenantId", 'ReviewRequest', q.id, 'patient_branch_rebound',
    jsonb_build_object(
      'receiptVersion','reputation-integrity-v2','resourceType','ReviewRequest','issueCode','patient_branch_rebound',
      'tenantId',q."tenantId"::text,'id',q.id::text,
      'branchId',q."branchId"::text,'patientId',q."patientId"::text,
      'canonicalPatientBranchId',p."branchId"::text,
      'status',q.status,'sentAt',to_char(q."sentAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'respondedAt',to_char(q."respondedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'createdAt',to_char(q."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS'),
      'updatedAt',to_char(q."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )
  FROM "ReviewRequest" q
  JOIN "Patient" p ON p."tenantId"=q."tenantId" AND p.id=q."patientId"
  WHERE q."branchId" IS DISTINCT FROM p."branchId"
)
INSERT INTO "ReputationLegacyIntegrityEvent"
  (id,"tenantId","resourceType","resourceId","issueCode","receiptVersion","evidenceHash")
SELECT gen_random_uuid(),"tenantId",resource_type,resource_id,issue_code,'reputation-integrity-v2',
  encode(sha256(convert_to(snapshot::text,'UTF8')),'hex')
FROM issues
ON CONFLICT ("resourceType","resourceId","issueCode") DO NOTHING;

-- Canonical patient clinic authority is deterministic. Every original branch
-- and timestamp changed by these repairs is bound into the receipt above.
UPDATE "Review" r SET "branchId"=p."branchId", "updatedAt"=clock_timestamp()
FROM "Patient" p
WHERE p."tenantId"=r."tenantId" AND p.id=r."patientId"
  AND r."branchId" IS DISTINCT FROM p."branchId";
UPDATE "ReputationCase" c SET "branchId"=p."branchId", "updatedAt"=clock_timestamp()
FROM "Patient" p
WHERE p."tenantId"=c."tenantId" AND p.id=c."patientId"
  AND c."branchId" IS DISTINCT FROM p."branchId";
UPDATE "ReviewRequest" q SET "branchId"=p."branchId", "updatedAt"=clock_timestamp()
FROM "Patient" p
WHERE p."tenantId"=q."tenantId" AND p.id=q."patientId"
  AND q."branchId" IS DISTINCT FROM p."branchId";

-- No legacy boolean can establish provider publication. Ambiguous claims are
-- active reconciliation work (responded=false), never terminal or hidden from
-- needs-review. Verified-looking rows remain valid only when platform and the
-- bounded evidence contract are coherent.
WITH normalized AS (
  SELECT r.id,
    NULLIF(btrim(COALESCE(r."responseText",r."aiDraftResponse")),'') AS response_content,
    CASE
      WHEN r."responseStatus"='external_response_attested'
        AND r.responded=TRUE
        AND lower(btrim(r.platform)) <> 'internal'
        AND NULLIF(btrim(COALESCE(r."responseText",r."aiDraftResponse")),'') IS NOT NULL
        AND r."responseRecordedAt" IS NOT NULL
        AND length(btrim(COALESCE(r."responseEvidenceReference",''))) BETWEEN 4 AND 510
        AND (
          btrim(r."responseEvidenceReference") ~ '^provider_receipt:[A-Za-z0-9][A-Za-z0-9._:/-]{2,255}$'
          OR btrim(r."responseEvidenceReference") ~ '^external_reference:[A-Za-z0-9][A-Za-z0-9._:/-]{2,255}$'
          OR btrim(r."responseEvidenceReference") ~ '^https_url:https://[^[:space:]@/]+(/[^[:space:]]*)?$'
        ) THEN 'external_response_attested'
      WHEN r.responded=TRUE OR r."responseStatus" IN ('legacy_response_recorded','reconciliation_required','external_response_attested')
        THEN 'reconciliation_required'
      WHEN NULLIF(btrim(COALESCE(r."responseText",r."aiDraftResponse")),'') IS NOT NULL THEN 'draft_recorded'
      ELSE 'unresponded'
    END AS next_status
  FROM "Review" r
)
UPDATE "Review" r SET
  "responseStatus"=n.next_status,
  responded=(n.next_status='external_response_attested'),
  "responseText"=CASE WHEN n.next_status='unresponded' THEN NULL ELSE n.response_content END,
  "aiDraftResponse"=CASE WHEN n.next_status='unresponded' THEN NULL ELSE n.response_content END,
  "responseEvidenceReference"=CASE WHEN n.next_status='external_response_attested' THEN btrim(r."responseEvidenceReference") ELSE NULL END,
  "responseRecordedAt"=CASE WHEN n.next_status='unresponded' THEN NULL ELSE COALESCE(r."responseRecordedAt",r."updatedAt",r."createdAt") END
FROM normalized n WHERE n.id=r.id;

UPDATE "ReputationCase"
SET "workflowStatus"=CASE
  WHEN lower(btrim("workflowStatus")) IN
    ('new','open','acknowledged','escalated','resolved','dismissed','legacy-quarantined')
    THEN lower(btrim("workflowStatus"))
  ELSE 'legacy-quarantined'
END;

-- Staff can see and resolve every fail-closed row through an ordinary governed
-- task. Metadata contains identifiers and the receipt only, never review text.
INSERT INTO "StaffTask" (id,"tenantId","branchId",title,priority,status,metadata,"updatedAt")
SELECT gen_random_uuid(),r."tenantId",r."branchId",'Reconcile legacy review response evidence','high','OPEN',
  jsonb_build_object(
    'source','reputation_response_reconciliation','reviewId',r.id::text,
    'receipt',e."evidenceHash",'requiresStaffReconciliation',true
  ),clock_timestamp()
FROM "Review" r
JOIN "ReputationLegacyIntegrityEvent" e
  ON e."tenantId"=r."tenantId" AND e."resourceType"='Review' AND e."resourceId"=r.id
  AND e."issueCode"='response_state_reconciliation_required'
WHERE r."responseStatus"='reconciliation_required'
  AND NOT EXISTS (
    SELECT 1 FROM "StaffTask" t
    WHERE t."tenantId"=r."tenantId"
      AND t.metadata->>'source'='reputation_response_reconciliation'
      AND t.metadata->>'reviewId'=r.id::text
  );

ALTER TABLE "Review"
  ADD CONSTRAINT "Review_responseStatus_check"
    CHECK ("responseStatus" IN ('unresponded','draft_recorded','external_response_attested','reconciliation_required')),
  ADD CONSTRAINT "Review_responseEvidence_check" CHECK (
    ("responseStatus"='unresponded' AND responded=FALSE
      AND "responseText" IS NULL AND "responseEvidenceReference" IS NULL
      AND "responseRecordedAt" IS NULL AND "aiDraftResponse" IS NULL)
    OR ("responseStatus"='draft_recorded' AND responded=FALSE
      AND NULLIF(btrim("responseText"),'') IS NOT NULL
      AND "responseEvidenceReference" IS NULL AND "responseRecordedAt" IS NOT NULL
      AND "aiDraftResponse" IS NOT DISTINCT FROM "responseText")
    OR ("responseStatus"='external_response_attested' AND responded=TRUE
      AND lower(btrim(platform)) <> 'internal'
      AND NULLIF(btrim("responseText"),'') IS NOT NULL
      AND "responseRecordedAt" IS NOT NULL
      AND "aiDraftResponse" IS NOT DISTINCT FROM "responseText"
      AND length("responseEvidenceReference") BETWEEN 4 AND 510
      AND (
        "responseEvidenceReference" ~ '^provider_receipt:[A-Za-z0-9][A-Za-z0-9._:/-]{2,255}$'
        OR "responseEvidenceReference" ~ '^external_reference:[A-Za-z0-9][A-Za-z0-9._:/-]{2,255}$'
        OR "responseEvidenceReference" ~ '^https_url:https://[^[:space:]@/]+(/[^[:space:]]*)?$'
      ))
    OR ("responseStatus"='reconciliation_required' AND responded=FALSE
      AND "responseEvidenceReference" IS NULL AND "responseRecordedAt" IS NOT NULL
      AND "aiDraftResponse" IS NOT DISTINCT FROM "responseText")
  ),
  ADD CONSTRAINT "Review_patient_branch_required_check"
    CHECK ("patientId" IS NULL OR "branchId" IS NOT NULL),
  ADD CONSTRAINT "Review_sourceReferenceHash_check"
    CHECK ("sourceReferenceHash" IS NULL OR "sourceReferenceHash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "ReputationCase"
  ADD CONSTRAINT "ReputationCase_workflowStatus_check"
  CHECK ("workflowStatus" IN ('new','open','acknowledged','escalated','resolved','dismissed','legacy-quarantined'));

ALTER TABLE "Review" DROP CONSTRAINT IF EXISTS "Review_patientId_fkey";
ALTER TABLE "Review"
  ADD CONSTRAINT "Review_patient_branch_scope_fkey"
  FOREIGN KEY ("tenantId","branchId","patientId")
  REFERENCES "Patient"("tenantId","branchId",id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ReputationCase" DROP CONSTRAINT IF EXISTS "ReputationCase_patientId_fkey";
ALTER TABLE "ReputationCase"
  ADD CONSTRAINT "ReputationCase_patient_branch_scope_fkey"
  FOREIGN KEY ("tenantId","branchId","patientId")
  REFERENCES "Patient"("tenantId","branchId",id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ReviewRequest" DROP CONSTRAINT IF EXISTS "ReviewRequest_patientId_fkey";
ALTER TABLE "ReviewRequest"
  ADD CONSTRAINT "ReviewRequest_patient_branch_scope_fkey"
  FOREIGN KEY ("tenantId","branchId","patientId")
  REFERENCES "Patient"("tenantId","branchId",id) ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION app_reputation_immutable_guard()
RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public
AS $guard$
BEGIN
  IF TG_TABLE_NAME='ReputationLegacyIntegrityEvent' THEN
    RAISE EXCEPTION 'ReputationLegacyIntegrityEvent is immutable' USING ERRCODE='42501';
  END IF;
  IF current_user='app_rls'
    OR (current_user=session_user AND pg_has_role(session_user,'app_rls','member')
      AND NOT COALESCE((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname=session_user),false)) THEN
    IF TG_OP='INSERT' AND (
      NEW.platform <> 'internal'
      OR NOT (NEW."responseStatus"='unresponded' AND NEW.responded=FALSE
        AND NEW."responseText" IS NULL AND NEW."responseEvidenceReference" IS NULL
        AND NEW."responseRecordedAt" IS NULL AND NEW."aiDraftResponse" IS NULL)
    ) THEN
      RAISE EXCEPTION 'Runtime Review inserts must begin as internal and unresponded' USING ERRCODE='42501';
    ELSIF TG_OP IN ('UPDATE','DELETE') THEN
      RAISE EXCEPTION 'Runtime Review response changes require a governed primitive' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END
$guard$;
CREATE TRIGGER "ReputationLegacyIntegrityEvent_immutable"
  BEFORE UPDATE OR DELETE ON "ReputationLegacyIntegrityEvent"
  FOR EACH ROW EXECUTE FUNCTION app_reputation_immutable_guard();
CREATE TRIGGER "Review_response_mutation_fence"
  BEFORE INSERT OR UPDATE OR DELETE ON "Review"
  FOR EACH ROW EXECUTE FUNCTION app_reputation_immutable_guard();

-- Resolve effective crm:write from persisted authority while holding the same
-- advisory lock used by RoleDefinition permission mutations. A non-NULL JSON
-- array (including []) replaces defaults; a non-array fails closed.
CREATE FUNCTION app_reputation_authorized_branch(p_tenant_id uuid,p_actor_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public SET row_security=off
AS $actor$
DECLARE
  actor_branch uuid;
  actor_role text;
  permission_override jsonb;
  has_override boolean := false;
  authorized boolean := false;
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
     OR NULLIF(current_setting('app.current_actor_id',true),'') IS DISTINCT FROM p_actor_user_id::text
     OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'request'
     OR NOT public.app_rls_tenant_allowed(p_tenant_id) THEN
    RAISE EXCEPTION 'Reputation mutation context is not authorized' USING ERRCODE='42501';
  END IF;

  SELECT u."branchId",u.role::text INTO actor_branch,actor_role
  FROM public."User" u
  WHERE u.id=p_actor_user_id AND u."tenantId"=p_tenant_id AND u.active
  FOR SHARE;
  IF NOT FOUND OR actor_role IS DISTINCT FROM NULLIF(current_setting('app.current_actor_role',true),'') THEN
    RAISE EXCEPTION 'Reputation mutation actor is not authorized' USING ERRCODE='42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'role-permissions:'||p_tenant_id::text||':'||actor_role,0
  ));
  SELECT rd.permissions,rd.permissions IS NOT NULL
    INTO permission_override,has_override
  FROM public."RoleDefinition" rd
  WHERE rd."tenantId"=p_tenant_id AND rd."roleKey"::text=actor_role
  FOR SHARE;

  IF has_override THEN
    authorized := jsonb_typeof(permission_override)='array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(permission_override) value
        WHERE value=to_jsonb('crm:write'::text)
      );
  ELSE
    authorized := actor_role IN ('OWNER','ADMIN','MANAGER','FRONT_DESK');
  END IF;
  IF NOT authorized THEN
    RAISE EXCEPTION 'Effective crm:write permission is required' USING ERRCODE='42501';
  END IF;
  RETURN actor_branch;
END
$actor$;
REVOKE ALL ON FUNCTION app_reputation_authorized_branch(uuid,uuid) FROM PUBLIC,app_rls;

CREATE FUNCTION app_record_review_response(
  p_tenant_id uuid,p_actor_user_id uuid,p_review_id uuid,p_expected_updated_at timestamp(3),
  p_action text,p_response text,p_reason text,p_evidence_reference text,p_attestation boolean,
  p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public SET row_security=off
AS $fn$
DECLARE
  review_row public."Review"%ROWTYPE;
  actor_branch uuid;
  next_status text;
  mutation_time timestamp(3) := clock_timestamp();
BEGIN
  actor_branch := app_reputation_authorized_branch(p_tenant_id,p_actor_user_id);
  IF p_action NOT IN ('save_draft','record_external_response')
     OR length(btrim(COALESCE(p_response,''))) NOT BETWEEN 1 AND 4000
     OR length(btrim(COALESCE(p_reason,''))) NOT BETWEEN 3 AND 500
     OR length(COALESCE(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(COALESCE(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024)
     OR (p_action='save_draft' AND (p_attestation IS DISTINCT FROM FALSE OR p_evidence_reference IS NOT NULL)) THEN
    RAISE EXCEPTION 'Review response input is invalid' USING ERRCODE='23514';
  END IF;

  SELECT * INTO review_row FROM public."Review"
  WHERE id=p_review_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF actor_branch IS NOT NULL AND review_row."branchId" IS DISTINCT FROM actor_branch THEN
    RAISE EXCEPTION 'Review belongs to another branch' USING ERRCODE='42501';
  END IF;
  IF review_row."responseStatus" NOT IN ('unresponded','draft_recorded')
     OR review_row."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN NULL; END IF;

  IF p_action='record_external_response' AND (
    p_attestation IS DISTINCT FROM TRUE
    OR lower(btrim(review_row.platform))='internal'
    OR length(btrim(COALESCE(p_evidence_reference,''))) NOT BETWEEN 4 AND 510
    OR NOT (
      btrim(p_evidence_reference) ~ '^provider_receipt:[A-Za-z0-9][A-Za-z0-9._:/-]{2,255}$'
      OR btrim(p_evidence_reference) ~ '^external_reference:[A-Za-z0-9][A-Za-z0-9._:/-]{2,255}$'
      OR btrim(p_evidence_reference) ~ '^https_url:https://[^[:space:]@/]+(/[^[:space:]]*)?$'
    )
  ) THEN
    RAISE EXCEPTION 'External response evidence contract is invalid' USING ERRCODE='23514';
  END IF;

  next_status := CASE WHEN p_action='record_external_response'
    THEN 'external_response_attested' ELSE 'draft_recorded' END;
  UPDATE public."Review" SET
    responded=(p_action='record_external_response'),
    "aiDraftResponse"=btrim(p_response),"responseText"=btrim(p_response),
    "responseStatus"=next_status,
    "responseEvidenceReference"=CASE WHEN p_action='record_external_response' THEN btrim(p_evidence_reference) ELSE NULL END,
    "responseRecordedAt"=mutation_time,"updatedAt"=mutation_time
  WHERE id=p_review_id;

  INSERT INTO public."AuditEvent"
    (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES (
    gen_random_uuid(),p_tenant_id,p_actor_user_id,
    CASE WHEN p_action='record_external_response' THEN 'review.externalResponseAttested' ELSE 'review.responseDraftSaved' END,
    'review',p_review_id::text,p_request_id,p_ip_address,p_user_agent,
    jsonb_build_object(
      'reasonHash',encode(sha256(convert_to(btrim(p_reason),'UTF8')),'hex'),
      'responseStatus',next_status,
      'evidenceKind',CASE WHEN p_evidence_reference IS NULL THEN NULL ELSE split_part(p_evidence_reference,':',1) END,
      'evidenceReferenceHash',CASE WHEN p_evidence_reference IS NULL THEN NULL ELSE encode(sha256(convert_to(btrim(p_evidence_reference),'UTF8')),'hex') END,
      'externalPublicationPerformed',false,'providerVerificationPerformed',false,
      'attestationRecorded',p_action='record_external_response'
    ),mutation_time
  );
  RETURN p_review_id;
END
$fn$;

CREATE FUNCTION app_reconcile_review_response(
  p_tenant_id uuid,p_actor_user_id uuid,p_review_id uuid,p_expected_updated_at timestamp(3),
  p_resolution text,p_reason text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public SET row_security=off
AS $fn$
DECLARE
  review_row public."Review"%ROWTYPE;
  actor_branch uuid;
  mutation_time timestamp(3) := clock_timestamp();
BEGIN
  actor_branch := app_reputation_authorized_branch(p_tenant_id,p_actor_user_id);
  IF p_resolution NOT IN ('restore_as_draft','mark_unresponded')
     OR length(btrim(COALESCE(p_reason,''))) NOT BETWEEN 3 AND 500
     OR length(COALESCE(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(COALESCE(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'Review reconciliation input is invalid' USING ERRCODE='23514';
  END IF;
  SELECT * INTO review_row FROM public."Review"
  WHERE id=p_review_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF actor_branch IS NOT NULL AND review_row."branchId" IS DISTINCT FROM actor_branch THEN
    RAISE EXCEPTION 'Review belongs to another branch' USING ERRCODE='42501';
  END IF;
  IF review_row."responseStatus" <> 'reconciliation_required'
     OR review_row."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN NULL; END IF;
  IF p_resolution='restore_as_draft' AND NULLIF(btrim(COALESCE(review_row."responseText",'')),'') IS NULL THEN
    RAISE EXCEPTION 'A response draft is not available for restoration' USING ERRCODE='23514';
  END IF;

  UPDATE public."Review" SET
    "responseStatus"=CASE WHEN p_resolution='restore_as_draft' THEN 'draft_recorded' ELSE 'unresponded' END,
    responded=false,
    "responseText"=CASE WHEN p_resolution='restore_as_draft' THEN btrim(review_row."responseText") ELSE NULL END,
    "aiDraftResponse"=CASE WHEN p_resolution='restore_as_draft' THEN btrim(review_row."responseText") ELSE NULL END,
    "responseEvidenceReference"=NULL,
    "responseRecordedAt"=CASE WHEN p_resolution='restore_as_draft' THEN mutation_time ELSE NULL END,
    "updatedAt"=mutation_time
  WHERE id=p_review_id;

  UPDATE public."StaffTask" SET status='COMPLETED',"updatedAt"=mutation_time,
    metadata=COALESCE(metadata,'{}'::jsonb)||jsonb_build_object(
      'requiresStaffReconciliation',false,'resolution',p_resolution,
      'resolvedAt',to_char(mutation_time,'YYYY-MM-DD"T"HH24:MI:SS.MS')
    )
  WHERE "tenantId"=p_tenant_id AND status IN ('OPEN','IN_PROGRESS')
    AND metadata->>'source'='reputation_response_reconciliation'
    AND metadata->>'reviewId'=p_review_id::text;

  INSERT INTO public."AuditEvent"
    (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES (
    gen_random_uuid(),p_tenant_id,p_actor_user_id,'review.responseReconciled','review',p_review_id::text,
    p_request_id,p_ip_address,p_user_agent,
    jsonb_build_object(
      'reasonHash',encode(sha256(convert_to(btrim(p_reason),'UTF8')),'hex'),
      'resolution',p_resolution,'previousStatus','reconciliation_required',
      'externalPublicationPerformed',false,'providerVerificationPerformed',false
    ),mutation_time
  );
  RETURN p_review_id;
END
$fn$;

REVOKE ALL ON FUNCTION app_record_review_response(uuid,uuid,uuid,timestamp,text,text,text,text,boolean,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_record_review_response(uuid,uuid,uuid,timestamp,text,text,text,text,boolean,text,text,text) TO app_rls;
REVOKE ALL ON FUNCTION app_reconcile_review_response(uuid,uuid,uuid,timestamp,text,text,text,text,text) FROM PUBLIC,app_rls;
GRANT EXECUTE ON FUNCTION app_reconcile_review_response(uuid,uuid,uuid,timestamp,text,text,text,text,text) TO app_rls;

ALTER TABLE "ReputationLegacyIntegrityEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReputationLegacyIntegrityEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_reputation_legacy_select ON "ReputationLegacyIntegrityEvent"
  FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));

DROP POLICY IF EXISTS rls_457dd55184fa_update ON "Review";
DROP POLICY IF EXISTS rls_457dd55184fa_delete ON "Review";
REVOKE ALL ON TABLE "ReputationLegacyIntegrityEvent" FROM PUBLIC,app_rls;
REVOKE UPDATE,DELETE ON TABLE "Review" FROM app_rls;
GRANT SELECT ON TABLE "ReputationLegacyIntegrityEvent" TO app_rls;
GRANT SELECT,INSERT ON TABLE "Review" TO app_rls;
