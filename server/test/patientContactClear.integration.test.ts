import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Staff can remove a patient's email, phone or date of birth: null clears the
// field, and omitting a field leaves it alone.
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
const { recomputeEntitlements } = await import('../lib/entitlements');

let app: FastifyInstance;
let tenantId = '';

beforeAll(async () => { app = await buildApp(); await app.ready(); }, 60_000);
afterAll(async () => {
  await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('PATCH /v1/patients/:id', () => {
  it('clears a contact field sent as null and keeps the ones not sent', async () => {
    tenantId = randomUUID();
    await db.tenant.create({ data: { id: tenantId, name: 'clear', slug: `clear-${tenantId.slice(0, 8)}` } });
    const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
    await db.tenantSubscription.create({ data: { tenantId, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
    await recomputeEntitlements(tenantId, db);
    const branch = await db.branch.create({ data: { tenantId, name: 'Main', location: 'x' } });
    const owner = await db.user.create({ data: { tenantId, email: `o-${tenantId.slice(0, 8)}@t.test`, displayName: 'Owner', role: 'OWNER', active: true } });
    const patient = await db.patient.create({
      data: { tenantId, branchId: branch.id, firstName: 'Con', lastName: 'Tact', email: 'con@t.test', phone: '+15555550199', lifecycleStage: 'ACTIVE' },
    });

    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/patients/${patient.id}`,
      headers: { authorization: `Bearer ${app.jwt.sign({ tenantId, userId: owner.id, role: 'OWNER', type: 'access' })}` },
      payload: { email: null },
    });

    expect(res.statusCode, res.body).toBe(200);
    const stored = await db.patient.findUniqueOrThrow({ where: { id: patient.id } });
    expect(stored.email).toBeNull();
    expect(stored.phone).toBe('+15555550199');
  });
});
