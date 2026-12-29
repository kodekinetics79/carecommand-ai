import 'dotenv/config';

// Each clinic takes payments with its own settings. The platform's Stripe key
// is never used for a clinic's money.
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
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { signPlatformToken } = await import('../lib/platformAuth');
const { connectStripe, connectLink } = await import('./helpers/clinicPayments');

let app: FastifyInstance;
const createdTenantIds: string[] = [];
const createdOperatorIds: string[] = [];
const original = { PAYMENT_PROVIDER: env.PAYMENT_PROVIDER, STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY };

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

/** A deployment set to Stripe with a platform key: the key must go unused. */
function platformStripe() {
  Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_platform_key' });
}

function stubStripe() {
  let n = 0;
  const fetchMock = vi.fn<typeof fetch>(async () => {
    n += 1;
    const id = `plink_${randomUUID().slice(0, 8)}${n}`;
    return new Response(JSON.stringify({ id, url: `https://buy.stripe.test/${id}`, active: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const authorizationOf = (call: Parameters<typeof fetch>) => (call[1]?.headers as Record<string, string>).Authorization;

async function makeClinic() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `cp-${id.slice(0, 6)}`, slug: `cp-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Sam', lastName: 'Rivera', lifecycleStage: 'ACTIVE' } });

  const headersFor = async (role: 'OWNER' | 'FRONT_DESK') => {
    const user = await db.user.create({ data: { tenantId: id, branchId: branch.id, role, active: true, email: `${role}-${randomUUID().slice(0, 8)}@cp.test`, displayName: role } });
    return { authorization: `Bearer ${app.jwt.sign({ userId: user.id, tenantId: id, role, type: 'access' })}` };
  };
  const owner = await headersFor('OWNER');

  const createLink = (headers = owner) => app.inject({
    method: 'POST', url: '/v1/revenue-protection/payment-link', headers,
    payload: { patientId: patient.id, amount: 40, reason: 'Visit deposit' },
  });

  /** A booked appointment with a deposit rule, for the appointment checkout path. */
  const bookWithDeposit = async () => {
    await db.depositRule.create({ data: { tenantId: id, name: 'Deposit', ruleType: 'general', description: 'All visits', amountType: 'fixed', amountValue: 25 } });
    const startsAt = new Date(Date.now() + 3 * 86_400_000);
    return db.appointment.create({ data: { tenantId: id, branchId: branch.id, patientId: patient.id, service: 'Consult', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), channel: 'SMS', value: 100 } });
  };

  return { id, branchId: branch.id, patientId: patient.id, owner, headersFor, createLink, bookWithDeposit };
}

describe('each clinic uses its own payment settings', () => {
  it("creates clinic A's links with A's key and B's with B's", async () => {
    platformStripe();
    const [a, b] = [await makeClinic(), await makeClinic()];
    const connectionA = await connectStripe(a.id, { secretKey: 'sk_test_clinic_a', webhookSecret: 'whsec_a' });
    await connectStripe(b.id, { secretKey: 'sk_test_clinic_b', webhookSecret: 'whsec_b' });
    const fetchMock = stubStripe();

    const first = await a.createLink();
    const second = await b.createLink();

    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(fetchMock.mock.calls.map(authorizationOf)).toEqual(['Bearer sk_test_clinic_a', 'Bearer sk_test_clinic_b']);
    const row = await db.paymentRequest.findUniqueOrThrow({ where: { id: first.json().id } });
    expect(row.paymentProviderConnectionId).toBe(connectionA.id);
  });

  it('tags a checkout session\'s charge with the clinic, so an early refund can be recognised', async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectStripe(clinic.id, { secretKey: 'sk_test_clinic_tag', webhookSecret: 'whsec_tag' });
    const fetchMock = stubStripe();

    const res = await app.inject({ method: 'POST', url: '/v1/revenue-protection/payment/request', headers: clinic.owner, payload: { patientId: clinic.patientId, amount: 40, reason: 'Visit deposit' } });

    expect(res.statusCode).toBe(201);
    const sent = new URLSearchParams(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent.get('payment_intent_data[metadata][carecommandClinicId]')).toBe(clinic.id);
  });

  it('tags a payment link\'s charge with the clinic and lets it be paid once', async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectStripe(clinic.id, { secretKey: 'sk_test_clinic_plink', webhookSecret: 'whsec_plink' });
    const fetchMock = stubStripe();

    const res = await clinic.createLink();

    expect(res.statusCode).toBe(201);
    const sent = new URLSearchParams(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent.get('payment_intent_data[metadata][carecommandClinicId]')).toBe(clinic.id);
    expect(sent.get('restrictions[completed_sessions][limit]')).toBe('1');
  });

  it('does not fall back to demo payments when a clinic\'s settings are turned off', async () => {
    Object.assign(env, { PAYMENT_PROVIDER: 'mock' });
    const clinic = await makeClinic();
    await connectStripe(clinic.id, { secretKey: 'sk_test_clinic_off', webhookSecret: 'whsec_off', status: 'disabled' });

    const res = await clinic.createLink();

    expect(res.json()).toMatchObject({ status: 'setup_required' });
  });

  it('uses the clinic key for the appointment deposit link', async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectStripe(clinic.id, { secretKey: 'sk_test_clinic_appt', webhookSecret: 'whsec_appt' });
    const appointment = await clinic.bookWithDeposit();
    const fetchMock = stubStripe();

    const res = await app.inject({ method: 'POST', url: `/v1/payments/appointments/${appointment.id}/payment-link`, headers: clinic.owner });

    expect(res.json().status).toBe('link_created');
    expect(fetchMock.mock.calls.map(authorizationOf)).toEqual(['Bearer sk_test_clinic_appt']);
  });

  it('sends nothing for a clinic with no settings, even with a platform key', async () => {
    platformStripe();
    const clinic = await makeClinic();
    const appointment = await clinic.bookWithDeposit();
    const fetchMock = stubStripe();

    const link = await clinic.createLink();
    const request = await app.inject({ method: 'POST', url: '/v1/revenue-protection/payment/request', headers: clinic.owner, payload: { patientId: clinic.patientId, amount: 40, reason: 'Visit deposit' } });
    const deposit = await app.inject({ method: 'POST', url: `/v1/payments/appointments/${appointment.id}/payment-link`, headers: clinic.owner });

    for (const res of [link, request, deposit]) expect(res.json()).toMatchObject({ status: 'setup_required', setupRequired: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await db.paymentRequest.count({ where: { tenantId: clinic.id } })).toBe(0);
  });

  it('treats a stored secret that cannot be read as not set up', async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectStripe(clinic.id, { secretKey: 'sk_test_clinic_broken', webhookSecret: 'whsec_broken' });
    await db.paymentProviderConnection.updateMany({ where: { tenantId: clinic.id }, data: { configuration: { secretKey: 'gcm$00$00$00', webhookSecret: 'gcm$00$00$00' } } });
    const fetchMock = stubStripe();

    const res = await clinic.createLink();

    expect(res.json().status).toBe('setup_required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the demo provider for a clinic with no settings in mock mode', async () => {
    Object.assign(env, { PAYMENT_PROVIDER: 'mock' });
    const clinic = await makeClinic();
    const res = await clinic.createLink();
    expect(res.statusCode).toBe(201);
    expect(res.json().mode).toBe('mock');
  });
});

describe('payment by link', () => {
  const URL = 'https://pay.example/clinic-link';
  const mark = (id: string, headers: Record<string, string>) =>
    app.inject({ method: 'PATCH', url: `/v1/revenue-protection/payment/${id}/status`, headers, payload: { status: 'collected' } });

  it("carries the clinic's link and stays unpaid until a permitted role marks it collected", async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectLink(clinic.id, { url: URL });
    const fetchMock = stubStripe();

    const created = await clinic.createLink();

    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ paymentUrl: URL, status: 'link_sent', providerReference: null });
    expect(fetchMock).not.toHaveBeenCalled();

    const refused = await mark(created.json().id, await clinic.headersFor('FRONT_DESK'));
    expect(refused.statusCode).toBe(403);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: created.json().id } })).status).toBe('link_sent');

    const collected = await mark(created.json().id, clinic.owner);
    expect(collected.statusCode).toBe(200);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: created.json().id } })).status).toBe('collected');
  });

  it('gives the appointment deposit the same link, unpaid', async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectLink(clinic.id, { url: URL });
    const appointment = await clinic.bookWithDeposit();

    const res = await app.inject({ method: 'POST', url: `/v1/payments/appointments/${appointment.id}/payment-link`, headers: clinic.owner });

    expect(res.json()).toMatchObject({ status: 'link_created', checkoutUrl: URL });
    const row = await db.paymentRequest.findFirstOrThrow({ where: { tenantId: clinic.id } });
    expect(row).toMatchObject({ status: 'link_sent', providerReference: null, paymentUrl: URL });
  });
});

describe('after a clinic\'s settings change', () => {
  async function operatorWithSession(tenantId: string) {
    const user = await db.platformUser.create({ data: { email: `ops-${randomUUID().slice(0, 8)}@cp.test`, name: 'Ops', passwordHash: 'x', role: 'PLATFORM_ADMIN' } });
    createdOperatorIds.push(user.id);
    await db.supportAccessSession.create({ data: { tenantId, platformUserId: user.id, reason: 'payment setup', expiresAt: new Date(Date.now() + 3_600_000) } });
    return { authorization: `Bearer ${signPlatformToken(app, { id: user.id, role: 'PLATFORM_ADMIN' } as never)}` };
  }

  it('hands out the new link, not the one made under the old settings', async () => {
    platformStripe();
    const clinic = await makeClinic();
    await connectLink(clinic.id, { url: 'https://pay.example/wrong' });
    const appointment = await clinic.bookWithDeposit();
    const send = () => app.inject({ method: 'POST', url: `/v1/payments/appointments/${appointment.id}/payment-link`, headers: clinic.owner });
    const first = await send();
    expect(first.json().checkoutUrl).toBe('https://pay.example/wrong');

    const saved = await app.inject({
      method: 'PUT', url: `/v1/platform/tenants/${clinic.id}/payment-settings`, headers: await operatorWithSession(clinic.id),
      payload: { provider: 'link', displayName: 'Front Desk Pay', url: 'https://pay.example/right' },
    });
    expect(saved.statusCode).toBe(200);
    const oldPage = await app.inject({ method: 'GET', url: `/v1/payments/public/checkout/${first.json().publicToken}` });

    // An expired token no longer resolves, so the old page is gone rather than marked expired.
    // This needs a database in UTC, as CI and production are.
    expect(oldPage.statusCode).toBe(404);
    expect(oldPage.json()).toMatchObject({ error: 'not_found' });
    expect((await send()).json().checkoutUrl).toBe('https://pay.example/right');
  });
});

describe('status screens answer per clinic', () => {
  async function threeClinics() {
    platformStripe();
    const [onStripe, onLink, onNothing] = [await makeClinic(), await makeClinic(), await makeClinic()];
    await connectStripe(onStripe.id, { secretKey: 'sk_test_clinic_status', webhookSecret: 'whsec_status' });
    await connectLink(onLink.id, { displayName: 'Front Desk Pay' });
    return { onStripe, onLink, onNothing };
  }

  const neverLeaks = (body: string) => expect(body).not.toMatch(/gcm\$|sk_test_|whsec_|pay\.example/);

  it('tells each clinic about its own settings, without any of them', async () => {
    const clinics = await threeClinics();
    const expected = [
      [clinics.onStripe, { state: 'test_data', configured: true }],
      [clinics.onLink, { state: 'available', configured: true }],
      [clinics.onNothing, { state: 'not_set_up', configured: false }],
    ] as const;

    for (const [clinic, { state, configured }] of expected) {
      const get = async (url: string) => {
        const res = await app.inject({ method: 'GET', url, headers: clinic.owner });
        expect(res.statusCode, url).toBe(200);
        neverLeaks(res.body);
        return res.json();
      };
      const capabilities = await get('/v1/capabilities');
      expect(capabilities.find((c: { key: string }) => c.key === 'card_payments').state).toBe(state);
      expect((await get('/v1/revenue-protection/integration-status')).cardPayments.state).toBe(state);
      expect(await get('/v1/payments/provider-status')).toMatchObject({ configured, setupRequired: !configured });
      for (const url of ['/v1/control-plane/security-posture', '/v1/security/posture']) {
        const titles = (await get(url)).alerts.map((a: { title: string }) => a.title);
        expect(titles.includes('Card payments are not set up'), url).toBe(!configured);
      }
    }
  });

  async function platformAdmin() {
    const user = await db.platformUser.create({
      data: { email: `ops-${randomUUID().slice(0, 8)}@ops.test`, name: 'Ops', passwordHash: 'x', role: 'PLATFORM_ADMIN' },
    });
    createdOperatorIds.push(user.id);
    return { authorization: `Bearer ${signPlatformToken(app, { id: user.id, role: 'PLATFORM_ADMIN' } as never)}` };
  }

  it("shows the console each clinic's own rails", async () => {
    const clinics = await threeClinics();
    const headers = await platformAdmin();
    const view = async (clinic: { id: string }) => {
      const res = await app.inject({ method: 'GET', url: `/v1/platform/tenants/${clinic.id}/providers`, headers });
      expect(res.statusCode).toBe(200);
      neverLeaks(res.body);
      const json = res.json() as { financeRails: Array<{ provider: string; name: string; configured: boolean }>; integrations: Array<{ key: string; configured: boolean }> };
      return {
        configured: json.financeRails.filter(r => r.configured).map(r => r.name),
        stripe: json.integrations.find(r => r.key === 'stripe')!.configured,
      };
    };

    expect(await view(clinics.onStripe)).toEqual({ configured: ['Stripe'], stripe: true });
    expect(await view(clinics.onLink)).toEqual({ configured: ['Front Desk Pay'], stripe: false });
    expect(await view(clinics.onNothing)).toEqual({ configured: [], stripe: false });
  });

  it("probes Stripe from the console with the clinic's key only", async () => {
    const clinics = await threeClinics();
    const headers = await platformAdmin();
    const fetchMock = stubStripe();
    const post = (clinic: { id: string }, path: string) =>
      app.inject({ method: 'POST', url: `/v1/platform/tenants/${clinic.id}/${path}`, headers });

    for (const path of ['providers/stripe/test', 'finance-rails/stripe/test-payment-link']) {
      for (const clinic of [clinics.onLink, clinics.onNothing]) {
        expect((await post(clinic, path)).json().status, path).toBe('not_configured');
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();

    await post(clinics.onStripe, 'providers/stripe/test');
    await post(clinics.onStripe, 'finance-rails/stripe/test-payment-link');
    expect(fetchMock.mock.calls.map(authorizationOf)).toEqual(['Bearer sk_test_clinic_status', 'Bearer sk_test_clinic_status']);
  });
});
