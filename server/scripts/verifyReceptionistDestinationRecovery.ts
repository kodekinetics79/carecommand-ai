import 'dotenv/config';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

const TARGET = RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.targetMigration;
const TARGET_SHA256 = '37bb36418f1accb884ed70b22a0e86a35fd1a61867729167751ee1328e74fbe4';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');
const RAW_PHONES = ['+1 (212) 555-0100', '+12125550100', '+1 (646) 555-0100', '+16465550100', 'not-a-number'];
const FORBIDDEN_CLI_OUTPUT = new Set<string>(RAW_PHONES);

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => [key, canonicalize(nested)]));
  return value;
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
    ...overrides,
  };
}

async function runCli(ownerUrl: string, mode: 'analyze' | 'apply' | 'verify-predeploy', overrides: NodeJS.ProcessEnv = {}) {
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

async function makeBackup(ownerUrl: string, directory: string) {
  const artifactPath = join(directory, 'before-reconciliation.dump');
  const metadataPath = join(directory, 'before-reconciliation.json');
  const pgDumpUrl = new URL(ownerUrl);
  pgDumpUrl.searchParams.delete('schema');
  pgDumpUrl.searchParams.delete('options');
  const dump = await command('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', artifactPath,
    pgDumpUrl.toString()], process.env);
  invariant(dump.code === 0, 'Could not create disposable custom-format recovery backup');
  const artifactSha256 = sha256(await readFile(artifactPath));
  const metadata = {
    schemaVersion: RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.backupSchemaVersion,
    archiveFormat: 'postgresql-custom',
    backupIdSha256: sha256(`disposable-backup:${randomUUID()}`),
    artifactSha256,
    createdAt: '2026-08-02T12:00:00.000Z',
    operatorRestoreTestAttestedAt: '2026-08-02T12:30:00.000Z',
    operatorRestoreTestAttestationSha256: sha256(`disposable-restore-attestation:${randomUUID()}`),
  };
  await writeFile(metadataPath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
  const metadataSha256 = sha256(JSON.stringify(canonicalize(metadata)));
  return { artifactPath, metadataPath, metadataSha256 };
}

function applyEnvironment(backup: Awaited<ReturnType<typeof makeBackup>>, planSha256: string,
  ack: string = RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.applyAcknowledgement) {
  return {
    RECEPTIONIST_RECONCILIATION_ACK: ack,
    RECEPTIONIST_RECONCILIATION_PLAN_SHA256: planSha256,
    RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_PATH: backup.metadataPath,
    RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH: backup.artifactPath,
    RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_SHA256: backup.metadataSha256,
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
const directory = await mkdtemp(join(tmpdir(), 'carecommand-receptionist-recovery-'));
const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
assertLocalServerAddress(address.rows[0]?.server ?? null);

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
    let clinicCount = Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic"`)).rows[0]?.count);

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

    const invalidId = await insertClinic(owner, tenantA, RAW_PHONES[4]);
    FORBIDDEN_CLI_OUTPUT.add(invalidId);
    clinicCount = Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic"`)).rows[0]?.count);

    const dryRun = parseCli(await runCli(plan.ownerUrl, 'analyze'));
    invariant(dryRun.invalidPhoneRows === 1 && dryRun.collisionGroups === 2 && dryRun.ambiguousActiveRows === 4
      && dryRun.mutationCount === 0 && typeof dryRun.planSha256 === 'string', 'Dry-run bounded summary is incorrect');
    invariant(!(await owner.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL present`,
      [`public."${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"`])).rows[0]?.present,
    'Dry-run created recovery receipt tables');
    const blockedPredeploy = await runCli(plan.ownerUrl, 'verify-predeploy');
    invariant(blockedPredeploy.code !== 0, 'Pre-deploy accepted unresolved destination hazards');

    const backup = await makeBackup(plan.ownerUrl, directory);
    FORBIDDEN_CLI_OUTPUT.add(backup.artifactPath);
    FORBIDDEN_CLI_OUTPUT.add(backup.metadataPath);
    const badAck = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(dryRun.planSha256), 'WRONG_ACK'));
    invariant(badAck.code !== 0, 'Recovery accepted a bad destructive acknowledgement');
    const tamperedMetadata = await runCli(plan.ownerUrl, 'apply', {
      ...applyEnvironment(backup, String(dryRun.planSha256)),
      RECEPTIONIST_RECONCILIATION_BACKUP_METADATA_SHA256: '0'.repeat(64),
    });
    invariant(tamperedMetadata.code !== 0, 'Recovery accepted tampered backup metadata evidence');
    const tamperedArtifactPath = join(directory, 'tampered.dump');
    await writeFile(tamperedArtifactPath, Buffer.concat([await readFile(backup.artifactPath), Buffer.from('tampered')]));
    FORBIDDEN_CLI_OUTPUT.add(tamperedArtifactPath);
    const tamperedArtifact = await runCli(plan.ownerUrl, 'apply', {
      ...applyEnvironment(backup, String(dryRun.planSha256)),
      RECEPTIONIST_RECONCILIATION_BACKUP_ARTIFACT_PATH: tamperedArtifactPath,
    });
    invariant(tamperedArtifact.code !== 0, 'Recovery accepted a backup artifact that did not match metadata');
    const invalidApply = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(dryRun.planSha256)));
    invariant(invalidApply.code !== 0, 'Recovery accepted an invalid E.164 source row');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic" WHERE active`)).rows[0]?.count) === 5,
      'Rejected recovery mutated active destinations');

    await owner.query(`UPDATE "ReceptionistClinic" SET phone='+14155550100',"updatedAt"=clock_timestamp() WHERE id=$1`, [invalidId]);
    const beforeDrift = parseCli(await runCli(plan.ownerUrl, 'analyze'));
    invariant(beforeDrift.invalidPhoneRows === 0 && beforeDrift.collisionGroups === 2, 'Corrected plan did not include both collision groups');
    const fakePlan = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, 'f'.repeat(64)));
    invariant(fakePlan.code !== 0, 'Recovery accepted a tampered plan hash');
    await owner.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);
    await owner.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"
      DROP CONSTRAINT cc_rec_destination_run_plan_sha_check,
      ADD CONSTRAINT cc_rec_destination_run_plan_sha_check CHECK (true),
      DROP CONSTRAINT cc_rec_destination_run_plan_key,
      ADD CONSTRAINT cc_rec_destination_run_plan_key UNIQUE ("backupMetadataSha256")`);
    await owner.query(`ALTER TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}"
      DROP CONSTRAINT cc_rec_destination_row_run_fkey,
      ADD CONSTRAINT cc_rec_destination_row_run_fkey FOREIGN KEY ("runId")
        REFERENCES "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}"(id) ON DELETE CASCADE`);
    await owner.query(`DROP TRIGGER trg_receptionist_destination_run_immutable
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}";
      CREATE TRIGGER trg_receptionist_destination_run_immutable BEFORE INSERT
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}" FOR EACH ROW
      EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`);
    const malformedObjects = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(beforeDrift.planSha256)));
    invariant(malformedObjects.code !== 0, 'Recovery trusted same-named weak checks, unique key, FK, or trigger semantics');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic" WHERE id=ANY($1::uuid[]) AND active`, [groupA])).rows[0]?.count) === 2,
      'Malformed receipt-object rejection mutated destinations');
    await owner.query(`DROP TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}";
      DROP TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}";
      DROP FUNCTION app_reject_receptionist_destination_receipt_mutation()`);

    await owner.query(RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.verificationReceiptSchemaSql);
    await owner.query(`DROP TRIGGER trg_receptionist_destination_row_immutable
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}";
      CREATE TRIGGER trg_receptionist_destination_row_immutable BEFORE INSERT
      ON "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}" FOR EACH ROW
      EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()`);
    const weakTrigger = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(beforeDrift.planSha256)));
    invariant(weakTrigger.code !== 0, 'Recovery trusted a same-named trigger with the wrong event semantics');
    await owner.query(`DROP TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}";
      DROP TABLE "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}";
      DROP FUNCTION app_reject_receptionist_destination_receipt_mutation()`);
    await owner.query(`UPDATE "ReceptionistClinic" SET phone='+16465550999',"updatedAt"=clock_timestamp() WHERE id=$1`, [groupB[1]]);
    const staleApply = await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(beforeDrift.planSha256)));
    invariant(staleApply.code !== 0, 'Recovery accepted a stale plan after destination drift');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic" WHERE id=ANY($1::uuid[]) AND active`, [groupA])).rows[0]?.count) === 2,
      'Stale recovery mutated the still-ambiguous group');

    const groupAPlan = parseCli(await runCli(plan.ownerUrl, 'analyze'));
    invariant(groupAPlan.collisionGroups === 1 && groupAPlan.ambiguousActiveRows === 2, 'Fresh plan did not isolate the remaining group');
    const firstApply = parseCli(await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(groupAPlan.planSha256))));
    invariant(firstApply.replayed === false, 'First valid recovery was treated as replay');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic" WHERE id=ANY($1::uuid[]) AND active`, [groupA])).rows[0]?.count) === 0,
      'Recovery did not deactivate every row in the ambiguous group');
    const directReplay = parseCli(await runCli(plan.ownerUrl, 'apply', applyEnvironment(backup, String(groupAPlan.planSha256))));
    invariant(directReplay.replayed === true && directReplay.receiptSha256 === firstApply.receiptSha256,
      'Idempotent replay did not verify and return the original receipt hash');

    await owner.query(`UPDATE "ReceptionistClinic" SET phone=$2,active=true,"updatedAt"=clock_timestamp() WHERE id=$1`, [groupB[1], RAW_PHONES[3]]);
    const groupBPlan = parseCli(await runCli(plan.ownerUrl, 'analyze'));
    invariant(groupBPlan.collisionGroups === 1 && groupBPlan.ambiguousActiveRows === 2, 'Concurrent plan did not identify the restored collision');
    const concurrentEnv = applyEnvironment(backup, String(groupBPlan.planSha256));
    const concurrent = await Promise.all([
      runCli(plan.ownerUrl, 'apply', concurrentEnv),
      runCli(plan.ownerUrl, 'apply', concurrentEnv),
    ]);
    const concurrentResults = concurrent.map(parseCli);
    invariant(concurrentResults.filter(result => result.replayed === false).length === 1
      && concurrentResults.filter(result => result.replayed === true).length === 1,
    'Concurrent recovery did not serialize to one mutation and one verified replay');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic" WHERE id=ANY($1::uuid[]) AND active`, [groupB])).rows[0]?.count) === 0,
      'Concurrent recovery did not fail closed for every ambiguous row');
    invariant(Number((await owner.query<{ count: number }>(`SELECT count(*)::int count FROM "ReceptionistClinic"`)).rows[0]?.count) === clinicCount,
      'Recovery deleted a clinic row');

    const runRows = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}" ORDER BY id`);
    const receiptRows = await owner.query(`SELECT * FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}" ORDER BY "clinicId"`);
    invariant(runRows.rowCount === 2 && receiptRows.rowCount === 4, 'Recovery did not retain exact immutable run/row receipts');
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
    const deployed = await command('npx', ['prisma', 'migrate', 'deploy'], cliEnv(plan.ownerUrl));
    invariant(deployed.code === 0, 'Reviewed deploy did not succeed after governed recovery and explicit rollback resolution');
    const finalState = await owner.query<{ migrations: number; branchColumn: number; destinationIndex: number }>(`SELECT
      (SELECT count(*)::int FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) migrations,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name='ReceptionistLocation' AND column_name='branchId') "branchColumn",
      (SELECT count(*)::int FROM pg_indexes WHERE indexname='ReceptionistClinic_active_phone_unique') "destinationIndex"`);
    invariant(finalState.rows[0]?.migrations === 116 && finalState.rows[0]?.branchColumn === 1 && finalState.rows[0]?.destinationIndex === 1,
      'Final governed migration state is incomplete');
  } finally {
    owner.release();
    await ownerPool.end();
  }

  await createDatabase(admin, freshPlan.databaseName);
  const freshDeploy = await command('npx', ['prisma', 'migrate', 'deploy'], cliEnv(freshPlan.ownerUrl));
  invariant(freshDeploy.code === 0, 'Fresh migration deploy failed with standardized empty recovery receipts');
  const fresh = new Pool({ connectionString: freshPlan.ownerUrl, max: 1 });
  try {
    const state = await fresh.query<{ migrations: number; runs: number; rows: number }>(`SELECT
      (SELECT count(*)::int FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) migrations,
      (SELECT count(*)::int FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.runTable}") runs,
      (SELECT count(*)::int FROM "${RECEPTIONIST_DESTINATION_RECOVERY_CONTROL.rowTable}") rows`);
    invariant(state.rows[0]?.migrations === 116 && state.rows[0]?.runs === 0 && state.rows[0]?.rows === 0,
      'Fresh deploy did not produce empty standardized recovery receipt tables');
  } finally {
    await fresh.end();
  }

  await createDatabase(admin, tamperPlan.databaseName);
  const tamper = new Pool({ connectionString: tamperPlan.ownerUrl, max: 1 });
  try {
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
  } finally {
    await tamper.end();
  }
} finally {
  await dropDatabase(admin, tamperPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, freshPlan.databaseName).catch(() => undefined);
  await dropDatabase(admin, plan.databaseName).catch(() => undefined);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
}

console.log('Receptionist destination recovery PASS: protected migration checksum, bounded dry-run, verified custom backup, fail-closed apply, immutable receipts, replay/concurrency, runtime denial, and explicit ledger recovery proved.');
