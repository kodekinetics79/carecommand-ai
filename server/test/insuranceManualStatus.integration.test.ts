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
const { computeDenialRisk } = await import('../lib/insuranceIntelligence');

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture(options: { verificationId?: string; checkedAt?: Date; createdAt?: Date } = {}) {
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
    data: { tenantId, branchId: branch.id, patientId: patient.id, payerId: payer.id, planName: 'Status Plan', memberId: 'MEMBER-48291', payerReference: 'member 48.291', verificationStatus: 'needs_review' },
  });
  const startsAt = new Date(Date.now() + 86_400_000);
  const appointment = await db.appointment.create({ data: { tenantId, branchId: branch.id, patientId: patient.id, service: 'Consultation', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), status: 'CONFIRMED', channel: 'EMAIL' } });
  const verification = await db.eligibilityVerification.create({
    data: {
      id: options.verificationId,
      tenantId, branchId: branch.id, patientId: patient.id, appointmentId: appointment.id, payerId: payer.id, policyId: policy.id,
      providerMode: 'live', decisionSource: 'payer_live', coverageStatus: 'uncertain', coverageActive: false, planName: policy.planName, payerName: payer.name,
      copay: 0, deductibleRemaining: 0, coinsurance: 0, eligibilityMessage: 'Needs review', payerReference: 'member 48.291', normalizedResponse: {},
      checkedAt: options.checkedAt,
      createdAt: options.createdAt,
      updatedAt: options.createdAt,
    },
  });
  return {
    tenantId, adminId: user.id, patientId: patient.id, appointmentId: appointment.id, policyId: policy.id, verificationId: verification.id,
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
    expect(inactive.json()).toMatchObject({
      coverageStatus: 'inactive', coverageActive: false, source: 'manual', reviewedBy: expect.any(String),
      reviewedAt: expect.any(String), expiresAt: expect.any(String),
    });
    const manuallyInactive = await db.eligibilityVerification.findUniqueOrThrow({ where: { id: f.verificationId } });
    expect(manuallyInactive).toMatchObject({ providerMode: 'manual' });
    expect(manuallyInactive.normalizedResponse).toMatchObject({ manualOverride: {
      status: 'inactive', source: 'manual', reviewedByUserId: expect.any(String), reviewedAt: expect.any(String),
    } });
    expect(await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).toMatchObject({ eligibilityStatus: 'INACTIVE', eligibilityLastVerifiedAt: expect.any(Date) });
    expect(await db.appointment.findUniqueOrThrow({ where: { id: f.appointmentId } })).toMatchObject({ eligibilityStatus: 'INACTIVE', eligibilityLastVerifiedAt: expect.any(Date) });
    expect(await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: f.policyId } })).toMatchObject({ verificationStatus: 'inactive', verifiedAt: expect.any(Date) });

    const verified = await app.inject({
      method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
      payload: { coverageStatus: 'verified' },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({ coverageStatus: 'verified', coverageActive: true });
    expect(await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).toMatchObject({ eligibilityStatus: 'ACTIVE' });
    const audits = await db.auditEvent.findMany({ where: { tenantId: f.tenantId, resourceId: f.verificationId, action: 'eligibility.status.updated' }, orderBy: { occurredAt: 'asc' } });
    expect(audits).toHaveLength(2);
    expect(audits.map(row => row.metadata)).toEqual([
      expect.objectContaining({ previousStatus: 'uncertain', coverageStatus: 'inactive', source: 'manual' }),
      expect.objectContaining({ previousStatus: 'inactive', coverageStatus: 'verified', source: 'manual' }),
    ]);
  });

  it('masks member identifiers and suppresses legacy member-as-payer references', async () => {
    const f = await fixture();
    const overview = await app.inject({ method: 'GET', url: '/v1/revenue-protection/overview', headers: f.headers });
    expect(overview.statusCode).toBe(200);
    const body = overview.json();
    expect(body.patientInsurancePolicies[0]).toMatchObject({ memberId: '••••8291', payerReference: null });
    expect(body.eligibilityVerifications[0]).toMatchObject({ memberId: '••••8291', payerReference: null });

    const profile = await app.inject({ method: 'GET', url: `/v1/patients/${f.patientId}`, headers: f.headers });
    expect(profile.statusCode).toBe(200);
    const profileBody = profile.json();
    expect(profileBody.patientInsurancePolicies[0]).toMatchObject({ memberId: '••••8291', payerReference: null });
    expect(profileBody.eligibilityVerifications[0].policy).toMatchObject({ memberId: '••••8291' });
    expect(profileBody.eligibilityVerifications[0].payerReference).toBeNull();
    expect(profile.body).not.toContain('MEMBER-48291');
    expect(profileBody.eligibilityVerifications[0]).not.toHaveProperty('rawResponse');
    expect(profileBody.eligibilityVerifications[0]).not.toHaveProperty('normalizedResponse');
  });

  it('rolls back verification, patient, appointment, and policy state when mandatory audit insertion fails', async () => {
    const f = await fixture();
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_insurance_audit_fail_${suffix}`;
    const triggerName = `${functionName}_trg`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${f.tenantId}'::uuid AND NEW.action = 'eligibility.status.updated' THEN
          RAISE EXCEPTION 'injected eligibility audit failure';
        END IF;
        RETURN NEW;
      END $fn$
    `);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
    try {
      const response = await app.inject({
        method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
        payload: { coverageStatus: 'verified' },
      });
      expect(response.statusCode).toBe(500);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
    }
    expect(await db.eligibilityVerification.findUniqueOrThrow({ where: { id: f.verificationId } })).toMatchObject({ coverageStatus: 'uncertain', coverageActive: false, providerMode: 'live' });
    expect((await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).eligibilityStatus).toBeNull();
    expect((await db.appointment.findUniqueOrThrow({ where: { id: f.appointmentId } })).eligibilityStatus).toBeNull();
    expect(await db.patientInsurancePolicy.findUniqueOrThrow({ where: { id: f.policyId } })).toMatchObject({ verificationStatus: 'needs_review' });
    expect(await db.auditEvent.count({ where: { tenantId: f.tenantId, resourceId: f.verificationId, action: 'eligibility.status.updated' } })).toBe(0);
  });

  it('rejects an older verification when checkedAt ties, using creation time rather than UUID order', async () => {
    const checkedAt = new Date('2026-07-30T12:00:00.000Z');
    const oldCreatedAt = new Date('2026-07-30T12:01:00.000Z');
    const oldId = `ffffffff-ffff-4fff-8fff-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const newerId = `00000000-0000-4000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    expect(oldId.localeCompare(newerId)).toBeGreaterThan(0);
    const f = await fixture({ verificationId: oldId, checkedAt, createdAt: oldCreatedAt });
    await db.eligibilityVerification.create({
      data: {
        id: newerId,
        tenantId: f.tenantId,
        branchId: (await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).branchId,
        patientId: f.patientId,
        appointmentId: f.appointmentId,
        policyId: f.policyId,
        providerMode: 'live', decisionSource: 'payer_live', coverageStatus: 'inactive', coverageActive: false,
        checkedAt, expiresAt: new Date(checkedAt.getTime() + 30 * 86_400_000),
        createdAt: new Date(oldCreatedAt.getTime() + 1_000),
        updatedAt: new Date(oldCreatedAt.getTime() + 1_000),
        planName: 'Status Plan', payerName: 'Status Health', eligibilityMessage: 'Newer payer result', normalizedResponse: {},
      },
    });
    const projected = await app.inject({
      method: 'GET', url: `/v1/revenue-protection/eligibility?patientId=${f.patientId}`, headers: f.headers,
    });
    expect(projected.statusCode).toBe(200);
    expect(projected.json().eligibilityVerifications[0].id).toBe(newerId);
    const response = await app.inject({
      method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
      payload: { coverageStatus: 'verified' },
    });
    expect(response.statusCode).toBe(409);
    expect(await db.eligibilityVerification.findUniqueOrThrow({ where: { id: f.verificationId } })).toMatchObject({ coverageStatus: 'uncertain', coverageActive: false });
    expect((await db.patient.findUniqueOrThrow({ where: { id: f.patientId } })).eligibilityStatus).toBeNull();
  });

  it('allows exactly one winner for concurrent manual decisions and audits only the committed winner', async () => {
    const f = await fixture();
    const [verified, inactive] = await Promise.all([
      app.inject({
        method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
        payload: { coverageStatus: 'verified' },
      }),
      app.inject({
        method: 'PATCH', url: `/v1/revenue-protection/eligibility/${f.verificationId}/status`, headers: f.headers,
        payload: { coverageStatus: 'inactive' },
      }),
    ]);
    expect([verified.statusCode, inactive.statusCode].sort()).toEqual([200, 409]);
    const row = await db.eligibilityVerification.findUniqueOrThrow({ where: { id: f.verificationId } });
    expect(row.coverageStatus).toBe(verified.statusCode === 200 ? 'verified' : 'inactive');
    expect(await db.auditEvent.count({ where: {
      tenantId: f.tenantId, resourceId: f.verificationId, action: 'eligibility.status.updated',
    } })).toBe(1);
  });

  it('denial risk treats a manual decision as expired from reviewedAt, not a newer checkedAt', async () => {
    const f = await fixture();
    const reviewedAt = new Date(Date.now() - 31 * 86_400_000);
    await db.eligibilityVerification.update({ where: { id: f.verificationId }, data: {
      providerMode: 'manual', coverageStatus: 'verified', coverageActive: true,
      decisionSource: 'manual', reviewedAt, reviewedByUserId: f.adminId,
      expiresAt: new Date(reviewedAt.getTime() + 30 * 86_400_000),
      checkedAt: new Date(),
      normalizedResponse: { manualOverride: { reviewedAt: reviewedAt.toISOString(), reviewedByUserId: f.adminId, source: 'manual' } },
    } });
    const assessment = await computeDenialRisk({ tenantId: f.tenantId, appointmentId: f.appointmentId });
    expect(assessment).toMatchObject({ eligibilityStatus: 'needs_review', estimatedPatientResponsibility: null });
    expect(assessment.reasons).toContain('eligibility_expired');
    expect(assessment.allowedActions).toContain('run_eligibility_check');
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
