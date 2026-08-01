import 'dotenv/config';

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { canonicalizeExternalIdentifier } from '../lib/connectedCare/deviceAdapters';
import {
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
} from './withDisposableRlsDatabase';

const TARGET = '20260801130000_device_enrollment_external_ref_canonicalization';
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
  suffix: `device_ref_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`,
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
  for (const folder of folders) await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const patients = Array.from({ length: 5 }, () => randomUUID());
  const enrollmentIds = Array.from({ length: 4 }, () => randomUUID());
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Device Ref Upgrade',$2,now())`, [tenantId, `device-ref-${tenantId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'Main','Synthetic',now())`, [branchId, tenantId]);
  for (const [index, patientId] of patients.entries()) {
    await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,$4,'Patient',ARRAY[]::text[],now())`, [patientId, tenantId, branchId, `Upgrade${index}`]);
  }
  const refs = ['Cafe\u0301-ref', 'Å-ref', 'A\u030A-ref', 'bad\u200Dref'];
  for (const [index, enrollmentId] of enrollmentIds.entries()) {
    await owner.query(`INSERT INTO "PatientDeviceEnrollment" (id,"tenantId","patientId","branchId","providerKey",status,"externalRef","updatedAt") VALUES ($1,$2,$3,$4,'withings','active',$5,now())`, [enrollmentId, tenantId, patients[index], branchId, refs[index]]);
  }

  await owner.query(await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8'));
  const rows = await owner.query<{ id: string; status: string; externalRef: string | null }>(`SELECT id,status,"externalRef" FROM "PatientDeviceEnrollment" WHERE "tenantId"=$1`, [tenantId]);
  const byId = new Map(rows.rows.map(row => [row.id, row]));
  invariant(byId.get(enrollmentIds[0]!)?.externalRef === 'Café-ref' && byId.get(enrollmentIds[0]!)?.status === 'active', 'Unambiguous NFD reference was not canonicalized');
  for (const id of enrollmentIds.slice(1)) invariant(byId.get(id)?.externalRef === null && byId.get(id)?.status === 'ended', 'Invalid/colliding enrollment was not quarantined');
  for (const suppliedRef of [refs[0]!, refs[0]!.normalize('NFC')]) {
    const canonical = canonicalizeExternalIdentifier(suppliedRef);
    invariant(canonical.valid && canonical.value, 'Shared application canonicalizer rejected the upgrade fixture');
    const authority = await owner.query<{ patientId: string }>(`SELECT "patientId" FROM "PatientDeviceEnrollment" WHERE "tenantId"=$1 AND "providerKey"='withings' AND "externalRef"=$2 AND status='active'`, [tenantId, canonical.value]);
    invariant(authority.rowCount === 1 && authority.rows[0]?.patientId === patients[0], 'Original/equivalent provider webhook reference did not resolve to exactly one proven patient authority');
  }

  const evidence = await owner.query<{ metadata: Record<string, unknown> }>(`SELECT metadata FROM "AuditEvent" WHERE "tenantId"=$1 AND action='connectedcare.enrollment.external_ref_migration'`, [tenantId]);
  invariant(evidence.rowCount === 4, 'Every repaired/quarantined row did not receive immutable reconciliation evidence');
  const serialized = JSON.stringify(evidence.rows);
  invariant(!refs.some(ref => serialized.includes(ref)), 'Raw provider reference leaked into migration audit evidence');
  invariant(evidence.rows.every(row => typeof row.metadata.rawRefSha256 === 'string' && row.metadata.rawRefSha256.length === 64), 'Raw reference SHA-256 evidence is missing');

  let collisionRejected = false;
  try {
    await owner.query(`INSERT INTO "PatientDeviceEnrollment" (id,"tenantId","patientId","branchId","providerKey",status,"externalRef","updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,'withings','active','Café-ref',now())`, [tenantId, patients[4], branchId]);
  } catch { collisionRejected = true; }
  invariant(collisionRejected, 'Canonical live-reference uniqueness did not fail closed');
  let controlRejected = false;
  try { await owner.query(`UPDATE "PatientDeviceEnrollment" SET "externalRef"=$1 WHERE id=$2`, ['unsafe\u0085ref', enrollmentIds[0]]); } catch { controlRejected = true; }
  invariant(controlRejected, 'Database canonical identifier constraint accepted a Unicode control');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Device enrollment external-reference dirty-upgrade verification passed');
