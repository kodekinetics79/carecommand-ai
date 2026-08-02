import 'dotenv/config';

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import {
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
} from './withDisposableRlsDatabase';

const TARGET = '20260802010000_receptionist_pilot_gate_hardening';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function expectDatabaseRejection(work: () => Promise<unknown>, message: string): Promise<void> {
  let rejected = false;
  try { await work(); } catch { rejected = true; }
  invariant(rejected, message);
}

async function insertCall(owner: PoolClient, tenantId: string): Promise<string> {
  const id = randomUUID();
  await owner.query(`INSERT INTO "ReceptionistCallLog" (id,"tenantId","updatedAt") VALUES ($1,$2,now())`, [id, tenantId]);
  return id;
}

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) {
  throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK} to run the destructive local-only verifier`);
}

const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `rec_dirty_${Date.now()}_${randomBytes(2).toString('hex')}`,
});
assertGeneratedDisposableName(plan.databaseName);
const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
assertLocalServerAddress(address.rows[0]?.server ?? null);
await admin.query(`CREATE DATABASE "${plan.databaseName}"`);
const ownerPool = new Pool({ connectionString: plan.ownerUrl, max: 1 });
const owner = await ownerPool.connect();

try {
  await owner.query(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
    finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
    rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
    applied_steps_count integer NOT NULL DEFAULT 0
  )`);
  const folders = (await readdir(MIGRATIONS, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name < TARGET)
    .map(entry => entry.name)
    .sort();
  invariant(folders.length === 114, `Expected exact 114-migration predecessor, received ${folders.length}`);
  for (const folder of folders) await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES
    ($1,'Receptionist upgrade A',$2,now()),($3,'Receptionist upgrade B',$4,now())`,
  [tenantA, `receptionist-upgrade-a-${tenantA.slice(0, 8)}`, tenantB, `receptionist-upgrade-b-${tenantB.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"updatedAt") VALUES
    ($1,$2,$3,'Privacy A','ADMIN',now()),($4,$5,$6,'Privacy B','ADMIN',now())`,
  [userA, tenantA, `privacy-a-${userA}@invalid.test`, userB, tenantB, `privacy-b-${userB}@invalid.test`]);

  const malformedActive = randomUUID();
  const malformedReleasedMissing = randomUUID();
  const malformedReleasedActor = randomUUID();
  const malformedOversized = randomUUID();
  const legitimateActive = randomUUID();
  const legitimateReleased = randomUUID();
  const calls: string[] = [];
  for (let index = 0; index < 6; index += 1) calls.push(await insertCall(owner, tenantA));

  await owner.query(`INSERT INTO "ReceptionistCallLegalHold" (
    id,"tenantId","callLogId",reason,authority,status,"releasedAt","releasedByUserId","releaseReason","placedAt","createdAt","updatedAt"
  ) VALUES
    ($1,$7,$8,'','x','ACTIVE',now(),$13,'bad',now(),now(),now()),
    ($2,$7,$9,'Valid legacy preservation reason','Privacy Officer','RELEASED',NULL,NULL,NULL,now(),now(),now()),
    ($3,$7,$10,'Valid legacy preservation reason','Privacy Officer','RELEASED',now(),$14,'Authorized legacy release reason',now(),now(),now()),
    ($4,$7,$11,repeat('r',1001),repeat('a',201),'ACTIVE',NULL,NULL,NULL,now(),now(),now()),
    ($5,$7,$12,'Legitimate active preservation reason','Privacy Officer','ACTIVE',NULL,NULL,NULL,now(),now(),now()),
    ($6,$7,$15,'Legitimate released preservation reason','Privacy Officer','RELEASED',now(),NULL,'Authorized legacy release reason',now(),now(),now())`,
  [malformedActive, malformedReleasedMissing, malformedReleasedActor, malformedOversized, legitimateActive, legitimateReleased,
    tenantA, calls[0], calls[1], calls[2], calls[3], calls[4], userA, userB, calls[5]]);

  const migration = await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8');

  // Prove every schema/data/evidence change is transactionally rolled back if
  // deployment fails after the migration body but before commit.
  await owner.query('BEGIN');
  try {
    await owner.query(migration);
    await owner.query('SELECT 1/0');
    throw new Error('Injected migration failure did not fail');
  } catch {
    await owner.query('ROLLBACK');
  }
  const rolledBack = await owner.query<{ columnCount: string; auditCount: string; taskCount: string; reason: string }>(`SELECT
    (SELECT count(*)::text FROM information_schema.columns WHERE table_schema='public' AND table_name='ReceptionistCallLegalHold' AND column_name='reconciliationRequired') "columnCount",
    (SELECT count(*)::text FROM "AuditEvent" WHERE action='receptionist.legalHold.legacy_reconciliation_required') "auditCount",
    (SELECT count(*)::text FROM "StaffTask" WHERE metadata->>'migration'=$2) "taskCount",
    (SELECT reason FROM "ReceptionistCallLegalHold" WHERE id=$1) reason`,
  [malformedActive, TARGET]);
  invariant(rolledBack.rows[0]?.columnCount === '0', 'Injected failure left the reconciliation column behind');
  invariant(rolledBack.rows[0]?.auditCount === '0' && rolledBack.rows[0]?.taskCount === '0', 'Injected failure left partial reconciliation evidence');
  invariant(rolledBack.rows[0]?.reason === '', 'Injected failure changed the legacy source row');

  await owner.query(migration);

  const affectedIds = [malformedActive, malformedReleasedMissing, malformedReleasedActor, malformedOversized];
  const affected = await owner.query<{
    id: string; reason: string; authority: string; status: string; reconciliationRequired: boolean;
    releasedAt: Date | null; releasedByUserId: string | null; releaseReason: string | null; policyVersion: string; version: number;
  }>(`SELECT id,reason,authority,status,"reconciliationRequired","releasedAt","releasedByUserId","releaseReason","policyVersion",version
     FROM "ReceptionistCallLegalHold" WHERE id = ANY($1::uuid[]) ORDER BY id`, [affectedIds]);
  invariant(affected.rowCount === 4, 'Not every malformed legacy hold survived quarantine');
  invariant(affected.rows.every(row => row.status === 'ACTIVE' && row.reconciliationRequired && row.releasedAt === null
    && row.releasedByUserId === null && row.releaseReason === null && row.policyVersion === 'legacy-v1' && row.version === 1),
  'Malformed legacy holds did not fail closed to active reconciliation state');
  invariant(affected.rows.find(row => row.id === malformedActive)?.reason === 'Legacy preservation basis pending authorized reconciliation.', 'Blank reason was not normalized safely');
  invariant(affected.rows.find(row => row.id === malformedActive)?.authority === 'UNVERIFIED_LEGACY_AUTHORITY', 'Blank authority was not explicitly marked unverified');

  const receipts = await owner.query<{ resourceId: string; metadata: { original: Record<string, unknown>; issues: string[]; authorityVerification: string } }>(`
    SELECT "resourceId",metadata FROM "AuditEvent"
    WHERE action='receptionist.legalHold.legacy_reconciliation_required' ORDER BY "resourceId"`);
  invariant(receipts.rowCount === 4, 'Every quarantined legacy hold did not receive exactly one audit receipt');
  const activeReceipt = receipts.rows.find(row => row.resourceId === malformedActive)?.metadata;
  invariant(activeReceipt?.original.reason === '' && activeReceipt.original.authority === 'x'
    && activeReceipt.original.status === 'ACTIVE' && activeReceipt.original.releaseReason === 'bad',
  'Audit receipt did not retain exact original malformed values');
  invariant(activeReceipt.authorityVerification === 'unverified'
    && activeReceipt.issues.includes('invalid_reason') && activeReceipt.issues.includes('invalid_authority')
    && activeReceipt.issues.includes('active_with_release_metadata'), 'Audit receipt omitted quarantine basis');
  invariant(Number((await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "StaffTask"
    WHERE status='OPEN' AND priority='URGENT' AND metadata->>'migration'=$1`, [TARGET])).rows[0]?.count) === 4,
  'Every quarantined hold did not receive one urgent reconciliation task');

  const legitimate = await owner.query<{ id: string; status: string; reason: string; authority: string; reconciliationRequired: boolean; releaseReason: string | null }>(`
    SELECT id,status,reason,authority,"reconciliationRequired","releaseReason"
    FROM "ReceptionistCallLegalHold" WHERE id = ANY($1::uuid[]) ORDER BY id`, [[legitimateActive, legitimateReleased]]);
  invariant(legitimate.rows.find(row => row.id === legitimateActive)?.status === 'ACTIVE'
    && legitimate.rows.find(row => row.id === legitimateActive)?.reason === 'Legitimate active preservation reason'
    && legitimate.rows.find(row => row.id === legitimateActive)?.reconciliationRequired === false,
  'Legitimate active legacy hold was changed');
  invariant(legitimate.rows.find(row => row.id === legitimateReleased)?.status === 'RELEASED'
    && legitimate.rows.find(row => row.id === legitimateReleased)?.releaseReason === 'Authorized legacy release reason'
    && legitimate.rows.find(row => row.id === legitimateReleased)?.reconciliationRequired === false,
  'Legitimate released legacy hold was changed');

  const constraints = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM pg_constraint
    WHERE convalidated AND conname IN (
      'ReceptionistCallLog_provider_deployment_pair_check','ReceptionistCallLegalHold_policy_version_check',
      'ReceptionistCallLegalHold_reason_check','ReceptionistCallLegalHold_authority_check','ReceptionistCallLegalHold_release_state_check'
    )`);
  invariant(constraints.rows[0]?.count === '5', 'Receptionist pilot constraints are absent or unvalidated');
  await expectDatabaseRejection(() => owner.query(`INSERT INTO "ReceptionistCallLegalHold" (
    id,"tenantId","callLogId",reason,authority,"policyVersion","updatedAt"
  ) VALUES (gen_random_uuid(),$1,$2,'x','y','LEGAL-HOLD-2',now())`, [tenantA, calls[5]]),
  'Post-migration database accepted a malformed legal hold');
  await expectDatabaseRejection(() => owner.query(`UPDATE "ReceptionistCallLog" SET "providerAgentId"='agent_only' WHERE id=$1`, [calls[0]]),
  'Post-migration database accepted half of a provider deployment binding');
  await expectDatabaseRejection(() => owner.query(`UPDATE "AuditEvent" SET metadata='{}'::jsonb
    WHERE action='receptionist.legalHold.legacy_reconciliation_required' AND "resourceId"=$1`, [malformedActive]),
  'Legacy reconciliation receipt was mutable');

  await owner.query(migration);
  const replay = await owner.query<{ auditCount: string; taskCount: string; affectedCount: string }>(`SELECT
    (SELECT count(*)::text FROM "AuditEvent" WHERE action='receptionist.legalHold.legacy_reconciliation_required') "auditCount",
    (SELECT count(*)::text FROM "StaffTask" WHERE metadata->>'migration'=$1) "taskCount",
    (SELECT count(*)::text FROM "ReceptionistCallLegalHold" WHERE id=ANY($2::uuid[]) AND "reconciliationRequired" AND status='ACTIVE') "affectedCount"`,
  [TARGET, affectedIds]);
  invariant(replay.rows[0]?.auditCount === '4' && replay.rows[0]?.taskCount === '4' && replay.rows[0]?.affectedCount === '4',
  'Idempotent replay duplicated evidence/tasks or changed quarantine state');
} finally {
  owner.release();
  await ownerPool.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Receptionist pilot gate dirty-upgrade verifier PASS: exact 114→115 migration is atomic, evidence-preserving, fail-closed, constrained, and replay-safe.');
