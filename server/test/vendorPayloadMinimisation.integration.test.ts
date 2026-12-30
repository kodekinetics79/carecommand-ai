import 'dotenv/config';

// What leaves the building. Stripe needs an amount and our own ids, never a
// patient's name or free text. Stedi needs the patient's real identity and the
// clinic's real identifiers, or nothing at all: a placeholder date of birth,
// provider number or service code asks the payer about somebody else.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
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
const { env } = await import('../config/env');
const { encryptSecret } = await import('../lib/security');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { signPlatformToken } = await import('../lib/platformAuth');
const { StediEligibilityProvider, StripePaymentProvider } = await import('../modules/revenue-protection');

let app: FastifyInstance;
const createdTenantIds: string[] = [];
const createdOperatorIds: string[] = [];
const original = {
  INSURANCE_PROVIDER: env.INSURANCE_PROVIDER,
  STEDI_API_KEY: env.STEDI_API_KEY,
  STEDI_TEST_MODE: env.STEDI_TEST_MODE,
  STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY,
};

beforeAll(async () => {
  app = await buildApp();
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(env, original);
});

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  for (const id of createdOperatorIds) await db.platformUser.delete({ where: { id } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});

function stubFetch(payload: unknown) {
  const fetchMock = vi.fn<typeof fetch>(async () =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const sentBody = (fetchMock: ReturnType<typeof stubFetch>) => String(fetchMock.mock.calls[0][1]?.body);

// ---------------------------------------------------------------------------
// Stripe
// ---------------------------------------------------------------------------
describe('Stripe checkout carries no patient name or free text', () => {
  const input = {
    tenantId: randomUUID(),
    branchId: randomUUID(),
    amount: 45.5,
    reason: 'Anxiety therapy copay for Avery',
    patient: {
      id: randomUUID(), firstName: 'Avery', lastName: 'Quillfeather', branchId: randomUUID(),
      lifecycleStage: 'ACTIVE', churnRisk: 0, outstandingBalance: 0, lifetimeValue: 0,
    },
  };

  it.each(['createPaymentRequest', 'createPaymentLink'] as const)('%s', async method => {
    env.STRIPE_SECRET_KEY = 'sk_test_synthetic_not_a_real_secret';
    const fetchMock = stubFetch({ id: 'cs_test_synthetic', url: 'https://checkout.stripe.test/s' });

    await new StripePaymentProvider()[method](input);

    const params = new URLSearchParams(sentBody(fetchMock));
    const everything = [...params.entries()].flat().join(' ');
    expect(everything).not.toMatch(/Avery|Quillfeather|Anxiety|therapy/i);
    expect(params.get('line_items[0][price_data][product_data][name]')).toBe('CareCommand payment');
    expect(params.has('line_items[0][price_data][product_data][description]')).toBe(false);
    expect(params.has('metadata[reason]')).toBe(false);
    // Reconciliation still works: our own ids and the amount are unchanged.
    expect(params.get('metadata[tenantId]')).toBe(input.tenantId);
    expect(params.get('metadata[branchId]')).toBe(input.branchId);
    expect(params.get('line_items[0][price_data][unit_amount]')).toBe('4550');
    if (method === 'createPaymentRequest') expect(params.get('client_reference_id')).toBe(input.patient.id);
  });
});

// ---------------------------------------------------------------------------
// Stedi
// ---------------------------------------------------------------------------
type ClinicOptions = {
  dateOfBirth?: Date | null;
  config?: Record<string, string> | null;
  tradingPartnerServiceId?: string | null;
  legalName?: string | null;
};

async function makeClinic(options: ClinicOptions = {}) {
  const {
    dateOfBirth = new Date('1990-03-14T00:00:00.000Z'),
    config = { npi: '1234567893', organizationName: 'Northside Family Practice' },
    tradingPartnerServiceId = '60054',
    legalName = null,
  } = options;
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `vpm-${id.slice(0, 6)}`, slug: `vpm-${id.slice(0, 8)}`, legalName } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const owner = await db.user.create({ data: { tenantId: id, role: 'OWNER', active: true, email: `own-${id.slice(0, 8)}@vpm.test`, displayName: 'Owner' } });
  const patient = await db.patient.create({
    data: { tenantId: id, branchId: branch.id, firstName: 'Avery', lastName: 'Quillfeather', lifecycleStage: 'ACTIVE', dateOfBirth },
  });
  const payer = await db.insurancePayer.create({ data: { tenantId: id, name: 'Aetna', tradingPartnerServiceId } });
  const policy = await db.patientInsurancePolicy.create({
    data: { tenantId: id, branchId: branch.id, patientId: patient.id, payerId: payer.id, planName: 'PPO', memberId: 'W123456789', coverageOrder: 1 },
  });
  await db.insuranceProvider.create({
    data: {
      tenantId: id, providerKey: 'stedi', displayName: 'Stedi', mode: 'production', status: 'ACTIVE',
      encryptedConfig: config ? encryptSecret(JSON.stringify(config)) : null,
    },
  });
  const token = app.jwt.sign({ userId: owner.id, tenantId: id, role: 'OWNER', type: 'access' });
  return { id, branchId: branch.id, patientId: patient.id, payerId: payer.id, policyId: policy.id, headers: { authorization: `Bearer ${token}` } };
}

type Clinic = Awaited<ReturnType<typeof makeClinic>>;

function goLive() {
  Object.assign(env, { INSURANCE_PROVIDER: 'stedi', STEDI_API_KEY: 'stedi_test_synthetic_not_a_real_secret', STEDI_TEST_MODE: false });
}

const routes = {
  'revenue protection': (clinic: Clinic) => app.inject({
    method: 'POST', url: '/v1/revenue-protection/eligibility/check',
    headers: { ...clinic.headers, 'idempotency-key': randomUUID() },
    payload: { patientId: clinic.patientId },
  }),
  insurance: (clinic: Clinic) => app.inject({
    method: 'POST', url: '/v1/insurance/eligibility/check',
    headers: { ...clinic.headers, 'idempotency-key': randomUUID() },
    payload: { patientId: clinic.patientId, payerName: 'Aetna', memberId: 'W123456789', policyId: clinic.policyId },
  }),
};

const PAYER_RESPONSE = { benefitsInformation: [{ coverageStatus: 'active', copay: 20, deductibleRemaining: 100, coinsurance: 0.1 }] };

describe.each(Object.entries(routes))('Stedi eligibility via the %s route', (name, check) => {
  it('sends the patient\'s real identity and the clinic\'s own identifiers', async () => {
    goLive();
    const clinic = await makeClinic();
    const fetchMock = stubFetch(PAYER_RESPONSE);

    const response = await check(clinic);

    expect([200, 201], response.body).toContain(response.statusCode);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(sentBody(fetchMock));
    expect(body.subscriber).toEqual({ firstName: 'Avery', lastName: 'Quillfeather', dateOfBirth: '19900314', memberId: 'W123456789' });
    expect(body.provider).toEqual({ organizationName: 'Northside Family Practice', npi: '1234567893' });
    expect(body.tradingPartnerServiceId).toBe('60054');
    expect(body.encounter).toEqual({ serviceTypeCodes: ['30'] });
    expect(body.externalPatientId).toBe(clinic.patientId);
  });

  it.each([
    ['patient.dateOfBirth', 'patient date of birth', { dateOfBirth: null }],
    ['clinic.npi', 'clinic NPI', { config: null }],
    ['clinic.organizationName', 'clinic organisation name', { config: { npi: '1234567893' } }],
    ['payer.tradingPartnerServiceId', 'payer ID', { tradingPartnerServiceId: null }],
  ] as [string, string, ClinicOptions][])('sends nothing and says so when %s is missing', async (field, label, options) => {
    goLive();
    const clinic = await makeClinic(options);
    const fetchMock = stubFetch(PAYER_RESPONSE);

    const response = await check(clinic);

    // Each route keeps its own existing way of saying "something must be set up first".
    if (name === 'insurance') {
      expect(response.statusCode, response.body).toBe(400);
    } else {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ status: 'setup_required', setupRequired: true, provider: 'stedi' });
      expect(response.json().missing).toContain(field);
    }
    expect(response.json().message).toContain(label);
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing was sent, so nothing may be left waiting for reconciliation or recorded as a payer answer.
    expect(await db.eligibilityExecution.count({ where: { tenantId: clinic.id } })).toBe(0);
    expect(await db.eligibilityVerification.count({ where: { tenantId: clinic.id } })).toBe(0);
  });
});

describe('Stedi clinic values and direct callers', () => {
  it('uses the configured service type code, and the clinic\'s legal name when no organisation name is set', async () => {
    goLive();
    const clinic = await makeClinic({ config: { npi: '1234567893', serviceTypeCode: '98' }, legalName: 'Northside Family Practice LLC' });
    const fetchMock = stubFetch(PAYER_RESPONSE);

    const response = await routes['revenue protection'](clinic);

    expect(response.statusCode, response.body).toBe(200);
    const body = JSON.parse(sentBody(fetchMock));
    expect(body.provider.organizationName).toBe('Northside Family Practice LLC');
    expect(body.encounter).toEqual({ serviceTypeCodes: ['98'] });
  });

  it('a caller with no patient gets an error, not an invented patient', async () => {
    goLive();
    const clinic = await makeClinic();
    const fetchMock = stubFetch(PAYER_RESPONSE);

    await expect(new StediEligibilityProvider().runEligibilityCheck({ tenantId: clinic.id, branchId: clinic.branchId }))
      .rejects.toThrow(/patient\.firstName/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends no patient data in sandbox test mode either, unless it is complete', async () => {
    goLive();
    env.STEDI_TEST_MODE = true;
    const clinic = await makeClinic({ dateOfBirth: null });
    const fetchMock = stubFetch(PAYER_RESPONSE);

    const response = await routes['revenue protection'](clinic);

    expect(response.json()).toMatchObject({ status: 'setup_required' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Platform console
// ---------------------------------------------------------------------------
describe('platform console Stedi test button', () => {
  it('reports that it needs a patient and sends nothing for a live clinic', async () => {
    const clinic = await makeClinic();
    const operatorId = randomUUID();
    await db.platformUser.create({
      data: {
        id: operatorId, email: `op-${operatorId.slice(0, 8)}@vpm.test`, name: 'Operator',
        passwordHash: 'unused', role: 'PLATFORM_ADMIN', status: 'active',
      },
    });
    createdOperatorIds.push(operatorId);
    goLive();
    const fetchMock = stubFetch({ benefitsInformation: [{ code: '1' }] });

    const response = await app.inject({
      method: 'POST',
      url: `/v1/platform/tenants/${clinic.id}/insurance-rails/stedi/test-eligibility`,
      headers: { authorization: `Bearer ${signPlatformToken(app, { id: operatorId, role: 'PLATFORM_ADMIN' })}` },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'needs_patient', configured: true, coverageStatus: null });
    expect(response.json().message).toMatch(/nothing was sent/i);
    const run = await db.integrationRunLog.findFirstOrThrow({ where: { tenantId: clinic.id, operation: 'test-eligibility' } });
    expect(run.status).toBe('needs_patient');
    expect(run.requestSummary).toMatchObject({ patientId: null });
  });
});
