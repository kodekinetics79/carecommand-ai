import 'dotenv/config';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
} from './withDisposableRlsDatabase';

const TARGET = '20260801180000_compliance_evidence_lifecycle_integrity';
const HARDENING_TARGET = '20260801210000_compliance_terminal_and_evidence_guard';
const FAIL_CLOSED_TARGET = '20260801220000_compliance_legacy_chain_fail_closed';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) {
  throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK} to run the destructive local-only verifier`);
}

const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `compliance_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`,
});
assertGeneratedDisposableName(plan.databaseName);
const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
assertLocalServerAddress(address.rows[0]?.server ?? null);
await admin.query(`CREATE DATABASE "${plan.databaseName}"`);
const ownerPool = new Pool({ connectionString: plan.ownerUrl, max: 1 });
const owner = await ownerPool.connect();

try {
  // Several security and provenance migrations interact with Prisma's ledger.
  // The verifier applies SQL directly, so create the ledger shape Prisma would
  // normally provision before replaying those migrations.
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
  for (const folder of folders) await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const userA = randomUUID();
  const frameworkA = randomUUID();
  const frameworkB = randomUUID();
  const controlA = randomUUID();
  const controlB = randomUUID();
  const evidenceA = randomUUID();
  const falseSnapshotEvidence = randomUUID();
  const reviewA = randomUUID();
  const reviewB = randomUUID();
  const vendor = randomUUID();
  const incident = randomUUID();
  const exception = randomUUID();
  const policy = randomUUID();
  const retention = randomUUID();

  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES
    ($1,'Compliance A',$2,now()),($3,'Compliance B',$4,now())`,
  [tenantA, `compliance-a-${tenantA.slice(0, 8)}`, tenantB, `compliance-b-${tenantB.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"updatedAt") VALUES
    ($1,$2,$3,'Compliance Owner','OWNER',now())`, [userA, tenantA, `owner-${userA}@invalid.test`]);
  await owner.query(`INSERT INTO "ComplianceFramework" (id,"tenantId",key,name,description,"updatedAt") VALUES
    ($1,$2,'a','A','A',now()),($3,$4,'b','B','B',now())`, [frameworkA, tenantA, frameworkB, tenantB]);
  await owner.query(`INSERT INTO "ComplianceControl" (id,"tenantId","frameworkId","categoryKey","controlKey",title,description,"updatedAt") VALUES
    ($1,$2,$3,'a','a','A','A',now()),($4,$5,$6,'b','b','B','B',now())`, [controlA, tenantA, frameworkA, controlB, tenantB, frameworkB]);
  await owner.query(`INSERT INTO "ComplianceEvidence" (id,"tenantId",title,"reviewStatus","updatedAt") VALUES
    ($1,$2,'Evidence A','PENDING',now()),
    ($3,$2,'False snapshot evidence','APPROVED',now())`, [evidenceA, tenantA, falseSnapshotEvidence]);

  await owner.query(`INSERT INTO "AccessReview" (id,"tenantId",period,status,"updatedAt") VALUES
    ($1,$2,'2026-Q3','unexpected',now()),($3,$2,'2026-Q3','pending',now())`, [reviewA, tenantA, reviewB]);
  await owner.query(`INSERT INTO "ComplianceRisk" (id,"tenantId",title,"categoryKey",likelihood,impact,"updatedAt") VALUES
    (gen_random_uuid(),$1,'Legacy risk','audit','impossible','catastrophic',now())`, [tenantA]);
  await owner.query(`INSERT INTO "VendorRisk" (id,"tenantId","vendorName","baaStatus","riskTier",status,"lastReviewedAt","nextReviewAt","updatedAt") VALUES
    ($1,$2,'Legacy vendor','maybe','extreme','mystery',now(),now() - interval '1 day',now())`, [vendor, tenantA]);
  await owner.query(`INSERT INTO "SecurityIncident" (id,"tenantId",title,severity,status,"resolvedAt","updatedAt") VALUES
    ($1,$2,'Legacy incident','impossible','mystery',now(),now())`, [incident, tenantA]);
  await owner.query(`INSERT INTO "ComplianceException" (id,"tenantId",title,reason,status,"updatedAt") VALUES
    ($1,$2,'Legacy exception','Legacy reason','active',now())`, [exception, tenantA]);
  await owner.query(`INSERT INTO "CompliancePolicy" (id,"tenantId",name,version,status,content,"updatedAt") VALUES
    ($1,$2,'Legacy policy','1.0','approved','Legacy',now())`, [policy, tenantA]);
  await owner.query(`INSERT INTO "DataRetentionPolicy" (id,"tenantId","dataClass","retentionDays","legalBasis",status,"updatedAt") VALUES
    ($1,$2,'legacy',-5,'Legacy provisional basis','mystery',now())`, [retention, tenantA]);

  await owner.query(await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8'));

  // Reproduce the rejected-candidate three-valued-logic bypass exactly. The
  // original trigger accepts an arbitrary rowHash when actorUserId is NULL,
  // because the expected digest and the `<>` comparison both become NULL.
  await owner.query('BEGIN');
  try {
    await owner.query(`SELECT
      set_config('app.current_tenant_id',$1,true),
      set_config('app.current_actor_id',$2,true),
      set_config('app.current_actor_role','OWNER',true),
      set_config('app.current_context_source','request',true)`, [tenantA, userA]);
    await owner.query(`INSERT INTO "ComplianceEvidenceVersion" (
      id,"tenantId","evidenceId",version,"changeType","contentHash","rowHash","actorUserId"
    ) VALUES (gen_random_uuid(),$1,$2,1,'created',$3,$3,NULL)`, [tenantA, evidenceA, '0'.repeat(64)]);
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
  invariant(Number((await owner.query<{ count: string }>(
    `SELECT count(*)::text count FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1`, [evidenceA],
  )).rows[0]?.count) === 1, 'Rejected-candidate NULL-actor bypass was not reproduced');

  // Reproduce the subtler rejected-child gap: a non-null actor, fabricated
  // snapshot digest, and correctly recomputed outer row hash satisfy the old
  // trigger even though the snapshot does not describe the parent evidence.
  const fabricatedSnapshot = 'f'.repeat(64);
  const fabricatedOuterHash = createHash('sha256')
    .update(`${tenantA}|${falseSnapshotEvidence}|1|created|${fabricatedSnapshot}||${userA}`)
    .digest('hex');
  await owner.query('BEGIN');
  try {
    await owner.query(`SELECT
      set_config('app.current_tenant_id',$1,true),
      set_config('app.current_actor_id',$2,true),
      set_config('app.current_actor_role','OWNER',true),
      set_config('app.current_context_source','request',true)`, [tenantA, userA]);
    await owner.query(`INSERT INTO "ComplianceEvidenceVersion" (
      id,"tenantId","evidenceId",version,"changeType","contentHash","rowHash","actorUserId"
    ) VALUES (gen_random_uuid(),$1,$2,1,'created',$3,$4,$5)`,
    [tenantA, falseSnapshotEvidence, fabricatedSnapshot, fabricatedOuterHash, userA]);
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
  invariant(Number((await owner.query<{ count: string }>(
    `SELECT count(*)::text count FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1`, [falseSnapshotEvidence],
  )).rows[0]?.count) === 1, 'Rejected-child non-null false-snapshot gap was not reproduced');

  await owner.query(await readFile(join(MIGRATIONS, HARDENING_TARGET, 'migration.sql'), 'utf8'));

  const reviews = await owner.query<{ id: string; period: string; status: string }>(`SELECT id,period,status FROM "AccessReview" WHERE "tenantId"=$1 ORDER BY id`, [tenantA]);
  invariant(reviews.rows.length === 2 && new Set(reviews.rows.map(row => row.period)).size === 2, 'Duplicate access-review rows were not preserved uniquely');
  invariant(reviews.rows.every(row => ['pending', 'in_progress', 'completed', 'canceled'].includes(row.status)), 'Access-review status was not normalized');

  const normalized = await owner.query<{
    likelihood: string; impact: string; baaStatus: string; riskTier: string; vendorStatus: string;
    incidentStatus: string; incidentSeverity: string; incidentResolvedAt: Date | null;
    exceptionStatus: string; policyStatus: string; retentionDays: number; retentionStatus: string;
  }>(`SELECT
    (SELECT likelihood FROM "ComplianceRisk" WHERE "tenantId"=$1 LIMIT 1) likelihood,
    (SELECT impact FROM "ComplianceRisk" WHERE "tenantId"=$1 LIMIT 1) impact,
    (SELECT "baaStatus" FROM "VendorRisk" WHERE id=$2) "baaStatus",
    (SELECT "riskTier" FROM "VendorRisk" WHERE id=$2) "riskTier",
    (SELECT status FROM "VendorRisk" WHERE id=$2) "vendorStatus",
    (SELECT status FROM "SecurityIncident" WHERE id=$3) "incidentStatus",
    (SELECT severity FROM "SecurityIncident" WHERE id=$3) "incidentSeverity",
    (SELECT "resolvedAt" FROM "SecurityIncident" WHERE id=$3) "incidentResolvedAt",
    (SELECT status FROM "ComplianceException" WHERE id=$4) "exceptionStatus",
    (SELECT status FROM "CompliancePolicy" WHERE id=$5) "policyStatus",
    (SELECT "retentionDays" FROM "DataRetentionPolicy" WHERE id=$6) "retentionDays",
    (SELECT status FROM "DataRetentionPolicy" WHERE id=$6) "retentionStatus"`, [tenantA, vendor, incident, exception, policy, retention]);
  const row = normalized.rows[0]!;
  invariant(row.likelihood === 'medium' && row.impact === 'medium', 'Risk labels were not normalized');
  invariant(row.baaStatus === 'unknown' && row.riskTier === 'medium' && row.vendorStatus === 'under_review', 'Vendor labels were not normalized');
  invariant(row.incidentStatus === 'investigating' && row.incidentSeverity === 'low' && row.incidentResolvedAt === null, 'Incident lifecycle was not normalized');
  invariant(row.exceptionStatus === 'expired', 'Unbounded active exception did not fail closed to expired');
  invariant(row.policyStatus === 'in_review', 'Unattributed approved policy did not fail closed to in_review');
  invariant(row.retentionDays === 1 && row.retentionStatus === 'active', 'Retention policy was not normalized safely');

  let crossTenantLinkRejected = false;
  try {
    await owner.query(`INSERT INTO "ComplianceControlEvidence" (id,"tenantId","controlId","evidenceId") VALUES (gen_random_uuid(),$1,$2,$3)`, [tenantA, controlB, evidenceA]);
  } catch { crossTenantLinkRejected = true; }
  invariant(crossTenantLinkRejected, 'Database accepted a cross-tenant compliance evidence link');

  const repaired = await owner.query<{
    versionCount: string; reviewStatus: string; repairAuditCount: string; actorNullable: string;
  }>(`SELECT
    (SELECT count(*)::text FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1) "versionCount",
    (SELECT "reviewStatus"::text FROM "ComplianceEvidence" WHERE id=$1) "reviewStatus",
    (SELECT count(*)::text FROM "AuditEvent" WHERE "tenantId"=$2
      AND action='compliance.evidenceVersion.invalid_chain_reset' AND "resourceId"=$1::text) "repairAuditCount",
    (SELECT is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND table_name='ComplianceEvidenceVersion' AND column_name='actorUserId') "actorNullable"`,
  [evidenceA, tenantA]);
  invariant(repaired.rows[0]?.versionCount === '0', 'Invalid pre-guard evidence chain was not removed');
  invariant(repaired.rows[0]?.reviewStatus === 'PENDING', 'Evidence with an invalid chain was not reset to pending');
  invariant(repaired.rows[0]?.repairAuditCount === '1', 'Invalid-chain repair audit receipt was not recorded');
  invariant(repaired.rows[0]?.actorNullable === 'NO', 'Evidence-version actorUserId remains nullable');

  const falseSnapshotSurvivedFirstGuard = await owner.query<{ versionCount: string; reviewStatus: string }>(`SELECT
    (SELECT count(*)::text FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1) "versionCount",
    (SELECT "reviewStatus"::text FROM "ComplianceEvidence" WHERE id=$1) "reviewStatus"`, [falseSnapshotEvidence]);
  invariant(
    falseSnapshotSurvivedFirstGuard.rows[0]?.versionCount === '1'
      && falseSnapshotSurvivedFirstGuard.rows[0]?.reviewStatus === 'APPROVED',
    'Dirty verifier did not preserve the exact non-null false-snapshot gap through the first guard',
  );

  await owner.query(await readFile(join(MIGRATIONS, FAIL_CLOSED_TARGET, 'migration.sql'), 'utf8'));
  const failClosed = await owner.query<{
    versionCount: string; reviewStatus: string; resetAuditCount: string; markerInstalled: boolean;
  }>(`SELECT
    (SELECT count(*)::text FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1) "versionCount",
    (SELECT "reviewStatus"::text FROM "ComplianceEvidence" WHERE id=$1) "reviewStatus",
    (SELECT count(*)::text FROM "AuditEvent" WHERE "tenantId"=$2
      AND action='compliance.evidenceVersion.pre_snapshot_guard_chain_reset'
      AND "resourceId"=$1::text) "resetAuditCount",
    to_regprocedure('public.compliance_legacy_chain_reset_applied()') IS NOT NULL "markerInstalled"`,
  [falseSnapshotEvidence, tenantA]);
  invariant(failClosed.rows[0]?.versionCount === '0', 'Unprovable pre-snapshot-guard stream survived fail-closed reset');
  invariant(failClosed.rows[0]?.reviewStatus === 'PENDING', 'Unprovable stream parent was not reset to pending');
  invariant(failClosed.rows[0]?.resetAuditCount === '1', 'Deterministic pre-snapshot reset receipt was not recorded exactly once');
  invariant(failClosed.rows[0]?.markerInstalled, 'Idempotence marker was not installed');

  let nullActorRejected = false;
  await owner.query('BEGIN');
  try {
    await owner.query(`SELECT
      set_config('app.current_tenant_id',$1,true),
      set_config('app.current_actor_id',$2,true),
      set_config('app.current_actor_role','OWNER',true),
      set_config('app.current_context_source','request',true)`, [tenantA, userA]);
    await owner.query(`INSERT INTO "ComplianceEvidenceVersion" (
      id,"tenantId","evidenceId",version,"changeType","contentHash","rowHash","actorUserId"
    ) VALUES (gen_random_uuid(),$1,$2,1,'created',$3,$3,NULL)`, [tenantA, evidenceA, '0'.repeat(64)]);
    await owner.query('COMMIT');
  } catch {
    nullActorRejected = true;
    await owner.query('ROLLBACK');
  }
  invariant(nullActorRejected, 'Database still accepts a NULL evidence-version actor');

  await owner.query('BEGIN');
  try {
    await owner.query(`SELECT
      set_config('app.current_tenant_id',$1,true),
      set_config('app.current_actor_id',$2,true),
      set_config('app.current_actor_role','OWNER',true),
      set_config('app.current_context_source','request',true)`, [tenantA, userA]);
    const snapshot = (await owner.query<{ hash: string }>(
      `SELECT compliance_evidence_snapshot_hash($1::uuid,$2::uuid) hash`, [tenantA, evidenceA],
    )).rows[0]!.hash;
    const rowHash = createHash('sha256')
      .update(`${tenantA}|${evidenceA}|1|created|${snapshot}||${userA}`)
      .digest('hex');
    await owner.query(`INSERT INTO "ComplianceEvidenceVersion" (
      id,"tenantId","evidenceId",version,"changeType","contentHash","rowHash","actorUserId"
    ) VALUES (gen_random_uuid(),$1,$2,1,'created',$3,$4,$5)`, [tenantA, evidenceA, snapshot, rowHash, userA]);
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
  invariant(Number((await owner.query<{ count: string }>(
    `SELECT count(*)::text count FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1`, [evidenceA],
  )).rows[0]?.count) === 1, 'Legitimate post-hardening evidence append failed');

  // Replaying the SQL is intentionally harmless: the marker protects every
  // stream created after the trusted database-snapshot boundary.
  await owner.query(await readFile(join(MIGRATIONS, FAIL_CLOSED_TARGET, 'migration.sql'), 'utf8'));
  const replay = await owner.query<{ legitimateCount: string; resetAuditCount: string }>(`SELECT
    (SELECT count(*)::text FROM "ComplianceEvidenceVersion" WHERE "evidenceId"=$1) "legitimateCount",
    (SELECT count(*)::text FROM "AuditEvent" WHERE "tenantId"=$2
      AND action='compliance.evidenceVersion.pre_snapshot_guard_chain_reset'
      AND "resourceId"=$3::text) "resetAuditCount"`, [evidenceA, tenantA, falseSnapshotEvidence]);
  invariant(replay.rows[0]?.legitimateCount === '1', 'Idempotent replay removed a post-guard legitimate append');
  invariant(replay.rows[0]?.resetAuditCount === '1', 'Idempotent replay duplicated the deterministic reset receipt');

  const privileges = await owner.query<{ canUpdate: boolean; canDelete: boolean }>(`
    SELECT has_table_privilege('app_rls', 'public."ComplianceEvidenceVersion"', 'UPDATE') "canUpdate",
           has_table_privilege('app_rls', 'public."ComplianceEvidenceVersion"', 'DELETE') "canDelete"`);
  invariant(privileges.rows[0]?.canUpdate === false && privileges.rows[0]?.canDelete === false, 'Runtime can mutate evidence versions');
} finally {
  owner.release();
  await ownerPool.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Compliance lifecycle dirty-upgrade verification passed');
