import 'dotenv/config';

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { runPartnerReportLegacyPreflight } from './partnerReportLegacyPreflight';

export type DatabaseDeployMode = 'bootstrap-first' | 'preflight-first';

const PROVIDER_PROBE_MIGRATION = '20260802023000_m18_provider_attestation_boundary';
const RETIRED_M18_MIGRATION = '20260802020000_m18_inventory_integration_hardening';

type DeployDependencies = {
  runMigrations?: (databaseUrl: string) => Promise<string>;
  runPreflight?: (databaseUrl: string) => Promise<{ anomalies: number; priorApplied: boolean }>;
};

function runPrismaMigrations(databaseUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['prisma', 'migrate', 'deploy'], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: databaseUrl, DATABASE_MIGRATION_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.once('error', reject);
    child.once('exit', code => code === 0
      ? resolve(output)
      : reject(new Error(`prisma migrate deploy failed (exit ${code ?? 'unknown'}): ${output}`)));
  });
}

async function classifyDeployMode(client: PoolClient): Promise<DatabaseDeployMode> {
  const state = await client.query<{ ledger: boolean; relation_count: number }>(`
    SELECT
      to_regclass('public."_prisma_migrations"') IS NOT NULL AS ledger,
      (SELECT count(*)::integer
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')) AS relation_count
  `);
  const row = state.rows[0];
  if (!row?.ledger && row?.relation_count === 0) return 'bootstrap-first';
  return 'preflight-first';
}

async function assertM18MigrationLedgerCompatibility(client: PoolClient): Promise<void> {
  const ledger = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL present`,
  );
  if (!ledger.rows[0]?.present) return;
  const migrationSql = await readFile(join(
    process.cwd(), 'prisma', 'migrations', PROVIDER_PROBE_MIGRATION, 'migration.sql',
  ));
  const expectedChecksum = createHash('sha256').update(migrationSql).digest('hex');
  const rows = await client.query<{ migration_name: string; checksum: string }>(`
    SELECT migration_name,checksum FROM "_prisma_migrations"
    WHERE migration_name IN ($1,$2)
  `, [PROVIDER_PROBE_MIGRATION, RETIRED_M18_MIGRATION]);
  const retired = rows.rows.some(row => row.migration_name === RETIRED_M18_MIGRATION);
  const staleProvider = rows.rows.some(row => row.migration_name === PROVIDER_PROBE_MIGRATION
    && row.checksum !== expectedChecksum);
  if (retired || staleProvider) {
    throw new Error(
      'M18 migration ledger is incompatible with this unshipped candidate: retired migration name or stale provider-boundary checksum present; quarantine and rebuild the target instead of auto-reconciling it.',
    );
  }
}

export async function deployDatabase(
  databaseUrl: string,
  dependencies: DeployDependencies = {},
): Promise<{ mode: DatabaseDeployMode; anomalies: number; output: string }> {
  if (!databaseUrl) throw new Error('Database deploy requires DATABASE_MIGRATION_URL (or DATABASE_URL).');
  const parsed = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.pathname || parsed.pathname === '/') {
    throw new Error('Database deploy requires a PostgreSQL URL naming a database.');
  }
  if (['app_rls', 'app_platform', 'app_provider_probe'].includes(decodeURIComponent(parsed.username))) {
    throw new Error('Database deploy requires the schema-owner principal, never an application role.');
  }
  const runMigrations = dependencies.runMigrations ?? runPrismaMigrations;
  const runPreflight = dependencies.runPreflight ?? runPartnerReportLegacyPreflight;
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    const identity = await client.query<{ database: string }>('SELECT current_database() database');
    if (identity.rows[0]?.database !== decodeURIComponent(parsed.pathname.slice(1))) {
      throw new Error('Database deploy connection identity mismatch.');
    }
    // Serialize canonical wrappers without holding the PartnerReport preflight's
    // own transaction lock. Raw, out-of-band migration commands remain subject
    // to the migration-level provenance guards.
    await client.query(`SELECT pg_advisory_lock(hashtextextended('carecommand:database-deploy-wrapper',0))`);
    // The provider-boundary SQL changed only while unshipped. Refuse any target
    // touched by a rejected candidate before preflight or Prisma can interpret
    // the same migration name using different bytes.
    await assertM18MigrationLedgerCompatibility(client);
    const mode = await classifyDeployMode(client);
    let preflight: { anomalies: number; priorApplied: boolean };
    let output: string;
    if (mode === 'bootstrap-first') {
      // Never create preflight tables before Prisma establishes its ledger on a
      // genuinely empty schema; doing so causes Prisma P3005.
      output = await runMigrations(databaseUrl);
      preflight = await runPreflight(databaseUrl);
    } else {
      // Existing/dirty deployments must capture and validate legacy rows before
      // the lifecycle migration is allowed to normalize them.
      preflight = await runPreflight(databaseUrl);
      output = await runMigrations(databaseUrl);
    }
    const ledger = await client.query<{ applied: number }>(`
      SELECT count(*)::integer applied FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    `);
    if (!ledger.rows[0]?.applied) throw new Error('Database deploy completed without an applied Prisma migration ledger.');
    return { mode, anomalies: preflight.anomalies, output };
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtextextended('carecommand:database-deploy-wrapper',0))`).catch(() => undefined);
    client.release();
    await pool.end();
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL ?? '';
  const result = await deployDatabase(databaseUrl);
  process.stdout.write(result.output);
  console.log(`Database deploy completed in ${result.mode} mode (${result.anomalies} bounded PartnerReport anomalies).`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
