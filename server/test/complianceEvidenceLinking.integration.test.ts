import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Proves the loop a customer needs in order to move their own score:
// attach evidence to a control, and watch that control stop being reported as
// unsubstantiated.
//
// This closes the gap opened by making scoring honest. POST /evidence has always
// accepted controlIds, but the UI never sent them, so "Missing Evidence: 40" was
// a number no customer could reduce and no control could ever move from
// unsubstantiated to attested. Honest scoring without this loop would just be a
// lower number nobody can act on.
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
const { seedComplianceBaseline } = await import('../modules/compliance/baseline');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function makeComplianceTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `ev-${id.slice(0, 6)}`, slug: `ev-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const owner = await db.user.create({
    data: { tenantId: id, role: 'OWNER', active: true, email: `owner-${id.slice(0, 8)}@ev.test`, displayName: 'Owner' },
  });
  await db.tenantFeatureEntitlement.upsert({
    where: { tenantId_featureKey: { tenantId: id, featureKey: 'compliance_readiness' } },
    update: { enabled: true, source: 'plan', limitValue: null },
    create: { tenantId: id, featureKey: 'compliance_readiness', enabled: true, source: 'plan', limitValue: null },
  });
  await seedComplianceBaseline(db, id);
  return { id, ownerId: owner.id };
}

const tok = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'x-forwarded-for': '203.0.113.9' });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('a customer can substantiate a control and move their own score', () => {
  it('a freshly seeded tenant reports unsubstantiated controls and does NOT score 47%', async () => {
    const t = await makeComplianceTenant();
    const res = await app.inject({ method: 'GET', url: '/v1/compliance/dashboard', headers: auth(tok(t.id, t.ownerId)) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // The old seed constant. It should be impossible to produce now.
    expect(body.overallReadinessScore).not.toBe(47);
    expect(body.coverage.unsubstantiated).toBeGreaterThan(0);
    expect(body.coverage.measured).toBeGreaterThan(0);
  });

  it('attaching evidence to a control clears that control\'s unsubstantiated state', async () => {
    const t = await makeComplianceTenant();
    const headers = auth(tok(t.id, t.ownerId));
    const readDashboard = async () =>
      (await app.inject({ method: 'GET', url: '/v1/compliance/dashboard', headers })).json();

    const before = await readDashboard();

    // Pick a control with no machine binding, so evidence is the only way to
    // substantiate it — the exact case the missing UI made unfixable.
    const controls = (await app.inject({ method: 'GET', url: '/v1/compliance/controls', headers })).json();
    const target = controls.find((c: { controlKey: string }) => c.controlKey === 'encryption');
    expect(target).toBeTruthy();

    const created = await app.inject({
      method: 'POST', url: '/v1/compliance/evidence', headers,
      payload: {
        title: 'Encryption at rest attestation',
        sourceType: 'manual',
        externalUrl: 'https://example.invalid/evidence.pdf',
        controlIds: [target.id],
      },
    });
    expect(created.statusCode).toBe(201);

    const after = await readDashboard();
    expect(after.coverage.unsubstantiated).toBe(before.coverage.unsubstantiated - 1);
    // And the missing-evidence count a compliance officer stares at goes DOWN.
    expect(after.missingEvidenceCount).toBe(before.missingEvidenceCount - 1);
  });

  it('evidence with no control links substantiates nothing', async () => {
    const t = await makeComplianceTenant();
    const headers = auth(tok(t.id, t.ownerId));
    const before = (await app.inject({ method: 'GET', url: '/v1/compliance/dashboard', headers })).json();

    const created = await app.inject({
      method: 'POST', url: '/v1/compliance/evidence', headers,
      payload: { title: 'Unlinked document', sourceType: 'manual', controlIds: [] },
    });
    expect(created.statusCode).toBe(201);

    const after = (await app.inject({ method: 'GET', url: '/v1/compliance/dashboard', headers })).json();
    // Filing a document against nothing must not improve the posture.
    expect(after.coverage.unsubstantiated).toBe(before.coverage.unsubstantiated);
    expect(after.overallReadinessScore).toBe(before.overallReadinessScore);
  });
});
