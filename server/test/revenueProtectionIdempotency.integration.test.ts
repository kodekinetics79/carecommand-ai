import 'dotenv/config';
// The mock provider is the only one that issues links without a real account.
process.env.PAYMENT_PROVIDER = 'mock';

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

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
const createdTenantIds: string[] = [];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `ri-${id.slice(0, 6)}`, slug: `ri-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe' } });
  const admin = await db.user.create({ data: { tenantId: id, role: 'ADMIN', active: true, email: `ad-${id.slice(0, 8)}@ri.test`, displayName: 'Admin' } });
  return { id, branchId: branch.id, patientId: patient.id, adminId: admin.id };
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const auth = (t: Tenant) => ({ authorization: `Bearer ${app.jwt.sign({ userId: t.adminId, tenantId: t.id, role: 'OWNER', type: 'access' })}`, 'content-type': 'application/json' });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('revenue protection repeat clicks', () => {
  it('converting a leak twice creates one recovery task', async () => {
    const t = await makeTenant();
    const alert = await db.revenueProtectionAlert.create({
      data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, sourceType: 'deposit', severity: 'high', title: 'Leak', description: 'detail', status: 'open', recommendedAction: 'Follow up' },
    });
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'PATCH', url: `/v1/revenue-protection/leaks/${alert.id}/status`, headers: auth(t),
        payload: JSON.stringify({ status: 'task_created', createRecoveryTask: true }),
      });
      expect(res.statusCode).toBe(200);
    }
    expect(await db.staffTask.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('collecting against an existing deposit twice reuses the requirement and the link', async () => {
    const t = await makeTenant();
    const requirement = await db.depositRequirement.create({
      data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, status: 'required', requiredAmount: 75, reason: 'Deposit', mode: 'manual' },
    });
    const send = () => app.inject({
      method: 'POST', url: '/v1/revenue-protection/payment-link', headers: auth(t),
      payload: JSON.stringify({ patientId: t.patientId, amount: 75, reason: 'Deposit', createDepositRequirement: false, depositRequirementId: requirement.id }),
    });
    const first = await send();
    const second = await send();
    expect(first.statusCode).toBeLessThan(300);
    expect(second.statusCode).toBe(200);
    expect(await db.paymentRequest.count({ where: { tenantId: t.id } })).toBe(1);
    expect(await db.depositRequirement.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('two simultaneous requests for one deposit create one link', async () => {
    const t = await makeTenant();
    const requirement = await db.depositRequirement.create({
      data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, status: 'required', requiredAmount: 75, reason: 'Deposit', mode: 'manual' },
    });
    const send = () => app.inject({
      method: 'POST', url: '/v1/revenue-protection/payment-link', headers: auth(t),
      payload: JSON.stringify({ patientId: t.patientId, amount: 75, reason: 'Deposit', createDepositRequirement: false, depositRequirementId: requirement.id }),
    });
    const results = await Promise.all([send(), send(), send()]);
    for (const res of results) expect([200, 201, 409]).toContain(res.statusCode);
    expect(await db.paymentRequest.count({ where: { tenantId: t.id } })).toBe(1);
    expect((await db.depositRequirement.findUniqueOrThrow({ where: { id: requirement.id } })).status).toBe('requested');
  });
});
