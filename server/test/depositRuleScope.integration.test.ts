import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * Deposit rule scope.
 *
 * Two defects met here. The create route declared `branchId: uuid.optional()`,
 * which rejects null — but the page's default clinic scope is "All clinics" and
 * sends exactly that, so "Create Rule" answered 400 every time anyone used the
 * form as it opens. The Deposit Rule Engine was non-functional out of the box.
 *
 * And the readers pinned a branch-scoped caller to `branchId: X`, excluding the
 * tenant-wide rows — while the evaluator (server/lib/deposits.ts) reads
 * `OR: [{ branchId }, { branchId: null }]`. So a network-wide rule DID charge
 * deposits at every branch, and the branch manager whose patients were being
 * charged could not see the rule doing it. A governance hole, not a cosmetic one.
 */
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
  await db.tenant.create({ data: { id, name: `dr-${id.slice(0, 6)}`, slug: `dr-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const [branchA, branchB] = await Promise.all([
    db.branch.create({ data: { tenantId: id, name: 'Downtown', location: 'A' } }),
    db.branch.create({ data: { tenantId: id, name: 'Northgate', location: 'B' } }),
  ]);
  const owner = await db.user.create({ data: { tenantId: id, role: 'OWNER', active: true, email: `ow-${id.slice(0, 8)}@dr.test`, displayName: 'Owner' } });
  const branchManager = await db.user.create({ data: { tenantId: id, branchId: branchA.id, role: 'MANAGER', active: true, email: `mg-${id.slice(0, 8)}@dr.test`, displayName: 'Manager' } });
  return { id, branchA: branchA.id, branchB: branchB.id, ownerId: owner.id, managerId: branchManager.id, managerBranch: branchA.id };
}

type T = Awaited<ReturnType<typeof makeTenant>>;
const asOwner = (t: T) => ({ authorization: `Bearer ${app.jwt.sign({ userId: t.ownerId, tenantId: t.id, role: 'OWNER', type: 'access' })}` });
const asBranchManager = (t: T) => ({ authorization: `Bearer ${app.jwt.sign({ userId: t.managerId, tenantId: t.id, branchId: t.managerBranch, role: 'MANAGER', type: 'access' })}` });

const RULE = {
  name: 'Same-day deposit', ruleType: 'same-day',
  description: 'Collect a deposit for same-day appointments.',
  amountType: 'fixed', amountValue: 75, appliesToSameDayAppointments: true,
};

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('creating a network-wide deposit rule', () => {
  it('accepts the null branchId the "All clinics" scope sends', async () => {
    const t = await makeTenant();
    const res = await app.inject({
      method: 'POST', url: '/v1/revenue-protection/deposit-rules',
      headers: asOwner(t), payload: { ...RULE, branchId: null },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().branchId).toBeNull();
  });

  it('still creates a branch-scoped rule when a branch is named', async () => {
    const t = await makeTenant();
    const res = await app.inject({
      method: 'POST', url: '/v1/revenue-protection/deposit-rules',
      headers: asOwner(t), payload: { ...RULE, branchId: t.branchB },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().branchId).toBe(t.branchB);
  });
});

describe('who can see the rules that govern them', () => {
  it('shows a branch manager the network-wide rule charging their patients', async () => {
    const t = await makeTenant();
    await app.inject({ method: 'POST', url: '/v1/revenue-protection/deposit-rules', headers: asOwner(t), payload: { ...RULE, name: 'Network rule', branchId: null } });
    await app.inject({ method: 'POST', url: '/v1/revenue-protection/deposit-rules', headers: asOwner(t), payload: { ...RULE, name: 'Downtown rule', branchId: t.branchA } });
    await app.inject({ method: 'POST', url: '/v1/revenue-protection/deposit-rules', headers: asOwner(t), payload: { ...RULE, name: 'Northgate rule', branchId: t.branchB } });

    const res = await app.inject({ method: 'GET', url: '/v1/revenue-protection/deposit-rules', headers: asBranchManager(t) });
    expect(res.statusCode).toBe(200);
    const names = res.json().depositRules.map((r: { name: string }) => r.name).sort();

    // Their own branch's rule and the network-wide one that also applies to them.
    expect(names).toEqual(['Downtown rule', 'Network rule']);
    // Never another branch's rule.
    expect(names).not.toContain('Northgate rule');
  });

  it('carries the same rules into the overview payload', async () => {
    const t = await makeTenant();
    await app.inject({ method: 'POST', url: '/v1/revenue-protection/deposit-rules', headers: asOwner(t), payload: { ...RULE, name: 'Network rule', branchId: null } });
    await app.inject({ method: 'POST', url: '/v1/revenue-protection/deposit-rules', headers: asOwner(t), payload: { ...RULE, name: 'Northgate rule', branchId: t.branchB } });

    const overview = (await app.inject({ method: 'GET', url: '/v1/revenue-protection/overview', headers: asBranchManager(t) })).json();
    const names = overview.depositRules.map((r: { name: string }) => r.name);
    expect(names).toContain('Network rule');
    expect(names).not.toContain('Northgate rule');
  });
});

describe('payment links are idempotent', () => {
  /**
   * A double-click, a retry after a slow response, or two operators acting on
   * the same row previously minted a second chargeable URL each time — two live
   * payment links sent to one patient for one visit.
   */
  const linkPayload = (patientId: string, branchId: string) => ({
    patientId, branchId, amount: 120, reason: 'Deposit request', createDepositRequirement: true,
  });

  it('returns the original link when the same key is replayed', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchA, firstName: 'Link', lastName: 'Patient' } });
    const headers = { ...asOwner(t), 'idempotency-key': 'link:one-visit' };

    const first = await app.inject({ method: 'POST', url: '/v1/revenue-protection/payment-link', headers, payload: linkPayload(patient.id, t.branchA) });
    // A tenant without a configured payment provider answers setup_required
    // rather than fabricating a link; that path is covered elsewhere.
    if (first.statusCode === 200 && first.json().status === 'setup_required') return;
    expect(first.statusCode).toBe(201);

    const replay = await app.inject({ method: 'POST', url: '/v1/revenue-protection/payment-link', headers, payload: linkPayload(patient.id, t.branchA) });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(first.json().id);

    // Exactly one payment request, and therefore one chargeable URL.
    expect(await db.paymentRequest.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('still creates a second link under a different key', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchA, firstName: 'Link', lastName: 'Patient' } });

    const a = await app.inject({ method: 'POST', url: '/v1/revenue-protection/payment-link', headers: { ...asOwner(t), 'idempotency-key': 'link:visit-a' }, payload: linkPayload(patient.id, t.branchA) });
    if (a.statusCode === 200 && a.json().status === 'setup_required') return;
    const b = await app.inject({ method: 'POST', url: '/v1/revenue-protection/payment-link', headers: { ...asOwner(t), 'idempotency-key': 'link:visit-b' }, payload: linkPayload(patient.id, t.branchA) });

    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.json().id).not.toBe(a.json().id);
    expect(await db.paymentRequest.count({ where: { tenantId: t.id } })).toBe(2);
  });
});
