import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * A simulated eligibility response may never become coverage state.
 *
 * The sandbox adapter derives copay, deductible and coinsurance from
 * sha256(memberId) — server/lib/connectedCare/eligibilityService.ts. Those
 * invented benefits were written straight through to
 * PatientInsurancePolicy.verificationStatus='verified' and
 * Patient.eligibilityStatus='ACTIVE', which permanently satisfied the self-book
 * eligibility gate and inflated the "Policies Checked" KPI. A real patient could
 * book against a coverage decision nobody had made.
 *
 * The verification row is still written, carrying decisionSource='SIMULATED', so
 * the history shows the check happened. Only the durable state is withheld.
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
const { unmetPreVisitRequirements } = await import('../lib/scheduling');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `sim-${id.slice(0, 6)}`, slug: `sim-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Sim', lastName: 'Patient' } });
  const payer = await db.insurancePayer.create({ data: { tenantId: id, name: 'Sandbox Payer', sourceProvider: 'stedi' } });
  const policy = await db.patientInsurancePolicy.create({ data: {
    tenantId: id, branchId: branch.id, patientId: patient.id, payerId: payer.id,
    planName: 'Sandbox PPO', memberId: 'SIM-MEMBER-4321', coverageOrder: 1,
  } });
  const owner = await db.user.create({ data: { tenantId: id, role: 'OWNER', active: true, email: `ow-${id.slice(0, 8)}@sim.test`, displayName: 'Owner' } });
  return { id, branchId: branch.id, patientId: patient.id, payerId: payer.id, policyId: policy.id, ownerId: owner.id };
}

type T = Awaited<ReturnType<typeof makeTenant>>;
const auth = (t: T) => ({ authorization: `Bearer ${app.jwt.sign({ userId: t.ownerId, tenantId: t.id, role: 'OWNER', type: 'access' })}` });

/** Writes a SIMULATED verification exactly as a sandbox run would leave it. */
async function simulatedVerification(t: T, coverageActive = true) {
  return db.eligibilityVerification.create({ data: {
    tenantId: t.id, branchId: t.branchId, patientId: t.patientId, payerId: t.payerId, policyId: t.policyId,
    providerMode: 'sandbox', coverageStatus: 'active', coverageActive,
    planName: 'Sandbox PPO', payerName: 'Sandbox Payer',
    copay: 25, deductibleRemaining: 400, coinsurance: 20,
    eligibilityMessage: 'Sandbox response.', decisionSource: 'SIMULATED', checkedAt: new Date(),
    normalizedResponse: { status: 'ACTIVE', simulated: true },
  } });
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('a simulated result is not coverage', () => {
  it('does not open the self-book eligibility gate', async () => {
    const t = await makeTenant();
    const policy = { requireEligibilityForSelfBook: true, requireIntakeForSelfBook: false } as Parameters<typeof unmetPreVisitRequirements>[2];

    await simulatedVerification(t);
    // The hash-derived response must leave the requirement unmet.
    expect(await unmetPreVisitRequirements(t.id, t.patientId, policy, db)).toContain('eligibility');

    // A genuine payer response does open it.
    await db.eligibilityVerification.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, payerId: t.payerId, policyId: t.policyId,
      providerMode: 'live', coverageStatus: 'active', coverageActive: true,
      planName: 'Real PPO', payerName: 'Sandbox Payer',
      copay: 25, deductibleRemaining: 400, coinsurance: 20,
      eligibilityMessage: 'Payer response.', decisionSource: 'PAYER_RESPONSE', checkedAt: new Date(),
      normalizedResponse: { status: 'ACTIVE', simulated: false },
    } });
    expect(await unmetPreVisitRequirements(t.id, t.patientId, policy, db)).not.toContain('eligibility');
  });

  it('does not count toward the verified-policies KPI', async () => {
    const t = await makeTenant();
    await simulatedVerification(t);

    const res = await app.inject({ method: 'GET', url: '/v1/insurance/overview', headers: auth(t) });
    expect(res.statusCode).toBe(200);
    // The policy row was never promoted, so the KPI still reports nothing checked.
    expect(res.json().summary.verifiedPolicies).toBe(0);
    expect(res.json().summary.verifiedPct).toBe(0);

    const policy = await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: t.policyId } });
    expect(policy.verificationStatus).not.toBe('verified');
    const patient = await db.patient.findUniqueOrThrow({ where: { id: t.patientId } });
    expect(patient.eligibilityStatus).not.toBe('ACTIVE');
  });

  it('still records that the check happened, with its provenance', async () => {
    const t = await makeTenant();
    const created = await simulatedVerification(t);
    const stored = await db.eligibilityVerification.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.decisionSource).toBe('SIMULATED');
    expect(stored.providerMode).toBe('sandbox');
  });
});
