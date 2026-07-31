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
const HARDENING = '20260731040000_crm_provider_evidence_hardening';
const CALLBACK_TENANT_BINDING = '20260731060000_campaign_callback_tenant_context';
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

async function applyHardening(owner: Pool) {
  await owner.query(await readFile(join(MIGRATIONS, HARDENING, 'migration.sql'), 'utf8'));
}

async function applyCallbackTenantBinding(owner: Pool) {
  await owner.query(await readFile(join(MIGRATIONS, CALLBACK_TENANT_BINDING, 'migration.sql'), 'utf8'));
}

async function claimCallbackAsRuntime(
  owner: Pool,
  contextTenantId: string | null,
  input: { tenantId: string; deliveryId: string; eventId: string; payloadHash: string },
): Promise<string> {
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_rls');
    if (contextTenantId) {
      await client.query(
        `SELECT set_config('app.current_tenant_id',$1,true),
                set_config('app.current_actor_id','webhook:crm-upgrade-verifier',true),
                set_config('app.current_actor_role','WEBHOOK',true),
                set_config('app.current_context_source','webhook',true)`,
        [contextTenantId],
      );
    }
    const result = await client.query<{ result: string }>(
      `SELECT app_claim_campaign_delivery_callback($1,$2,'twilio','ACtest',$3,'SM1234567890123456',$4,'delivered') result`,
      [input.tenantId, input.deliveryId, input.eventId, input.payloadHash],
    );
    await client.query('COMMIT');
    return result.rows[0]?.result ?? '';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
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
    const campaignTerminal = randomUUID();
    const approver = randomUUID();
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
    await owner.query(`INSERT INTO "User" (id,"tenantId",email,"displayName",role,"updatedAt")
      VALUES ($1,$2,$3,'Legacy Approver','ADMIN',now())`, [approver, tenantA, `approver-${approver.slice(0, 8)}@example.test`]);
    await owner.query(`INSERT INTO "Campaign" (id,"tenantId",name,goal,status,channels,"campaignType","audienceType","campaignChannel","messageSubject","messageTemplate","approvedByUserId","approvedAt","updatedAt") VALUES
      ($1,$2,'Legacy approved','synthetic','ACTIVE',ARRAY[]::"Channel"[],'custom','inactive_patients','sms','Subject A','Body A',$3,'2026-01-02T03:04:05Z',now()),
      ($4,$2,'Legacy terminal','synthetic','COMPLETED',ARRAY[]::"Channel"[],'custom','inactive_patients','sms','Subject B','Body B',$3,'2026-02-03T04:05:06Z',now())`,
    [campaignA, tenantA, approver, campaignTerminal]);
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
    const approvalsBefore = await owner.query<{ campaignId: string; priorStatus: string; priorApprovedByUserId: string | null; priorApprovedAt: Date | null }>(`
      SELECT id AS "campaignId",status::text AS "priorStatus","approvedByUserId" AS "priorApprovedByUserId","approvedAt" AS "priorApprovedAt"
      FROM "Campaign" WHERE id IN ($1,$2)
    `, [campaignA, campaignTerminal]);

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
    const snapshots = await owner.query<{ campaignId: string; priorStatus: string; priorApprovedByUserId: string | null; priorApprovedAt: Date | null; contentSnapshotHash: string }>(`
      SELECT "campaignId","priorStatus","priorApprovedByUserId","priorApprovedAt","contentSnapshotHash"
      FROM "CampaignLegacyApprovalSnapshot" WHERE "campaignId" IN ($1,$2) ORDER BY "campaignId"
    `, [campaignA, campaignTerminal]);
    invariant(snapshots.rowCount === 2, 'Executable and terminal legacy approvals were not both snapshotted');
    const activeSnapshot = snapshots.rows.find(row => row.campaignId === campaignA);
    const terminalSnapshot = snapshots.rows.find(row => row.campaignId === campaignTerminal);
    const activeBefore = approvalsBefore.rows.find(row => row.campaignId === campaignA);
    const terminalBefore = approvalsBefore.rows.find(row => row.campaignId === campaignTerminal);
    invariant(activeSnapshot?.priorStatus === activeBefore?.priorStatus && activeSnapshot?.priorApprovedByUserId === activeBefore?.priorApprovedByUserId
      && activeSnapshot?.priorApprovedAt?.getTime() === activeBefore?.priorApprovedAt?.getTime(), 'Active approval snapshot fields changed');
    invariant(terminalSnapshot?.priorStatus === terminalBefore?.priorStatus && terminalSnapshot?.priorApprovedByUserId === terminalBefore?.priorApprovedByUserId
      && terminalSnapshot?.priorApprovedAt?.getTime() === terminalBefore?.priorApprovedAt?.getTime(), 'Terminal approval snapshot fields changed');
    invariant(Boolean(activeSnapshot?.contentSnapshotHash.match(/^[0-9a-f]{64}$/))
      && Boolean(terminalSnapshot?.contentSnapshotHash.match(/^[0-9a-f]{64}$/))
      && activeSnapshot?.contentSnapshotHash !== terminalSnapshot?.contentSnapshotHash,
    'Legacy approval content snapshot hashes are not deterministic/bound to content');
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

    await applyHardening(owner);
    await applyCallbackTenantBinding(owner);
    const deliveryId = randomUUID();
    const destinationHash = 'a'.repeat(64);
    const contentHash = 'b'.repeat(64);
    await owner.query(`INSERT INTO "CampaignDelivery" (id,"tenantId","campaignId","patientId",channel,status,provider,"idempotencyKey","destinationHash","contentHash","updatedAt")
      VALUES ($1,$2,$3,$4,'sms','pending','twilio','hardening-key',$5,$6,now())`,
    [deliveryId, tenantA, campaignA, patientA, destinationHash, contentHash]);
    rejected = false;
    try {
      await owner.query(`INSERT INTO "CampaignProviderIntent" (id,"tenantId","campaignDeliveryId","patientId",channel,"destinationHash",purpose,"contentHash","idempotencyKey",provider,state,"resultStatus","completedAt","updatedAt")
        VALUES (gen_random_uuid(),$1,$2,$3,'sms',$4,'marketing_campaign',$5,'hardening-key','twilio','SUPPRESSED','suppressed',now(),now())`,
      [tenantA, deliveryId, patientA, destinationHash, contentHash]);
    } catch { rejected = true; }
    invariant(rejected, 'Fabricated terminal provider-intent INSERT was accepted');
    rejected = false;
    try {
      await owner.query(`INSERT INTO "CampaignProviderIntent" (id,"tenantId","campaignDeliveryId","patientId",channel,"destinationHash",purpose,"contentHash","idempotencyKey",provider,state,"updatedAt")
        VALUES (gen_random_uuid(),$1,$2,$3,'sms',$4,'marketing_campaign',$5,'wrong-key','twilio','CLAIMED',now())`,
      [tenantA, deliveryId, patientA, destinationHash, contentHash]);
    } catch { rejected = true; }
    invariant(rejected, 'Mismatched marketing intent binding was accepted');
    const intent = randomUUID();
    await owner.query(`INSERT INTO "CampaignProviderIntent" (id,"tenantId","campaignDeliveryId","patientId",channel,"destinationHash",purpose,"contentHash","idempotencyKey",provider,state,"updatedAt")
      VALUES ($1,$2,$3,$4,'sms',$5,'marketing_campaign',$6,'hardening-key','twilio','CLAIMED',now())`,
    [intent, tenantA, deliveryId, patientA, destinationHash, contentHash]);
    await owner.query(`UPDATE "CampaignProviderIntent" SET state='SUBMITTED',"providerMessageId"='SM1234567890123456',"resultStatus"='pending',"submittedAt"=now(),"updatedAt"=now() WHERE id=$1`, [intent]);
    await owner.query(`UPDATE "CampaignDelivery" SET "providerMessageId"='SM1234567890123456',"updatedAt"=now() WHERE id=$1`, [deliveryId]);
    const forbiddenEvents = ['evt-cross-tenant', 'evt-no-context'];
    for (const attempt of [
      { contextTenantId: tenantB, eventId: forbiddenEvents[0]! },
      { contextTenantId: null, eventId: forbiddenEvents[1]! },
    ]) {
      let denialCode: string | undefined;
      try {
        await claimCallbackAsRuntime(owner, attempt.contextTenantId, {
          tenantId: tenantA, deliveryId, eventId: attempt.eventId, payloadHash: 'c'.repeat(64),
        });
      } catch (error) {
        denialCode = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
      }
      invariant(denialCode === '42501', `${attempt.eventId} callback claim did not fail closed with 42501`);
    }
    const forbiddenSideEffects = await owner.query<{ evidence: string; audits: string }>(`
      SELECT
        (SELECT count(*)::text FROM "CampaignDeliveryCallbackEvent" WHERE "providerEventId"=ANY($1::text[])) evidence,
        (SELECT count(*)::text FROM "AuditEvent" WHERE "tenantId"=$2 AND "resourceId"=$3) audits
    `, [forbiddenEvents, tenantA, deliveryId]);
    invariant(forbiddenSideEffects.rows[0]?.evidence === '0' && forbiddenSideEffects.rows[0]?.audits === '0',
      'Denied callback tenant-context claims created evidence or audit side effects');

    const firstClaim = await claimCallbackAsRuntime(owner, tenantA, {
      tenantId: tenantA, deliveryId, eventId: 'evt-1', payloadHash: 'c'.repeat(64),
    });
    const duplicateClaim = await claimCallbackAsRuntime(owner, tenantA, {
      tenantId: tenantA, deliveryId, eventId: 'evt-1', payloadHash: 'c'.repeat(64),
    });
    const collisionClaim = await claimCallbackAsRuntime(owner, tenantA, {
      tenantId: tenantA, deliveryId, eventId: 'evt-1', payloadHash: 'd'.repeat(64),
    });
    invariant(firstClaim === 'claimed' && duplicateClaim === 'duplicate' && collisionClaim === 'collision',
      'Callback exact replay/collision claim semantics failed');
    const collisionAudit = await owner.query<{ count: string }>(`SELECT count(*)::text count FROM "AuditEvent"
      WHERE "tenantId"=$1 AND action='campaign.delivery.callback_collision_rejected' AND "resourceId"=$2`, [tenantA, deliveryId]);
    invariant(collisionAudit.rows[0]?.count === '1', 'Rejected callback collision was not durably audited');
    rejected = false;
    try { await owner.query(`UPDATE "CampaignProviderIntent" SET "providerMessageId"='SMchanged',"updatedAt"=now() WHERE id=$1`, [intent]); } catch { rejected = true; }
    invariant(rejected, 'Accepted providerMessageId was mutable');
    rejected = false;
    try { await owner.query('DELETE FROM "CampaignDelivery" WHERE id=$1', [deliveryId]); } catch { rejected = true; }
    invariant(rejected, 'CampaignDelivery evidence was deletable');
    rejected = false;
    try { await owner.query('UPDATE "CampaignLegacyApprovalSnapshot" SET "priorStatus"=\'FAILED\' WHERE "campaignId"=$1', [campaignA]); } catch { rejected = true; }
    invariant(rejected, 'Legacy approval snapshot was mutable');
    const grants = await owner.query<{ table_name: string; privilege_type: string }>(`
      SELECT table_name, privilege_type FROM information_schema.role_table_grants
      WHERE grantee='app_rls' AND table_name IN (
        'CampaignLegacyIntegrityEvent','CampaignLegacyApprovalSnapshot','CampaignDeliveryCallbackEvent'
      )
    `);
    for (const table of ['CampaignLegacyIntegrityEvent', 'CampaignLegacyApprovalSnapshot', 'CampaignDeliveryCallbackEvent']) {
      const privileges = grants.rows.filter(row => row.table_name === table).map(row => row.privilege_type).sort();
      invariant(privileges.length === 1 && privileges[0] === 'SELECT', `${table} runtime privileges are not exactly SELECT-only`);
    }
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
