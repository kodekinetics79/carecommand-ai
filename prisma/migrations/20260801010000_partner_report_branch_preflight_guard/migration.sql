-- Consume pre-normalization provenance and make every database-owned mutation
-- primitive enforce the same persisted branch boundary as the request layer.

DO $guard$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "_carecommand_partner_report_legacy_capture" capture
    JOIN "PartnerReport" report ON report.id=capture."reportId"
    WHERE report.status='doctor-reviewed'
  ) THEN
    RAISE EXCEPTION USING ERRCODE='P0001',
      MESSAGE='A captured ambiguous PartnerReport was reviewed before quarantine',
      HINT='Stop deployment and reconcile this row from explicit source evidence.';
  END IF;
END
$guard$;

INSERT INTO "AuditEvent" (
  id,"tenantId",action,resource,"resourceId",metadata,"occurredAt"
)
SELECT gen_random_uuid(),report."tenantId",'partnerReport.legacyQuarantined',
  'partnerReport',report.id::text,jsonb_build_object(
    'preNormalizationCapture',true,
    'statusClass',capture."statusClass",
    'urgencyClass',capture."urgencyClass",
    'statusSha256',capture."statusSha256",
    'urgencySha256',capture."urgencySha256",
    'reconciliationRequired',true,
    'evidenceVersion','partner-report-legacy-preflight-v1'
  ),statement_timestamp()
FROM "_carecommand_partner_report_legacy_capture" capture
JOIN "PartnerReport" report ON report.id=capture."reportId"
WHERE report.status <> 'legacy-quarantined'
  AND NOT EXISTS (
    SELECT 1 FROM "AuditEvent" event
    WHERE event."tenantId"=report."tenantId"
      AND event.action='partnerReport.legacyQuarantined'
      AND event.resource='partnerReport' AND event."resourceId"=report.id::text
      AND event.metadata->>'evidenceVersion'='partner-report-legacy-preflight-v1'
  );

-- The normal lifecycle trigger correctly rejects backwards runtime movement.
-- This bounded schema-owner migration is the only path that moves captured
-- pre-normalization anomalies into quarantine, atomically with the audit above.
ALTER TABLE "PartnerReport" DISABLE TRIGGER "PartnerReport_lifecycle_integrity";
UPDATE "PartnerReport" report
SET status='legacy-quarantined',urgency='legacy-unclassified',
    "reviewedAt"=NULL,"reviewedByUserId"=NULL,"updatedAt"=statement_timestamp()
FROM "_carecommand_partner_report_legacy_capture" capture
WHERE report.id=capture."reportId" AND report.status <> 'legacy-quarantined';
ALTER TABLE "PartnerReport" ENABLE TRIGGER "PartnerReport_lifecycle_integrity";

CREATE FUNCTION app_partner_report_request_actor(
  p_tenant_id uuid, p_actor_user_id uuid, p_allowed_roles text[], p_branch_id uuid
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $actor$
DECLARE
  tenant_text text := NULLIF(current_setting('app.current_tenant_id', true), '');
  actor_text text := NULLIF(current_setting('app.current_actor_id', true), '');
  role_text text := NULLIF(current_setting('app.current_actor_role', true), '');
  source_text text := NULLIF(current_setting('app.current_context_source', true), '');
  actual_role text;
  primary_branch uuid;
BEGIN
  IF tenant_text IS DISTINCT FROM p_tenant_id::text
     OR actor_text IS DISTINCT FROM p_actor_user_id::text
     OR source_text IS DISTINCT FROM 'request'
     OR NOT app_rls_tenant_allowed(p_tenant_id) THEN
    RAISE EXCEPTION 'PartnerReport mutation is not authorized for the requested scope'
      USING ERRCODE = '42501';
  END IF;

  SELECT role::text,"branchId" INTO actual_role,primary_branch
  FROM "User"
  WHERE id=p_actor_user_id AND "tenantId"=p_tenant_id AND active;

  IF actual_role IS NULL OR actual_role IS DISTINCT FROM role_text
     OR NOT (actual_role = ANY(p_allowed_roles))
     OR NOT EXISTS (
       SELECT 1 FROM "Branch"
       WHERE id=p_branch_id AND "tenantId"=p_tenant_id AND active
     ) OR NOT (
       primary_branch=p_branch_id
       OR EXISTS (
         SELECT 1 FROM "UserClinicAccess"
         WHERE "tenantId"=p_tenant_id AND "userId"=p_actor_user_id AND "branchId"=p_branch_id
       )
       OR (primary_branch IS NULL AND actual_role IN ('OWNER','ADMIN'))
     ) THEN
    RAISE EXCEPTION 'PartnerReport mutation is not authorized for the requested scope'
      USING ERRCODE = '42501';
  END IF;
  RETURN actual_role;
END
$actor$;
REVOKE ALL ON FUNCTION app_partner_report_request_actor(uuid,uuid,text[],uuid) FROM PUBLIC, app_rls;

CREATE OR REPLACE FUNCTION app_create_partner_report(
  p_tenant_id uuid, p_actor_user_id uuid, p_branch_id uuid, p_patient_id uuid,
  p_provider_ref text, p_report_type text, p_partner text, p_urgency text,
  p_summary text, p_request_id text, p_ip_address text, p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = off
AS $create$
DECLARE report_id uuid := gen_random_uuid();
BEGIN
  PERFORM app_partner_report_request_actor(
    p_tenant_id,p_actor_user_id,ARRAY['OWNER','ADMIN','MANAGER','FRONT_DESK'],p_branch_id
  );
  IF p_urgency IS NULL OR p_urgency NOT IN ('routine','urgent','stat')
     OR p_report_type IS NULL OR length(btrim(p_report_type)) NOT BETWEEN 2 AND 160
     OR p_partner IS NULL OR length(btrim(p_partner)) NOT BETWEEN 2 AND 160
     OR (p_provider_ref IS NOT NULL AND length(btrim(p_provider_ref)) NOT BETWEEN 1 AND 120)
     OR (p_summary IS NOT NULL AND length(btrim(p_summary)) > 4000)
     OR p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 1 AND 200
     OR p_ip_address IS NULL OR length(p_ip_address) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent) > 1024)
     OR (p_patient_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "Patient" WHERE id=p_patient_id AND "tenantId"=p_tenant_id
         AND "branchId"=p_branch_id AND "deletedAt" IS NULL
     )) THEN
    RAISE EXCEPTION 'PartnerReport registration input is invalid' USING ERRCODE='23514';
  END IF;

  INSERT INTO "PartnerReport" (
    id,"tenantId","branchId","patientId","reviewedByUserId","providerRef",
    "reportType",partner,urgency,status,summary,"orderedAt","reviewedAt","updatedAt"
  ) VALUES (
    report_id,p_tenant_id,p_branch_id,p_patient_id,NULL,nullif(btrim(p_provider_ref),''),
    btrim(p_report_type),btrim(p_partner),p_urgency,'ordered',
    CASE WHEN p_summary IS NULL THEN NULL ELSE btrim(p_summary) END,
    statement_timestamp(),NULL,statement_timestamp()
  );
  INSERT INTO "AuditEvent" (
    id,"tenantId","actorUserId",action,resource,"resourceId","requestId",
    "ipAddress","userAgent",metadata,"occurredAt"
  ) VALUES (
    gen_random_uuid(),p_tenant_id,p_actor_user_id,'partnerReport.created','partnerReport',report_id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object(
      'branchId',p_branch_id,'status','ordered','urgency',p_urgency,
      'patientLinked',p_patient_id IS NOT NULL,'providerReferenceRecorded',p_provider_ref IS NOT NULL
    ),statement_timestamp()
  );
  RETURN report_id;
END
$create$;

CREATE OR REPLACE FUNCTION app_transition_partner_report_status(
  p_tenant_id uuid,p_actor_user_id uuid,p_report_id uuid,
  p_expected_updated_at timestamp(3),p_to_status text,
  p_evidence_source text,p_evidence_reference_hmac text,
  p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = off
AS $transition$
DECLARE report "PartnerReport"%ROWTYPE;
BEGIN
  SELECT * INTO report FROM "PartnerReport"
  WHERE id=p_report_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PartnerReport mutation is not authorized for the requested scope' USING ERRCODE='42501';
  END IF;
  PERFORM app_partner_report_request_actor(
    p_tenant_id,p_actor_user_id,ARRAY['OWNER','ADMIN','MANAGER','FRONT_DESK'],report."branchId"
  );
  IF p_expected_updated_at IS NULL
     OR p_to_status IS NULL OR p_to_status NOT IN ('sample-collected','pending-result','result-received')
     OR p_evidence_source IS NULL OR p_evidence_source NOT IN ('staff_observation','partner_notification','integration')
     OR p_evidence_reference_hmac IS NULL OR p_evidence_reference_hmac !~ '^[0-9a-f]{64}$'
     OR p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 1 AND 200
     OR p_ip_address IS NULL OR length(p_ip_address) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent) > 1024) THEN
    RAISE EXCEPTION 'PartnerReport status evidence is invalid' USING ERRCODE='23514';
  END IF;
  IF report."updatedAt" IS DISTINCT FROM p_expected_updated_at
     OR report.status='doctor-reviewed' OR report."reviewedAt" IS NOT NULL
     OR NOT (
       (report.status='ordered' AND p_to_status IN ('sample-collected','pending-result','result-received'))
       OR (report.status='sample-collected' AND p_to_status IN ('pending-result','result-received'))
       OR (report.status='pending-result' AND p_to_status='result-received')
     ) THEN RETURN NULL; END IF;
  UPDATE "PartnerReport" SET status=p_to_status,"updatedAt"=statement_timestamp() WHERE id=report.id;
  INSERT INTO "AuditEvent" (
    id,"tenantId","actorUserId",action,resource,"resourceId","requestId",
    "ipAddress","userAgent",metadata,"occurredAt"
  ) VALUES (
    gen_random_uuid(),p_tenant_id,p_actor_user_id,'partnerReport.statusChanged','partnerReport',report.id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object(
      'branchId',report."branchId",'fromStatus',report.status,'toStatus',p_to_status,
      'expectedUpdatedAt',p_expected_updated_at,'evidenceSource',p_evidence_source,
      'evidenceReferenceHmac',p_evidence_reference_hmac
    ),statement_timestamp()
  );
  RETURN report.id;
END
$transition$;

CREATE OR REPLACE FUNCTION app_review_partner_report(
  p_tenant_id uuid,p_actor_user_id uuid,p_report_id uuid,
  p_expected_updated_at timestamp(3),p_summary text,
  p_source_document_reviewed boolean,p_finality_acknowledged boolean,
  p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = off
AS $review$
DECLARE report "PartnerReport"%ROWTYPE;
DECLARE reviewed_at timestamp(3) := statement_timestamp();
BEGIN
  SELECT * INTO report FROM "PartnerReport"
  WHERE id=p_report_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PartnerReport mutation is not authorized for the requested scope' USING ERRCODE='42501';
  END IF;
  PERFORM app_partner_report_request_actor(
    p_tenant_id,p_actor_user_id,ARRAY['OWNER','ADMIN','PROVIDER'],report."branchId"
  );
  IF p_expected_updated_at IS NULL
     OR p_source_document_reviewed IS DISTINCT FROM true
     OR p_finality_acknowledged IS DISTINCT FROM true
     OR (p_summary IS NOT NULL AND length(btrim(p_summary)) > 4000)
     OR p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 1 AND 200
     OR p_ip_address IS NULL OR length(p_ip_address) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent) > 1024) THEN
    RAISE EXCEPTION 'PartnerReport review evidence is invalid' USING ERRCODE='23514';
  END IF;
  IF report."updatedAt" IS DISTINCT FROM p_expected_updated_at
     OR report.status <> 'result-received' OR report."reviewedAt" IS NOT NULL THEN RETURN NULL; END IF;
  UPDATE "PartnerReport" SET status='doctor-reviewed',"reviewedAt"=reviewed_at,
    "reviewedByUserId"=p_actor_user_id,
    summary=CASE WHEN p_summary IS NULL THEN report.summary ELSE btrim(p_summary) END,
    "updatedAt"=reviewed_at WHERE id=report.id;
  INSERT INTO "AuditEvent" (
    id,"tenantId","actorUserId",action,resource,"resourceId","requestId",
    "ipAddress","userAgent",metadata,"occurredAt"
  ) VALUES (
    gen_random_uuid(),p_tenant_id,p_actor_user_id,'partnerReport.reviewed','partnerReport',report.id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object(
      'branchId',report."branchId",'fromStatus',report.status,'toStatus','doctor-reviewed',
      'expectedUpdatedAt',p_expected_updated_at,'patientLinked',report."patientId" IS NOT NULL,
      'providerReferenceRecorded',report."providerRef" IS NOT NULL,
      'summaryUpdated',p_summary IS NOT NULL,'attestationVersion','partner-report-review-v2',
      'sourceDocumentReviewed',true,'finalityAcknowledged',true
    ),reviewed_at
  );
  RETURN report.id;
END
$review$;

CREATE OR REPLACE FUNCTION app_reconcile_partner_report_legacy(
  p_tenant_id uuid,p_actor_user_id uuid,p_report_id uuid,
  p_expected_updated_at timestamp(3),p_urgency text,
  p_source_record_checked boolean,p_reason_code text,
  p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = off
AS $reconcile$
DECLARE report "PartnerReport"%ROWTYPE;
DECLARE reconciled_at timestamp(3) := statement_timestamp();
BEGIN
  SELECT * INTO report FROM "PartnerReport"
  WHERE id=p_report_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PartnerReport mutation is not authorized for the requested scope' USING ERRCODE='42501';
  END IF;
  PERFORM app_partner_report_request_actor(
    p_tenant_id,p_actor_user_id,ARRAY['OWNER','ADMIN'],report."branchId"
  );
  IF p_expected_updated_at IS NULL OR p_urgency IS NULL OR p_urgency NOT IN ('routine','urgent','stat')
     OR p_source_record_checked IS DISTINCT FROM true
     OR p_reason_code IS NULL OR p_reason_code NOT IN ('source_record_verified','partner_confirmed','administrative_correction')
     OR p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 1 AND 200
     OR p_ip_address IS NULL OR length(p_ip_address) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent) > 1024) THEN
    RAISE EXCEPTION 'PartnerReport reconciliation evidence is invalid' USING ERRCODE='23514';
  END IF;
  IF report."updatedAt" IS DISTINCT FROM p_expected_updated_at
     OR report.status <> 'legacy-quarantined' THEN RETURN NULL; END IF;
  UPDATE "PartnerReport" SET status='ordered',urgency=p_urgency,"updatedAt"=reconciled_at WHERE id=report.id;
  INSERT INTO "AuditEvent" (
    id,"tenantId","actorUserId",action,resource,"resourceId","requestId",
    "ipAddress","userAgent",metadata,"occurredAt"
  ) VALUES (
    gen_random_uuid(),p_tenant_id,p_actor_user_id,'partnerReport.legacyReconciled','partnerReport',report.id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object(
      'branchId',report."branchId",'toStatus','ordered','toUrgency',p_urgency,
      'sourceRecordChecked',true,'reasonCode',p_reason_code,
      'attestationVersion','partner-report-reconciliation-v2'
    ),reconciled_at
  );
  RETURN report.id;
END
$reconcile$;

DROP FUNCTION app_partner_report_request_actor(uuid,uuid,text[]);

REVOKE ALL ON FUNCTION app_create_partner_report(uuid,uuid,uuid,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_transition_partner_report_status(uuid,uuid,uuid,timestamp,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_review_partner_report(uuid,uuid,uuid,timestamp,text,boolean,boolean,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_reconcile_partner_report_legacy(uuid,uuid,uuid,timestamp,text,boolean,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_create_partner_report(uuid,uuid,uuid,uuid,text,text,text,text,text,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_transition_partner_report_status(uuid,uuid,uuid,timestamp,text,text,text,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_review_partner_report(uuid,uuid,uuid,timestamp,text,boolean,boolean,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_reconcile_partner_report_legacy(uuid,uuid,uuid,timestamp,text,boolean,text,text,text,text) TO app_rls;
