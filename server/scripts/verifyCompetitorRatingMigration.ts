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

const TARGET = '20260801140000_competitor_rating_absence';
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
  suffix: `rating_${Date.now()}_${randomBytes(3).toString('hex')}`,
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
  await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Rating dirty upgrade',$2,now())`,
    [tenantId, `rating-dirty-${tenantId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'Rating branch','Synthetic',now())`, [branchId, tenantId]);

  const fixtures = [
    { name: 'zero', rating: 0 },
    { name: 'half', rating: 0.5 },
    { name: 'valid', rating: 4.25 },
    { name: 'six', rating: 6 },
  ];
  for (const fixture of fixtures) {
    await owner.query(`INSERT INTO "Competitor"
      (id,"tenantId","branchId",name,"googleRating","complaintThemes","activeOffers","localRankTrend","weaknessSummary","opportunityAlert","marketOpeningRecommendation","updatedAt")
      VALUES ($1,$2,$3,$4,$5,ARRAY[]::text[],ARRAY[]::text[],'unknown','unknown','verify','verify',now())`,
    [randomUUID(), tenantId, branchId, fixture.name, fixture.rating]);
  }

  await owner.query(await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8'));

  const ratings = await owner.query<{ name: string; googleRating: string | null }>(`SELECT name,"googleRating" FROM "Competitor" ORDER BY name`);
  const byName = new Map(ratings.rows.map(row => [row.name, row.googleRating]));
  invariant(byName.get('zero') === null, 'Legacy 0 rating was not converted to NULL');
  invariant(byName.get('half') === null, 'Legacy 0.5 rating was not converted to NULL');
  invariant(Number(byName.get('valid')) === 4.25, 'Valid 4.25 rating was not preserved');
  invariant(byName.get('six') === null, 'Legacy 6 rating was not converted to NULL');

  const column = await owner.query<{ is_nullable: string; column_default: string | null }>(`
    SELECT is_nullable,column_default FROM information_schema.columns
    WHERE table_schema='public' AND table_name='Competitor' AND column_name='googleRating'`);
  invariant(column.rows[0]?.is_nullable === 'YES' && column.rows[0]?.column_default === null,
    'Rating column did not become nullable with no default');

  let invalidRejected = false;
  try { await owner.query(`UPDATE "Competitor" SET "googleRating"=6 WHERE name='valid'`); } catch { invalidRejected = true; }
  invariant(invalidRejected, 'Rating CHECK constraint accepted an out-of-range value');
} finally {
  await owner.end();
  assertGeneratedDisposableName(plan.databaseName);
  await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log('Competitor rating dirty-upgrade verification passed (0/0.5/4.25/6)');
