-- Coherent pre-a141 provenance proof. This migration sorts before the v1
-- capture and the immutable normalization. It rejects previously-normalized
-- databases unless one completed capture batch covers the same report set and
-- its bounded capture rows reproduce the stored checksum.

CREATE TABLE IF NOT EXISTS "_carecommand_partner_report_preflight_run_v2" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('migration','deploy-script')),
  "partnerReportTablePresent" boolean NOT NULL,
  "reportCount" integer NOT NULL DEFAULT 0 CHECK ("reportCount" >= 0),
  "anomalyCount" integer NOT NULL DEFAULT 0 CHECK ("anomalyCount" >= 0),
  "reportSetSha256" text NOT NULL CHECK ("reportSetSha256" ~ '^[0-9a-f]{64}$'),
  "captureSha256" text NOT NULL CHECK ("captureSha256" ~ '^[0-9a-f]{64}$'),
  "capturedAt" timestamptz NOT NULL DEFAULT statement_timestamp(),
  "completedAt" timestamptz
);

CREATE TABLE IF NOT EXISTS "_carecommand_partner_report_legacy_capture_v2" (
  "runId" uuid NOT NULL REFERENCES "_carecommand_partner_report_preflight_run_v2"(id) ON DELETE RESTRICT,
  "reportId" uuid NOT NULL,
  "tenantId" uuid NOT NULL,
  "branchId" uuid NOT NULL,
  "statusClass" text NOT NULL CHECK ("statusClass" IN ('known','unknown','review-evidence-inconsistent')),
  "urgencyClass" text NOT NULL CHECK ("urgencyClass" IN ('known','unknown')),
  "statusSha256" text NOT NULL CHECK ("statusSha256" ~ '^[0-9a-f]{64}$'),
  "urgencySha256" text NOT NULL CHECK ("urgencySha256" ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY ("runId","reportId")
);

REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run_v2" FROM PUBLIC, app_rls;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture_v2" FROM PUBLIC, app_rls;

DO $proof$
DECLARE
  prior_started_at timestamptz;
  proof_id uuid;
  run_id uuid;
  report_count integer := 0;
  anomaly_count integer := 0;
  report_set_hash text := encode(sha256(convert_to('','UTF8')),'hex');
  capture_hash text := encode(sha256(convert_to('','UTF8')),'hex');
BEGIN
  SELECT started_at INTO prior_started_at
  FROM "_prisma_migrations"
  WHERE migration_name='20260731100000_partner_report_lifecycle_integrity'
    AND finished_at IS NOT NULL AND rolled_back_at IS NULL
  ORDER BY finished_at DESC LIMIT 1;

  IF prior_started_at IS NOT NULL THEN
    SELECT run.id INTO proof_id
    FROM "_carecommand_partner_report_preflight_run_v2" run
    WHERE run."partnerReportTablePresent"=true
      AND run."completedAt" IS NOT NULL
      AND run."capturedAt" <= prior_started_at
      AND run."reportCount"=(SELECT count(*) FROM "PartnerReport")
      AND run."reportSetSha256"=(
        SELECT encode(sha256(convert_to(coalesce(string_agg(id::text,'|' ORDER BY id),''),'UTF8')),'hex')
        FROM "PartnerReport"
      )
      AND run."anomalyCount"=(
        SELECT count(*) FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run.id
      )
      AND run."captureSha256"=(
        SELECT encode(sha256(convert_to(coalesce(string_agg(
          capture."reportId"::text||':'||capture."statusClass"||':'||capture."urgencyClass"||':'||
          capture."statusSha256"||':'||capture."urgencySha256",'|' ORDER BY capture."reportId"),''),'UTF8')),'hex')
        FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run.id
      )
    ORDER BY run."capturedAt" DESC LIMIT 1;
    IF proof_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',
        MESSAGE='Coherent PartnerReport pre-normalization proof is missing for the already-applied lifecycle migration',
        HINT='Stop deployment. A table-absent, count-mismatched, or checksum-incoherent run is never recovery proof; require explicit backup/manual reconciliation evidence.';
    END IF;
    RETURN;
  END IF;

  SELECT count(*),encode(sha256(convert_to(coalesce(string_agg(id::text,'|' ORDER BY id),''),'UTF8')),'hex')
  INTO report_count,report_set_hash FROM "PartnerReport";
  INSERT INTO "_carecommand_partner_report_preflight_run_v2" (
    source,"partnerReportTablePresent","reportCount","anomalyCount","reportSetSha256","captureSha256","capturedAt"
  ) VALUES ('migration',true,report_count,0,report_set_hash,capture_hash,statement_timestamp()) RETURNING id INTO run_id;

  INSERT INTO "_carecommand_partner_report_legacy_capture_v2" (
    "runId","reportId","tenantId","branchId","statusClass","urgencyClass","statusSha256","urgencySha256"
  )
  SELECT run_id,id,"tenantId","branchId",
    CASE
      WHEN status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed') THEN 'unknown'
      WHEN (status='doctor-reviewed' AND "reviewedAt" IS NULL)
        OR (status<>'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL))
        THEN 'review-evidence-inconsistent' ELSE 'known'
    END,
    CASE WHEN urgency IN ('routine','urgent','stat') THEN 'known' ELSE 'unknown' END,
    encode(sha256(convert_to(coalesce(status,''),'UTF8')),'hex'),
    encode(sha256(convert_to(coalesce(urgency,''),'UTF8')),'hex')
  FROM "PartnerReport"
  WHERE status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed')
     OR urgency NOT IN ('routine','urgent','stat')
     OR (status='doctor-reviewed' AND "reviewedAt" IS NULL)
     OR (status<>'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL));
  GET DIAGNOSTICS anomaly_count=ROW_COUNT;
  SELECT encode(sha256(convert_to(coalesce(string_agg(
    capture."reportId"::text||':'||capture."statusClass"||':'||capture."urgencyClass"||':'||
    capture."statusSha256"||':'||capture."urgencySha256",'|' ORDER BY capture."reportId"),''),'UTF8')),'hex')
  INTO capture_hash FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run_id;
  UPDATE "_carecommand_partner_report_preflight_run_v2"
  SET "anomalyCount"=anomaly_count,"captureSha256"=capture_hash,"completedAt"=statement_timestamp()
  WHERE id=run_id;
END
$proof$;
