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

const TARGET = '20260731030000_insurance_review_nullable_benefits';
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
  suffix: `insurance_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`,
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
    .filter(entry => entry.isDirectory() && entry.name < TARGET)
    .map(entry => entry.name)
    .sort();
  for (const folder of folders) {
    await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));
  }

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const branchA = randomUUID();
  const branchB = randomUUID();
  const patientA = randomUUID();
  const reviewerA = randomUUID();
  const reviewerB = randomUUID();
  const legitimateZero = randomUUID();
  const missingCopay = randomUUID();
  const manual = randomUUID();
  const malformedManual = randomUUID();
  const uncertain = randomUUID();

  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES
    ($1,'Insurance A',$2,now()),($3,'Insurance B',$4,now())`,
  [tenantA, `insurance-a-${tenantA.slice(0, 8)}`, tenantB, `insurance-b-${tenantB.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES
    ($1,$2,'A','Synthetic',now()),($3,$4,'B','Synthetic',now())`, [branchA, tenantA, branchB, tenantB]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt")
    VALUES ($1,$2,$3,'Insurance','Patient',ARRAY[]::text[],now())`, [patientA, tenantA, branchA]);
  await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"updatedAt") VALUES
    ($1,$2,$3,'Reviewer A','OWNER',now()),($4,$5,$6,'Reviewer B','OWNER',now())`,
  [reviewerA, tenantA, `a-${reviewerA}@invalid.test`, reviewerB, tenantB, `b-${reviewerB}@invalid.test`]);

  const checkedAt = new Date('2026-07-01T12:00:00.000Z');
  const reviewedAt = new Date('2026-07-02T13:30:00.000Z');
  const insertVerification = `INSERT INTO "EligibilityVerification"
    (id,"tenantId","branchId","patientId","providerMode","coverageStatus","planName","payerName",copay,"deductibleRemaining",coinsurance,"coverageActive","eligibilityMessage","normalizedResponse","checkedAt","updatedAt")
    VALUES ($1,$2,$3,$4,$5,$6,'PPO','Synthetic Payer',0,0,0,$7,$8,$9::jsonb,$10,now())`;
  await owner.query(insertVerification, [legitimateZero, tenantA, branchA, patientA, 'live', 'active', true, 'Confirmed zero benefits', JSON.stringify({ missingBenefitFields: [] }), checkedAt]);
  await owner.query(insertVerification, [missingCopay, tenantA, branchA, patientA, 'live', 'active', true, 'Copay omitted', JSON.stringify({ missingBenefitFields: ['copay'] }), checkedAt]);
  await owner.query(insertVerification, [manual, tenantA, branchA, patientA, 'manual', 'verified', true, 'Human reviewed', JSON.stringify({ manualOverride: { reviewedAt: reviewedAt.toISOString(), reviewedByUserId: reviewerA } }), checkedAt]);
  await owner.query(insertVerification, [malformedManual, tenantA, branchA, patientA, 'manual', 'inactive', false, 'Malformed legacy review time', JSON.stringify({ manualOverride: { reviewedAt: '2026-99-99T25:61:61Z' } }), checkedAt]);
  await owner.query(insertVerification, [uncertain, tenantA, branchA, patientA, 'live', 'uncertain', false, 'Uncertain', JSON.stringify({}), checkedAt]);

  const insertAlert = `INSERT INTO "RevenueProtectionAlert"
    (id,"tenantId","branchId","patientId","sourceType",severity,title,description,evidence,"estimatedValue",status,"recommendedAction","updatedAt")
    VALUES (gen_random_uuid(),$1,$2,$3,$4,'low','Synthetic','Synthetic',$5::jsonb,0,'open','Review',now())`;
  await owner.query(insertAlert, [tenantA, branchA, patientA, 'eligibility', JSON.stringify({ verificationId: missingCopay, monetaryEstimateKnown: false })]);
  await owner.query(insertAlert, [tenantA, branchA, patientA, 'eligibility', JSON.stringify({ verificationId: legitimateZero, monetaryEstimateKnown: true })]);
  await owner.query(insertAlert, [tenantA, branchA, patientA, 'insurance_denial_risk', JSON.stringify({ estimatedPatientResponsibilityKnown: false })]);
  await owner.query(insertAlert, [tenantA, branchA, patientA, 'appointment_value', JSON.stringify({})]);

  await owner.query(await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8'));

  const benefits = await owner.query<{
    id: string; copay: string | null; deductibleRemaining: string | null; coinsurance: string | null;
    decisionSource: string; reviewedAt: Date | null; reviewedByUserId: string | null; expiresAt: Date | null;
  }>(`SELECT id,copay,"deductibleRemaining","coinsurance","decisionSource","reviewedAt","reviewedByUserId","expiresAt"
      FROM "EligibilityVerification" WHERE id = ANY($1::uuid[])`, [[legitimateZero, missingCopay, manual, malformedManual, uncertain]]);
  const byId = new Map(benefits.rows.map(row => [row.id, row]));
  invariant(Number(byId.get(legitimateZero)?.copay) === 0 && Number(byId.get(legitimateZero)?.deductibleRemaining) === 0, 'Confirmed zero benefits were lost');
  invariant(byId.get(missingCopay)?.copay === null, 'Explicitly missing copay was not converted to NULL');
  invariant(Number(byId.get(missingCopay)?.deductibleRemaining) === 0 && Number(byId.get(missingCopay)?.coinsurance) === 0, 'Per-field conversion changed known zero benefits');
  invariant(byId.get(legitimateZero)?.decisionSource === 'payer_live' && byId.get(legitimateZero)?.expiresAt, 'Live provenance or expiry was not backfilled');
  invariant(byId.get(manual)?.decisionSource === 'manual' && byId.get(manual)?.reviewedByUserId === reviewerA && byId.get(manual)?.reviewedAt, 'Manual review provenance was not backfilled');
  invariant(byId.get(malformedManual)?.reviewedAt?.getTime() === checkedAt.getTime(), 'Malformed legacy review time did not fail closed to checkedAt');
  invariant(byId.get(uncertain)?.expiresAt === null, 'Non-decisive eligibility received an expiry');

  const alerts = await owner.query<{ sourceType: string; known: string | null; estimatedValue: string | null }>(`
    SELECT "sourceType",evidence->>'monetaryEstimateKnown' known,"estimatedValue"
    FROM "RevenueProtectionAlert" ORDER BY "sourceType",known NULLS LAST`);
  const unknownEligibility = alerts.rows.find(row => row.sourceType === 'eligibility' && row.known === 'false');
  const knownEligibility = alerts.rows.find(row => row.sourceType === 'eligibility' && row.known === 'true');
  invariant(unknownEligibility?.estimatedValue === null, 'Unknown eligibility alert retained a zero sentinel');
  invariant(Number(knownEligibility?.estimatedValue) === 0, 'Legitimate zero eligibility alert was erased');
  invariant(alerts.rows.find(row => row.sourceType === 'insurance_denial_risk')?.estimatedValue === null, 'Unknown denial estimate retained a zero sentinel');
  invariant(Number(alerts.rows.find(row => row.sourceType === 'appointment_value')?.estimatedValue) === 0, 'Unrelated zero alert was changed');

  let crossTenantReviewerRejected = false;
  try {
    await owner.query('UPDATE "EligibilityVerification" SET "reviewedByUserId"=$1 WHERE id=$2', [reviewerB, manual]);
  } catch { crossTenantReviewerRejected = true; }
  invariant(crossTenantReviewerRejected, 'Composite reviewer foreign key allowed a cross-tenant reviewer');

  let reviewerDeleteRejected = false;
  try { await owner.query('DELETE FROM "User" WHERE id=$1', [reviewerA]); } catch { reviewerDeleteRejected = true; }
  invariant(reviewerDeleteRejected, 'Reviewer provenance was erased by user deletion');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Insurance nullable-benefit dirty-upgrade verification passed');
