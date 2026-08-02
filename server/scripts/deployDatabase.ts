import 'dotenv/config';

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { runPartnerReportLegacyPreflight } from './partnerReportLegacyPreflight';
import { runReceptionistDestinationRecovery } from './reconcileReceptionistDestinations';

export type DatabaseDeployMode = 'bootstrap-first' | 'preflight-first';

const PROVIDER_PROBE_MIGRATION = '20260802023000_m18_provider_attestation_boundary';
const RETIRED_M18_MIGRATION = '20260802020000_m18_inventory_integration_hardening';
const DESTINATION_RECEIPT_MIGRATION = '20260802020000_receptionist_destination_reconciliation_receipts';
const DESTINATION_BACKUP_MIGRATION = '20260802021000_receptionist_destination_source_bound_backup';
const INVENTORY_HARDENING_MIGRATION = '20260802022000_m18_inventory_integration_hardening';
const REPUTATION_LIFECYCLE_MIGRATION = '20260802024000_reputation_lifecycle_integrity';
const REVIEW_DELIVERY_MIGRATION = '20260802030000_reputation_review_request_delivery_lifecycle';
const LEGACY_REPUTATION_MIGRATION = '20260801150000_reputation_lifecycle_integrity';
const EXPECTED_RELEASE_MIGRATIONS = 121;
const ACCEPTED_CANDIDATE_CHECKSUMS = new Map<string, string>([
  [DESTINATION_RECEIPT_MIGRATION, '1297b09c3114a0045441785923fe2a71690671766af79b202ff8ce20a76a7c75'],
  [DESTINATION_BACKUP_MIGRATION, '77dd9986c142ad771a6e41815131c143515773961044b9ca00ced83bc8be6d03'],
  [INVENTORY_HARDENING_MIGRATION, '4439246729d9e9e6217ca0b46f96da77e723b80c13cca586b1c07fd0aa6b292d'],
  [PROVIDER_PROBE_MIGRATION, 'c0c101b24a7bc67f5b157f3b48a3814e3e1ac355743a83574602e6a6a945fe77'],
  [REPUTATION_LIFECYCLE_MIGRATION, '4ef480ff8d39f0e4483579660996edacc961898e06b6a925ae630376ba44da79'],
  [REVIEW_DELIVERY_MIGRATION, '81d9c570d9a3f427f26a4b834bb61c3197934f6ab0bd56ad8294a14cb6cc2d40'],
]);
const REJECTED_PROVIDER_PROBE_CHECKSUMS = new Set([
  'b9ce34c94dbd5b28766df262e12c55be49c0e2c0e864179f573143a144d40f8d',
  'e0b58dbd9002b7d8e0f2f48be9f797663612212350c838d807f40731504e2034',
]);
const REJECTED_DESTINATION_CHECKSUMS = new Set([
  'a74cb40b77c547178f647bf1b21dd0842b6300972e34fcf3fd4b5b2bdd90f827',
  'ee6d56bdd8ee1478c820e5b41c3dd294e38e3371f8d2998a2328d0f528eaedbb',
  '4dac697379f6d09285c062f05599fc63604a270793f68cfb108f4b09c20faf400',
]);

type DeployDependencies = {
  runMigrations?: (databaseUrl: string) => Promise<string>;
  runPreflight?: (databaseUrl: string) => Promise<{ anomalies: number; priorApplied: boolean }>;
  runDestinationPreflight?: (databaseUrl: string) => Promise<Record<string, unknown>>;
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
  if (!row?.ledger) {
    throw new Error('Refusing deployment: public schema is non-empty but has no Prisma migration ledger; no preflight or migration was run.');
  }
  return 'preflight-first';
}

async function migrationChecksum(name: string): Promise<string> {
  const migrationSql = await readFile(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'));
  return createHash('sha256').update(migrationSql).digest('hex');
}

async function assertAcceptedCandidateMigrationLedgerCompatibility(client: PoolClient): Promise<Set<string>> {
  for (const [name, expectedChecksum] of ACCEPTED_CANDIDATE_CHECKSUMS) {
    if (await migrationChecksum(name) !== expectedChecksum) {
      throw new Error(`Accepted migration source checksum changed for ${name}; refusing deployment.`);
    }
  }
  const ledger = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL present`,
  );
  if (!ledger.rows[0]?.present) return new Set();
  const unresolved = await client.query<{ migration_name: string }>(`
    SELECT migration_name FROM "_prisma_migrations"
    WHERE finished_at IS NULL AND rolled_back_at IS NULL
    ORDER BY started_at,migration_name
  `);
  if (unresolved.rows.length > 0) {
    throw new Error(`Migration ledger has unresolved row(s) for ${unresolved.rows.map(row => row.migration_name).join(', ')}; refusing every preflight and schema mutation.`);
  }
  const expected = ACCEPTED_CANDIDATE_CHECKSUMS;
  const rows = await client.query<{
    migration_name: string; checksum: string; finished_at: Date | null; rolled_back_at: Date | null;
  }>(`
    SELECT migration_name,checksum,finished_at,rolled_back_at FROM "_prisma_migrations"
    WHERE migration_name=ANY($1::text[])
  `, [[...expected.keys(), RETIRED_M18_MIGRATION, LEGACY_REPUTATION_MIGRATION]]);
  const retired = rows.rows.some(row => row.migration_name === RETIRED_M18_MIGRATION);
  const legacyReputation = rows.rows.some(row => row.migration_name === LEGACY_REPUTATION_MIGRATION);
  const staleRows = rows.rows.filter(row => expected.has(row.migration_name)
    && row.checksum !== expected.get(row.migration_name));
  const rejectedProvider = staleRows.some(row => REJECTED_PROVIDER_PROBE_CHECKSUMS.has(row.checksum));
  const rejectedDestination = staleRows.some(row => REJECTED_DESTINATION_CHECKSUMS.has(row.checksum));
  if (retired || legacyReputation || staleRows.length > 0) {
    throw new Error(
      `Accepted migration ledger is incompatible with this candidate: ${retired ? 'retired M18 name; ' : ''}`
      + `${legacyReputation ? 'legacy reputation lifecycle name; ' : ''}`
      + `${rejectedProvider ? 'rejected old provider-boundary checksum; ' : ''}`
      + `${rejectedDestination ? 'rejected old destination-recovery checksum; ' : ''}`
      + `${staleRows.length ? `checksum mismatch for ${staleRows.map(row => row.migration_name).join(', ')}; ` : ''}`
      + 'quarantine and review the target instead of mutating or auto-reconciling it.',
    );
  }
  return new Set(rows.rows
    .filter(row => row.finished_at && !row.rolled_back_at)
    .map(row => row.migration_name));
}

async function assertUnappliedClusterRoleCompatibility(client: PoolClient, applied: Set<string>): Promise<void> {
  if (!applied.has(PROVIDER_PROBE_MIGRATION)) {
    const probe = await client.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_provider_probe') present`,
    );
    if (probe.rows[0]?.present) {
      throw new Error('Preexisting cluster-global app_provider_probe requires explicit reviewed cleanup before migration.');
    }
  }
  if (applied.has(REVIEW_DELIVERY_MIGRATION)) return;
  const unsafeReviewRoles = await client.query<{ unsafe: boolean }>(`
    WITH roles AS (
      SELECT * FROM pg_roles WHERE rolname IN ('app_worker','app_webhook')
    )
    SELECT EXISTS (
      SELECT 1 FROM roles r
      WHERE r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole
        OR r.rolreplication OR r.rolinherit
        OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
        OR EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba=r.oid)
        OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner=r.oid)
        OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner=r.oid)
        OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner=r.oid)
    ) unsafe
  `);
  if (unsafeReviewRoles.rows[0]?.unsafe) {
    throw new Error('Preexisting app_worker/app_webhook cluster roles have unsafe attributes, membership, ACL topology, or ownership; refusing migration.');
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
  if (['app_rls', 'app_platform', 'app_provider_probe', 'app_worker', 'app_webhook']
    .includes(decodeURIComponent(parsed.username))) {
    throw new Error('Database deploy requires the schema-owner principal, never an application role.');
  }
  const runMigrations = dependencies.runMigrations ?? runPrismaMigrations;
  const runPreflight = dependencies.runPreflight ?? runPartnerReportLegacyPreflight;
  const runDestinationPreflight = dependencies.runDestinationPreflight
    ?? (url => runReceptionistDestinationRecovery('verify-predeploy', {
      connectionString: url,
      expectedPrincipal: decodeURIComponent(new URL(url).username),
    }));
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
    const applied = await assertAcceptedCandidateMigrationLedgerCompatibility(client);
    await assertUnappliedClusterRoleCompatibility(client, applied);
    const mode = await classifyDeployMode(client);
    let preflight: { anomalies: number; priorApplied: boolean };
    let output: string;
    if (mode === 'bootstrap-first') {
      // Never create preflight tables before Prisma establishes its ledger on a
      // genuinely empty schema; doing so causes Prisma P3005.
      output = await runMigrations(databaseUrl);
      await runDestinationPreflight(databaseUrl);
      preflight = await runPreflight(databaseUrl);
    } else {
      // Existing/dirty deployments must capture and validate legacy rows before
      // the lifecycle migration is allowed to normalize them.
      await runDestinationPreflight(databaseUrl);
      preflight = await runPreflight(databaseUrl);
      output = await runMigrations(databaseUrl);
      // Re-prove both dirty-schema postconditions against the newly applied
      // catalog. These are idempotent verification/bootstrap boundaries, never
      // checksum reconciliation.
      await runDestinationPreflight(databaseUrl);
      preflight = await runPreflight(databaseUrl);
    }
    const acceptedApplied = await assertAcceptedCandidateMigrationLedgerCompatibility(client);
    const missingAccepted = [...ACCEPTED_CANDIDATE_CHECKSUMS.keys()]
      .filter(name => !acceptedApplied.has(name));
    if (missingAccepted.length > 0) {
      throw new Error(`Database deploy completed without accepted migrations: ${missingAccepted.join(', ')}.`);
    }
    const ledger = await client.query<{ applied: number }>(`
      SELECT count(*)::integer applied FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    `);
    if (ledger.rows[0]?.applied !== EXPECTED_RELEASE_MIGRATIONS) {
      throw new Error(`Database deploy completed with ${ledger.rows[0]?.applied ?? 0}/${EXPECTED_RELEASE_MIGRATIONS} accepted migrations.`);
    }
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
