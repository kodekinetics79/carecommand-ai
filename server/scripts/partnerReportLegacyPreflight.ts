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
REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture" FROM PUBLIC;
`;

export async function runPartnerReportLegacyPreflight(databaseUrl: string): Promise<{ anomalies: number; priorApplied: boolean }> {
  if (!databaseUrl) throw new Error('PartnerReport preflight requires DATABASE_MIGRATION_URL (or DATABASE_URL).');
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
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
        SELECT EXISTS (SELECT 1 FROM "_carecommand_partner_report_preflight_run"
          WHERE "completedAt" IS NOT NULL AND "capturedAt" <= $1) valid`, [priorStartedAt]);
      if (!proof.rows[0]?.valid) {
        throw new Error('PartnerReport deployment blocked: the lifecycle migration is already applied without pre-normalization provenance. Require explicit backup and manual reconciliation evidence before a DBA resolves this blocker; automated recovery is unsafe.');
      }
      await client.query('COMMIT');
      return { anomalies: 0, priorApplied: true };
    }

    const table = await client.query<{ present: boolean }>(`SELECT to_regclass('public."PartnerReport"') IS NOT NULL present`);
    const present = table.rows[0]?.present === true;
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
    }
    await client.query(`UPDATE "_carecommand_partner_report_preflight_run"
      SET "completedAt"=statement_timestamp(),"anomalyCount"=$2 WHERE id=$1`, [run.rows[0]!.id, anomalies]);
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
