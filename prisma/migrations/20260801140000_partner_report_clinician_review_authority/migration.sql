-- A `doctor-reviewed` status is a clinical assertion. Earlier application
-- versions allowed OWNER/ADMIN role membership to stand in for clinician
-- authority. Quarantine those unproven historical assertions and require a
-- current, tenant/branch-consistent active provider identity for every future
-- transition, independently of the HTTP permission layer.

INSERT INTO "AuditEvent" (
  id,"tenantId",action,resource,"resourceId",metadata,"occurredAt"
)
SELECT gen_random_uuid(),report."tenantId",
  'partnerReport.reviewerAuthorityQuarantined','partnerReport',report.id::text,
  jsonb_build_object(
    'priorStatus','doctor-reviewed',
    'reviewedAt',report."reviewedAt",
    'priorReviewedByUserId',report."reviewedByUserId",
    'governedProviderAuthorityProven',false,
    'reconciliationRequired',true,
    'evidenceVersion','partner-report-clinician-authority-v1'
  ),statement_timestamp()
FROM "PartnerReport" report
WHERE report.status='doctor-reviewed'
  AND NOT EXISTS (
    SELECT 1
    FROM "User" reviewer
    JOIN "ProviderProfile" profile
      ON profile."userId"=reviewer.id
     AND profile."tenantId"=reviewer."tenantId"
     AND profile."branchId"=report."branchId"
    JOIN "Branch" branch
      ON branch.id=profile."branchId"
     AND branch."tenantId"=profile."tenantId"
    WHERE reviewer.id=report."reviewedByUserId"
      AND reviewer."tenantId"=report."tenantId"
      AND reviewer.active
      AND reviewer.role='PROVIDER'
      AND branch.active
      AND (
        reviewer."branchId"=report."branchId"
        OR EXISTS (
          SELECT 1 FROM "UserClinicAccess" access
          WHERE access."tenantId"=report."tenantId"
            AND access."userId"=reviewer.id
            AND access."branchId"=report."branchId"
        )
      )
  );

ALTER TABLE "PartnerReport" DISABLE TRIGGER "PartnerReport_lifecycle_integrity";
UPDATE "PartnerReport" report
SET status='legacy-quarantined',urgency='legacy-unclassified',
    "reviewedAt"=NULL,"reviewedByUserId"=NULL,"updatedAt"=statement_timestamp()
WHERE report.status='doctor-reviewed'
  AND NOT EXISTS (
    SELECT 1
    FROM "User" reviewer
    JOIN "ProviderProfile" profile
      ON profile."userId"=reviewer.id
     AND profile."tenantId"=reviewer."tenantId"
     AND profile."branchId"=report."branchId"
    JOIN "Branch" branch
      ON branch.id=profile."branchId"
     AND branch."tenantId"=profile."tenantId"
    WHERE reviewer.id=report."reviewedByUserId"
      AND reviewer."tenantId"=report."tenantId"
      AND reviewer.active
      AND reviewer.role='PROVIDER'
      AND branch.active
      AND (
        reviewer."branchId"=report."branchId"
        OR EXISTS (
          SELECT 1 FROM "UserClinicAccess" access
          WHERE access."tenantId"=report."tenantId"
            AND access."userId"=reviewer.id
            AND access."branchId"=report."branchId"
        )
      )
  );
ALTER TABLE "PartnerReport" ENABLE TRIGGER "PartnerReport_lifecycle_integrity";

CREATE FUNCTION enforce_partner_report_clinician_authority()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $guard$
BEGIN
  IF NEW.status='doctor-reviewed' AND NOT EXISTS (
    SELECT 1
    FROM "User" reviewer
    JOIN "ProviderProfile" profile
      ON profile."userId"=reviewer.id
     AND profile."tenantId"=reviewer."tenantId"
     AND profile."branchId"=NEW."branchId"
    JOIN "Branch" branch
      ON branch.id=profile."branchId"
     AND branch."tenantId"=profile."tenantId"
    WHERE reviewer.id=NEW."reviewedByUserId"
      AND reviewer."tenantId"=NEW."tenantId"
      AND reviewer.active
      AND reviewer.role='PROVIDER'
      AND branch.active
      AND (
        reviewer."branchId"=NEW."branchId"
        OR EXISTS (
          SELECT 1 FROM "UserClinicAccess" access
          WHERE access."tenantId"=NEW."tenantId"
            AND access."userId"=reviewer.id
            AND access."branchId"=NEW."branchId"
        )
      )
  ) THEN
    RAISE EXCEPTION 'Doctor review requires governed active-provider authority'
      USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION enforce_partner_report_clinician_authority() FROM PUBLIC;

CREATE TRIGGER "PartnerReport_clinician_authority"
BEFORE INSERT OR UPDATE OF status,"reviewedAt","reviewedByUserId","branchId","tenantId"
ON "PartnerReport"
FOR EACH ROW EXECUTE FUNCTION enforce_partner_report_clinician_authority();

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
    p_tenant_id,p_actor_user_id,ARRAY['PROVIDER'],report."branchId"
  );
  IF NOT EXISTS (
    SELECT 1 FROM "ProviderProfile" profile
    WHERE profile."tenantId"=p_tenant_id
      AND profile."userId"=p_actor_user_id
      AND profile."branchId"=report."branchId"
  ) THEN
    RAISE EXCEPTION 'PartnerReport mutation is not authorized for the requested scope' USING ERRCODE='42501';
  END IF;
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
      'summaryUpdated',p_summary IS NOT NULL,'attestationVersion','partner-report-review-v3',
      'reviewerAuthority','active_provider_profile','sourceDocumentReviewed',true,
      'finalityAcknowledged',true
    ),reviewed_at
  );
  RETURN report.id;
END
$review$;

REVOKE ALL ON FUNCTION app_review_partner_report(uuid,uuid,uuid,timestamp,text,boolean,boolean,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_review_partner_report(uuid,uuid,uuid,timestamp,text,boolean,boolean,text,text,text) TO app_rls;
