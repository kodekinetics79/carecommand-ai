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

const TARGET = '20260731010000_crm_inbound_stop_provider_intent';
const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function createDatabase(suffix: string) {
  const plan = buildDisposableDatabasePlan({
    migrationUrl: process.env.DATABASE_MIGRATION_URL,
    acknowledgement: process.env.RLS_DISPOSABLE_DB_ACK,
    nodeEnv: process.env.NODE_ENV,
    suffix,
  });
  assertGeneratedDisposableName(plan.databaseName);
  const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
  const address = await admin.query<{ server: string | null }>('SELECT inet_server_addr()::text AS server');
  assertLocalServerAddress(address.rows[0]?.server ?? null);
  await admin.query(`CREATE DATABASE "${plan.databaseName}"`);
  return { plan, admin, owner: new Pool({ connectionString: plan.ownerUrl, max: 1 }) };
}

async function dropDatabase(resource: Awaited<ReturnType<typeof createDatabase>>) {
  await resource.owner.end();
  assertGeneratedDisposableName(resource.plan.databaseName);
  await resource.admin.query(`DROP DATABASE "${resource.plan.databaseName}" WITH (FORCE)`);
  await resource.admin.end();
}

async function applyBaseline(owner: Pool) {
  // A few security migrations explicitly revoke this Prisma-owned ledger even
  // though the verifier applies SQL files directly.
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
  invariant(folders.length > 0, 'No baseline migrations found');
  for (const folder of folders) {
    await owner.query(await readFile(join(MIGRATIONS, folder, 'migration.sql'), 'utf8'));
  }
}

async function applyTarget(owner: Pool) {
  await owner.query(await readFile(join(MIGRATIONS, TARGET, 'migration.sql'), 'utf8'));
}

async function verifyDirtyUpgrade() {
  const resource = await createDatabase(`crm_dirty_${Date.now()}_${randomBytes(3).toString('hex')}`);
  try {
    const { owner } = resource;
    await applyBaseline(owner);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const branchA = randomUUID();
    const branchB = randomUUID();
    const patientA = randomUUID();
    const patientB = randomUUID();
    const leadA = randomUUID();
    const campaignA = randomUUID();
    await owner.query(`INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES
      ($1,'Dirty A',$2,now()),($3,'Dirty B',$4,now())`,
    [tenantA, `dirty-a-${tenantA.slice(0, 8)}`, tenantB, `dirty-b-${tenantB.slice(0, 8)}`]);
    await owner.query(`INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES
      ($1,$2,'A','Synthetic',now()),($3,$4,'B','Synthetic',now())`, [branchA, tenantA, branchB, tenantB]);
    await owner.query(`INSERT INTO "Patient" (id,"tenantId","branchId","firstName","lastName",tags,"updatedAt") VALUES
      ($1,$2,$3,'Patient','A',ARRAY[]::text[],now()),($4,$5,$6,'Patient','B',ARRAY[]::text[],now())`,
    [patientA, tenantA, branchA, patientB, tenantB, branchB]);
    await owner.query(`INSERT INTO "Lead" (id,"tenantId",name,channel,service,stage,source,"updatedAt")
      VALUES ($1,$2,'Lead A','SMS','General','NEW','synthetic',now())`, [leadA, tenantA]);
    await owner.query(`INSERT INTO "Campaign" (id,"tenantId",name,goal,status,channels,"campaignType","approvedAt","updatedAt")
      VALUES ($1,$2,'Legacy approved','synthetic','ACTIVE',ARRAY[]::"Channel"[],'custom',now(),now())`, [campaignA, tenantA]);
    await owner.query('ALTER TABLE "CommunicationConsent" DROP CONSTRAINT IF EXISTS "CommunicationConsent_exact_identity_check"');
    await owner.query('DROP INDEX IF EXISTS "CommunicationConsent_tenantId_patientId_leadId_channel_key"');
    await owner.query(`DO $$ DECLARE item record; BEGIN
      FOR item IN
        SELECT conrelid::regclass::text AS table_name, conname
        FROM pg_constraint
        WHERE contype='f' AND conrelid IN (
          '"CommunicationConsent"'::regclass,'"CampaignSuppression"'::regclass,'"CampaignDelivery"'::regclass
        ) AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY ("tenantId",%'
      LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', item.table_name, item.conname); END LOOP;
    END $$`);

    // Preserve every representative legacy defect: null/both identities,
    // logical duplicates, and references whose UUID exists in another tenant.
    await owner.query(`INSERT INTO "CommunicationConsent" (id,"tenantId","patientId","leadId",channel,status,source,"updatedAt") VALUES
        (gen_random_uuid(),$1,NULL,NULL,'sms','unknown','legacy',now()),
        (gen_random_uuid(),$1,$2,$3,'sms','opted_in','legacy',now()),
        (gen_random_uuid(),$1,$2,NULL,'email','unknown','legacy',now()),
        (gen_random_uuid(),$1,$2,NULL,'email','unknown','legacy',now()),
        (gen_random_uuid(),$4,$2,NULL,'sms','unknown','legacy',now())`, [tenantA, patientA, leadA, tenantB]);
    await owner.query(`INSERT INTO "CampaignSuppression" (id,"tenantId","patientId","leadId",channel,reason,"updatedAt") VALUES
        (gen_random_uuid(),$1,NULL,NULL,'sms','legacy',now()),
        (gen_random_uuid(),$1,$2,$3,'sms','legacy',now()),
        (gen_random_uuid(),$1,$2,NULL,'email','legacy',now()),
        (gen_random_uuid(),$1,$2,NULL,'email','legacy',now()),
        (gen_random_uuid(),$4,$2,NULL,'sms','legacy',now())`, [tenantA, patientA, leadA, tenantB]);
    await owner.query(`INSERT INTO "CampaignDelivery" (id,"tenantId","campaignId","patientId","leadId",channel,status,"updatedAt") VALUES
        (gen_random_uuid(),$1,$5,NULL,NULL,'sms','pending',now()),
        (gen_random_uuid(),$1,$5,$2,$3,'sms','pending',now()),
        (gen_random_uuid(),$1,$5,$2,NULL,'email','pending',now()),
        (gen_random_uuid(),$1,$5,$2,NULL,'email','pending',now()),
        (gen_random_uuid(),$4,$5,$6,NULL,'sms','pending',now())`, [tenantA, patientA, leadA, tenantB, campaignA, patientB]);
    const before = await owner.query<{ table_name: string; count: string }>(`
      SELECT 'CommunicationConsent' table_name,count(*)::text FROM "CommunicationConsent"
      UNION ALL SELECT 'CampaignSuppression',count(*)::text FROM "CampaignSuppression"
      UNION ALL SELECT 'CampaignDelivery',count(*)::text FROM "CampaignDelivery"
    `);

    await applyTarget(owner);

    const after = await owner.query<{ table_name: string; count: string }>(`
      SELECT 'CommunicationConsent' table_name,count(*)::text FROM "CommunicationConsent"
      UNION ALL SELECT 'CampaignSuppression',count(*)::text FROM "CampaignSuppression"
      UNION ALL SELECT 'CampaignDelivery',count(*)::text FROM "CampaignDelivery"
    `);
    invariant(JSON.stringify(after.rows) === JSON.stringify(before.rows), 'Dirty upgrade deleted or fabricated source rows');
    const issues = await owner.query<{ issueCode: string }>('SELECT DISTINCT "issueCode" FROM "CampaignLegacyIntegrityEvent"');
    const issueCodes = new Set(issues.rows.map(row => row.issueCode));
    for (const expected of ['identity_missing', 'identity_ambiguous', 'legacy_duplicate_key', 'tenant_reference_mismatch', 'legacy_approval_reset']) {
      invariant(issueCodes.has(expected), `Missing legacy integrity marker: ${expected}`);
    }
    const campaign = await owner.query<{ status: string; approvedAt: Date | null }>(
      'SELECT status::text,"approvedAt" FROM "Campaign" WHERE id=$1', [campaignA],
    );
    invariant(campaign.rows[0]?.status === 'APPROVAL_REQUIRED' && campaign.rows[0]?.approvedAt === null,
      'Legacy approval was not failed closed');
    const evidence = await owner.query<{ bad: string }>(`
      SELECT count(*) FILTER (WHERE "evidenceHash" !~ '^[0-9a-f]{64}$')::text bad
      FROM "CampaignLegacyIntegrityEvent"
    `);
    invariant(evidence.rows[0]?.bad === '0', 'Integrity markers contain invalid evidence hashes');
    let rejected = false;
    try {
      await owner.query(`INSERT INTO "CampaignSuppression" ("tenantId",channel,reason,"updatedAt") VALUES ($1,'sms','invalid-new-write',now())`, [tenantA]);
    } catch { rejected = true; }
    invariant(rejected, 'New invalid identity write was not rejected');
  } finally {
    await dropDatabase(resource);
  }
}

async function verifyCollisionRollbackAndRetry() {
  const resource = await createDatabase(`crm_collision_${Date.now()}_${randomBytes(3).toString('hex')}`);
  try {
    const { owner } = resource;
    await applyBaseline(owner);
    await owner.query('CREATE TABLE "CampaignProviderIntent" (id uuid PRIMARY KEY)');
    let rejected = false;
    try { await applyTarget(owner); } catch (error) {
      rejected = String(error).includes('catalog collision preflight failed');
    }
    invariant(rejected, 'Injected catalog collision was not rejected by preflight');
    const atomic = await owner.query<{ delivery_column: string | null; content_column: string | null; campaign_column: string | null; inbound: string | null }>(`
      SELECT
        (SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='CampaignDelivery' AND column_name='destinationHash') delivery_column,
        (SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='CampaignDelivery' AND column_name='contentHash') content_column,
        (SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='Campaign' AND column_name='contentRevision') campaign_column,
        to_regclass('public."CampaignInboundEvent"')::text inbound
    `);
    invariant(!atomic.rows[0]?.delivery_column && !atomic.rows[0]?.content_column
      && !atomic.rows[0]?.campaign_column && !atomic.rows[0]?.inbound,
      'Failed preflight left partial CRM DDL');
    await owner.query('DROP TABLE "CampaignProviderIntent"');
    await applyTarget(owner);
    const retried = await owner.query<{ intent: string | null; inbound: string | null }>(`
      SELECT to_regclass('public."CampaignProviderIntent"')::text intent,
             to_regclass('public."CampaignInboundEvent"')::text inbound
    `);
    invariant(Boolean(retried.rows[0]?.intent && retried.rows[0]?.inbound), 'Repair/retry did not complete');
  } finally {
    await dropDatabase(resource);
  }
}

if (process.env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) {
  throw new Error(`Set RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK} to run the destructive local-only verifier`);
}
await verifyDirtyUpgrade();
await verifyCollisionRollbackAndRetry();
console.log('CRM migration dirty-upgrade and collision rollback/retry verification passed');
