-- Additive hardening for the PartnerReport registry. The prior migration is
-- immutable history; this migration quarantines surviving ambiguous evidence,
-- binds reviewer provenance to its tenant, and moves every runtime mutation
-- behind audited database-owned primitives.

INSERT INTO "AuditEvent" (
  id, "tenantId", action, resource, "resourceId", metadata, "occurredAt"
)
SELECT
  gen_random_uuid(), report."tenantId", 'partnerReport.legacyQuarantined',
  'partnerReport', report.id::text,
  jsonb_build_object(
    'reviewStateInconsistent',
      report.status = 'doctor-reviewed'
      AND (report."reviewedAt" IS NULL OR report."reviewedByUserId" IS NULL),
    'reviewerTenantMismatch', report."reviewedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" reviewer
      WHERE reviewer.id = report."reviewedByUserId"
        AND reviewer."tenantId" = report."tenantId"
    ),
    'reconciliationRequired', true,
    'evidenceVersion', 'partner-report-legacy-quarantine-v2'
  ),
  CURRENT_TIMESTAMP
FROM "PartnerReport" report
WHERE (report.status = 'doctor-reviewed'
       AND (report."reviewedAt" IS NULL OR report."reviewedByUserId" IS NULL))
   OR (report."reviewedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" reviewer
      WHERE reviewer.id = report."reviewedByUserId"
        AND reviewer."tenantId" = report."tenantId"
   ));

DROP TRIGGER IF EXISTS "PartnerReport_lifecycle_integrity" ON "PartnerReport";
DROP FUNCTION IF EXISTS enforce_partner_report_lifecycle();
ALTER TABLE "PartnerReport"
  DROP CONSTRAINT IF EXISTS "PartnerReport_status_closed",
  DROP CONSTRAINT IF EXISTS "PartnerReport_urgency_closed",
  DROP CONSTRAINT IF EXISTS "PartnerReport_review_state_consistent";

UPDATE "PartnerReport" report
SET status = 'legacy-quarantined', urgency = 'legacy-unclassified',
    "reviewedAt" = NULL, "reviewedByUserId" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE (report.status = 'doctor-reviewed'
       AND (report."reviewedAt" IS NULL OR report."reviewedByUserId" IS NULL))
   OR (report."reviewedByUserId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "User" reviewer
      WHERE reviewer.id = report."reviewedByUserId"
        AND reviewer."tenantId" = report."tenantId"
   ));

ALTER TABLE "PartnerReport"
  DROP CONSTRAINT IF EXISTS "PartnerReport_reviewedByUserId_fkey";

CREATE UNIQUE INDEX "PartnerReport_tenantId_id_key"
  ON "PartnerReport"("tenantId", id);

ALTER TABLE "PartnerReport"
  ADD CONSTRAINT "PartnerReport_status_closed" CHECK (status IN (
    'legacy-quarantined','ordered','sample-collected','pending-result','result-received','doctor-reviewed'
  )),
  ADD CONSTRAINT "PartnerReport_urgency_closed" CHECK (urgency IN (
    'legacy-unclassified','routine','urgent','stat'
  )),
  ADD CONSTRAINT "PartnerReport_review_state_consistent" CHECK (
    (status = 'doctor-reviewed' AND "reviewedAt" IS NOT NULL AND "reviewedByUserId" IS NOT NULL)
    OR (status <> 'doctor-reviewed' AND "reviewedAt" IS NULL AND "reviewedByUserId" IS NULL)
  ),
  ADD CONSTRAINT "PartnerReport_reviewedByUser_fkey"
    FOREIGN KEY ("tenantId", "reviewedByUserId") REFERENCES "User"("tenantId", id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION enforce_partner_report_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $guard$
DECLARE
  old_rank integer;
  new_rank integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'doctor-reviewed' THEN
      RAISE EXCEPTION 'Reviewed PartnerReport can only be created by the audited review primitive'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'doctor-reviewed'
       AND (NEW."reviewedAt" IS NOT NULL OR NEW."reviewedByUserId" IS NOT NULL) THEN
      RAISE EXCEPTION 'Unreviewed PartnerReport cannot contain review evidence'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'doctor-reviewed' AND (
    NEW.status IS DISTINCT FROM OLD.status OR
    NEW."reviewedAt" IS DISTINCT FROM OLD."reviewedAt" OR
    NEW."reviewedByUserId" IS DISTINCT FROM OLD."reviewedByUserId" OR
    NEW.summary IS DISTINCT FROM OLD.summary OR
    NEW."patientId" IS DISTINCT FROM OLD."patientId" OR
    NEW."providerRef" IS DISTINCT FROM OLD."providerRef" OR
    NEW."branchId" IS DISTINCT FROM OLD."branchId" OR
    NEW."tenantId" IS DISTINCT FROM OLD."tenantId" OR
    NEW."reportType" IS DISTINCT FROM OLD."reportType" OR
    NEW.partner IS DISTINCT FROM OLD.partner OR
    NEW.urgency IS DISTINCT FROM OLD.urgency OR
    NEW."orderedAt" IS DISTINCT FROM OLD."orderedAt"
  ) THEN
    RAISE EXCEPTION 'Reviewed PartnerReport evidence is immutable'
      USING ERRCODE = '42501';
  END IF;

  old_rank := CASE OLD.status
    WHEN 'legacy-quarantined' THEN 0 WHEN 'ordered' THEN 1
    WHEN 'sample-collected' THEN 2 WHEN 'pending-result' THEN 3
    WHEN 'result-received' THEN 4 WHEN 'doctor-reviewed' THEN 5 ELSE -1 END;
  new_rank := CASE NEW.status
    WHEN 'legacy-quarantined' THEN 0 WHEN 'ordered' THEN 1
    WHEN 'sample-collected' THEN 2 WHEN 'pending-result' THEN 3
    WHEN 'result-received' THEN 4 WHEN 'doctor-reviewed' THEN 5 ELSE -1 END;

  IF new_rank < old_rank THEN
    RAISE EXCEPTION 'PartnerReport status cannot move backwards'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'doctor-reviewed' AND OLD.status <> 'result-received' THEN
    RAISE EXCEPTION 'PartnerReport must be received before review'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'doctor-reviewed'
     AND (NEW."reviewedAt" IS NULL OR NEW."reviewedByUserId" IS NULL) THEN
    RAISE EXCEPTION 'Reviewed PartnerReport requires reviewer identity and review time'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> 'doctor-reviewed'
     AND (NEW."reviewedAt" IS NOT NULL OR NEW."reviewedByUserId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Unreviewed PartnerReport cannot contain review evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION enforce_partner_report_lifecycle() FROM PUBLIC;

CREATE TRIGGER "PartnerReport_lifecycle_integrity"
BEFORE INSERT OR UPDATE ON "PartnerReport"
FOR EACH ROW EXECUTE FUNCTION enforce_partner_report_lifecycle();

-- The helper is private to the mutation primitives. It never trusts a claimed
-- role: the actor UUID, tenant, active flag, and role must all match the User
-- row selected under the database-owned function.
CREATE FUNCTION app_partner_report_request_actor(
  p_tenant_id uuid, p_actor_user_id uuid, p_allowed_roles text[]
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
BEGIN
  IF tenant_text IS DISTINCT FROM p_tenant_id::text
     OR actor_text IS DISTINCT FROM p_actor_user_id::text
     OR source_text IS DISTINCT FROM 'request'
     OR NOT app_rls_tenant_allowed(p_tenant_id) THEN
    RAISE EXCEPTION 'PartnerReport mutation requires a verified request tenant and actor'
      USING ERRCODE = '42501';
  END IF;

  SELECT role::text INTO actual_role
  FROM "User"
  WHERE id = p_actor_user_id AND "tenantId" = p_tenant_id AND active;

  IF actual_role IS NULL OR actual_role IS DISTINCT FROM role_text
     OR NOT (actual_role = ANY(p_allowed_roles)) THEN
    RAISE EXCEPTION 'PartnerReport actor role is not authorized for this mutation'
      USING ERRCODE = '42501';
  END IF;
  RETURN actual_role;
END
$actor$;
REVOKE ALL ON FUNCTION app_partner_report_request_actor(uuid,uuid,text[]) FROM PUBLIC, app_rls;

CREATE FUNCTION app_create_partner_report(
  p_tenant_id uuid, p_actor_user_id uuid, p_branch_id uuid, p_patient_id uuid,
  p_provider_ref text, p_report_type text, p_partner text, p_urgency text,
  p_summary text, p_request_id text, p_ip_address text, p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $create$
DECLARE report_id uuid := gen_random_uuid();
BEGIN
  PERFORM app_partner_report_request_actor(
    p_tenant_id, p_actor_user_id, ARRAY['OWNER','ADMIN','MANAGER','FRONT_DESK']
  );
  IF p_urgency NOT IN ('routine','urgent','stat')
     OR length(p_report_type) NOT BETWEEN 2 AND 160
     OR length(p_partner) NOT BETWEEN 2 AND 160
     OR NOT EXISTS (SELECT 1 FROM "Branch" WHERE id=p_branch_id AND "tenantId"=p_tenant_id)
     OR (p_patient_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "Patient" WHERE id=p_patient_id AND "tenantId"=p_tenant_id AND "branchId"=p_branch_id
     )) THEN
    RAISE EXCEPTION 'PartnerReport registration input is invalid' USING ERRCODE = '23514';
  END IF;

  INSERT INTO "PartnerReport" (
    id,"tenantId","branchId","patientId","reviewedByUserId","providerRef",
    "reportType",partner,urgency,status,summary,"orderedAt","reviewedAt","updatedAt"
  ) VALUES (
    report_id,p_tenant_id,p_branch_id,p_patient_id,NULL,p_provider_ref,
    p_report_type,p_partner,p_urgency,'ordered',p_summary,statement_timestamp(),NULL,statement_timestamp()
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

CREATE FUNCTION app_transition_partner_report_status(
  p_tenant_id uuid, p_actor_user_id uuid, p_report_id uuid,
  p_expected_updated_at timestamp(3), p_to_status text,
  p_evidence_source text, p_evidence_reference_hmac text,
  p_request_id text, p_ip_address text, p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $transition$
DECLARE report "PartnerReport"%ROWTYPE;
BEGIN
  PERFORM app_partner_report_request_actor(
    p_tenant_id, p_actor_user_id, ARRAY['OWNER','ADMIN','MANAGER','FRONT_DESK']
  );
  IF p_to_status NOT IN ('sample-collected','pending-result','result-received')
     OR p_evidence_source NOT IN ('staff_observation','partner_notification','integration')
     OR p_evidence_reference_hmac !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PartnerReport status evidence is invalid' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO report FROM "PartnerReport"
  WHERE id=p_report_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR report."updatedAt" IS DISTINCT FROM p_expected_updated_at
     OR report.status='doctor-reviewed' OR report."reviewedAt" IS NOT NULL
     OR NOT (
       (report.status='ordered' AND p_to_status IN ('sample-collected','pending-result','result-received'))
       OR (report.status='sample-collected' AND p_to_status IN ('pending-result','result-received'))
       OR (report.status='pending-result' AND p_to_status='result-received')
     ) THEN
    RETURN NULL;
  END IF;
  UPDATE "PartnerReport" SET status=p_to_status,"updatedAt"=statement_timestamp()
  WHERE id=report.id;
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

CREATE FUNCTION app_review_partner_report(
  p_tenant_id uuid, p_actor_user_id uuid, p_report_id uuid,
  p_expected_updated_at timestamp(3), p_summary text,
  p_source_document_reviewed boolean, p_finality_acknowledged boolean,
  p_request_id text, p_ip_address text, p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $review$
DECLARE report "PartnerReport"%ROWTYPE;
DECLARE reviewed_at timestamp(3) := statement_timestamp();
BEGIN
  PERFORM app_partner_report_request_actor(
    p_tenant_id, p_actor_user_id, ARRAY['OWNER','ADMIN','PROVIDER']
  );
  IF p_source_document_reviewed IS DISTINCT FROM true
     OR p_finality_acknowledged IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'PartnerReport review requires source-document and finality attestations'
      USING ERRCODE = '23514';
  END IF;
  SELECT * INTO report FROM "PartnerReport"
  WHERE id=p_report_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR report."updatedAt" IS DISTINCT FROM p_expected_updated_at
     OR report.status <> 'result-received' OR report."reviewedAt" IS NOT NULL THEN
    RETURN NULL;
  END IF;
  UPDATE "PartnerReport"
  SET status='doctor-reviewed',"reviewedAt"=reviewed_at,
      "reviewedByUserId"=p_actor_user_id,summary=coalesce(p_summary,report.summary),
      "updatedAt"=reviewed_at
  WHERE id=report.id;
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

CREATE FUNCTION app_reconcile_partner_report_legacy(
  p_tenant_id uuid, p_actor_user_id uuid, p_report_id uuid,
  p_expected_updated_at timestamp(3), p_urgency text,
  p_source_record_checked boolean, p_reason_code text,
  p_request_id text, p_ip_address text, p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $reconcile$
DECLARE report "PartnerReport"%ROWTYPE;
DECLARE reconciled_at timestamp(3) := statement_timestamp();
BEGIN
  PERFORM app_partner_report_request_actor(
    p_tenant_id, p_actor_user_id, ARRAY['OWNER','ADMIN']
  );
  IF p_urgency NOT IN ('routine','urgent','stat')
     OR p_source_record_checked IS DISTINCT FROM true
     OR p_reason_code NOT IN ('source_record_verified','partner_confirmed','administrative_correction') THEN
    RAISE EXCEPTION 'PartnerReport reconciliation evidence is invalid' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO report FROM "PartnerReport"
  WHERE id=p_report_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND OR report."updatedAt" IS DISTINCT FROM p_expected_updated_at
     OR report.status <> 'legacy-quarantined' THEN
    RETURN NULL;
  END IF;
  UPDATE "PartnerReport"
  SET status='ordered',urgency=p_urgency,"updatedAt"=reconciled_at
  WHERE id=report.id;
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

REVOKE ALL ON FUNCTION app_create_partner_report(uuid,uuid,uuid,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_transition_partner_report_status(uuid,uuid,uuid,timestamp,text,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_review_partner_report(uuid,uuid,uuid,timestamp,text,boolean,boolean,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_reconcile_partner_report_legacy(uuid,uuid,uuid,timestamp,text,boolean,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_create_partner_report(uuid,uuid,uuid,uuid,text,text,text,text,text,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_transition_partner_report_status(uuid,uuid,uuid,timestamp,text,text,text,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_review_partner_report(uuid,uuid,uuid,timestamp,text,boolean,boolean,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_reconcile_partner_report_legacy(uuid,uuid,uuid,timestamp,text,boolean,text,text,text,text) TO app_rls;

-- The application role may read PartnerReport rows through RLS but cannot
-- directly create, mutate, or delete workflow evidence. All writes above are
-- atomic with their mandatory AuditEvent.
REVOKE INSERT, UPDATE, DELETE ON TABLE "PartnerReport" FROM app_rls;

-- Preserve historical appointment branch/timezone attribution when a provider
-- is reassigned. New/edited assignments must match the provider's current
-- branch, while old appointments retain their original branch.
CREATE UNIQUE INDEX "ProviderProfile_tenantId_id_key"
  ON "ProviderProfile"("tenantId", id);

ALTER TABLE "Appointment"
  DROP CONSTRAINT "Appointment_providerProfileId_fkey",
  ADD CONSTRAINT "Appointment_providerProfileId_fkey"
    FOREIGN KEY ("tenantId", "providerProfileId") REFERENCES "ProviderProfile"("tenantId", id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION enforce_appointment_provider_current_branch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $guard$
BEGIN
  IF NEW."providerProfileId" IS NOT NULL AND (
    TG_OP = 'INSERT'
    OR NEW."providerProfileId" IS DISTINCT FROM OLD."providerProfileId"
    OR NEW."branchId" IS DISTINCT FROM OLD."branchId"
    OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
  ) AND NOT EXISTS (
    SELECT 1 FROM "ProviderProfile" provider
    WHERE provider.id = NEW."providerProfileId"
      AND provider."tenantId" = NEW."tenantId"
      AND provider."branchId" = NEW."branchId"
  ) THEN
    RAISE EXCEPTION 'Appointment provider must belong to the appointment tenant and current branch'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION enforce_appointment_provider_current_branch() FROM PUBLIC;

CREATE TRIGGER "Appointment_provider_current_branch"
BEFORE INSERT OR UPDATE OF "providerProfileId", "branchId", "tenantId" ON "Appointment"
FOR EACH ROW EXECUTE FUNCTION enforce_appointment_provider_current_branch();
