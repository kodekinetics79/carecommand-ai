import 'dotenv/config';

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { assertGeneratedDisposableName, assertLocalServerAddress, buildDisposableDatabasePlan, DISPOSABLE_ACK } from './withDisposableRlsDatabase';

const TARGET = '20260731080000_intake_lifecycle_integrity';
const migrations = join(process.cwd(), 'prisma', 'migrations');
const invariant: (value: unknown, message: string) => asserts value = (value, message) => {
  if (!value) throw new Error(message);
};
if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK}`);

const plan = buildDisposableDatabasePlan({
  migrationUrl: process.env.DATABASE_MIGRATION_URL, acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
  nodeEnv: process.env.NODE_ENV, suffix: `intake_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`,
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
  for (const folder of (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name < TARGET).map(entry => entry.name).sort()) {
    await owner.query(await readFile(join(migrations, folder, 'migration.sql'), 'utf8'));
  }
  const tenantId = randomUUID(); const branchId = randomUUID(); const patientId = randomUUID(); const appointmentId = randomUUID();
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Intake upgrade',$2,now())`, [tenantId, `intake-${tenantId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'A','Synthetic',now())`, [branchId, tenantId]);
  await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES ($1,$2,$3,'Synthetic','Patient',ARRAY[]::text[],now())`, [patientId, tenantId, branchId]);
  await owner.query(`INSERT INTO "Appointment" (id,"tenantId","branchId","patientId",service,"startsAt","endsAt",channel,"updatedAt") VALUES ($1,$2,$3,$4,'Visit',now()+interval '1 day',now()+interval '25 hours','EMAIL',now())`, [appointmentId, tenantId, branchId, patientId]);
  const older = randomUUID(); const newer = randomUUID();
  await owner.query(`INSERT INTO "PatientIntakePacket" (id,"tenantId","patientId","appointmentId",status,source,"publicTokenHash","tokenExpiresAt","createdAt","updatedAt") VALUES
    ($1,$2,$3,$4,'sent','staff','older-token',now()+interval '1 day',now()-interval '2 hours',now()-interval '2 hours'),
    ($5,$2,$3,$4,'in_progress','staff','newer-token',now()+interval '1 day',now()-interval '1 hour',now()-interval '1 hour')`, [older, tenantId, patientId, appointmentId, newer]);

  await owner.query(await readFile(join(migrations, TARGET, 'migration.sql'), 'utf8'));
  const rows = await owner.query<{ id: string; status: string; token: string | null; revision: number }>(`SELECT id,status,"publicTokenHash" token,revision FROM "PatientIntakePacket" WHERE "appointmentId"=$1 ORDER BY "createdAt"`, [appointmentId]);
  invariant(rows.rows[0]?.id === older && rows.rows[0].status === 'cancelled' && rows.rows[0].token === null, 'older duplicate was not safely retired');
  invariant(rows.rows[1]?.id === newer && rows.rows[1].status === 'in_progress' && rows.rows[1].revision === 1, 'newest active packet was not preserved');
  let duplicateRejected = false;
  try { await owner.query(`INSERT INTO "PatientIntakePacket" ("tenantId","patientId","appointmentId",status,source,"updatedAt") VALUES ($1,$2,$3,'draft','staff',now())`, [tenantId, patientId, appointmentId]); } catch { duplicateRejected = true; }
  invariant(duplicateRejected, 'active appointment uniqueness did not reject a duplicate');
  let reverseTransitionRejected = false;
  await owner.query(`UPDATE "PatientIntakePacket" SET status='submitted' WHERE id=$1`, [newer]);
  try { await owner.query(`UPDATE "PatientIntakePacket" SET status='in_progress' WHERE id=$1`, [newer]); } catch { reverseTransitionRejected = true; }
  invariant(reverseTransitionRejected, 'reverse lifecycle transition was accepted');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Intake lifecycle dirty-upgrade verification passed');
