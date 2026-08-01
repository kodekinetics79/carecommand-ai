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

const PRIOR_MIGRATION = '20260731100000_partner_report_lifecycle_integrity';
const HARDENING_MIGRATION = '20260801000000_partner_report_atomic_workflow';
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

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK}`);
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
  const patientA = randomUUID(); const providerId = randomUUID();
  const unknown = randomUUID(); const missingReviewer = randomUUID(); const validReviewed = randomUUID();
  const received = randomUUID(); const auditFailureReport = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'A',$2,now()),($3,'B',$4,now())`, [tenantA, `a-${tenantA}`, tenantB, `b-${tenantB}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'A','Synthetic',now()),($3,$2,'B','Synthetic',now())`, [branchA, tenantA, branchB]);
  await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"branchId","updatedAt") VALUES
    ($1,$2,$3,'Owner A','OWNER',$4,now()),($5,$2,$6,'Provider','PROVIDER',$4,now()),
    ($7,$2,$8,'Review Provider','PROVIDER',$4,now()),($9,$2,$10,'Front Desk','FRONT_DESK',$4,now()),
    ($11,$12,$13,'Reviewer B','OWNER',NULL,now())`,
    [ownerA, tenantA, `a-${ownerA}@invalid.test`, branchA, providerUser, `p-${providerUser}@invalid.test`, reviewerA, `r-${reviewerA}@invalid.test`, frontDeskUser, `f-${frontDeskUser}@invalid.test`, reviewerB, tenantB, `b-${reviewerB}@invalid.test`]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,'Synthetic','Patient',ARRAY[]::text[],now())`, [patientA, tenantA, branchA]);
  await owner.query(`INSERT INTO "ProviderProfile" (id,"tenantId","branchId","userId",specialty,"updatedAt") VALUES ($1,$2,$3,$4,'Primary Care',now())`, [providerId, tenantA, branchA, providerUser]);
  await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId","providerProfileId",service,"startsAt","endsAt",channel,"updatedAt") VALUES
    (gen_random_uuid(),$1,$2,$3,$4,'Historical',now(),now()+interval '30 minutes','VIDEO',now())`, [tenantA, branchA, patientA, providerId]);
  await owner.query(`INSERT INTO "PartnerReport" (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","reviewedByUserId","updatedAt") VALUES
    ($1,$2,$3,'Legacy unknown','Synthetic','mystery urgency','mystery status',NULL,NULL,now()),
    ($4,$2,$3,'Legacy missing reviewer','Synthetic','routine','doctor-reviewed',now(),NULL,now()),
    ($5,$2,$3,'Valid prior review','Synthetic','routine','doctor-reviewed',now(),$6,now()),
    ($7,$2,$3,'Received','Synthetic','urgent','result-received',NULL,NULL,now()),
    ($8,$2,$3,'Audit rollback','Synthetic','routine','result-received',NULL,NULL,now())`,
    [unknown, tenantA, branchA, missingReviewer, validReviewed, ownerA, received, auditFailureReport]);

  // Apply and record the historical migration exactly as Prisma did in an
  // already-deployed environment. The subsequent real deploy verifies its
  // checksum before installing only the new additive migration.
  const priorSql = await readFile(join(MIGRATIONS, PRIOR_MIGRATION, 'migration.sql'), 'utf8');
  const priorChecksum = createHash('sha256').update(priorSql).digest('hex');
  await owner.query(priorSql);
  await owner.query(`INSERT INTO "_prisma_migrations"
    (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
    VALUES ($1,$2,now(),$3,now(),1)`, [randomUUID(), priorChecksum, PRIOR_MIGRATION]);

  const deployOutput = await runPrismaDeploy(plan.ownerUrl);
  invariant(!/modified since it was applied/i.test(deployOutput), 'Prisma reported a modified historical migration');
  invariant(deployOutput.includes(HARDENING_MIGRATION), 'Real Prisma deploy did not install the additive hardening migration');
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

  const normalized = await owner.query<{ status: string; urgency: string }>('SELECT status,urgency FROM "PartnerReport" WHERE id=$1', [unknown]);
  invariant(normalized.rows[0]?.status === 'ordered' && normalized.rows[0]?.urgency === 'routine', 'Historical migration behavior was not preserved');
  const quarantined = await owner.query<{ status: string; urgency: string }>('SELECT status,urgency FROM "PartnerReport" WHERE id=$1', [missingReviewer]);
  invariant(quarantined.rows[0]?.status === 'legacy-quarantined' && quarantined.rows[0]?.urgency === 'legacy-unclassified', 'Surviving ambiguous review evidence was not quarantined');
  const quarantineAudit = await owner.query<{ metadata: unknown }>(`SELECT metadata FROM "AuditEvent" WHERE "resourceId"=$1 AND action='partnerReport.legacyQuarantined'`, [missingReviewer]);
  invariant(quarantineAudit.rowCount === 1 && !JSON.stringify(quarantineAudit.rows).includes('Legacy missing reviewer'), 'Quarantine audit was missing or copied source content');

  const runtimePrivileges = await owner.query<{ privilege_type: string }>(`SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee='app_rls' AND table_name='PartnerReport' ORDER BY privilege_type`);
  invariant(runtimePrivileges.rows.every(row => row.privilege_type === 'SELECT'), 'app_rls retained direct PartnerReport mutation privileges');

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
  const reviewed = await runtimeTransaction(owner, { tenantId: tenantA, actorId: reviewerA, claimedRole: 'PROVIDER' }, client =>
    client.query<{ id: string | null }>(`SELECT app_review_partner_report($1,$2,$3,$4::timestamp,NULL,true,true,'verify-review','127.0.0.1','verifier') id`, [tenantA, reviewerA, received, receivedTime]));
  invariant(reviewed.rows[0]?.id === received, 'Authorized atomic review did not complete');
  const reviewEvidence = await owner.query<{ reviewedByUserId: string; metadata: unknown }>(`SELECT report."reviewedByUserId",event.metadata FROM "PartnerReport" report JOIN "AuditEvent" event ON event."resourceId"=report.id::text AND event.action='partnerReport.reviewed' WHERE report.id=$1`, [received]);
  invariant(reviewEvidence.rows[0]?.reviewedByUserId === reviewerA && JSON.stringify(reviewEvidence.rows[0]?.metadata).includes('sourceDocumentReviewed'), 'Review identity or mandatory attestation audit was missing');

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
  try { await owner.query(`UPDATE "PartnerReport" SET status='ordered' WHERE id=$1`, [validReviewed]); } catch (error) { immutableMessage = String(error); }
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
  await admin.end();
}

console.log('Partner-report immutable-checksum deploy, atomic audit, and app_rls adversarial verification passed');
