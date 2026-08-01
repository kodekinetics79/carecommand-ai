import 'dotenv/config';

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
} from './withDisposableRlsDatabase';

const TARGET = '20260731100000_partner_report_lifecycle_integrity';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');
function invariant(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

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
const owner = new Pool({ connectionString: plan.ownerUrl, max: 1 });

try {
  await owner.query(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
    finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
    rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
    applied_steps_count integer NOT NULL DEFAULT 0
  )`);
  const folders = (await readdir(MIGRATIONS, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name < TARGET).map(entry => entry.name).sort();
  for (const folder of folders) await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));

  const tenantA = randomUUID(); const tenantB = randomUUID();
  const branchA = randomUUID(); const branchB = randomUUID();
  const reviewerA = randomUUID(); const reviewerB = randomUUID();
  const patientA = randomUUID(); const providerUser = randomUUID(); const providerId = randomUUID();
  const unknown = randomUUID(); const missingReviewer = randomUUID(); const validReviewed = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'A',$2,now()),($3,'B',$4,now())`, [tenantA, `a-${tenantA}`, tenantB, `b-${tenantB}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'A','Synthetic',now()),($3,$4,'B','Synthetic',now())`, [branchA, tenantA, branchB, tenantA]);
  await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"branchId","updatedAt") VALUES
    ($1,$2,$3,'Reviewer A','OWNER',$4,now()),($5,$6,$7,'Reviewer B','OWNER',NULL,now()),($8,$2,$9,'Provider','PROVIDER',$4,now())`,
    [reviewerA, tenantA, `a-${reviewerA}@invalid.test`, branchA, reviewerB, tenantB, `b-${reviewerB}@invalid.test`, providerUser, `p-${providerUser}@invalid.test`]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,'Synthetic','Patient',ARRAY[]::text[],now())`, [patientA, tenantA, branchA]);
  await owner.query(`INSERT INTO "ProviderProfile" (id,"tenantId","branchId","userId",specialty,"updatedAt") VALUES ($1,$2,$3,$4,'Primary Care',now())`, [providerId, tenantA, branchA, providerUser]);
  await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId","providerProfileId",service,"startsAt","endsAt",channel,"updatedAt") VALUES
    (gen_random_uuid(),$1,$2,$3,$4,'Historical',now(),now()+interval '30 minutes','VIDEO',now())`, [tenantA, branchA, patientA, providerId]);
  await owner.query(`INSERT INTO "PartnerReport" (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","reviewedByUserId","updatedAt") VALUES
    ($1,$2,$3,'Legacy','Synthetic','mystery urgency','mystery status',NULL,NULL,now()),
    ($4,$2,$3,'Legacy review','Synthetic','routine','doctor-reviewed',NULL,NULL,now()),
    ($5,$2,$3,'Valid review','Synthetic','routine','doctor-reviewed',now(),$6,now())`,
    [unknown, tenantA, branchA, missingReviewer, validReviewed, reviewerA]);

  await owner.query(await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8'));
  const quarantined = await owner.query<{ id: string; status: string; urgency: string }>(`SELECT id,status,urgency FROM "PartnerReport" WHERE id=ANY($1::uuid[])`, [[unknown, missingReviewer]]);
  invariant(quarantined.rows.every(row => row.status === 'legacy-quarantined' && row.urgency === 'legacy-unclassified'), 'Unsafe legacy values were not quarantined');
  const events = await owner.query<{ metadata: unknown }>(`SELECT metadata FROM "AuditEvent" WHERE "resourceId"=ANY($1::text[]) AND action='partnerReport.legacyQuarantined'`, [[unknown, missingReviewer]]);
  invariant(events.rowCount === 2, 'Quarantine audit evidence was not recorded');
  invariant(!JSON.stringify(events.rows).includes('mystery status') && !JSON.stringify(events.rows).includes('mystery urgency'), 'Raw arbitrary legacy values leaked into audit metadata');

  let directEscapeRejected = false;
  try { await owner.query(`UPDATE "PartnerReport" SET status='ordered',urgency='routine' WHERE id=$1`, [unknown]); } catch (error) { directEscapeRejected = /audited reconciliation path/i.test(String(error)); }
  invariant(directEscapeRejected, 'Direct quarantine escape was accepted');
  await owner.query('BEGIN');
  try {
    await owner.query(`SELECT set_config('app.partner_report_reconciliation','allowed',true)`);
    await owner.query(`UPDATE "PartnerReport" SET status='ordered',urgency='routine' WHERE id=$1`, [unknown]);
    await owner.query(`INSERT INTO "AuditEvent" (id,"tenantId",action,resource,"resourceId",metadata) VALUES (gen_random_uuid(),$1,'partnerReport.legacyReconciled','partnerReport',$2,'{"sourceRecordChecked":true,"reasonCode":"source_record_verified"}'::jsonb)`, [tenantA, unknown]);
    await owner.query('COMMIT');
  } catch (error) { await owner.query('ROLLBACK'); throw error; }

  let missingIdentityRejected = false;
  try { await owner.query(`INSERT INTO "PartnerReport" (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","updatedAt") VALUES (gen_random_uuid(),$1,$2,'Invalid','Synthetic','routine','doctor-reviewed',now(),now())`, [tenantA, branchA]); } catch { missingIdentityRejected = true; }
  invariant(missingIdentityRejected, 'Reviewed INSERT without reviewer identity was accepted');
  let crossTenantRejected = false;
  try { await owner.query(`INSERT INTO "PartnerReport" (id,"tenantId","branchId","reportType",partner,urgency,status,"reviewedAt","reviewedByUserId","updatedAt") VALUES (gen_random_uuid(),$1,$2,'Invalid','Synthetic','routine','doctor-reviewed',now(),$3,now())`, [tenantA, branchA, reviewerB]); } catch { crossTenantRejected = true; }
  invariant(crossTenantRejected, 'Cross-tenant reviewer identity was accepted');
  let reviewerDeleteRejected = false;
  try { await owner.query(`DELETE FROM "User" WHERE id=$1`, [reviewerA]); } catch { reviewerDeleteRejected = true; }
  invariant(reviewerDeleteRejected, 'Reviewer provenance was erased by deletion');
  let immutableMessage = '';
  try { await owner.query(`UPDATE "PartnerReport" SET status='ordered' WHERE id=$1`, [validReviewed]); } catch (error) { immutableMessage = String(error); }
  invariant(/Reviewed PartnerReport evidence is immutable/i.test(immutableMessage), 'Reviewed evidence did not fail with the precise immutability invariant');

  await owner.query(`UPDATE "ProviderProfile" SET "branchId"=$1 WHERE id=$2`, [branchB, providerId]);
  const historical = await owner.query<{ branchId: string }>(`SELECT "branchId" FROM "Appointment" WHERE "providerProfileId"=$1`, [providerId]);
  invariant(historical.rows[0]?.branchId === branchA, 'Provider reassignment rewrote historical appointment branch');
  let staleBranchAssignmentRejected = false;
  try { await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId","providerProfileId",service,"startsAt","endsAt",channel,"updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,'Invalid',now()+interval '1 day',now()+interval '1 day 30 minutes','VIDEO',now())`, [tenantA, branchA, patientA, providerId]); } catch { staleBranchAssignmentRejected = true; }
  invariant(staleBranchAssignmentRejected, 'New appointment accepted a provider from another current branch');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Partner-report lifecycle dirty-upgrade verification passed');
