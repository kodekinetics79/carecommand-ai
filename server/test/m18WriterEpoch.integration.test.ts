import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixtureDb } from './helpers/fixtureDb';

vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const [{ db }, { runWithTenantContext }, { buildApp }] = await Promise.all([
  import('../lib/db'), import('../lib/tenantContext'), import('../app'),
]);

const tenantId = randomUUID();
let branchA = '';
let branchB = '';
let managerId = '';
let ownerId = '';
let app: FastifyInstance;

const keyDigest = (character: string) => character.repeat(64);

beforeAll(async () => {
  await fixtureDb.tenant.create({ data: { id: tenantId, name: 'M18 writer epoch', slug: `m18-${tenantId}` } });
  [branchA, branchB] = (await Promise.all([
    fixtureDb.branch.create({ data: { tenantId, name: 'M18 A', location: 'Local A' } }),
    fixtureDb.branch.create({ data: { tenantId, name: 'M18 B', location: 'Local B' } }),
  ])).map(branch => branch.id);
  managerId = (await fixtureDb.user.create({ data: {
    tenantId, branchId: branchA, email: `manager-${tenantId}@m18.test`, displayName: 'M18 Manager', role: 'MANAGER', active: true,
  } })).id;
  ownerId = (await fixtureDb.user.create({ data: {
    tenantId, email: `owner-${tenantId}@m18.test`, displayName: 'M18 Owner', role: 'OWNER', active: true,
  } })).id;
  app = await buildApp();
});

afterAll(async () => {
  await fixtureDb.$executeRawUnsafe('DROP TRIGGER IF EXISTS m18_test_inventory_delay ON "InventoryItem"').catch(() => undefined);
  await fixtureDb.$executeRawUnsafe('DROP FUNCTION IF EXISTS m18_test_inventory_delay()').catch(() => undefined);
  // The database is disposable; append-only audit evidence intentionally
  // prevents cascading tenant cleanup and must not be weakened for tests.
  await fixtureDb.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
  await app?.close();
  await db.$disconnect();
  await fixtureDb.$disconnect();
});

function actor<T>(userId: string, role: 'OWNER' | 'MANAGER', work: Parameters<typeof runWithTenantContext<T>>[1]) {
  return runWithTenantContext(tenantId, work, { id: userId, role, requestId: randomUUID() });
}

async function governedCreate(name: string, digestSeed: string, actorId = managerId, branchId = branchA) {
  return actor(actorId, actorId === ownerId ? 'OWNER' : 'MANAGER', tx => tx.$queryRaw<Array<{ id: string }>>`
    SELECT app_create_inventory_epoch2(
      ${tenantId}::uuid,${branchId}::uuid,${name},${'supply'},${1},${'box'},${1},${'2026-08-31'}::date,
      ${0}::numeric,${0},${'supplier'},${'v1'},${keyDigest(digestSeed)},${keyDigest(digestSeed === 'a' ? 'b' : 'c')},false
    ) id
  `);
}

describe('M18 database writer epoch and governed inventory boundary', () => {
  it('matches the accepted d1 binary write shape and fences it after migration', async () => {
    const oldRoute = execFileSync('git', ['show', 'd1d64ea:server/modules/operations/routes.ts'], { encoding: 'utf8' });
    const createSlice = oldRoute.slice(oldRoute.indexOf("app.post('/inventory'"), oldRoute.indexOf("app.patch('/inventory"));
    expect(createSlice).toContain('db.inventoryItem.create');
    expect(createSlice).not.toContain('writerEpoch');
    await expect(actor(managerId, 'MANAGER', tx => tx.$executeRawUnsafe(
      `INSERT INTO "InventoryItem" (id,"tenantId","branchId",name,category,"currentStock",unit,"reorderLevel","unitCost","usagePerWeek",supplier,"createdAt","updatedAt") VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'supply',1,'box',1,0,0,'supplier',now(),now())`,
      randomUUID(), tenantId, branchA, 'old-shaped-writer',
    ))).rejects.toThrow();
    expect(await fixtureDb.inventoryItem.count({ where: { tenantId, name: 'old-shaped-writer' } })).toBe(0);
  });

  it('creates and updates only through governed functions, preserves DATE/receipt/version semantics, and rejects direct DML', async () => {
    const [{ id }] = await governedCreate('governed-only', 'a');
    const item = await fixtureDb.inventoryItem.findUniqueOrThrow({ where: { id } });
    expect(item).toMatchObject({ writerEpoch: 2, version: 1, currentStock: 1 });
    expect(item.expiryDate?.toISOString().slice(0, 10)).toBe('2026-08-31');
    const receipt = await fixtureDb.inventoryCreationReceipt.findUniqueOrThrow({ where: { inventoryItemId: id } });
    expect(receipt.requestDigest).toBe(keyDigest('b'));

    await actor(managerId, 'MANAGER', tx => tx.$queryRaw`
      SELECT app_update_inventory_stock(${tenantId}::uuid,${branchA}::uuid,${id}::uuid,${1},NULL::integer,${4},NULL::integer)
    `);
    expect(await fixtureDb.inventoryItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ currentStock: 5, version: 2 });
    await expect(actor(managerId, 'MANAGER', tx => tx.inventoryItem.update({ where: { id }, data: { currentStock: 99 } }))).rejects.toThrow();
    await expect(fixtureDb.inventoryCreationReceipt.update({ where: { id: receipt.id }, data: { requestDigest: keyDigest('d') } })).rejects.toThrow(/immutable/i);

    const [{ data_type }] = await fixtureDb.$queryRaw<Array<{ data_type: string }>>`
      SELECT data_type FROM information_schema.columns WHERE table_name='InventoryItem' AND column_name='expiryDate'
    `;
    expect(data_type).toBe('date');
  });

  it('fails closed for malformed GUCs and for a branch-scoped actor targeting another active branch', async () => {
    await expect(db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id','not-a-uuid',true),set_config('app.current_actor_id',${managerId},true),set_config('app.current_actor_role','MANAGER',true),set_config('app.current_context_source','request',true),set_config('app.current_request_id','m18-malformed',true)`;
      await tx.$queryRaw`SELECT app_create_inventory_epoch2(${tenantId}::uuid,${branchA}::uuid,'Malformed','supply',1,'box',1,NULL,0,0,'supplier','v1',${keyDigest('e')},${keyDigest('f')},false)`;
    })).rejects.toThrow(/42501|authority/i);
    await expect(governedCreate('wrong-branch', '1', managerId, branchB)).rejects.toThrow(/42501|authority/i);
    await expect(governedCreate(' whitespace ', '5', ownerId, branchA)).rejects.toThrow(/22023|bounded/i);

    const legacy = await fixtureDb.inventoryItem.create({ data: {
      tenantId, branchId: branchB, name: 'legacy branch B', category: 'supply', currentStock: 1,
      unit: 'box', reorderLevel: 1, supplier: 'supplier', writerEpoch: 1,
    } });
    await fixtureDb.inventoryCutoverState.create({ data: { tenantId, branchId: branchB, state: 'RECONCILIATION_REQUIRED', legacyAmbiguity: true } });
    await expect(actor(managerId, 'MANAGER', tx => tx.$queryRaw`
      SELECT app_update_inventory_stock(${tenantId}::uuid,${branchB}::uuid,${legacy.id}::uuid,${1},NULL::integer,${1},NULL::integer)
    `)).rejects.toThrow(/42501|authority/i);
    await expect(actor(managerId, 'MANAGER', tx => tx.$queryRaw`
      SELECT app_bind_legacy_inventory_receipt(${tenantId}::uuid,${branchB}::uuid,${legacy.id}::uuid,
        ${legacy.name},${legacy.category},${legacy.unit},${legacy.reorderLevel},NULL::date,${0}::numeric,${0},${legacy.supplier},
        'v1',${keyDigest('2')},${keyDigest('3')},true,${keyDigest('4')},'BIND_REVIEWED_LEGACY_ITEM_TO_THIS_KEY')
    `)).rejects.toThrow();
    await expect(actor(managerId, 'MANAGER', tx => tx.$queryRaw`
      SELECT app_activate_inventory_epoch2(${tenantId}::uuid,${branchB}::uuid,'OLD_WRITERS_DRAINED_AND_LEGACY_RETRIES_REQUIRE_EXPLICIT_BINDING')
    `)).rejects.toThrow(/42501|authority/i);
    expect((await fixtureDb.inventoryItem.findUniqueOrThrow({ where: { id: legacy.id } })).writerEpoch).toBe(1);

    await actor(ownerId, 'OWNER', tx => tx.$queryRaw`
      SELECT app_bind_legacy_inventory_receipt(${tenantId}::uuid,${branchB}::uuid,${legacy.id}::uuid,
        ${legacy.name},${legacy.category},${legacy.unit},${legacy.reorderLevel},NULL::date,${0}::numeric,${0},${legacy.supplier},
        'v1',${keyDigest('6')},${keyDigest('7')},true,${keyDigest('8')},'BIND_REVIEWED_LEGACY_ITEM_TO_THIS_KEY')
    `);
    const audit = await fixtureDb.auditEvent.findFirstOrThrow({ where: { tenantId, resourceId: legacy.id, action: 'inventory.legacyReceiptBound' } });
    expect(JSON.stringify(audit.metadata)).toContain(keyDigest('8'));
    expect(JSON.stringify(audit.metadata)).not.toContain('evidenceReference');
    await actor(ownerId, 'OWNER', tx => tx.$queryRaw`
      SELECT app_activate_inventory_epoch2(${tenantId}::uuid,${branchB}::uuid,'OLD_WRITERS_DRAINED_AND_LEGACY_RETRIES_REQUIRE_EXPLICIT_BINDING')
    `);
    await actor(ownerId, 'OWNER', tx => tx.$queryRaw`
      SELECT app_update_inventory_stock(${tenantId}::uuid,${branchB}::uuid,${legacy.id}::uuid,${1},NULL::integer,${1},NULL::integer)
    `);
    expect((await fixtureDb.inventoryItem.findUniqueOrThrow({ where: { id: legacy.id } })).currentStock).toBe(2);
    await fixtureDb.branch.update({ where: { id: branchB }, data: { active: false } });
    await expect(governedCreate('inactive-branch', '9', ownerId, branchB)).rejects.toThrow(/42501|authority/i);
  });

  it('applies the IntegrationRunLog minimization trigger to direct and legacy-shaped database writes', async () => {
    const run = await fixtureDb.integrationRunLog.create({ data: {
      tenantId, provider: 'sendgrid', providerMode: 'live', operation: 'configuration-check', status: 'configured',
      requestSummary: { schemaVersion: 99, configured: true, providerContacted: 15551234567, attempt: 2, category: 8675309, note: 'patient@example.com' },
      responseSummary: { verified: false, delivered: 'yes', networkProbe: true, attempt: 1001 },
      errorMessage: 'network failure for patient@example.com',
    } });
    expect(run.provider).toBe('sendgrid');
    expect(run.requestSummary).toEqual({ schemaVersion: 1, configured: true, attempt: 2 });
    expect(run.responseSummary).toEqual({ schemaVersion: 1, verified: false, networkProbe: true });
    expect(run.errorMessage).toBe('INTEGRATION_ERROR');
    expect(JSON.stringify(run)).not.toMatch(/patient@example|15551234567|8675309/);

    const scalarId = randomUUID();
    try {
      await fixtureDb.$executeRawUnsafe('ALTER TABLE "IntegrationRunLog" DISABLE TRIGGER integration_run_log_minimized');
      await fixtureDb.$executeRaw`
        INSERT INTO "IntegrationRunLog" (id,"tenantId",provider,"providerMode",operation,status,"requestSummary","responseSummary")
        VALUES (${scalarId}::uuid,${tenantId}::uuid,'sendgrid','live','configuration-check','configured',${JSON.stringify('patient@example.com')}::jsonb,${JSON.stringify(['+15551234567'])}::jsonb)
      `;
    } finally {
      await fixtureDb.$executeRawUnsafe('ALTER TABLE "IntegrationRunLog" ENABLE TRIGGER integration_run_log_minimized');
    }
    await fixtureDb.$executeRaw`
      UPDATE "IntegrationRunLog" SET "requestSummary"=app_minimize_integration_summary("requestSummary"),"responseSummary"=app_minimize_integration_summary("responseSummary") WHERE id=${scalarId}::uuid
    `;
    const migrated = await fixtureDb.integrationRunLog.findUniqueOrThrow({ where: { id: scalarId } });
    expect(migrated.requestSummary).toEqual({ schemaVersion: 1 });
    expect(migrated.responseSummary).toEqual({ schemaVersion: 1 });
  });

  it('maps actual idempotency and expected-version races to replay/409 instead of 500', async () => {
    const token = app.jwt.sign({ userId: ownerId, tenantId, role: 'OWNER', type: 'access' });
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': Buffer.from(Array.from({ length: 32 }, (_, index) => index + 20)).toString('base64url') };
    const payload = { branchId: branchA, name: 'route-race', category: 'supply', currentStock: 2, unit: 'box', reorderLevel: 1, expiryDate: '2026-09-01', unitCost: 0, usagePerWeek: 0, supplier: 'supplier' };
    const creations = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/inventory', headers, payload }),
      app.inject({ method: 'POST', url: '/v1/inventory', headers, payload }),
    ]);
    expect(creations.map(response => response.statusCode).sort()).toEqual([200, 201]);
    expect(creations[0]!.json().id).toBe(creations[1]!.json().id);
    const itemId = creations[0]!.json().id as string;

    await fixtureDb.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION m18_test_inventory_delay() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${itemId}'::uuid THEN PERFORM pg_sleep(0.15); END IF; RETURN NEW; END $$`);
    await fixtureDb.$executeRawUnsafe('CREATE TRIGGER m18_test_inventory_delay BEFORE UPDATE ON "InventoryItem" FOR EACH ROW EXECUTE FUNCTION m18_test_inventory_delay()');
    const updates = await Promise.all([
      app.inject({ method: 'PATCH', url: `/v1/inventory/${itemId}`, headers: { authorization: `Bearer ${token}` }, payload: { restockBy: 1 } }),
      app.inject({ method: 'PATCH', url: `/v1/inventory/${itemId}`, headers: { authorization: `Bearer ${token}` }, payload: { restockBy: 1 } }),
    ]);
    expect(updates.map(response => response.statusCode).sort()).toEqual([200, 409]);
    expect(updates.find(response => response.statusCode === 409)?.json()).toMatchObject({ error: 'inventory_version_conflict' });
  });
});
