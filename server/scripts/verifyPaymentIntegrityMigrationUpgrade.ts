import 'dotenv/config';

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { assertGeneratedDisposableName, assertLocalServerAddress, buildDisposableDatabasePlan, DISPOSABLE_ACK } from './withDisposableRlsDatabase';

const TARGET = '20260801160000_payment_reconciliation_integrity';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');
function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK}`);
const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL,
  acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV,
  suffix: `payment_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`,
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
  const folders = (await readdir(MIGRATIONS, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name < TARGET).map(entry => entry.name).sort();
  for (const folder of folders) await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));
  const tenantId = randomUUID();
  const branchId = randomUUID();
  const patientId = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Payment dirty upgrade',$2,now())`, [tenantId, `payment-dirty-${tenantId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'Synthetic','Synthetic',now())`, [branchId, tenantId]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,'Synthetic','Patient',ARRAY[]::text[],now())`, [patientId, tenantId, branchId]);

  const zeroRequest = randomUUID();
  const badCurrencyRequest = randomUUID();
  const validRequest = randomUUID();
  const excessiveRefundRequest = randomUUID();
  const mismatchedTransactionRequest = randomUUID();
  const providerAliasRequestA = randomUUID();
  const providerAliasRequestB = randomUUID();
  const collidingProviderReference = `ch_${randomUUID()}`;
  await owner.query(`INSERT INTO "PaymentRequest" (id,"tenantId","branchId",amount,currency,status,reason,mode,"updatedAt") VALUES
    ($1,$2,$3,0,'USD','pending','zero','mock',now()),
    ($4,$2,$3,10,'usd','pending','currency','mock',now()),
    ($5,$2,$3,100,'USD','pending','valid','mock',now()),
    ($6,$2,$3,100,'USD','collected','refund over settlement','live',now()),
    ($7,$2,$3,100,'USD','collected','transaction currency mismatch','live',now()),
    ($8,$2,$3,25,'USD','collected','provider alias a','live',now()),
    ($9,$2,$3,25,'USD','collected','provider alias b','live',now())`, [zeroRequest, tenantId, branchId, badCurrencyRequest, validRequest, excessiveRefundRequest, mismatchedTransactionRequest, providerAliasRequestA, providerAliasRequestB]);
  await owner.query(`UPDATE "PaymentRequest" SET "providerReference"=$1 WHERE id IN ($2,$3)`, [collidingProviderReference, providerAliasRequestA, providerAliasRequestB]);
  const zeroTxn = randomUUID();
  const badCurrencyTxn = randomUUID();
  await owner.query(`INSERT INTO "PaymentTransaction" (id,"tenantId","branchId",amount,currency,status,mode,"updatedAt") VALUES
    ($1,$2,$3,0,'USD','succeeded','mock',now()),($4,$2,$3,10,'usd','succeeded','mock',now())`, [zeroTxn, tenantId, branchId, badCurrencyTxn]);
  const settledForRefund = randomUUID();
  const excessiveRefund = randomUUID();
  const mismatchedCurrencyTxn = randomUUID();
  await owner.query(`INSERT INTO "PaymentTransaction" (id,"tenantId","branchId","paymentRequestId",amount,currency,status,mode,"updatedAt") VALUES
    ($1,$2,$3,$4,50,'USD','succeeded','live',now()),
    ($5,$2,$3,$4,60,'USD','refunded','live',now()),
    ($6,$2,$3,$7,10,'EUR','succeeded','live',now())`, [settledForRefund, tenantId, branchId, excessiveRefundRequest, excessiveRefund, mismatchedCurrencyTxn, mismatchedTransactionRequest]);
  const badEstimate = randomUUID();
  await owner.query(`INSERT INTO "PatientResponsibilityEstimate" (id,"tenantId","branchId","patientId","estimatedInsurancePortion","estimatedPatientResponsibility","recommendedCollectAmount",reason) VALUES ($1,$2,$3,$4,0,10,20,'unsafe')`, [badEstimate, tenantId, branchId, patientId]);
  const badDeposit = randomUUID();
  const duplicateDepositA = randomUUID();
  const duplicateDepositB = randomUUID();
  await owner.query(`INSERT INTO "DepositRequirement" (id,"tenantId","branchId","paymentRequestId",status,"requiredAmount","collectedAmount",reason,mode,"updatedAt") VALUES
    ($1,$2,$3,NULL,'collected',10,20,'unsafe','mock',now()),
    ($4,$2,$3,$6,'requested',50,0,'duplicate a','mock',now()),
    ($5,$2,$3,$6,'requested',50,0,'duplicate b','mock',now())`, [badDeposit, tenantId, branchId, duplicateDepositA, duplicateDepositB, validRequest]);

  const migration = await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8');
  const cases: Array<{ message: string; repair: () => Promise<unknown> }> = [
    { message: 'PaymentRequest contains non-positive', repair: () => owner.query('DELETE FROM "PaymentRequest" WHERE id=$1', [zeroRequest]) },
    { message: 'PaymentRequest contains invalid', repair: () => owner.query('DELETE FROM "PaymentRequest" WHERE id=$1', [badCurrencyRequest]) },
    { message: 'PaymentTransaction contains non-positive', repair: () => owner.query('DELETE FROM "PaymentTransaction" WHERE id=$1', [zeroTxn]) },
    { message: 'PaymentTransaction contains invalid', repair: () => owner.query('DELETE FROM "PaymentTransaction" WHERE id=$1', [badCurrencyTxn]) },
    { message: 'refunds exceed succeeded/paid', repair: () => owner.query('DELETE FROM "PaymentTransaction" WHERE id=$1', [excessiveRefund]) },
    { message: 'currency mismatches its PaymentRequest', repair: () => owner.query('DELETE FROM "PaymentTransaction" WHERE id=$1', [mismatchedCurrencyTxn]) },
    { message: 'PatientResponsibilityEstimate', repair: () => owner.query('DELETE FROM "PatientResponsibilityEstimate" WHERE id=$1', [badEstimate]) },
    { message: 'DepositRequirement contains unsafe', repair: () => owner.query('DELETE FROM "DepositRequirement" WHERE id=$1', [badDeposit]) },
    { message: 'multiple DepositRequirement', repair: () => owner.query('DELETE FROM "DepositRequirement" WHERE id=$1', [duplicateDepositB]) },
    { message: 'one external provider reference maps to multiple', repair: () => owner.query('UPDATE "PaymentRequest" SET "providerReference"=$1 WHERE id=$2', [`pi_${randomUUID()}`, providerAliasRequestB]) },
  ];
  for (const scenario of cases) {
    let failure = '';
    try { await owner.query(migration); } catch (error) { failure = (error as Error).message; }
    invariant(failure.includes(scenario.message), `Dirty-upgrade preflight did not fail for ${scenario.message}: ${failure}`);
    await scenario.repair();
  }
  await owner.query(migration);
  const constraints = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM pg_constraint WHERE conname IN ('PaymentRequest_positive_amount_check','PaymentTransaction_positive_amount_check','DepositRequirement_money_check') AND convalidated`);
  invariant(Number(constraints.rows[0]?.count) === 3, 'Money constraints were not validated after clean repair');
  const uniqueDeposit = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM pg_indexes WHERE indexname='DepositRequirement_paymentRequestId_key'`);
  invariant(Number(uniqueDeposit.rows[0]?.count) === 1, 'One-payment-request/one-deposit invariant missing');
  const providerAliases = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "PaymentProviderReference" WHERE "paymentRequestId" IN ($1,$2)`, [providerAliasRequestA, providerAliasRequestB]);
  invariant(Number(providerAliases.rows[0]?.count) === 2, 'Legacy external provider aliases were not backfilled');
  let duplicateProviderReferenceRejected = false;
  try {
    await owner.query(`UPDATE "PaymentRequest" SET "providerReference"=$1 WHERE id=$2`, [collidingProviderReference, providerAliasRequestB]);
  } catch (error) {
    duplicateProviderReferenceRejected = (error as { code?: string }).code === '23505';
  }
  invariant(duplicateProviderReferenceRejected, 'External provider reference uniqueness was not enforced after migration');
  console.log('Payment integrity dirty-upgrade verifier PASS: every legacy money domain fails safe, then repaired data migrates with validated constraints.');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}
