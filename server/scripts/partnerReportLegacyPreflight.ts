import 'dotenv/config';

import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';

const PRIOR_MIGRATION = '20260731100000_partner_report_lifecycle_integrity';

const STRUCTURE_SQL = `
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
REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run_v2" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture_v2" FROM PUBLIC;
DO $revoke_runtime$
BEGIN
  -- The deploy wrapper may run before the first migration has created the
  -- cluster role. Owner-only creation is already safe in that order; revoke
  -- explicitly whenever the role exists, and the later migration repeats it.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rls') THEN
    REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run" FROM app_rls;
    REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture" FROM app_rls;
    REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run_v2" FROM app_rls;
    REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture_v2" FROM app_rls;
  END IF;
END
$revoke_runtime$;
`;

export async function runPartnerReportLegacyPreflight(databaseUrl: string): Promise<{ anomalies: number; priorApplied: boolean }> {
  if (!databaseUrl) throw new Error('PartnerReport preflight requires DATABASE_MIGRATION_URL (or DATABASE_URL).');
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    const bootstrapState = await client.query<{ ledger: boolean; partnerReport: boolean }>(`SELECT
      to_regclass('public."_prisma_migrations"') IS NOT NULL AS ledger,
      to_regclass('public."PartnerReport"') IS NOT NULL AS "partnerReport"`);
    if (!bootstrapState.rows[0]?.ledger && !bootstrapState.rows[0]?.partnerReport) {
      return { anomalies: 0, priorApplied: false };
    }
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('carecommand:partner-report-legacy-preflight',0))`);
    await client.query(STRUCTURE_SQL);
    const migrationLedger = await client.query<{ present: boolean }>(
      `SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL present`,
    );
    const prior = migrationLedger.rows[0]?.present
      ? await client.query<{ started_at: Date }>(`
          SELECT started_at FROM "_prisma_migrations"
          WHERE migration_name=$1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL
          ORDER BY finished_at DESC LIMIT 1`, [PRIOR_MIGRATION])
      : { rows: [] as Array<{ started_at: Date }> };
    const priorStartedAt = prior.rows[0]?.started_at;
    if (priorStartedAt) {
      const proof = await client.query<{ valid: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM "_carecommand_partner_report_preflight_run_v2" run
          WHERE run."partnerReportTablePresent"=true
            AND run."completedAt" IS NOT NULL AND run."capturedAt" <= $1
            AND run."reportCount"=(SELECT count(*) FROM "PartnerReport")
            AND run."reportSetSha256"=(SELECT encode(sha256(convert_to(coalesce(string_agg(id::text,'|' ORDER BY id),''),'UTF8')),'hex') FROM "PartnerReport")
            AND run."anomalyCount"=(SELECT count(*) FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run.id)
            AND run."captureSha256"=(SELECT encode(sha256(convert_to(coalesce(string_agg(
              capture."reportId"::text||':'||capture."statusClass"||':'||capture."urgencyClass"||':'||
              capture."statusSha256"||':'||capture."urgencySha256",'|' ORDER BY capture."reportId"),''),'UTF8')),'hex')
              FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run.id)
        ) valid`, [priorStartedAt]);
      if (!proof.rows[0]?.valid) {
        throw new Error('PartnerReport deployment blocked: the lifecycle migration is already applied without coherent pre-normalization provenance. Table-absent, count-mismatched, or checksum-incoherent runs are not proof. Require explicit backup and manual reconciliation evidence before a DBA resolves this blocker; automated recovery is unsafe.');
      }
      await client.query('COMMIT');
      return { anomalies: 0, priorApplied: true };
    }

    const table = await client.query<{ present: boolean }>(`SELECT to_regclass('public."PartnerReport"') IS NOT NULL present`);
    const present = table.rows[0]?.present === true;
    const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const reportSet = present
      ? await client.query<{ count: number; hash: string }>(`SELECT count(*)::integer count,
          encode(sha256(convert_to(coalesce(string_agg(id::text,'|' ORDER BY id),''),'UTF8')),'hex') hash FROM "PartnerReport"`)
      : { rows: [{ count: 0, hash: emptyHash }] };
    const v2Run = await client.query<{ id: string }>(`
      INSERT INTO "_carecommand_partner_report_preflight_run_v2"
        (source,"partnerReportTablePresent","reportCount","anomalyCount","reportSetSha256","captureSha256")
      VALUES ('deploy-script',$1,$2,0,$3,$4) RETURNING id`,
    [present, reportSet.rows[0]!.count, reportSet.rows[0]!.hash, emptyHash]);
    const run = await client.query<{ id: string }>(`
      INSERT INTO "_carecommand_partner_report_preflight_run" (source,"partnerReportTablePresent")
      VALUES ('deploy-script',$1) RETURNING id`, [present]);
    let anomalies = 0;
    if (present) {
      const captured = await client.query(`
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
          encode(sha256(convert_to(coalesce(urgency,''),'UTF8')),'hex'),statement_timestamp()
        FROM "PartnerReport"
        WHERE status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed')
           OR urgency NOT IN ('routine','urgent','stat')
           OR (status = 'doctor-reviewed' AND "reviewedAt" IS NULL)
           OR (status <> 'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL))
        ON CONFLICT ("reportId") DO NOTHING`);
      anomalies = captured.rowCount ?? 0;
      await client.query(`INSERT INTO "_carecommand_partner_report_legacy_capture_v2" (
          "runId","reportId","tenantId","branchId","statusClass","urgencyClass","statusSha256","urgencySha256"
        ) SELECT $1,id,"tenantId","branchId",
          CASE WHEN status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed') THEN 'unknown'
            WHEN (status='doctor-reviewed' AND "reviewedAt" IS NULL)
              OR (status<>'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL))
              THEN 'review-evidence-inconsistent' ELSE 'known' END,
          CASE WHEN urgency IN ('routine','urgent','stat') THEN 'known' ELSE 'unknown' END,
          encode(sha256(convert_to(coalesce(status,''),'UTF8')),'hex'),
          encode(sha256(convert_to(coalesce(urgency,''),'UTF8')),'hex')
        FROM "PartnerReport"
        WHERE status NOT IN ('ordered','sample-collected','pending-result','result-received','doctor-reviewed')
           OR urgency NOT IN ('routine','urgent','stat')
           OR (status='doctor-reviewed' AND "reviewedAt" IS NULL)
           OR (status<>'doctor-reviewed' AND ("reviewedAt" IS NOT NULL OR "reviewedByUserId" IS NOT NULL))`, [v2Run.rows[0]!.id]);
    }
    await client.query(`UPDATE "_carecommand_partner_report_preflight_run"
      SET "completedAt"=statement_timestamp(),"anomalyCount"=$2 WHERE id=$1`, [run.rows[0]!.id, anomalies]);
    await client.query(`UPDATE "_carecommand_partner_report_preflight_run_v2" run SET
      "anomalyCount"=(SELECT count(*) FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run.id),
      "captureSha256"=(SELECT encode(sha256(convert_to(coalesce(string_agg(
        capture."reportId"::text||':'||capture."statusClass"||':'||capture."urgencyClass"||':'||
        capture."statusSha256"||':'||capture."urgencySha256",'|' ORDER BY capture."reportId"),''),'UTF8')),'hex')
        FROM "_carecommand_partner_report_legacy_capture_v2" capture WHERE capture."runId"=run.id),
      "completedAt"=statement_timestamp() WHERE id=$1`, [v2Run.rows[0]!.id]);
    await client.query('COMMIT');
    return { anomalies, priorApplied: false };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL ?? '';
  const result = await runPartnerReportLegacyPreflight(databaseUrl);
  console.log(`PartnerReport legacy preflight passed (${result.anomalies} bounded anomal${result.anomalies === 1 ? 'y' : 'ies'} captured).`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
