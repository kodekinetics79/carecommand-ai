import 'dotenv/config';

// A clinic's payment settings are entered in Platform Admin, only under a live
// support session, and a secret that goes in never comes back out.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { vi } from 'vitest';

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
const { signPlatformToken } = await import('../lib/platformAuth');
const { decryptSecret } = await import('../lib/security');

let app: FastifyInstance;
const createdTenantIds: string[] = [];
const createdOperatorIds: string[] = [];

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  for (const id of createdOperatorIds) await db.platformUser.delete({ where: { id } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `ps-${id.slice(0, 6)}`, slug: `ps-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  return id;
}

async function makeOperator(role: 'PLATFORM_ADMIN' | 'PLATFORM_SUPPORT' = 'PLATFORM_ADMIN') {
  const user = await db.platformUser.create({
    data: { email: `ops-${randomUUID().slice(0, 8)}@ops.test`, name: 'Ops', passwordHash: 'x', role },
  });
  createdOperatorIds.push(user.id);
  return { id: user.id, headers: { authorization: `Bearer ${signPlatformToken(app, { id: user.id, role } as never)}` } };
}

const openSession = (tenantId: string, platformUserId: string, expiresInMs = 3_600_000) =>
  db.supportAccessSession.create({
    data: { tenantId, platformUserId, reason: 'payment setup', expiresAt: new Date(Date.now() + expiresInMs) },
  });

const url = (tenantId: string) => `/v1/platform/tenants/${tenantId}/payment-settings`;
const save = (tenantId: string, headers: Record<string, string>, payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: url(tenantId), headers, payload });
const read = (tenantId: string, headers: Record<string, string>) => app.inject({ method: 'GET', url: url(tenantId), headers });
const turnOff = (tenantId: string, headers: Record<string, string>) => app.inject({ method: 'DELETE', url: url(tenantId), headers });
const rows = (tenantId: string) => db.paymentProviderConnection.findMany({ where: { tenantId }, orderBy: { providerKey: 'asc' } });

const STRIPE = { provider: 'stripe', secretKey: 'sk_test_51SyntheticKey', webhookSecret: 'whsec_SyntheticSecret' };
const LINK = { provider: 'link', displayName: 'Front Desk Pay', url: 'https://pay.example/clinic' };

async function supported() {
  const tenantId = await makeTenant();
  const operator = await makeOperator();
  await openSession(tenantId, operator.id);
  return { tenantId, operator };
}

describe('clinic payment settings need a live support session', () => {
  it('refuses every route without one, and stores nothing', async () => {
    const tenantId = await makeTenant();
    const operator = await makeOperator();
    const other = await makeOperator();
    await openSession(tenantId, other.id);
    await openSession(tenantId, operator.id, -1000);

    for (const res of [await read(tenantId, operator.headers), await save(tenantId, operator.headers, STRIPE), await turnOff(tenantId, operator.headers)]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('support_session_required');
    }
    expect(await rows(tenantId)).toEqual([]);
  });

  it('refuses a clinic user and a platform role that may not change clinics', async () => {
    const tenantId = await makeTenant();
    const support = await makeOperator('PLATFORM_SUPPORT');
    await openSession(tenantId, support.id);
    const owner = await db.user.create({ data: { tenantId, role: 'OWNER', active: true, email: `o-${randomUUID().slice(0, 8)}@ps.test`, displayName: 'Owner' } });
    const clinicToken = { authorization: `Bearer ${app.jwt.sign({ userId: owner.id, tenantId, role: 'OWNER', type: 'access' })}` };

    expect((await save(tenantId, clinicToken, STRIPE)).statusCode).toBe(401);
    expect((await save(tenantId, support.headers, STRIPE)).statusCode).toBe(403);
    expect(await rows(tenantId)).toEqual([]);
  });
});

describe('saving, reading and turning off', () => {
  it('stores Stripe secrets encrypted and never returns or records them', async () => {
    const { tenantId, operator } = await supported();

    const saved = await save(tenantId, operator.headers, STRIPE);
    const view = await read(tenantId, operator.headers);

    expect(saved.statusCode).toBe(200);
    expect(view.json()).toEqual({
      active: 'stripe',
      stripe: { secretKeySet: true, webhookSecretSet: true },
      link: { displayName: null, url: null },
      webhookPath: `/v1/revenue-protection/webhooks/stripe/${tenantId}`,
    });
    const [row] = await rows(tenantId);
    const stored = row.configuration as { secretKey: string; webhookSecret: string };
    expect(decryptSecret(stored.secretKey)).toBe(STRIPE.secretKey);
    expect(decryptSecret(stored.webhookSecret)).toBe(STRIPE.webhookSecret);

    const audit = await db.platformAuditEvent.findMany({ where: { tenantId } });
    expect(audit.map(a => a.action)).toContain('tenant.paymentSettings.saved');
    const everything = saved.body + view.body + JSON.stringify(audit);
    expect(everything).not.toMatch(/SyntheticKey|SyntheticSecret|gcm\$/);
  });

  it('records where the money was sent', async () => {
    const { tenantId, operator } = await supported();
    await save(tenantId, operator.headers, LINK);
    await save(tenantId, operator.headers, STRIPE);

    const audit = await db.platformAuditEvent.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });

    expect(audit.map(a => a.metadata)).toMatchObject([
      { provider: 'link', displayName: 'Front Desk Pay', url: LINK.url },
      { provider: 'stripe', mode: 'sandbox' },
    ]);
  });

  it('keeps one provider switched on at a time', async () => {
    const { tenantId, operator } = await supported();
    await save(tenantId, operator.headers, STRIPE);

    const res = await save(tenantId, operator.headers, LINK);

    expect(res.json()).toMatchObject({ active: 'link', link: { displayName: 'Front Desk Pay', url: LINK.url } });
    expect((await rows(tenantId)).map(r => [r.providerKey, r.status])).toEqual([['link', 'connected'], ['stripe', 'disabled']]);
  });

  it('turns payments off', async () => {
    const { tenantId, operator } = await supported();
    await save(tenantId, operator.headers, LINK);

    const res = await turnOff(tenantId, operator.headers);

    expect(res.json().active).toBeNull();
    expect((await rows(tenantId)).map(r => r.status)).toEqual(['disabled']);
    expect((await db.platformAuditEvent.findMany({ where: { tenantId } })).map(a => a.action)).toContain('tenant.paymentSettings.disabled');
  });

  it.each([
    ['a key that is not a Stripe secret key', { ...STRIPE, secretKey: 'pk_test_publishable' }],
    ['a webhook secret of the wrong kind', { ...STRIPE, webhookSecret: 'sk_test_wrongField' }],
    ['Stripe without its webhook secret', { provider: 'stripe', secretKey: STRIPE.secretKey }],
    ['a link that is not https', { ...LINK, url: 'http://pay.example/clinic' }],
    ['a script link', { ...LINK, url: 'javascript:alert(1)' }],
    ['a link carrying a password', { ...LINK, url: 'https://user:pass@pay.example/clinic' }],
    ['a provider we do not have', { provider: 'square', displayName: 'Square', url: LINK.url }],
  ])('rejects %s', async (_what, payload) => {
    const { tenantId, operator } = await supported();
    const res = await save(tenantId, operator.headers, payload);
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toMatch(/SyntheticKey|SyntheticSecret/);
    expect(await rows(tenantId)).toEqual([]);
  });
});
