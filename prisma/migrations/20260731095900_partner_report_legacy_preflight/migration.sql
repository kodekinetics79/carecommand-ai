-- This migration intentionally sorts immediately before the immutable
-- PartnerReport lifecycle migration. It records bounded, non-reversible
-- provenance for legacy values before that migration normalizes them.

CREATE TABLE IF NOT EXISTS "_carecommand_partner_report_preflight_run" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('migration','deploy-script')),
  "partnerReportTablePresent" boolean NOT NULL,
  "capturedAt" timestamptz NOT NULL DEFAULT statement_timestamp(),
  "completedAt" timestamptz,
  "anomalyCount" integer NOT NULL DEFAULT 0 CHECK ("anomalyCount" >= 0)
);

CREATE TABLE IF NOT EXISTS "_carecommand_partner_report_legacy_capture" (
  "reportId" uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "branchId" uuid NOT NULL,
  "statusClass" text NOT NULL CHECK ("statusClass" IN ('known','unknown','review-evidence-inconsistent')),
  "urgencyClass" text NOT NULL CHECK ("urgencyClass" IN ('known','unknown')),
  "statusSha256" text NOT NULL CHECK ("statusSha256" ~ '^[0-9a-f]{64}$'),
  "urgencySha256" text NOT NULL CHECK ("urgencySha256" ~ '^[0-9a-f]{64}$'),
  "capturedAt" timestamptz NOT NULL DEFAULT statement_timestamp()
);

REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture" FROM PUBLIC;

DO $preflight$
DECLARE
  prior_started_at timestamptz;
  run_id uuid;
  captured integer := 0;
  capture_precedes_prior boolean := false;
BEGIN
  SELECT started_at INTO prior_started_at
  FROM "_prisma_migrations"
  WHERE migration_name = '20260731100000_partner_report_lifecycle_integrity'
    AND finished_at IS NOT NULL AND rolled_back_at IS NULL
  ORDER BY finished_at DESC LIMIT 1;

  IF prior_started_at IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM "_carecommand_partner_report_preflight_run"
      WHERE "completedAt" IS NOT NULL AND "capturedAt" <= prior_started_at
    ) INTO capture_precedes_prior;
    IF NOT capture_precedes_prior THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'PartnerReport legacy preflight proof is missing for the already-applied lifecycle migration',
        HINT = 'Stop deployment. Require explicit backup and manual reconciliation evidence; do not mark this migration resolved as recovered data.';
    END IF;
    RETURN;
  END IF;

  INSERT INTO "_carecommand_partner_report_preflight_run"
    (source,"partnerReportTablePresent","capturedAt")
  VALUES ('migration',to_regclass('public."PartnerReport"') IS NOT NULL,statement_timestamp())
  RETURNING id INTO run_id;

  IF to_regclass('public."PartnerReport"') IS NOT NULL THEN
    INSERT INTO "_carecommand_partner_report_legacy_capture" (
      "reportId","tenantId","branchId","statusClass","urgencyClass",
      "statusSha256","urgencySha256","capturedAt"
    )
    SELECT id,"tenantId","branchId",
      CASE
        WHEN status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed') THEN 'unknown'
        WHEN (status = 'doctor-reviewed' AND "reviewedAt" IS NULL)
          OR (status <> 'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL))
          THEN 'review-evidence-inconsistent'
        ELSE 'known'
      END,
      CASE WHEN urgency IN ('routine','urgent','stat') THEN 'known' ELSE 'unknown' END,
      encode(sha256(convert_to(coalesce(status,''),'UTF8')),'hex'),
      encode(sha256(convert_to(coalesce(urgency,''),'UTF8')),'hex'),
      statement_timestamp()
    FROM "PartnerReport"
    WHERE status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed')
       OR urgency NOT IN ('routine','urgent','stat')
       OR (status = 'doctor-reviewed' AND "reviewedAt" IS NULL)
       OR (status <> 'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL))
    ON CONFLICT ("reportId") DO NOTHING;
    GET DIAGNOSTICS captured = ROW_COUNT;
  END IF;

  UPDATE "_carecommand_partner_report_preflight_run"
  SET "completedAt"=statement_timestamp(),"anomalyCount"=captured
  WHERE id=run_id;
END
$preflight$;
