import 'dotenv/config';

import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import {
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
} from './withDisposableRlsDatabase';
import { runPartnerReportLegacyPreflight } from './partnerReportLegacyPreflight';

const PREFLIGHT_MIGRATION = '20260731095900_partner_report_legacy_preflight';
const COHERENT_PREFLIGHT_MIGRATION = '20260731095800_partner_report_preflight_coherent_proof';
const PRIOR_MIGRATION = '20260731100000_partner_report_lifecycle_integrity';
const HARDENING_MIGRATION = '20260801000000_partner_report_atomic_workflow';
const BRANCH_GUARD_MIGRATION = '20260801010000_partner_report_branch_preflight_guard';
const CLINICIAN_AUTHORITY_MIGRATION = '20260801132000_partner_report_clinician_review_authority';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');
function invariant(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

function runPrismaDeploy(databaseUrl: string): Promise<string> {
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
    child.once('exit', code => code === 0 ? resolve(output) : reject(new Error(`prisma migrate deploy failed (exit ${code ?? 'unknown'}): ${output}`)));
  });
}

function runCanonicalDeploy(databaseUrl: string): Promise<string> {
  const principal = decodeURIComponent(new URL(databaseUrl).username);
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'db:deploy'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DATABASE_MIGRATION_URL: databaseUrl,
        DATABASE_MIGRATION_PRINCIPAL: principal,
        RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY:
          process.env.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY
          ?? 'v1.MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve(output) : reject(new Error(`npm run db:deploy failed (exit ${code ?? 'unknown'}): ${output}`)));
  });
}

async function verifyFreshCanonicalWrapper() {
  const freshPlan = buildDisposableDatabasePlan({
    migrationUrl: process.env.DATABASE_MIGRATION_URL,
    acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
    nodeEnv: process.env.NODE_ENV,
    suffix: `r_fresh_${Date.now()}_${randomBytes(2).toString('hex')}`,
  });
  assertGeneratedDisposableName(freshPlan.databaseName);
  const freshAdmin = new Pool({ connectionString: freshPlan.adminUrl, max: 1 });
  const address = await freshAdmin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
  assertLocalServerAddress(address.rows[0]?.server ?? null);
  const existingProbe = await freshAdmin.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_provider_probe') present`,
  );
  invariant(!existingProbe.rows[0]?.present,
    'Fresh canonical wrapper verification requires a disposable cluster without app_provider_probe');
  await freshAdmin.query(`CREATE DATABASE "${freshPlan.databaseName}"`);
  const freshOwner = new Pool({ connectionString: freshPlan.ownerUrl, max: 1 });
  try {
    const output = await runCanonicalDeploy(freshPlan.ownerUrl);
    invariant(output.includes('bootstrap-first'), `Canonical empty deploy did not select bootstrap-first mode: ${output}`);
    invariant(!/P3005|not empty/i.test(output), `Canonical empty deploy reproduced Prisma P3005: ${output}`);
    const replayOutput = await runCanonicalDeploy(freshPlan.ownerUrl);
    invariant(replayOutput.includes('preflight-first'), `Canonical second deploy did not select preflight-first mode: ${replayOutput}`);
    invariant(!/P3005|not empty/i.test(replayOutput), `Canonical second deploy was not idempotent: ${replayOutput}`);
    const expected = (await readdir(MIGRATIONS, { withFileTypes: true })).filter(entry => entry.isDirectory()).length;
    const applied = await freshOwner.query<{ count: number }>(`
      SELECT count(*)::integer count FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    `);
    invariant(applied.rows[0]?.count === expected, `Fresh wrapper applied ${applied.rows[0]?.count ?? 0}/${expected} migrations`);
  } finally {
    await freshOwner.end();
    await freshAdmin.query(`DROP DATABASE "${freshPlan.databaseName}" WITH (FORCE)`);
    // The cluster-global probe role was absent before this isolated scenario
    // and all of its database-local dependencies were just dropped.
    await freshAdmin.query('DROP ROLE IF EXISTS app_provider_probe');
    await freshAdmin.end();
  }
}

async function runtimeTransaction<T>(
  owner: Pool,
  input: { tenantId: string; actorId: string; claimedRole: string },
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_rls');
    await client.query(
      `SELECT set_config('app.current_tenant_id',$1,true),
              set_config('app.current_actor_id',$2,true),
              set_config('app.current_actor_role',$3,true),
              set_config('app.current_context_source','request',true)`,
      [input.tenantId, input.actorId, input.claimedRole],
    );
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function runtimeRejection(
  owner: Pool,
  input: { tenantId: string; actorId: string; claimedRole: string },
  operation: (client: PoolClient) => Promise<unknown>,
): Promise<{ code: string; message: string }> {
  try {
    await runtimeTransaction(owner, input, operation);
  } catch (error) {
    const value = error as { code?: string; message?: string };
    return { code: value.code ?? '', message: value.message ?? String(error) };
  }
  throw new Error('Expected app_rls operation to be rejected');
}

async function verifyAlreadyAppliedWithoutProvenanceIsBlocked() {
  const blockedPlan = buildDisposableDatabasePlan({
    migrationUrl: process.env.DATABASE_MIGRATION_URL,
    acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
    nodeEnv: process.env.NODE_ENV,
    suffix: `report_blocked_${Date.now()}_${randomBytes(2).toString('hex')}`,
  });
  assertGeneratedDisposableName(blockedPlan.databaseName);
  const blockedAdmin = new Pool({ connectionString: blockedPlan.adminUrl, max: 1 });
  const address = await blockedAdmin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
  assertLocalServerAddress(address.rows[0]?.server ?? null);
  await blockedAdmin.query(`CREATE DATABASE "${blockedPlan.databaseName}"`);
  const blockedOwner = new Pool({ connectionString: blockedPlan.ownerUrl, max: 1 });
  try {
    await blockedOwner.query(`CREATE TABLE "_prisma_migrations" (
      id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
      finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
      rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
      applied_steps_count integer NOT NULL DEFAULT 0
    )`);
    const absentProof = await runPartnerReportLegacyPreflight(blockedPlan.ownerUrl);
    invariant(absentProof.anomalies === 0 && !absentProof.priorApplied,
      'Could not establish the table-absent preflight run used by the adversarial scenario');
    const absentProofRow = await blockedOwner.query<{ present: boolean }>(`
      SELECT "partnerReportTablePresent" present FROM "_carecommand_partner_report_preflight_run_v2"
      ORDER BY "capturedAt" DESC LIMIT 1`);
    invariant(absentProofRow.rows[0]?.present === false,
      'A table-absent preflight run was incorrectly represented as table-present proof');
    const folders = (await readdir(MIGRATIONS, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name < PRIOR_MIGRATION
        && entry.name !== PREFLIGHT_MIGRATION && entry.name !== COHERENT_PREFLIGHT_MIGRATION)
      .map(entry => entry.name).sort();
    for (const folder of folders) {
      const sql = await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8');
      await blockedOwner.query(sql);
      await blockedOwner.query(`INSERT INTO "_prisma_migrations"
        (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
        VALUES ($1,$2,now(),$3,now(),1)`, [randomUUID(), createHash('sha256').update(sql).digest('hex'), folder]);
    }
    // Reproduce the exact bypass attempt: establish an empty-table proof, add
    // dirty legacy state after that proof, then make a141 look applied. A mere
    // predating run is not proof unless its count and report-set hash still
    // describe the rows which a141 normalized.
    const emptyProof = await runPartnerReportLegacyPreflight(blockedPlan.ownerUrl);
    invariant(emptyProof.anomalies === 0 && !emptyProof.priorApplied,
      'Could not establish the empty preflight proof used by the adversarial scenario');
    const tenantId = randomUUID();
    const branchId = randomUUID();
    await blockedOwner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Blocked',$2,now())`,
      [tenantId, `blocked-${tenantId}`]);
    await blockedOwner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'Blocked','Synthetic',now())`,
      [branchId, tenantId]);
    await blockedOwner.query(`INSERT INTO "PartnerReport"
      (id,"tenantId","branchId","reportType",partner,urgency,status,"updatedAt")
      VALUES (gen_random_uuid(),$1,$2,'Late dirty legacy','Synthetic','unknown-urgency','unknown-status',now())`,
      [tenantId, branchId]);

    const priorSql = await readFile(join(MIGRATIONS, PRIOR_MIGRATION, 'migration.sql'), 'utf8');
    await blockedOwner.query(priorSql);
    await blockedOwner.query(`INSERT INTO "_prisma_migrations"
      (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
      VALUES ($1,$2,now(),$3,now(),1)`, [randomUUID(), createHash('sha256').update(priorSql).digest('hex'), PRIOR_MIGRATION]);

    let wrapperBlocked = false;
    try { await runPartnerReportLegacyPreflight(blockedPlan.ownerUrl); } catch (error) {
      wrapperBlocked = /without coherent pre-normalization provenance|table-presence, count, or checksum/i.test(String(error));
    }
    invariant(wrapperBlocked, 'Canonical pre-deploy preflight did not block an already-a141 database without provenance');
    let rawDeployBlocked = false;
    let rawDeployError = '';
    try { await runPrismaDeploy(blockedPlan.ownerUrl); } catch (error) {
      rawDeployError = String(error);
      rawDeployBlocked = /coherent PartnerReport pre-normalization proof|explicit backup.manual reconciliation/i.test(rawDeployError);
    }
    invariant(rawDeployBlocked, `Raw prisma migrate deploy bypassed the missing pre-a141 provenance blocker: ${rawDeployError}`);
  } finally {
    await blockedOwner.end();
    assertGeneratedDisposableName(blockedPlan.databaseName);
    await blockedAdmin.query(`DROP DATABASE "${blockedPlan.databaseName}" WITH (FORCE)`);
    await blockedAdmin.end();
  }
}

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK}`);
await verifyFreshCanonicalWrapper();
const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `report_${Date.now()}_${randomBytes(2).toString('hex')}`,
});
assertGeneratedDisposableName(plan.databaseName);
const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
assertLocalServerAddress(address.rows[0]?.server ?? null);
await admin.query(`CREATE DATABASE "${plan.databaseName}"`);
const owner = new Pool({ connectionString: plan.ownerUrl, max: 4 });

try {
  await owner.query(`CREATE TABLE "_prisma_migrations" (
    id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
    finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
    rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
    applied_steps_count integer NOT NULL DEFAULT 0
  )`);
  const folders = (await readdir(MIGRATIONS, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name <= PRIOR_MIGRATION)
    .map(entry => entry.name).sort();
  invariant(folders.at(-1) === PRIOR_MIGRATION, 'Immutable prior PartnerReport migration was not found');
  for (const folder of folders.filter(name => name < PRIOR_MIGRATION)) {
    const sql = await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8');
    await owner.query(sql);
    await owner.query(`INSERT INTO "_prisma_migrations"
      (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
      VALUES ($1,$2,now(),$3,now(),1)`, [randomUUID(), createHash('sha256').update(sql).digest('hex'), folder]);
  }

  const tenantA = randomUUID(); const tenantB = randomUUID();
  const branchA = randomUUID(); const branchB = randomUUID();
  const ownerA = randomUUID(); const providerUser = randomUUID(); const reviewerA = randomUUID(); const frontDeskUser = randomUUID(); const reviewerB = randomUUID();
  const patientA = randomUUID(); const providerId = randomUUID(); const reviewerProviderId = randomUUID();
  const branchRestrictedOwner = randomUUID(); const clinicAccessOwner = randomUUID(); const tenantWideOwner = randomUUID();
  const unknown = randomUUID(); const missingReviewer = randomUUID(); const validReviewed = randomUUID();
  const activeProviderUnprovenReview = randomUUID();
  const received = randomUUID(); const auditFailureReport = randomUUID(); const transitionReport = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'A',$2,now()),($3,'B',$4,now())`, [tenantA, `a-${tenantA}`, tenantB, `b-${tenantB}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'A','Synthetic',now()),($3,$2,'B','Synthetic',now())`, [branchA, tenantA, branchB]);
  await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"branchId","updatedAt") VALUES
    ($1,$2,$3,'Owner A','OWNER',$4,now()),($5,$2,$6,'Provider','PROVIDER',$4,now()),
    ($7,$2,$8,'Review Provider','PROVIDER',$4,now()),($9,$2,$10,'Front Desk','FRONT_DESK',$4,now()),
    ($11,$12,$13,'Reviewer B','OWNER',NULL,now()),
    ($14,$2,$15,'Branch Restricted','OWNER',$16,now()),
    ($17,$2,$18,'Clinic Access Owner','OWNER',$16,now()),
    ($19,$2,$20,'Tenant Wide Owner','OWNER',NULL,now())`,
    [ownerA, tenantA, `a-${ownerA}@invalid.test`, branchA, providerUser, `p-${providerUser}@invalid.test`, reviewerA, `r-${reviewerA}@invalid.test`, frontDeskUser, `f-${frontDeskUser}@invalid.test`, reviewerB, tenantB, `b-${reviewerB}@invalid.test`, branchRestrictedOwner, `restricted-${branchRestrictedOwner}@invalid.test`, branchB, clinicAccessOwner, `clinic-${clinicAccessOwner}@invalid.test`, tenantWideOwner, `wide-${tenantWideOwner}@invalid.test`]);
  await owner.query(`INSERT INTO "UserClinicAccess" (id,"tenantId","userId","branchId","isPrimary","updatedAt")
    VALUES (gen_random_uuid(),$1,$2,$3,false,now())`, [tenantA, clinicAccessOwner, branchA]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,'Synthetic','Patient',ARRAY[]::text[],now())`, [patientA, tenantA, branchA]);
  await owner.query(`INSERT INTO "ProviderProfile" (id,"tenantId","branchId","userId",specialty,"updatedAt") VALUES ($1,$2,$3,$4,'Primary Care',now())`, [providerId, tenantA, branchA, providerUser]);
  await owner.query(`INSERT INTO "ProviderProfile" (id,"tenantId","branchId","userId",specialty,"updatedAt") VALUES ($1,$2,$3,$4,'Review Clinician',now())`, [reviewerProviderId, tenantA, branchA, reviewerA]);
  await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId","providerProfileId",service,"startsAt","endsAt",channel,"updatedAt") VALUES
    (gen_random_uuid(),$1,$2,$3,$4,'Historical',now(),now()+interval '30 minutes','VIDEO',now())`, [tenantA, branchA, patientA, providerId]);
  await owner.query(`INSERT INTO "PartnerReport" (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","reviewedByUserId","updatedAt") VALUES
    ($1,$2,$3,'Legacy unknown','Synthetic','mystery urgency','mystery status',NULL,NULL,now()),
    ($4,$2,$3,'Legacy missing reviewer','Synthetic','routine','doctor-reviewed',now(),NULL,now()),
    ($5,$2,$3,'Valid prior review','Synthetic','routine','doctor-reviewed',now(),$6,now()),
    ($7,$2,$3,'Received','Synthetic','urgent','result-received',NULL,NULL,now()),
    ($8,$2,$3,'Audit rollback','Synthetic','routine','result-received',NULL,NULL,now()),
    ($9,$2,$3,'Transition','Synthetic','routine','ordered',NULL,NULL,now())`,
    [unknown, tenantA, branchA, missingReviewer, validReviewed, ownerA, received, auditFailureReport, transitionReport]);
  // This is the critical dirty-upgrade case: the reviewer currently has a
  // valid active provider identity, but the pre-v3 row has no immutable
  // contemporaneous authority receipt. Present mutable state must not be used
  // to bless its historical finality.
  await owner.query(`INSERT INTO "PartnerReport"
    (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","reviewedByUserId","updatedAt")
    VALUES ($1,$2,$3,'Active provider, unproven legacy review','Synthetic','routine','doctor-reviewed',now(),$4,now())`,
    [activeProviderUnprovenReview, tenantA, branchA, reviewerA]);

  const capture = await runPartnerReportLegacyPreflight(plan.ownerUrl);
  invariant(capture.anomalies === 1 && !capture.priorApplied, 'Pre-a141 deploy preflight did not capture the dirty unknown exactly once');

  // Apply and record the historical migration exactly as Prisma did in an
  // already-deployed environment. The subsequent real deploy verifies its
  // checksum before installing only the new additive migration.
  const priorSql = await readFile(join(MIGRATIONS, PRIOR_MIGRATION, 'migration.sql'), 'utf8');
  const priorChecksum = createHash('sha256').update(priorSql).digest('hex');
  await owner.query(priorSql);
  await owner.query(`INSERT INTO "_prisma_migrations"
    (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
    VALUES ($1,$2,now(),$3,now(),1)`, [randomUUID(), priorChecksum, PRIOR_MIGRATION]);

  const deployOutput = await runCanonicalDeploy(plan.ownerUrl);
  invariant(deployOutput.includes('preflight-first'), 'Canonical dirty deploy did not select preflight-first mode');
  invariant(!/modified since it was applied/i.test(deployOutput), 'Prisma reported a modified historical migration');
  invariant(deployOutput.includes(HARDENING_MIGRATION), 'Real Prisma deploy did not install the additive hardening migration');
  invariant(deployOutput.includes(BRANCH_GUARD_MIGRATION), 'Real Prisma deploy did not install the branch/preflight guard migration');
  invariant(deployOutput.includes(CLINICIAN_AUTHORITY_MIGRATION), 'Real Prisma deploy did not install the clinician-authority migration');
  const ledger = await owner.query<{ checksum: string }>('SELECT checksum FROM "_prisma_migrations" WHERE migration_name=$1 AND finished_at IS NOT NULL', [PRIOR_MIGRATION]);
  invariant(ledger.rows[0]?.checksum === priorChecksum, 'Historical migration checksum changed during deploy');
  const primitiveCatalog = await owner.query<{ name: string; securityDefiner: boolean; config: string[] | null }>(`
    SELECT proname name, prosecdef "securityDefiner", proconfig config
    FROM pg_proc JOIN pg_namespace ON pg_namespace.oid=pg_proc.pronamespace
    WHERE pg_namespace.nspname='public' AND proname IN (
      'app_create_partner_report','app_transition_partner_report_status',
      'app_review_partner_report','app_reconcile_partner_report_legacy'
    )`);
  invariant(primitiveCatalog.rowCount === 4 && primitiveCatalog.rows.every(item => item.securityDefiner
    && item.config?.includes('search_path=pg_catalog, public') && item.config.includes('row_security=off')),
  'PartnerReport primitives are not SECURITY DEFINER with locked search_path and row security configuration');

  const authorityPrimitiveCatalog = await owner.query<{ name: string; securityDefiner: boolean; config: string[] | null }>(`
    SELECT proname name, prosecdef "securityDefiner", proconfig config
    FROM pg_proc JOIN pg_namespace ON pg_namespace.oid=pg_proc.pronamespace
    WHERE pg_namespace.nspname='public' AND proname IN (
      'app_admin_create_user','app_admin_set_user_role','app_admin_set_user_active',
      'app_admin_replace_user_clinic_access'
    )`);
  invariant(authorityPrimitiveCatalog.rowCount === 4 && authorityPrimitiveCatalog.rows.every(item => item.securityDefiner
    && item.config?.includes('search_path=pg_catalog, public') && item.config.includes('row_security=off')),
  'User-authority primitives are not SECURITY DEFINER with locked search_path and row security configuration');
  const provenancePrivileges = await owner.query(`
    SELECT grantee,table_name,privilege_type FROM information_schema.table_privileges
    WHERE table_schema='public'
      AND table_name IN (
        '_carecommand_partner_report_preflight_run','_carecommand_partner_report_legacy_capture',
        '_carecommand_partner_report_preflight_run_v2','_carecommand_partner_report_legacy_capture_v2'
      )
      AND grantee IN ('PUBLIC','app_rls')`);
  invariant(provenancePrivileges.rowCount === 0,
    'PUBLIC or app_rls retained a provenance-table privilege');
  const authorityTablePrivileges = await owner.query<{ table_name: string; privilege_type: string }>(`
    SELECT table_name,privilege_type FROM information_schema.role_table_grants
    WHERE grantee='app_rls' AND table_schema='public' AND table_name IN ('User','UserClinicAccess')
    ORDER BY table_name,privilege_type`);
  invariant(authorityTablePrivileges.rows.every(row => row.privilege_type === 'SELECT'),
    'app_rls retained whole-table User/UserClinicAccess mutation authority');

  const ownerActor = { tenantId: tenantA, actorId: ownerA, claimedRole: 'OWNER' };
  const authorityAttacks = await Promise.all([
    runtimeRejection(owner, ownerActor, client => client.query(`UPDATE "User" SET role='OWNER' WHERE id=$1`, [frontDeskUser])),
    runtimeRejection(owner, ownerActor, client => client.query(`UPDATE "User" SET "branchId"=$1 WHERE id=$2`, [branchB, frontDeskUser])),
    runtimeRejection(owner, ownerActor, client => client.query(`UPDATE "User" SET active=false WHERE id=$1`, [frontDeskUser])),
    runtimeRejection(owner, ownerActor, client => client.query(
      `INSERT INTO "UserClinicAccess" (id,"tenantId","userId","branchId","isPrimary","updatedAt")
       VALUES (gen_random_uuid(),$1,$2,$3,false,now())`, [tenantA, frontDeskUser, branchB])),
    runtimeRejection(owner, ownerActor, client => client.query(
      `DELETE FROM "UserClinicAccess" WHERE "tenantId"=$1 AND "userId"=$2`, [tenantA, clinicAccessOwner])),
  ]);
  invariant(authorityAttacks.every(error => error.code === '42501'),
    'app_rls directly changed User authority or UserClinicAccess membership');
  await runtimeTransaction(owner, ownerActor, client => client.query(
    `UPDATE "User" SET "passwordHash"=$1,"updatedAt"=now() WHERE id=$2`, ['safe-auth-field-hash-value', frontDeskUser]));
  const authorityUserId = (await runtimeTransaction(owner, ownerActor, client => client.query<{ id: string | null }>(
    `SELECT app_admin_create_user($1,$2,$3,'Created Manager','MANAGER',$4,ARRAY[$5::uuid],$5,
      'verify-authority-create','127.0.0.1','verifier') id`,
    [tenantA, ownerA, `created-${randomUUID()}@invalid.test`, 'created-password-hash-value', branchA]))).rows[0]?.id;
  invariant(Boolean(authorityUserId), 'Authorized user-creation primitive did not create a user');

  let targetUpdatedAt = (await owner.query<{ updatedAt: Date }>(
    `SELECT "updatedAt" FROM "User" WHERE id=$1`, [frontDeskUser])).rows[0]!.updatedAt;
  const roleStatus = await runtimeTransaction(owner, ownerActor, client => client.query<{ status: string }>(
    `SELECT app_admin_set_user_role($1,$2,$3,$4::timestamp,'MANAGER','admin.user.roleChanged',
      'verify-authority-role','127.0.0.1','verifier') status`,
    [tenantA, ownerA, frontDeskUser, targetUpdatedAt]));
  invariant(roleStatus.rows[0]?.status === 'updated', 'Authorized user-role primitive did not update the target');
  targetUpdatedAt = (await owner.query<{ updatedAt: Date }>(
    `SELECT "updatedAt" FROM "User" WHERE id=$1`, [frontDeskUser])).rows[0]!.updatedAt;
  const accessStatus = await runtimeTransaction(owner, ownerActor, client => client.query<{ status: string }>(
    `SELECT app_admin_replace_user_clinic_access($1,$2,$3,$4::timestamp,ARRAY[$5::uuid],$5,
      'admin.user.clinicAccessUpdated','verify-authority-access','127.0.0.1','verifier') status`,
    [tenantA, ownerA, frontDeskUser, targetUpdatedAt, branchB]));
  invariant(accessStatus.rows[0]?.status === 'updated', 'Authorized clinic-access primitive did not update the target');
  targetUpdatedAt = (await owner.query<{ updatedAt: Date }>(
    `SELECT "updatedAt" FROM "User" WHERE id=$1`, [frontDeskUser])).rows[0]!.updatedAt;
  const staleStatus = await runtimeTransaction(owner, ownerActor, client => client.query<{ status: string }>(
    `SELECT app_admin_set_user_active($1,$2,$3,$4::timestamp,false,'admin.user.deactivated',
      'verify-authority-stale','127.0.0.1','verifier') status`,
    [tenantA, ownerA, frontDeskUser, new Date(0)]));
  invariant(staleStatus.rows[0]?.status === 'stale', 'User-authority CAS accepted a stale updatedAt');

  await owner.query(`CREATE FUNCTION app_test_reject_user_authority_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='admin.user.roleChanged' AND NEW."resourceId"='${frontDeskUser}'
      THEN RAISE EXCEPTION 'injected authority audit failure'; END IF; RETURN NEW; END $$`);
  await owner.query(`CREATE TRIGGER "AuditEvent_user_authority_failure_test" BEFORE INSERT ON "AuditEvent"
    FOR EACH ROW EXECUTE FUNCTION app_test_reject_user_authority_audit()`);
  const authorityAuditFailure = await runtimeRejection(owner, ownerActor, client => client.query(
    `SELECT app_admin_set_user_role($1,$2,$3,$4::timestamp,'PROVIDER','admin.user.roleChanged',
      'verify-authority-rollback','127.0.0.1','verifier')`, [tenantA, ownerA, frontDeskUser, targetUpdatedAt]));
  invariant(authorityAuditFailure.message.includes('injected authority audit failure'),
    'Injected mandatory user-authority audit failure did not reject the mutation');
  const authorityRolledBack = await owner.query<{ role: string }>(`SELECT role::text role FROM "User" WHERE id=$1`, [frontDeskUser]);
  invariant(authorityRolledBack.rows[0]?.role === 'MANAGER',
    'User role committed despite mandatory-audit failure');
  await owner.query('DROP TRIGGER "AuditEvent_user_authority_failure_test" ON "AuditEvent"');
  await owner.query('DROP FUNCTION app_test_reject_user_authority_audit()');
  const authorityAudit = await owner.query(`SELECT action FROM "AuditEvent" WHERE "resourceId" IN ($1,$2)
    AND action IN ('controlPlane.user.created','admin.user.roleChanged','admin.user.clinicAccessUpdated')`,
    [authorityUserId, frontDeskUser]);
  invariant(authorityAudit.rowCount === 3, 'Authorized user-authority workflows did not persist their mandatory audits');

  const normalized = await owner.query<{ status: string; urgency: string }>('SELECT status,urgency FROM "PartnerReport" WHERE id=$1', [unknown]);
  invariant(normalized.rows[0]?.status === 'legacy-quarantined' && normalized.rows[0]?.urgency === 'legacy-unclassified', 'Captured lossy legacy meaning was not quarantined after the immutable normalization');
  const boundedCapture = await owner.query<{ statusSha256: string; urgencySha256: string }>(`SELECT "statusSha256","urgencySha256" FROM "_carecommand_partner_report_legacy_capture" WHERE "reportId"=$1`, [unknown]);
  invariant(boundedCapture.rows[0]?.statusSha256.length === 64 && boundedCapture.rows[0]?.urgencySha256.length === 64
    && !JSON.stringify(boundedCapture.rows).includes('mystery'), 'Legacy capture did not remain bounded and hash-safe');
  const quarantined = await owner.query<{ status: string; urgency: string }>('SELECT status,urgency FROM "PartnerReport" WHERE id=$1', [missingReviewer]);
  invariant(quarantined.rows[0]?.status === 'legacy-quarantined' && quarantined.rows[0]?.urgency === 'legacy-unclassified', 'Surviving ambiguous review evidence was not quarantined');
  const quarantineAudit = await owner.query<{ metadata: unknown }>(`SELECT metadata FROM "AuditEvent" WHERE "resourceId"=$1 AND action='partnerReport.legacyQuarantined'`, [missingReviewer]);
  invariant(quarantineAudit.rowCount === 1 && !JSON.stringify(quarantineAudit.rows).includes('Legacy missing reviewer'), 'Quarantine audit was missing or copied source content');
  const nonClinicianPrior = await owner.query<{ status: string; urgency: string }>('SELECT status,urgency FROM "PartnerReport" WHERE id=$1', [validReviewed]);
  invariant(nonClinicianPrior.rows[0]?.status === 'legacy-quarantined' && nonClinicianPrior.rows[0]?.urgency === 'legacy-unclassified',
    'Historical non-clinician doctor review was not quarantined');
  const authorityQuarantineAudit = await owner.query<{ metadata: unknown }>(`SELECT metadata FROM "AuditEvent" WHERE "resourceId"=$1 AND action='partnerReport.reviewerAuthorityQuarantined'`, [validReviewed]);
  invariant(authorityQuarantineAudit.rowCount === 1
    && JSON.stringify(authorityQuarantineAudit.rows).includes('governedProviderAuthorityProven')
    && JSON.stringify(authorityQuarantineAudit.rows).includes(ownerA),
  'Historical non-clinician review quarantine audit was missing');
  const unprovenProviderPrior = await owner.query<{ status: string; urgency: string }>(
    'SELECT status,urgency FROM "PartnerReport" WHERE id=$1', [activeProviderUnprovenReview]);
  invariant(unprovenProviderPrior.rows[0]?.status === 'legacy-quarantined'
    && unprovenProviderPrior.rows[0]?.urgency === 'legacy-unclassified',
  'Historical final was trusted from the reviewer current provider/profile/access state');
  const unprovenProviderAudit = await owner.query<{ metadata: Record<string, unknown> }>(
    `SELECT metadata FROM "AuditEvent"
     WHERE "resourceId"=$1 AND action='partnerReport.reviewerAuthorityQuarantined'`,
    [activeProviderUnprovenReview]);
  invariant(unprovenProviderAudit.rowCount === 1
    && unprovenProviderAudit.rows[0]?.metadata.priorReviewedByUserId === reviewerA
    && typeof unprovenProviderAudit.rows[0]?.metadata.reviewedAt === 'string'
    && unprovenProviderAudit.rows[0]?.metadata.authorityStateAtReviewUnproven === true
    && unprovenProviderAudit.rows[0]?.metadata.quarantineBasis === 'pre_v3_final_without_contemporaneous_authority_evidence',
  'Historical active-provider final did not retain its prior reviewer/time in a fail-closed quarantine receipt');

  const runtimePrivileges = await owner.query<{ privilege_type: string }>(`SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee='app_rls' AND table_name='PartnerReport' ORDER BY privilege_type`);
  invariant(runtimePrivileges.rows.every(row => row.privilege_type === 'SELECT'), 'app_rls retained direct PartnerReport mutation privileges');

  const branchActor = { tenantId: tenantA, actorId: branchRestrictedOwner, claimedRole: 'OWNER' };
  const genericScopeMessage = 'PartnerReport mutation is not authorized for the requested scope';
  const transitionTime = (await owner.query<{ updatedAt: Date }>('SELECT "updatedAt" FROM "PartnerReport" WHERE id=$1', [transitionReport])).rows[0]!.updatedAt;
  const receivedBeforeReview = (await owner.query<{ updatedAt: Date }>('SELECT "updatedAt" FROM "PartnerReport" WHERE id=$1', [received])).rows[0]!.updatedAt;
  const quarantineBeforeReconcile = (await owner.query<{ updatedAt: Date }>('SELECT "updatedAt" FROM "PartnerReport" WHERE id=$1', [missingReviewer])).rows[0]!.updatedAt;
  const crossBranchErrors = await Promise.all([
    runtimeRejection(owner, branchActor, client => client.query(
      `SELECT app_create_partner_report($1,$2,$3,NULL,' ref ',' Type ',' Partner ','routine',' note ','cross-create','127.0.0.1','verifier')`,
      [tenantA, branchRestrictedOwner, branchA])),
    runtimeRejection(owner, branchActor, client => client.query(
      `SELECT app_transition_partner_report_status($1,$2,$3,$4::timestamp,'result-received','integration',$5,'cross-transition','127.0.0.1','verifier')`,
      [tenantA, branchRestrictedOwner, transitionReport, transitionTime, 'a'.repeat(64)])),
    runtimeRejection(owner, branchActor, client => client.query(
      `SELECT app_review_partner_report($1,$2,$3,$4::timestamp,NULL,true,true,'cross-review','127.0.0.1','verifier')`,
      [tenantA, branchRestrictedOwner, received, receivedBeforeReview])),
    runtimeRejection(owner, branchActor, client => client.query(
      `SELECT app_reconcile_partner_report_legacy($1,$2,$3,$4::timestamp,'routine',true,'source_record_verified','cross-reconcile','127.0.0.1','verifier')`,
      [tenantA, branchRestrictedOwner, missingReviewer, quarantineBeforeReconcile])),
  ]);
  invariant(crossBranchErrors.every(error => error.code === '42501' && error.message.includes(genericScopeMessage)),
    'A direct app_rls cross-branch primitive did not fail with the non-oracular scope error');
  const missingTargetError = await runtimeRejection(owner, branchActor, client => client.query(
    `SELECT app_review_partner_report($1,$2,$3,now()::timestamp,NULL,true,true,'missing-review','127.0.0.1','verifier')`,
    [tenantA, branchRestrictedOwner, randomUUID()]));
  invariant(missingTargetError.code === '42501' && missingTargetError.message.includes(genericScopeMessage),
    'Missing and cross-branch report targets are distinguishable through the primitive error contract');

  const sameBranchCreated = await runtimeTransaction(owner, branchActor, client => client.query<{ id: string }>(
    `SELECT app_create_partner_report($1,$2,$3,NULL,'  ref-1  ','  Imaging  ','  Partner A  ','routine','  bounded note  ','same-create','127.0.0.1','verifier') id`,
    [tenantA, branchRestrictedOwner, branchB]));
  const trimmed = await owner.query<{ providerRef: string; reportType: string; partner: string; summary: string }>(
    `SELECT "providerRef","reportType",partner,summary FROM "PartnerReport" WHERE id=$1`, [sameBranchCreated.rows[0]!.id]);
  invariant(trimmed.rows[0]?.providerRef === 'ref-1' && trimmed.rows[0]?.reportType === 'Imaging'
    && trimmed.rows[0]?.partner === 'Partner A' && trimmed.rows[0]?.summary === 'bounded note',
  'SQL create primitive did not trim API text fields');
  const clinicAccessCreated = await runtimeTransaction(owner, { tenantId: tenantA, actorId: clinicAccessOwner, claimedRole: 'OWNER' }, client => client.query<{ id: string }>(
    `SELECT app_create_partner_report($1,$2,$3,NULL,NULL,'Access','Partner','routine',NULL,'access-create','127.0.0.1','verifier') id`,
    [tenantA, clinicAccessOwner, branchA]));
  const tenantWideCreated = await runtimeTransaction(owner, { tenantId: tenantA, actorId: tenantWideOwner, claimedRole: 'OWNER' }, client => client.query<{ id: string }>(
    `SELECT app_create_partner_report($1,$2,$3,NULL,NULL,'Wide','Partner','routine',NULL,'wide-create','127.0.0.1','verifier') id`,
    [tenantA, tenantWideOwner, branchA]));
  invariant(Boolean(clinicAccessCreated.rows[0]?.id && tenantWideCreated.rows[0]?.id),
    'Persisted UserClinicAccess or tenant-wide OWNER scope did not authorize a branch mutation');
  const oversized = await runtimeRejection(owner, { tenantId: tenantA, actorId: ownerA, claimedRole: 'OWNER' }, client => client.query(
    `SELECT app_create_partner_report($1,$2,$3,NULL,$4,'Type','Partner','routine',$5,'bounded-create','127.0.0.1','verifier')`,
    [tenantA, ownerA, branchA, 'p'.repeat(121), 's'.repeat(4001)]));
  invariant(oversized.code === '23514', 'SQL primitive accepted API-overlimit providerRef/summary fields');

  let rejected = false;
  try {
    await runtimeTransaction(owner, { tenantId: tenantA, actorId: ownerA, claimedRole: 'OWNER' }, client =>
      client.query(`INSERT INTO "PartnerReport" (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","reviewedByUserId","updatedAt") VALUES (gen_random_uuid(),$1,$2,'Forged','Synthetic','routine','doctor-reviewed',now(),$3,now())`, [tenantA, branchA, ownerA]));
  } catch { rejected = true; }
  invariant(rejected, 'app_rls directly inserted a doctor-reviewed report');

  rejected = false;
  try {
    await runtimeTransaction(owner, { tenantId: tenantA, actorId: providerUser, claimedRole: 'PROVIDER' }, client =>
      client.query(`UPDATE "PartnerReport" SET status='doctor-reviewed',"reviewedAt"=now(),"reviewedByUserId"=$1 WHERE id=$2`, [providerUser, received]));
  } catch { rejected = true; }
  invariant(rejected, 'app_rls directly transitioned a received report to doctor-reviewed');

  rejected = false;
  try {
    await runtimeTransaction(owner, { tenantId: tenantA, actorId: ownerA, claimedRole: 'OWNER' }, async client => {
      await client.query(`SELECT set_config('app.partner_report_reconciliation','allowed',true)`);
      return client.query(`UPDATE "PartnerReport" SET status='ordered',urgency='routine' WHERE id=$1`, [missingReviewer]);
    });
  } catch { rejected = true; }
  invariant(rejected, 'Caller-settable reconciliation GUC bypassed direct mutation denial');

  const quarantinedTime = (await owner.query<{ updatedAt: Date }>('SELECT "updatedAt" FROM "PartnerReport" WHERE id=$1', [missingReviewer])).rows[0]!.updatedAt;
  rejected = false;
  try {
    await runtimeTransaction(owner, { tenantId: tenantA, actorId: frontDeskUser, claimedRole: 'OWNER' }, client =>
      client.query(`SELECT app_reconcile_partner_report_legacy($1,$2,$3,$4::timestamp,'routine',true,'source_record_verified','spoof','127.0.0.1','verifier')`, [tenantA, frontDeskUser, missingReviewer, quarantinedTime]));
  } catch { rejected = true; }
  invariant(rejected, 'Caller-claimed OWNER role bypassed database User-role validation');

  const reconciled = await runtimeTransaction(owner, { tenantId: tenantA, actorId: ownerA, claimedRole: 'OWNER' }, client =>
    client.query<{ id: string | null }>(`SELECT app_reconcile_partner_report_legacy($1,$2,$3,$4::timestamp,'urgent',true,'source_record_verified','verify-reconcile','127.0.0.1','verifier') id`, [tenantA, ownerA, missingReviewer, quarantinedTime]));
  invariant(reconciled.rows[0]?.id === missingReviewer, 'Authorized atomic reconciliation did not complete');
  const reconciledAudit = await owner.query(`SELECT 1 FROM "AuditEvent" WHERE "resourceId"=$1 AND action='partnerReport.legacyReconciled'`, [missingReviewer]);
  invariant(reconciledAudit.rowCount === 1, 'Authorized reconciliation did not write its mandatory audit');

  const receivedTime = (await owner.query<{ updatedAt: Date }>('SELECT "updatedAt" FROM "PartnerReport" WHERE id=$1', [received])).rows[0]!.updatedAt;
  const nonClinicianReview = await runtimeRejection(owner, { tenantId: tenantA, actorId: ownerA, claimedRole: 'OWNER' }, client =>
    client.query(`SELECT app_review_partner_report($1,$2,$3,$4::timestamp,NULL,true,true,'verify-owner-denied','127.0.0.1','verifier')`, [tenantA, ownerA, received, receivedTime]));
  invariant(nonClinicianReview.code === '42501' && nonClinicianReview.message.includes('not authorized'),
    'Non-clinician OWNER created a doctor-reviewed report through the SQL primitive');
  const reviewed = await runtimeTransaction(owner, { tenantId: tenantA, actorId: reviewerA, claimedRole: 'PROVIDER' }, client =>
    client.query<{ id: string | null }>(`SELECT app_review_partner_report($1,$2,$3,$4::timestamp,NULL,true,true,'verify-review','127.0.0.1','verifier') id`, [tenantA, reviewerA, received, receivedTime]));
  invariant(reviewed.rows[0]?.id === received, 'Authorized atomic review did not complete');
  const replayed = await runtimeTransaction(owner, { tenantId: tenantA, actorId: reviewerA, claimedRole: 'PROVIDER' }, client =>
    client.query<{ id: string | null }>(`SELECT app_review_partner_report($1,$2,$3,$4::timestamp,NULL,true,true,'verify-review-replay','127.0.0.1','verifier') id`, [tenantA, reviewerA, received, receivedTime]));
  invariant(replayed.rows[0]?.id === null,
    'A duplicate post-v3 review replay did not return the non-mutating terminal result');
  const reviewEvidence = await owner.query<{ reviewedByUserId: string; metadata: unknown }>(`SELECT report."reviewedByUserId",event.metadata FROM "PartnerReport" report JOIN "AuditEvent" event ON event."resourceId"=report.id::text AND event.action='partnerReport.reviewed' WHERE report.id=$1`, [received]);
  invariant(reviewEvidence.rows[0]?.reviewedByUserId === reviewerA
    && JSON.stringify(reviewEvidence.rows[0]?.metadata).includes('sourceDocumentReviewed')
    && JSON.stringify(reviewEvidence.rows[0]?.metadata).includes('active_provider_profile'),
  'Review identity, governed provider authority, or mandatory attestation audit was missing');
  const reviewedAfterReplay = await owner.query<{ status: string; reviewedByUserId: string }>(
    'SELECT status,"reviewedByUserId" FROM "PartnerReport" WHERE id=$1', [received]);
  invariant(reviewedAfterReplay.rows[0]?.status === 'doctor-reviewed'
    && reviewedAfterReplay.rows[0]?.reviewedByUserId === reviewerA,
  'A duplicate request changed or quarantined a legitimate post-v3 final');

  rejected = false;
  try {
    await owner.query(`UPDATE "PartnerReport" SET status='doctor-reviewed',"reviewedAt"=now(),"reviewedByUserId"=$1 WHERE id=$2`, [reviewerB, auditFailureReport]);
  } catch { rejected = true; }
  invariant(rejected, 'Composite reviewer foreign key accepted a cross-tenant reviewer');

  await owner.query(`CREATE FUNCTION app_test_reject_partner_report_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='partnerReport.reviewed' AND NEW."resourceId"='${auditFailureReport}' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`);
  await owner.query(`CREATE TRIGGER "AuditEvent_partner_report_failure_test" BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION app_test_reject_partner_report_audit()`);
  const failureTime = (await owner.query<{ updatedAt: Date }>('SELECT "updatedAt" FROM "PartnerReport" WHERE id=$1', [auditFailureReport])).rows[0]!.updatedAt;
  rejected = false;
  try {
    await runtimeTransaction(owner, { tenantId: tenantA, actorId: reviewerA, claimedRole: 'PROVIDER' }, client =>
      client.query(`SELECT app_review_partner_report($1,$2,$3,$4::timestamp,NULL,true,true,'verify-rollback','127.0.0.1','verifier')`, [tenantA, reviewerA, auditFailureReport, failureTime]));
  } catch { rejected = true; }
  invariant(rejected, 'Injected mandatory-audit failure did not reject review');
  const rolledBack = await owner.query<{ status: string; reviewedAt: Date | null }>('SELECT status,"reviewedAt" FROM "PartnerReport" WHERE id=$1', [auditFailureReport]);
  invariant(rolledBack.rows[0]?.status === 'result-received' && rolledBack.rows[0]?.reviewedAt === null, 'Review state committed despite mandatory-audit failure');
  await owner.query('DROP TRIGGER "AuditEvent_partner_report_failure_test" ON "AuditEvent"');
  await owner.query('DROP FUNCTION app_test_reject_partner_report_audit()');

  let reviewerDeleteRejected = false;
  try { await owner.query('DELETE FROM "User" WHERE id=$1', [reviewerA]); } catch { reviewerDeleteRejected = true; }
  invariant(reviewerDeleteRejected, 'Reviewer provenance was erased by user deletion');
  let immutableMessage = '';
  try { await owner.query(`UPDATE "PartnerReport" SET status='ordered' WHERE id=$1`, [received]); } catch (error) { immutableMessage = String(error); }
  invariant(/Reviewed PartnerReport evidence is immutable/i.test(immutableMessage), 'Reviewed evidence did not fail with the precise immutability invariant');

  await owner.query('UPDATE "ProviderProfile" SET "branchId"=$1 WHERE id=$2', [branchB, providerId]);
  const historical = await owner.query<{ branchId: string }>('SELECT "branchId" FROM "Appointment" WHERE "providerProfileId"=$1', [providerId]);
  invariant(historical.rows[0]?.branchId === branchA, 'Provider reassignment rewrote historical appointment branch');
  rejected = false;
  try { await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId","providerProfileId",service,"startsAt","endsAt",channel,"updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,'Invalid',now()+interval '1 day',now()+interval '1 day 30 minutes','VIDEO',now())`, [tenantA, branchA, patientA, providerId]); } catch { rejected = true; }
  invariant(rejected, 'New appointment accepted a provider from another current branch');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.query('DROP ROLE IF EXISTS app_provider_probe');
  await admin.end();
}

await verifyAlreadyAppliedWithoutProvenanceIsBlocked();
console.log('Partner-report provenance-blocked deploy, branch-scoped atomic audit, and app_rls adversarial verification passed');
