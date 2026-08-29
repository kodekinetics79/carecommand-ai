import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Harness for two commercial-integrity defects.
//
//  1. The Subscription page states, in writing, "Feature access is enforced by
//     the backend, not just the UI" — while `multi_location` carried a plan
//     limit (Growth 2, Command 5) and a purchasable Extra Location add-on that
//     incremented it, and NOTHING anywhere read either. A Starter tenant seeing
//     a padlock could create unlimited locations through the API.
//
//  2. "Test connection" contacted no provider yet stamped `lastSyncAt = now`,
//     which the Settings page rendered as "Synced <date>" for a provider that
//     had never synced.
vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `com-${id.slice(0, 6)}`, slug: `com-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const owner = await db.user.create({
    data: { tenantId: id, role: 'OWNER', active: true, email: `owner-${id.slice(0, 8)}@com.test`, displayName: 'Owner' },
  });
  return { id, ownerId: owner.id };
}

async function setLocationEntitlement(tenantId: string, enabled: boolean, limitValue: number | null) {
  await db.tenantFeatureEntitlement.upsert({
    where: { tenantId_featureKey: { tenantId, featureKey: 'multi_location' } },
    update: { enabled, limitValue, source: 'plan' },
    create: { tenantId, featureKey: 'multi_location', enabled, limitValue, source: 'plan' },
  });
}

const tok = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'x-forwarded-for': '203.0.113.9' });

const createBranch = (t: { id: string; ownerId: string }, name: string) =>
  app.inject({
    method: 'POST', url: '/v1/branches', headers: auth(tok(t.id, t.ownerId)),
    payload: { name, location: `${name} location`, timezone: 'Europe/London' },
  });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('plan location limits are enforced at the write path', () => {
  it('a tenant without multi_location may still create its FIRST location', async () => {
    const t = await makeTenant();
    await setLocationEntitlement(t.id, false, null);
    expect((await createBranch(t, 'Main')).statusCode).toBe(201);
  });

  it('...but not a second one — enforcing the limit never strands a single-site clinic', async () => {
    const t = await makeTenant();
    await setLocationEntitlement(t.id, false, null);
    expect((await createBranch(t, 'Main')).statusCode).toBe(201);
    const denied = await createBranch(t, 'Second');
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('plan_limit_reached');
    expect(denied.json().feature).toBe('multi_location');
    expect(denied.json().message).toContain('Multi-Location');
  });

  it('a Growth-style limit of 2 admits exactly two locations and refuses the third', async () => {
    const t = await makeTenant();
    await setLocationEntitlement(t.id, true, 2);
    expect((await createBranch(t, 'One')).statusCode).toBe(201);
    expect((await createBranch(t, 'Two')).statusCode).toBe(201);
    const denied = await createBranch(t, 'Three');
    expect(denied.statusCode).toBe(403);
    expect(denied.json().limit).toBe(2);
    expect(denied.json().used).toBe(2);
  });

  it('raising the limit — what the Extra Location add-on does — admits the next one', async () => {
    const t = await makeTenant();
    await setLocationEntitlement(t.id, true, 1);
    expect((await createBranch(t, 'One')).statusCode).toBe(201);
    expect((await createBranch(t, 'Two')).statusCode).toBe(403);
    await setLocationEntitlement(t.id, true, 2); // add-on applied
    expect((await createBranch(t, 'Two')).statusCode).toBe(201);
  });

  it('an unlimited entitlement (Enterprise) is not capped', async () => {
    const t = await makeTenant();
    await setLocationEntitlement(t.id, true, null);
    for (const name of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
      expect((await createBranch(t, name)).statusCode).toBe(201);
    }
  });
});

describe('a connection check does not fabricate a sync', () => {
  it('testing an unconfigured provider does not advance any freshness clock', async () => {
    const t = await makeTenant();
    const integration = await db.integration.create({
      data: { tenantId: t.id, key: 'twilio_sms', name: 'Twilio SMS', category: 'Communication', status: 'DISCONNECTED' },
    });
    expect(integration.lastSyncAt).toBeNull();

    const res = await app.inject({
      method: 'POST', url: '/v1/integrations/twilio_sms/test', headers: auth(tok(t.id, t.ownerId)),
    });
    expect(res.statusCode).toBe(200);

    const after = await db.integration.findUnique({ where: { id: integration.id } });
    // The defect: this used to be stamped with `now`, and Settings rendered it
    // as "Synced <date>" for a provider that had never synced.
    expect(after?.lastSyncAt).toBeNull();
  });

  it('the response states plainly that no provider was contacted', async () => {
    const t = await makeTenant();
    await db.integration.create({
      data: { tenantId: t.id, key: 'twilio_sms', name: 'Twilio SMS', category: 'Communication', status: 'DISCONNECTED' },
    });
    const res = await app.inject({
      method: 'POST', url: '/v1/integrations/twilio_sms/test', headers: auth(tok(t.id, t.ownerId)),
    });
    expect(res.json().providerContacted).toBe(false);
    expect(res.json().message).not.toContain('Connection test recorded');
  });
});
