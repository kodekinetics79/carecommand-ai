import 'dotenv/config';

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../workers/queues', () => ({
  redisConnection: {}, autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined, complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined, campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { PLANS } = await import('../modules/subscriptions/catalog');
const { env } = await import('../config/env');

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Insurance status safety', slug: `insurance-status-${tenantId.slice(0, 8)}` } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);
  const branch = await db.branch.create({ data: { tenantId, name: 'Main', location: 'Test' } });
  const user = await db.user.create({ data: { tenantId, branchId: branch.id, email: `owner-${tenantId}@test.invalid`, displayName: 'Owner User', role: 'OWNER' } });
  const patient = await db.patient.create({ data: { tenantId, branchId: branch.id, firstName: 'Status', lastName: 'Patient' } });
  const payer = await db.insurancePayer.create({ data: { tenantId, name: 'Status Health', sourceProvider: 'stedi', active: true } });
  const policy = await db.patientInsurancePolicy.create({
    data: { tenantId, branchId: branch.id, patientId: patient.id, payerId: payer.id, planName: 'Status Plan', memberId: 'MEMBER-48291', payerReference: 'MEMBER-48291', verificationStatus: 'needs_review' },
  });
  const startsAt = new Date(Date.now() + 86_400_000);
  const appointment = await db.appointment.create({ data: { tenantId, branchId: branch.id, patientId: patient.id, service: 'Consultation', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), status: 'CONFIRMED', channel: 'EMAIL' } });
  const verification = await db.eligibilityVerification.create({
    data: {
      tenantId, branchId: branch.id, patientId: patient.id, appointmentId: appointment.id, payerId: payer.id, policyId: policy.id,
      providerMode: 'live', coverageStatus: 'uncertain', coverageActive: false, planName: policy.planName, payerName: payer.name,
      copay: 0, deductibleRemaining: 0, coinsurance: 0, eligibilityMessage: 'Needs review', payerReference: policy.memberId, normalizedResponse: {},
    },
  });
  return {
    tenantId, patientId: patient.id, appointmentId: appointment.id, policyId: policy.id, verificationId: verification.id,
    headers: { authorization: `Bearer ${app.jwt.sign({ userId: user.id, tenantId, role: 'OWNER', type: 'access' })}` },
  };
}

beforeAll(async () => {
  app = await buildApp();
  const definition = PLANS.find(plan => plan.key === 'enterprise')!;
  const plan = await db.subscriptionPlan.upsert({
    where: { key: definition.key }, update: {},
    create: { key: definition.key, name: definition.name, description: definition.description, tier: definition.tier },
  });
  for (const feature of definition.features) {
    await db.subscriptionPlanFeature.upsert({
      where: { planId_featureKey: { planId: plan.id, featureKey: feature.featureKey } },
      update: { included: true, limitValue: feature.limitValue, note: feature.note },
      create: { planId: plan.id, featureKey: feature.featureKey, included: true, limitValue: feature.limitValue, note: feature.note },
    });
  }
}, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app?.close();
  await db.$disconnect();
});

describe('manual eligibility status safety', () => {
  it('rejects arbitrary/substrings and applies exact statuses consistently', async () => {
    const f = await fixture();
    const arbitrary = await app.inject({
      method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
      payload: { coverageStatus: 'inactive-but-active' },
    });
    expect(arbitrary.statusCode).toBe(400);
    expect((await db.eligibilityVerification.findUniqueOrThrow({ where: { id: f.verificationId } })).coverageStatus).toBe('uncertain');

    const inactive = await app.inject({
      method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
      payload: { coverageStatus: 'inactive' },
    });
    expect(inactive.statusCode).toBe(200);
    expect(inactive.json()).toMatchObject({ coverageStatus: 'inactive', coverageActive: false });
    expect(await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).toMatchObject({ eligibilityStatus: 'INACTIVE' });
    expect(await db.appointment.findUniqueOrThrow({ where: { id: f.appointmentId } })).toMatchObject({ eligibilityStatus: 'INACTIVE' });
    expect(await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: f.policyId } })).toMatchObject({ verificationStatus: 'inactive' });

    const verified = await app.inject({
      method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
      payload: { coverageStatus: 'verified' },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({ coverageStatus: 'verified', coverageActive: true });
    expect(await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).toMatchObject({ eligibilityStatus: 'ACTIVE' });
  });

  it('masks member identifiers and suppresses legacy member-as-payer references', async () => {
    const f = await fixture();
    const overview = await app.inject({ method: 'GET', url: '/v1/revenue-protection/overview', headers: f.headers });
    expect(overview.statusCode).toBe(200);
    const body = overview.json();
    expect(body.patientInsurancePolicies[0]).toMatchObject({ memberId: '••••8291', payerReference: null });
    expect(body.eligibilityVerifications[0]).toMatchObject({ memberId: '••••8291', payerReference: null });
  });

  it('Control Plane reports configured connectivity without submitting a patient 270', async () => {
    const f = await fixture();
    const previous = {
      provider: env.INSURANCE_PROVIDER, testMode: env.STEDI_TEST_MODE, key: env.STEDI_API_KEY,
      organization: env.STEDI_PROVIDER_ORGANIZATION_NAME, npi: env.STEDI_PROVIDER_NPI,
    };
    env.INSURANCE_PROVIDER = 'stedi';
    env.STEDI_TEST_MODE = false;
    env.STEDI_API_KEY = 'configured-test-key';
    env.STEDI_PROVIDER_ORGANIZATION_NAME = 'Configured Billing Organization';
    env.STEDI_PROVIDER_NPI = '1234567893';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const before = await db.eligibilityVerification.count({ where: { tenantId: f.tenantId } });
    try {
      const response = await app.inject({ method: 'POST', url: '/v1/control-plane/insurance-rails/stedi/test-eligibility', headers: f.headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        status: 'configured', configured: true, verified: false, networkProbe: false,
        patientTransaction: false, coverageStatus: null, coverageActive: null,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await db.eligibilityVerification.count({ where: { tenantId: f.tenantId } })).toBe(before);
    } finally {
      env.INSURANCE_PROVIDER = previous.provider;
      env.STEDI_TEST_MODE = previous.testMode;
      env.STEDI_API_KEY = previous.key;
      env.STEDI_PROVIDER_ORGANIZATION_NAME = previous.organization;
      env.STEDI_PROVIDER_NPI = previous.npi;
    }
  });
});
