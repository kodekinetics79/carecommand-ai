import 'dotenv/config';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Pool, type PoolClient } from 'pg';
import {
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
} from './withDisposableRlsDatabase';
import { RECEPTIONIST_DESTINATION_RECOVERY_CONTROL } from './reconcileReceptionistDestinations';
import { parseReceptionistDestinationEvidenceKey } from '../lib/receptionist/destinationEvidenceKey';

const TARGET = RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.targetMigration;
const TARGET_SHA256 = '37bb36418f1accb884ed70b22a0e86a35fd1a61867729167751ee1328e74fbe4';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');
const RAW_PHONES = ['+1 (212) 555-0100', '+12125550100', '+1 (646) 555-0100', '+16465550100', 'not-a-number'];
const FORBIDDEN_CLI_OUTPUT = new Set<string>(RAW_PHONES);
const EXPECTED_RELEASE_MIGRATIONS = 121;
// Exercise the exact secret-manager/Render root shape end-to-end. The recovery
// CLI must derive one canonical key for both application HMACs and DB trigger
// verification; callers do not need to pre-format the root as v1.<base64url>.
const EVIDENCE_ROOT = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_';
const EVIDENCE_KEY = parseReceptionistDestinationEvidenceKey(EVIDENCE_ROOT);

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

type CommandResult = { code: number; stdout: string; stderr: string };
async function command(commandName: string, args: string[], env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(commandName, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function assertNoRawPhone(value: unknown, context: string): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  invariant(RAW_PHONES.every(phone => !serialized.includes(phone)), `${context} leaked a raw destination`);
}

function parseCli(result: CommandResult): Record<string, unknown> {
  invariant(result.code === 0, `Recovery CLI failed: ${result.stderr}`);
  const line = result.stdout.trim().split('\n').at(-1);
  invariant(line, 'Recovery CLI produced no bounded result');
  const parsed = JSON.parse(line) as Record<string, unknown>;
  assertNoRawPhone(result.stdout, 'Recovery CLI stdout');
  assertNoRawPhone(result.stderr, 'Recovery CLI stderr');
  return parsed;
}

function cliEnv(ownerUrl: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: ownerUrl,
    DATABASE_MIGRATION_URL: ownerUrl,
    DATABASE_MIGRATION_PRINCIPAL: decodeURIComponent(new URL(ownerUrl).username),
    RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: EVIDENCE_ROOT,
    ...overrides,
  };
}

async function runCli(ownerUrl: string, mode: 'analyze' | 'backup-verify' | 'apply' | 'verify-predeploy', overrides: NodeJS.ProcessEnv = {}) {
  FORBIDDEN_CLI_OUTPUT.add(ownerUrl);
  const result = await command(process.execPath, [join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    'server/scripts/reconcileReceptionistDestinations.ts', mode], cliEnv(ownerUrl, overrides));
  const output = `${result.stdout}\n${result.stderr}`;
  invariant([...FORBIDDEN_CLI_OUTPUT].every(token => !token || !output.includes(token)),
    'Recovery CLI leaked a raw destination, database URL, artifact path, or row identifier');
  return result;
}

async function createDatabase(admin: Pool, databaseName: string): Promise<void> {
  assertGeneratedDisposableName(databaseName);
  await admin.query(`CREATE DATABASE "${databaseName}"`);
}

async function dropDatabase(admin: Pool, databaseName: string): Promise<void> {
  assertGeneratedDisposableName(databaseName);
  await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
}

async function resetProviderProbeRoleBetweenDatabaseProofs(admin: Pool): Promise<void> {
  // Migration 023 deliberately rejects a preexisting cluster-global probe role.
  // This verifier exercises multiple independent target databases in one empty
  // disposable cluster, so each completed target must be dropped before the
  // next proof and the migration-created role reset explicitly.
  await admin.query('DROP ROLE IF EXISTS app_provider_probe');
}

async function applyPredecessors(owner: PoolClient): Promise<void> {
  await owner.query(`CREATE TABLE "_prisma_migrations" (
    id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
    finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
    rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
    applied_steps_count integer NOT NULL DEFAULT 0
  )`);
  const folders = (await readdir(MIGRATIONS, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name < TARGET)
    .map(entry => entry.name)
    .sort();
  invariant(folders.length === 69, `Expected 69 applied predecessors, received ${folders.length}`);
  for (const folder of folders) {
    const migration = await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8');
    await owner.query(migration);
    await owner.query(`INSERT INTO "_prisma_migrations" (
      id,checksum,finished_at,migration_name,started_at,applied_steps_count
    ) VALUES ($1,$2,clock_timestamp(),$3,clock_timestamp(),1)`, [randomUUID(), sha256(migration), folder]);
  }
}

async function insertClinic(owner: PoolClient, tenantId: string, phone: string, active = true): Promise<string> {
  const id = randomUUID();
  await owner.query(`INSERT INTO "ReceptionistClinic" (id,"tenantId",name,phone,active,"updatedAt")
    VALUES ($1,$2,$5,$3,$4,clock_timestamp())`, [id, tenantId, phone, active, `Recovery fixture ${id.slice(0, 8)}`]);
  return id;
}

type BackupArtifact = { artifactPath: string };
function applyEnvironment(backup: BackupArtifact, planSha256: string,
  ack: string = RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.applyAcknowledgement) {
  return {
    RECEPTIONIST_RECONCILIATION_ACK: ack,
    RECEPTIONIST_RECONCILIATION_PLAN_SHA256: planSha256,
    RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH: backup.artifactPath,
  };
}

function backupVerifyEnvironment(artifactPath: string, restoreUrl: string) {
  return {
    RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH: artifactPath,
    RECEPTIONIST_RECONCILIATION_RESTORE_DATABASE_URL: restoreUrl,
    RECEPTIONIST_RECONCILIATION_BACKUP_VERIFY_ACK:
      RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.backupVerifyAcknowledgement,
  };
}

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) {
  throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK} to run the destructive local-only verifier`);
}

const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `rd_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const freshPlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `rf_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const tamperPlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `rt_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const restoreAPlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `ra_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const restoreBPlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `rb_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const invalidPlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `ri_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const invalidRestorePlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `rix_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const mixedPlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `rm_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const mixedRestorePlan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `rmx_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
});
const directory = await mkdtemp(join(tmpdir(), 'carecommand-receptionist-recovery-'));
const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
const serverAddress = address.rows[0]?.server ?? null;
const isolatedContainerAddress = process.env.RECEPTIONIST_RECOVERY_ISOLATED_CONTAINER_ADDRESS;
if (isolatedContainerAddress) {
  invariant(process.env.NODE_ENV === 'test' && isolatedContainerAddress === serverAddress,
    `Isolated-container test address does not exactly match PostgreSQL (${serverAddress ?? 'null'})`);
} else {
  assertLocalServerAddress(serverAddress);
}

try {
  const protectedSource = await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8');
  invariant(sha256(protectedSource) === TARGET_SHA256, 'Protected 20260730143000 migration bytes changed');
  await createDatabase(admin, plan.databaseName);
  const ownerPool = new Pool({ connectionString: plan.ownerUrl, max: 1 });
  const owner = await ownerPool.connect();
  try {
    await applyPredecessors(owner);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    FORBIDDEN_CLI_OUTPUT.add(tenantA);
    FORBIDDEN_CLI_OUTPUT.add(tenantB);
    await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES
      ($1,'Destination recovery A',$2,clock_timestamp()),($3,'Destination recovery B',$4,clock_timestamp())`,
    [tenantA, `destination-a-${tenantA.slice(0, 8)}`, tenantB, `destination-b-${tenantB.slice(0, 8)}`]);
    const groupA = [
      await insertClinic(owner, tenantA, RAW_PHONES[0]),
      await insertClinic(owner, tenantB, RAW_PHONES[1]),
    ];
    const groupB = [
      await insertClinic(owner, tenantA, RAW_PHONES[2]),
      await insertClinic(owner, tenantB, RAW_PHONES[3]),
    ];
    for (const id of [...groupA, ...groupB]) FORBIDDEN_CLI_OUTPUT.add(id);
    const clinicCount = Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic"`)).rows[0]?.count);

    invariant((await runCli(plan.ownerUrl,'analyze',{
      RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: `v1.${'A'.repeat(43)}`,
    })).code !== 0, 'Recovery accepted a repeated-character low-entropy HMAC evidence key');

    const initialPredeploy = await runCli(plan.ownerUrl, 'verify-predeploy');
    invariant(initialPredeploy.code !== 0, 'Initial predeploy accepted ambiguous destinations');

    const failedDeploy = await command('npx', ['prisma', 'migrate', 'deploy'], cliEnv(plan.ownerUrl));
    invariant(failedDeploy.code !== 0, 'Dirty migration unexpectedly accepted canonical destination ambiguity');
    assertNoRawPhone(failedDeploy.stdout, 'Prisma failure stdout');
    assertNoRawPhone(failedDeploy.stderr, 'Prisma failure stderr');
    const failedState = await owner.query<{ failed: number; duplicateFailure: boolean; branchColumn: number; destinationIndex: number }>(`SELECT
      (SELECT count(*)::int FROM "_prisma_migrations" WHERE migration_name=$1 AND finished_at IS NULL AND rolled_back_at IS NULL) failed,
      EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name=$1 AND finished_at IS NULL
        AND logs LIKE '%receptionist_destination_duplicate_active%') "duplicateFailure",
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name='ReceptionistLocation' AND column_name='branchId') "branchColumn",
      (SELECT count(*)::int FROM pg_indexes WHERE indexname='ReceptionistClinic_active_phone_unique') "destinationIndex"`, [TARGET]);
    invariant(failedState.rows[0]?.failed === 1 && failedState.rows[0]?.duplicateFailure
      && failedState.rows[0]?.branchColumn === 0 && failedState.rows[0]?.destinationIndex === 0,
      'Failed migration did not remain atomically rolled back');

    const prematureResolve = await command('npx', ['prisma','migrate','resolve','--rolled-back',TARGET], cliEnv(plan.ownerUrl));
    invariant(prematureResolve.code === 0, 'Disposable manual-resolve adversary could not mark the failed attempt rolled back');
    invariant((await runCli(plan.ownerUrl, 'verify-predeploy')).code !== 0,
      'Predeploy forgot hazardous rolled-back history before receipts');
    const repeatedFailure = await command('npx', ['prisma','migrate','deploy'], cliEnv(plan.ownerUrl));
    invariant(repeatedFailure.code !== 0, 'Repeated target attempt unexpectedly bypassed destination ambiguity');

    const dryRun = parseCli(await runCli(plan.ownerUrl, 'analyze'));
    invariant(dryRun.invalidPhoneRows === 0 && dryRun.collisionGroups === 2 && dryRun.ambiguousActiveRows === 4
      && dryRun.mutationCount === 0 && Number(dryRun.hazardAttemptCount) === 2
      && typeof dryRun.planSha256 === 'string', 'Dry-run bounded summary/history is incorrect');
    const blockedPredeploy = await runCli(plan.ownerUrl, 'verify-predeploy');
    invariant(blockedPredeploy.code !== 0, 'Pre-deploy accepted unresolved destination hazards');

    const artifactPath = join(directory, 'before-reconciliation.dump');
    const backup = { artifactPath };
    FORBIDDEN_CLI_OUTPUT.add(backup.artifactPath);
    const badAck = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(dryRun.planSha256), 'WRONG_ACK'));
    invariant(badAck.code !== 0, 'Recovery accepted a bad destructive acknowledgement');
    const failedRestore = await runCli(plan.ownerUrl, 'backup-verify',
      { ...backupVerifyEnvironment(artifactPath, plan.ownerUrl), RECEPTIONIST_RECONCILIATION_TEST_BINDING_TTL_MS: '1' });
    invariant(failedRestore.code !== 0, 'Backup verification accepted the target as its own restore database');
    await rm(artifactPath, { force: true });
    await createDatabase(admin, restoreAPlan.databaseName);
    const verifiedBackup = parseCli(await runCli(plan.ownerUrl, 'backup-verify',
      backupVerifyEnvironment(artifactPath, restoreAPlan.ownerUrl)));
    invariant(verifiedBackup.status === 'verified' && verifiedBackup.planSha256 === dryRun.planSha256,
      'Exact-target dump/restore verification did not seal coherent evidence');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"
      WHERE "planSha256"=$1`, [dryRun.planSha256])).rows[0]?.count) === 2,
    'Expired failed backup attempt was not retained while a fresh immutable retry was sealed');
    await createDatabase(admin, restoreBPlan.databaseName);
    const unrelatedPool = new Pool({ connectionString: restoreBPlan.ownerUrl, max: 1 });
    const unrelated = await unrelatedPool.connect();
    try {
      await applyPredecessors(unrelated);
      const unrelatedTenant = randomUUID();
      await unrelated.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Unrelated source',$2,clock_timestamp())`,
        [unrelatedTenant, `unrelated-${unrelatedTenant.slice(0,8)}`]);
      await insertClinic(unrelated, unrelatedTenant, '+12025550199');
    } finally { unrelated.release(); await unrelatedPool.end(); }
    const unrelatedArtifactPath = join(directory, 'unrelated-carecommand.dump');
    const unrelatedUrl = new URL(restoreBPlan.ownerUrl); unrelatedUrl.searchParams.delete('schema'); unrelatedUrl.searchParams.delete('options');
    invariant((await command('pg_dump', ['--format=custom','--no-owner','--no-privileges','--file',unrelatedArtifactPath,
      unrelatedUrl.toString()], process.env)).code === 0, 'Could not create unrelated CareCommand-shaped dump');
    const unrelatedApply = await runCli(plan.ownerUrl, 'apply', applyEnvironment({ artifactPath: unrelatedArtifactPath }, String(dryRun.planSha256)));
    invariant(unrelatedApply.code !== 0, 'Recovery accepted an unrelated CareCommand-shaped backup');
    const tamperedArtifactPath = join(directory, 'tampered.dump');
    await writeFile(tamperedArtifactPath, Buffer.concat([await readFile(backup.artifactPath), Buffer.from('tampered')]));
    FORBIDDEN_CLI_OUTPUT.add(tamperedArtifactPath);
    const tamperedArtifact = await runCli(plan.ownerUrl, 'apply', {
      ...applyEnvironment(backup, String(dryRun.planSha256)),
      RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH: tamperedArtifactPath,
    });
    invariant(tamperedArtifact.code !== 0, 'Recovery accepted an artifact that differs from restored evidence');
    const beforeDrift = dryRun;
    const fakePlan = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, 'f'.repeat(64)));
    invariant(fakePlan.code !== 0, 'Recovery accepted a tampered plan hash');
    let epochBlocked = false;
    try { await owner.query(`UPDATE "ReceptionistClinic" SET active=false WHERE id=$1`, [groupA[0]]); } catch { epochBlocked = true; }
    invariant(epochBlocked, 'Recovery epoch allowed an out-of-band destination mutation');
    await owner.query('CREATE ROLE destination_recovery_rogue NOLOGIN');
    await owner.query(`GRANT SELECT ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}" TO destination_recovery_rogue`);
    invariant((await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(beforeDrift.planSha256)))).code !== 0,
      'Recovery accepted an arbitrary non-owner evidence grantee');
    await owner.query(`REVOKE ALL ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}" FROM destination_recovery_rogue`);
    const ownerRole = (await owner.query<{ role: string }>('SELECT current_user role')).rows[0]!.role;
    await owner.query(`GRANT ${ownerRole} TO destination_recovery_rogue`);
    invariant((await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(beforeDrift.planSha256)))).code !== 0,
      'Recovery accepted an effective owner-role member');
    await owner.query(`REVOKE ${ownerRole} FROM destination_recovery_rogue; DROP ROLE destination_recovery_rogue`);
    const concurrentEnv = applyEnvironment(backup, String(beforeDrift.planSha256));
    const concurrent = await Promise.all([
      runCli(plan.ownerUrl, 'apply', concurrentEnv),
      runCli(plan.ownerUrl, 'apply', concurrentEnv),
    ]);
    const concurrentResults = concurrent.map(parseCli);
    invariant(concurrentResults.filter(result => result.replayed === false).length === 1
      && concurrentResults.filter(result => result.replayed === true).length === 1,
    'Concurrent recovery did not serialize to one mutation and one verified replay');
    const firstApply = concurrentResults.find(result => result.replayed === false)!;
    const directReplay = parseCli(await runCli(plan.ownerUrl, 'apply', concurrentEnv));
    invariant(directReplay.replayed === true && directReplay.receiptSha256 === firstApply.receiptSha256,
      'Idempotent replay did not verify the original receipt');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic" WHERE active`)).rows[0]?.count) === 0,
      'Concurrent recovery did not fail closed for every ambiguous row');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic"`)).rows[0]?.count) === clinicCount,
      'Recovery deleted a clinic row');

    const runRows = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}" ORDER BY id`);
    const receiptRows = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}" ORDER BY "clinicId"`);
    invariant(runRows.rowCount === 1 && receiptRows.rowCount === 4, 'Recovery did not retain exact immutable run/row receipts');
    assertNoRawPhone(runRows.rows, 'Run receipt');
    assertNoRawPhone(receiptRows.rows, 'Row receipt');
    invariant(receiptRows.rows.every(row => /^[0-9a-f]{64}$/.test(row.canonicalPhoneSha256)
      && row.priorActive === true && row.resultingActive === false), 'Row receipt contains unbounded or mutable destination evidence');
    for (const table of [RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable, RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable]) {
      const privilege = await owner.query<{ rls: boolean; platform: boolean }>(`
        SELECT has_table_privilege('app_rls',$1,'SELECT,INSERT,UPDATE,DELETE') rls,
          has_table_privilege('app_platform',$1,'SELECT,INSERT,UPDATE,DELETE') platform
      `, [`public."${table}"`]);
      invariant(!privilege.rows[0]?.rls && !privilege.rows[0]?.platform, 'Runtime role can access owner-only recovery receipts');
    }
    const acl = await owner.query<{ publicTable: boolean; publicFunction: boolean; rlsFunction: boolean; platformFunction: boolean }>(`SELECT
      EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
        WHERE c.oid=ANY($1::regclass[]) AND a.grantee=0) AS "publicTable",
      EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE p.oid='public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure AND a.grantee=0) AS "publicFunction",
      has_function_privilege('app_rls','public.app_reject_receptionist_destination_receipt_mutation()','EXECUTE') AS "rlsFunction",
      has_function_privilege('app_platform','public.app_reject_receptionist_destination_receipt_mutation()','EXECUTE') AS "platformFunction"
    `, [[`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"`, `public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"`]]);
    invariant(!acl.rows[0]?.publicTable && !acl.rows[0]?.publicFunction && !acl.rows[0]?.rlsFunction && !acl.rows[0]?.platformFunction,
      'PUBLIC or runtime role can access recovery receipt objects');
    let immutable = 0;
    try { await owner.query(`UPDATE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}" SET "completedAt"=clock_timestamp()`); } catch { immutable += 1; }
    try { await owner.query(`DELETE FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"`); } catch { immutable += 1; }
    invariant(immutable === 2, 'Recovery receipts are mutable');

    const predeploy = parseCli(await runCli(plan.ownerUrl, 'verify-predeploy'));
    invariant(predeploy.status === 'passed' && predeploy.receiptRequired === true, 'Pre-deploy did not accept coherent failed-migration recovery');
    const stillFailed = await command('npx', ['prisma', 'migrate', 'deploy'], cliEnv(plan.ownerUrl));
    invariant(stillFailed.code !== 0 && /failed migrations|P3009/i.test(`${stillFailed.stdout}\n${stillFailed.stderr}`),
      'Prisma ledger failure was silently auto-resolved');
    const resolved = await command('npx', ['prisma', 'migrate', 'resolve', '--rolled-back', TARGET], cliEnv(plan.ownerUrl));
    invariant(resolved.code === 0, 'Explicit disposable DBA rollback resolution failed');
    const afterResolve = parseCli(await runCli(plan.ownerUrl, 'verify-predeploy'));
    invariant(afterResolve.receiptRequired === true && Number(afterResolve.hazardAttemptCount) > 0,
      'Resolved migration history no longer required coherent recovery evidence');
    const deployed = await command('npx', ['prisma', 'migrate', 'deploy'], cliEnv(plan.ownerUrl));
    invariant(deployed.code === 0, `Reviewed deploy did not succeed after governed recovery and explicit rollback resolution: ${deployed.stderr.slice(-1000)}`);
    const finalState = await owner.query<{ migrations: number; branchColumn: number; destinationIndex: number }>(`SELECT
      (SELECT count(*)::int FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) migrations,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name='ReceptionistLocation' AND column_name='branchId') "branchColumn",
      (SELECT count(*)::int FROM pg_indexes WHERE indexname='ReceptionistClinic_active_phone_unique') "destinationIndex"`);
    invariant(finalState.rows[0]?.migrations === EXPECTED_RELEASE_MIGRATIONS
      && finalState.rows[0]?.branchColumn === 1 && finalState.rows[0]?.destinationIndex === 1,
      'Final governed migration state is incomplete');
  } finally {
    owner.release();
    await ownerPool.end();
  }

  await dropDatabase(admin, plan.databaseName);
  await resetProviderProbeRoleBetweenDatabaseProofs(admin);

  async function exerciseInvalidRecovery(target: { databaseName: string; ownerUrl: string },
    restore: { databaseName: string; ownerUrl: string }, mixed: boolean): Promise<void> {
    await createDatabase(admin, target.databaseName);
    await createDatabase(admin, restore.databaseName);
    const pool = new Pool({ connectionString: target.ownerUrl, max: 1 });
    const owner = await pool.connect();
    try {
      await applyPredecessors(owner);
      const tenant = randomUUID();
      FORBIDDEN_CLI_OUTPUT.add(tenant);
      await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt")
        VALUES ($1,'Invalid destination recovery',$2,clock_timestamp())`,
      [tenant, `invalid-recovery-${tenant.slice(0,8)}`]);
      const invalidId = await insertClinic(owner, tenant, RAW_PHONES[4], true);
      FORBIDDEN_CLI_OUTPUT.add(invalidId);
      if (mixed) {
        FORBIDDEN_CLI_OUTPUT.add(await insertClinic(owner, tenant, RAW_PHONES[0], true));
        FORBIDDEN_CLI_OUTPUT.add(await insertClinic(owner, tenant, RAW_PHONES[1], true));
      }
      invariant((await runCli(target.ownerUrl, 'verify-predeploy')).code !== 0,
        'Predeploy accepted an invalid-E.164 recovery fixture');
      const failed = await command('npx', ['prisma','migrate','deploy'], cliEnv(target.ownerUrl));
      invariant(failed.code !== 0 && /receptionist_destination_invalid_e164/.test(`${failed.stdout}\n${failed.stderr}`),
        'Protected migration did not retain invalid-E.164 hazard evidence');
      const analyzed = parseCli(await runCli(target.ownerUrl, 'analyze'));
      invariant(analyzed.invalidPhoneRows === 1 && analyzed.collisionGroups === (mixed ? 1 : 0)
        && analyzed.ambiguousActiveRows === (mixed ? 2 : 0),
      'Invalid/mixed recovery analysis is incoherent');
      const replacement = mixed ? '+12025550181' : '+12025550180';
      FORBIDDEN_CLI_OUTPUT.add(replacement);
      const fixesPath = join(directory, `${mixed ? 'mixed' : 'invalid'}-fixes.json`);
      const artifactPath = join(directory, `${mixed ? 'mixed' : 'invalid'}-source.dump`);
      FORBIDDEN_CLI_OUTPUT.add(fixesPath); FORBIDDEN_CLI_OUTPUT.add(artifactPath);
      await writeFile(fixesPath, JSON.stringify([{ clinicId: invalidId, replacementE164: replacement }]), { mode: 0o644 });
      const recoveryEnv = { RECEPTIONIST_RECONCILIATION_INVALID_E164_FIXES_PATH: fixesPath };
      invariant((await runCli(target.ownerUrl, 'backup-verify', {
        ...backupVerifyEnvironment(artifactPath, restore.ownerUrl),...recoveryEnv,
      })).code !== 0, 'Backup verification accepted a world-readable invalid-E.164 fix file');
      await chmod(fixesPath, 0o600);
      const verified = parseCli(await runCli(target.ownerUrl, 'backup-verify', {
        ...backupVerifyEnvironment(artifactPath, restore.ownerUrl),...recoveryEnv,
      }));
      invariant(verified.status === 'verified' && verified.planSha256 === analyzed.planSha256,
        'Invalid-E.164 exact-target backup evidence was not sealed');

      const binding = String(verified.bindingSha256);
      const attemptGuardedMutation = async (phone: string, alterName: boolean) => {
        await owner.query('BEGIN');
        let blocked = false;
        try {
          await owner.query(`SELECT set_config('app.receptionist_destination_recovery_binding',$1,true)`, [binding]);
          await owner.query(`SELECT set_config('app.receptionist_destination_recovery_evidence_key',$1,true)`, [EVIDENCE_KEY]);
          await owner.query(`UPDATE "ReceptionistClinic" SET phone=$1,active=false,
            name=CASE WHEN $2 THEN name||' altered' ELSE name END,"updatedAt"=clock_timestamp() WHERE id=$3`,
          [phone,alterName,invalidId]);
        } catch { blocked = true; }
        await owner.query('ROLLBACK');
        return blocked;
      };
      invariant(await attemptGuardedMutation('+12025550999', false),
        'Invalid repair authority accepted the wrong replacement phone');
      invariant(await attemptGuardedMutation(replacement, true),
        'Invalid repair authority accepted an extra-field mutation');

      const applyEnv = { ...applyEnvironment({ artifactPath }, String(analyzed.planSha256)),...recoveryEnv };
      const concurrent = (await Promise.all([
        runCli(target.ownerUrl, 'apply', applyEnv),runCli(target.ownerUrl, 'apply', applyEnv),
      ])).map(parseCli);
      invariant(concurrent.filter(result => result.replayed === false).length === 1
        && concurrent.filter(result => result.replayed === true).length === 1,
      'Invalid/mixed recovery did not serialize mutation and replay');
      const evidence = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"`);
      const runs = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"`);
      const rows = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"`);
      invariant(evidence.rowCount === 1 && runs.rowCount === 1 && rows.rowCount === (mixed ? 2 : 0)
        && runs.rows[0].collisionGroupCount === (mixed ? 1 : 0)
        && runs.rows[0].ambiguousRowCount === (mixed ? 3 : 1),
      'Invalid/mixed immutable run evidence is incomplete');
      invariant(!JSON.stringify(evidence.rows).includes(RAW_PHONES[4])
        && !JSON.stringify(evidence.rows).includes(replacement)
        && evidence.rows.every(row => /^[0-9a-f]{64}$/.test(row.sourcePhoneHmac)
          && /^[0-9a-f]{64}$/.test(row.resultingPhoneHmac)
          && /^[0-9a-f]{64}$/.test(row.repairAuthorityHmac)),
      'Invalid repair authority retained raw phone data or malformed evidence');
      invariant(parseCli(await runCli(target.ownerUrl, 'verify-predeploy')).status === 'passed',
        'Invalid/mixed recovery did not satisfy historical predeploy evidence');
      const resolved = await command('npx', ['prisma','migrate','resolve','--rolled-back',TARGET], cliEnv(target.ownerUrl));
      invariant(resolved.code === 0, 'Invalid/mixed fixture could not explicitly resolve its protected migration attempt');
      const deployed = await command('npx', ['prisma','migrate','deploy'], cliEnv(target.ownerUrl));
      invariant(deployed.code === 0, `Invalid/mixed protected migration did not complete: ${deployed.stderr.slice(-1000)}`);
      invariant(parseCli(await runCli(target.ownerUrl, 'verify-predeploy')).status === 'passed',
        'Post-deploy invalid/mixed history lost coherent recovery receipts');
    } finally { owner.release(); await pool.end(); }
  }

  await exerciseInvalidRecovery(invalidPlan, invalidRestorePlan, false);
  await dropDatabase(admin, invalidRestorePlan.databaseName);
  await dropDatabase(admin, invalidPlan.databaseName);
  await resetProviderProbeRoleBetweenDatabaseProofs(admin);
  await exerciseInvalidRecovery(mixedPlan, mixedRestorePlan, true);
  await dropDatabase(admin, mixedRestorePlan.databaseName);
  await dropDatabase(admin, mixedPlan.databaseName);
  await resetProviderProbeRoleBetweenDatabaseProofs(admin);

  await createDatabase(admin, freshPlan.databaseName);
  const releaseEnv = cliEnv(freshPlan.ownerUrl, { RELEASE_MIGRATION_ACK: 'APPLY_REVIEWED_CARECOMMAND_MIGRATIONS' });
  delete releaseEnv.DATABASE_URL;
  delete releaseEnv.PLATFORM_DATABASE_URL;
  const freshDeploy = await command('bash', ['scripts/deploy-migrations.sh'], releaseEnv);
  invariant(freshDeploy.code === 0, `Fresh release wrapper failed on an empty database: ${freshDeploy.stderr.slice(-1000)}`);
  const freshRerun = await command('bash', ['scripts/deploy-migrations.sh'], releaseEnv);
  invariant(freshRerun.code === 0, `Release wrapper was not idempotent on a fully migrated database: ${freshRerun.stderr.slice(-1000)}`);
  const drift = await command('npm',['run','verify:prisma-drift'],cliEnv(freshPlan.ownerUrl));
  invariant(drift.code === 0, `Destination recovery introduced unexpected Prisma drift: ${drift.stderr.slice(-1000)}`);
  const fresh = new Pool({ connectionString: freshPlan.ownerUrl, max: 1 });
  try {
    const state = await fresh.query<{ migrations: number; runs: number; rows: number }>(`SELECT
      (SELECT count(*)::int FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) migrations,
      (SELECT count(*)::int FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}") runs,
      (SELECT count(*)::int FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}") rows`);
    invariant(state.rows[0]?.migrations === EXPECTED_RELEASE_MIGRATIONS
      && state.rows[0]?.runs === 0 && state.rows[0]?.rows === 0,
      'Fresh deploy did not produce empty standardized recovery receipt tables');
    const notNullCatalog = await fresh.query<{ serverVersion: number; constraints: number }>(`SELECT
      current_setting('server_version_num')::int AS "serverVersion",
      count(*)::int AS constraints
      FROM pg_constraint WHERE contype='n' AND conrelid=ANY($1::regclass[])`, [[
        `public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"`,
        `public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"`,
        `public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"`,
        `public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.backupVerificationTable}"`,
        `public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"`,
      ]]);
    invariant((notNullCatalog.rows[0]?.serverVersion ?? 0) < 180000
      || notNullCatalog.rows[0]?.constraints === 46,
    'PostgreSQL 18 NOT NULL catalog entries were not present alongside accepted exact column nullability');
    const assertFinalTamperRejected = async (label: string) => {
      invariant((await runCli(freshPlan.ownerUrl,'verify-predeploy')).code !== 0,
        `Final predeploy accepted ${label}`);
      invariant((await command('bash',['scripts/deploy-migrations.sh'],releaseEnv)).code !== 0,
        `Final release wrapper accepted ${label}`);
    };

    await fresh.query(`CREATE OR REPLACE FUNCTION app_guard_receptionist_destination_recovery_epoch()
      RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $weak$ BEGIN RETURN NEW; END $weak$`);
    await assertFinalTamperRejected('a weakened epoch function');
    invariant((await fresh.query<{ source: string }>(`SELECT regexp_replace(prosrc,'\\s+','','g') source FROM pg_proc
      WHERE oid='public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure`)).rows[0]?.source
      === 'BEGINRETURNNEW;END', 'Final gates repaired the weak epoch function before rejecting it');
    await fresh.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);

    await fresh.query(`DROP TRIGGER trg_receptionist_destination_invalid_authority_immutable
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}";
      CREATE TRIGGER trg_receptionist_destination_invalid_authority_immutable BEFORE INSERT
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}" FOR EACH ROW
      EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`);
    await assertFinalTamperRejected('a weakened immutable trigger');
    invariant((await fresh.query<{ definition: string }>(`SELECT pg_get_triggerdef(oid,true) definition FROM pg_trigger
      WHERE tgname='trg_receptionist_destination_invalid_authority_immutable'
        AND tgrelid=$1::regclass`,[`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"`])).rows[0]?.definition
      .includes('BEFORE INSERT'), 'Final gates repaired the weak trigger before rejecting it');
    await fresh.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);

    await fresh.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"
      DROP CONSTRAINT cc_rec_destination_binding_fixes_sha_check,
      ADD CONSTRAINT cc_rec_destination_binding_fixes_sha_check CHECK (true)`);
    await assertFinalTamperRejected('a weakened recovery constraint');
    invariant((await fresh.query<{ definition: string }>(`SELECT pg_get_constraintdef(oid,true) definition FROM pg_constraint
      WHERE conname='cc_rec_destination_binding_fixes_sha_check' AND conrelid=$1::regclass`,
    [`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"`])).rows[0]?.definition === 'CHECK (true)',
    'Final gates repaired the weak constraint before rejecting it');
    await fresh.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"
      DROP CONSTRAINT cc_rec_destination_binding_fixes_sha_check,
      ADD CONSTRAINT cc_rec_destination_binding_fixes_sha_check CHECK ("invalidFixesSha256" ~ '^[0-9a-f]{64}$')`);

    await fresh.query('CREATE ROLE destination_final_rogue NOLOGIN');
    await fresh.query(`GRANT SELECT ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"
      TO destination_final_rogue`);
    await assertFinalTamperRejected('an arbitrary evidence ACL grant');
    invariant((await fresh.query<{ allowed: boolean }>(`SELECT has_table_privilege('destination_final_rogue',$1,'SELECT') allowed`,
      [`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"`])).rows[0]?.allowed,
    'Final gates revoked the rogue ACL before rejecting it');
    await fresh.query(`REVOKE ALL ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"
      FROM destination_final_rogue; DROP ROLE destination_final_rogue`);

    await fresh.query(`DROP TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"`);
    await assertFinalTamperRejected('partial recovery-control presence');
    invariant(!(await fresh.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL present`,
      [`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.invalidRepairAuthorityTable}"`])).rows[0]?.present,
    'Final gates recreated a missing partial control before rejecting it');
    await fresh.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);
    invariant((await command('bash',['scripts/deploy-migrations.sh'],releaseEnv)).code === 0,
      'Final release wrapper did not recover after test-only exact control restoration');
  } finally {
    await fresh.end();
  }

  await createDatabase(admin, tamperPlan.databaseName);
  const tamper = new Pool({ connectionString: tamperPlan.ownerUrl, max: 1 });
  try {
    const tamperClient = await tamper.connect();
    try {
      await applyPredecessors(tamperClient);
      const tenant = randomUUID();
      await tamperClient.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Tamper fixture',$2,clock_timestamp())`,
        [tenant,`tamper-${tenant.slice(0,8)}`]);
      await insertClinic(tamperClient,tenant,RAW_PHONES[0]);
      await insertClinic(tamperClient,tenant,RAW_PHONES[1]);
    } finally { tamperClient.release(); }
    await tamper.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);
    const tamperDeploy = await command('npx',['prisma','migrate','deploy'],cliEnv(tamperPlan.ownerUrl));
    invariant(tamperDeploy.code !== 0, 'Tamper fixture did not open a historical recovery epoch');
    await tamper.query(`CREATE OR REPLACE FUNCTION app_guard_receptionist_destination_recovery_epoch()
      RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $weak$ BEGIN RETURN NEW; END $weak$`);
    invariant((await runCli(tamperPlan.ownerUrl,'verify-predeploy')).code !== 0,
      'Predeploy silently repaired a weak same-named epoch guard');
    const dummyArtifact = join(directory,'tamper-guard.dump');
    invariant((await runCli(tamperPlan.ownerUrl,'backup-verify',backupVerifyEnvironment(dummyArtifact,tamperPlan.ownerUrl))).code !== 0,
      'Backup verification silently repaired a weak same-named epoch guard');
    const weakGuard = await tamper.query<{ source: string }>(`SELECT regexp_replace(prosrc,'\\s+','','g') source
      FROM pg_proc WHERE oid='public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure`);
    invariant(weakGuard.rows[0]?.source === 'BEGINRETURNNEW;END',
      'CLI altered the weak guard before rejecting it');
    await tamper.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);
    await tamper.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"
      DROP CONSTRAINT cc_rec_destination_run_plan_sha_check,
      ADD CONSTRAINT cc_rec_destination_run_plan_sha_check CHECK (true)`);
    let rejectedWeakConstraint = false;
    try {
      await tamper.query(await readFile(join(MIGRATIONS,
        '20260802020000_receptionist_destination_reconciliation_receipts', 'migration.sql'), 'utf8'));
    } catch (error) {
      rejectedWeakConstraint = error instanceof Error
        && error.message.includes('receptionist_destination_preexisting_constraints_invalid');
    }
    invariant(rejectedWeakConstraint, 'Receipt standardization migration trusted a same-named weak check constraint');
    await tamper.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"
      DROP CONSTRAINT cc_rec_destination_run_plan_sha_check,
      ADD CONSTRAINT cc_rec_destination_run_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$')`);
    const receiptMigrationSql = await readFile(join(MIGRATIONS,
      '20260802020000_receptionist_destination_reconciliation_receipts', 'migration.sql'), 'utf8');
    const assertStructuralConstraintRequired = async (input: {
      table: string; name: string; type: 'primary key' | 'unique' | 'foreign key'; restoreSql: string;
    }) => {
      await tamper.query(`ALTER TABLE "${input.table}" DROP CONSTRAINT ${input.name}`);
      let rejected = false;
      try { await tamper.query(receiptMigrationSql); } catch (error) {
        rejected = error instanceof Error
          && error.message.includes('receptionist_destination_preexisting_constraints_invalid');
      }
      invariant(rejected, `Receipt standardization migration accepted a missing ${input.type} constraint`);
      await tamper.query(input.restoreSql);
    };
    await assertStructuralConstraintRequired({
      table: RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable,
      name: 'cc_rec_destination_row_pkey',
      type: 'primary key',
      restoreSql: `ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"
        ADD CONSTRAINT cc_rec_destination_row_pkey PRIMARY KEY ("runId","clinicId")`,
    });
    await assertStructuralConstraintRequired({
      table: RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable,
      name: 'cc_rec_destination_run_plan_key',
      type: 'unique',
      restoreSql: `ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"
        ADD CONSTRAINT cc_rec_destination_run_plan_key UNIQUE ("planSha256")`,
    });
    await assertStructuralConstraintRequired({
      table: RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable,
      name: 'cc_rec_destination_row_run_fkey',
      type: 'foreign key',
      restoreSql: `ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"
        ADD CONSTRAINT cc_rec_destination_row_run_fkey FOREIGN KEY ("runId")
        REFERENCES "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"(id) ON DELETE RESTRICT`,
    });
    await tamper.query(`DROP TRIGGER trg_receptionist_destination_row_immutable
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}";
      CREATE TRIGGER trg_receptionist_destination_row_immutable BEFORE INSERT
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}" FOR EACH ROW
      EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`);
    let rejectedWeakTrigger = false;
    try {
      await tamper.query(await readFile(join(MIGRATIONS,
        '20260802020000_receptionist_destination_reconciliation_receipts', 'migration.sql'), 'utf8'));
    } catch (error) {
      rejectedWeakTrigger = error instanceof Error
        && error.message.includes('receptionist_destination_preexisting_triggers_invalid');
    }
    invariant(rejectedWeakTrigger, 'Receipt standardization migration repaired/trusted a same-named weak trigger');
    const unchangedTrigger = await tamper.query<{ definition: string }>(`
      SELECT pg_get_triggerdef(oid,true) definition FROM pg_trigger
      WHERE tgname='trg_receptionist_destination_row_immutable'
        AND tgrelid=$1::regclass
    `, [`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"`]);
    invariant(unchangedTrigger.rows[0]?.definition.includes('BEFORE INSERT'),
      'Receipt standardization migration altered weak objects before failing closed');
    await tamper.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);
    await tamper.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"
      DROP CONSTRAINT cc_rec_destination_binding_fixes_sha_check,
      ADD CONSTRAINT cc_rec_destination_binding_fixes_sha_check CHECK (true)`);
    let rejectedSourceConstraint = false;
    try {
      await tamper.query(await readFile(join(MIGRATIONS,
        '20260802021000_receptionist_destination_source_bound_backup','migration.sql'),'utf8'));
    } catch (error) {
      rejectedSourceConstraint = error instanceof Error
        && error.message.includes('receptionist_destination_source_backup_constraints_invalid');
    }
    invariant(rejectedSourceConstraint, 'Source-bound migration trusted/repaired a same-count weak constraint');
    const weakConstraint = await tamper.query<{ definition: string }>(`SELECT pg_get_constraintdef(oid,true) definition
      FROM pg_constraint WHERE conname='cc_rec_destination_binding_fixes_sha_check'
        AND conrelid=$1::regclass`,[`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.bindingTable}"`]);
    invariant(weakConstraint.rows[0]?.definition === 'CHECK (true)',
      'Source-bound migration altered the weak constraint before rejecting it');
  } finally {
    await tamper.end();
  }
} finally {
  await dropDatabase(admin, mixedRestorePlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, mixedPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, invalidRestorePlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, invalidPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, restoreBPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, restoreAPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, tamperPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, freshPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, plan.databaseName).catch(() => undefined);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
}

console.log('Receptionist destination recovery PASS: protected checksum; full hazard history; exact-target dump/restore; collision, invalid-only, and mixed recovery; epoch/ACL/tamper denial; retry/replay/concurrency; empty/final release-wrapper idempotency; and Prisma drift proved.');
