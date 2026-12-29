import 'dotenv/config';
// The platform-wide webhook secret must no longer verify anything.
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_platform_wide_old';

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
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
const { connectStripe, stripeSignature, stripeWebhookUrl } = await import('./helpers/clinicPayments');

let app: FastifyInstance;
const createdTenantIds: string[] = [];
const OLD_URL = '/v1/revenue-protection/webhooks/stripe';

async function makeClinic(options: { connect?: boolean; status?: string } = {}) {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `hook-${id.slice(0, 6)}`, slug: `hook-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const secret = `whsec_${randomUUID().replaceAll('-', '')}`;
  if (options.connect !== false) await connectStripe(id, { secretKey: `sk_test_${id.slice(0, 8)}`, webhookSecret: secret, status: options.status });
  return { id, branchId: branch.id, secret };
}

async function makeRequest(clinic: { id: string; branchId: string }, providerReference = `cs_${randomUUID()}`) {
  return db.paymentRequest.create({
    data: {
      tenantId: clinic.id, branchId: clinic.branchId, amount: 50, currency: 'USD', status: 'link_sent', reason: 'Appointment deposit',
      mode: 'live', providerReference, publicToken: randomUUID(), paymentUrl: 'https://pay.example/checkout/abc',
    },
  });
}

const completed = (object: Record<string, unknown>) =>
  JSON.stringify({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed', data: { object } });

const deliver = (url: string, body: string, secret: string) =>
  app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSignature(body, secret) }, payload: body });

const statusOf = async (id: string) => (await db.paymentRequest.findUniqueOrThrow({ where: { id } })).status;
const ledgerCount = (paymentRequestId: string) => db.paymentTransaction.count({ where: { paymentRequestId } });

// Stands in for Stripe's "retrieve a PaymentIntent": no test may reach Stripe.
const intents = new Map<string, Record<string, string>>();
const stripeApi = vi.fn<typeof fetch>(async url => {
  const id = String(url).split('/').pop()!;
  return new Response(JSON.stringify({ id, object: 'payment_intent', metadata: intents.get(id) ?? {} }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
});
const stripeCalls = () => stripeApi.mock.calls.map(([url, init]) => [String(url), (init?.headers as Record<string, string>).Authorization]);

beforeAll(async () => { app = await buildApp(); }, 60_000);
beforeEach(() => { stripeApi.mockClear(); vi.stubGlobal('fetch', stripeApi); });
afterEach(() => { vi.unstubAllGlobals(); });

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('each clinic\'s Stripe webhook', () => {
  it('collects a clinic\'s payment on an event signed with that clinic\'s secret', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);

    const res = await deliver(stripeWebhookUrl(a.id), completed({ id: pr.providerReference }), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('collected');
    expect(await ledgerCount(pr.id)).toBe(1);
  });

  it('cannot change another clinic\'s payment, at either clinic\'s address', async () => {
    const a = await makeClinic();
    const b = await makeClinic();
    const victim = await makeRequest(b);
    const body = completed({ id: victim.providerReference });

    const atOwnAddress = await deliver(stripeWebhookUrl(a.id), body, a.secret);
    expect(atOwnAddress.statusCode).toBe(200);
    const atVictimAddress = await deliver(stripeWebhookUrl(b.id), body, a.secret);
    expect(atVictimAddress.statusCode).toBe(400);

    expect(await statusOf(victim.id)).toBe('link_sent');
    expect(await ledgerCount(victim.id)).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: b.id, action: { startsWith: 'payment.' } } })).toBe(0);
  });

  it('changes nothing on a bad signature', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);

    const res = await deliver(stripeWebhookUrl(a.id), completed({ id: pr.providerReference }), 'whsec_not_this_one');

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('INVALID_SIGNATURE');
    expect(await statusOf(pr.id)).toBe('link_sent');
  });

  it('refuses the old secret once new keys are saved', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);
    await connectStripe(a.id, { secretKey: 'sk_test_new', webhookSecret: 'whsec_replacement' });
    const body = completed({ id: pr.providerReference });

    expect((await deliver(stripeWebhookUrl(a.id), body, a.secret)).statusCode).toBe(400);
    expect(await statusOf(pr.id)).toBe('link_sent');
    expect((await deliver(stripeWebhookUrl(a.id), body, 'whsec_replacement')).statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('collected');
  });

  it('still confirms an open request after Stripe is turned off', async () => {
    const a = await makeClinic({ status: 'disabled' });
    const pr = await makeRequest(a);

    const res = await deliver(stripeWebhookUrl(a.id), completed({ id: pr.providerReference }), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('collected');
  });

  it('confirms a payment-link request from the checkout session that names the link', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a, `plink_${randomUUID()}`);

    const res = await deliver(stripeWebhookUrl(a.id), completed({ id: `cs_${randomUUID()}`, payment_link: pr.providerReference, payment_status: 'paid', amount_total: 5000 }), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('collected');
    expect(await ledgerCount(pr.id)).toBe(1);
  });

  it.each([
    ['a clinic with no webhook secret', async () => (await makeClinic({ connect: false })).id, 503],
    ['an unknown clinic id', async () => randomUUID(), 503],
    ['a malformed clinic id', async () => 'not-a-clinic', 404],
  ])('answers %s without a server error', async (_label, clinicId, expected) => {
    const res = await deliver(stripeWebhookUrl(await clinicId()), completed({ id: 'cs_nothing' }), 'whsec_anything');
    expect(res.statusCode).toBe(expected);
  });

  it('no longer accepts the platform-wide webhook address', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);

    const res = await deliver(OLD_URL, completed({ id: pr.providerReference }), process.env.STRIPE_WEBHOOK_SECRET!);

    expect(res.statusCode).toBe(404);
    expect(await statusOf(pr.id)).toBe('link_sent');
  });
});

// Shaped as Stripe sends them: a charge and a dispute name the PaymentIntent,
// never the Checkout Session or payment link the request was created with.
const stripeId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const refundOf = (intent: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  id: stripeId('evt'), type: 'charge.refunded',
  data: { object: { id: stripeId('ch'), object: 'charge', payment_intent: intent, amount: 5000, amount_refunded: 5000, ...extra } },
});
const disputeOf = (intent: string) => JSON.stringify({
  id: stripeId('evt'), type: 'charge.dispute.created',
  data: { object: { id: stripeId('dp'), object: 'dispute', charge: stripeId('ch'), payment_intent: intent, amount: 5000 } },
});

async function makePaidRequest(clinic: { id: string; branchId: string; secret: string }, providerReference?: string) {
  const pr = await makeRequest(clinic, providerReference);
  const intent = stripeId('pi');
  const session = pr.providerReference!.startsWith('plink_')
    ? { id: stripeId('cs'), payment_link: pr.providerReference }
    : { id: pr.providerReference };
  const res = await deliver(stripeWebhookUrl(clinic.id), completed({ ...session, payment_intent: intent, payment_status: 'paid', amount_total: 5000 }), clinic.secret);
  expect(res.statusCode).toBe(200);
  return { pr, intent };
}

describe('refunds and disputes', () => {
  it.each([
    ['a checkout session', () => `cs_${randomUUID()}`],
    ['a payment link', () => `plink_${randomUUID()}`],
  ])('records a refund of a payment taken through %s', async (_label, reference) => {
    const a = await makeClinic();
    const { pr, intent } = await makePaidRequest(a, reference());

    const res = await deliver(stripeWebhookUrl(a.id), refundOf(intent), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('refunded');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'refunded' } })).toBe(1);
  });

  it('records a dispute', async () => {
    const a = await makeClinic();
    const { pr, intent } = await makePaidRequest(a);

    const res = await deliver(stripeWebhookUrl(a.id), disputeOf(intent), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await db.auditEvent.count({ where: { tenantId: a.id, resourceId: pr.id, action: 'payment.dispute.created' } })).toBe(1);
  });

  it('cannot refund another clinic\'s payment by naming its PaymentIntent', async () => {
    const a = await makeClinic();
    const b = await makeClinic();
    const { pr, intent } = await makePaidRequest(b);

    const res = await deliver(stripeWebhookUrl(a.id), refundOf(intent, { metadata: { carecommandClinicId: b.id } }), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('collected');
  });

  it('asks Stripe to redeliver a refund that arrives before its payment', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);
    const intent = stripeId('pi');
    const refund = refundOf(intent, { metadata: { carecommandClinicId: a.id } });

    const early = await deliver(stripeWebhookUrl(a.id), refund, a.secret);
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ retryable: true });

    await deliver(stripeWebhookUrl(a.id), completed({ id: pr.providerReference, payment_intent: intent, amount_total: 5000 }), a.secret);
    expect((await deliver(stripeWebhookUrl(a.id), refund, a.secret)).statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('refunded');
  });

  it('acknowledges a refund of money CareCommand did not take', async () => {
    const a = await makeClinic();
    const res = await deliver(stripeWebhookUrl(a.id), refundOf(stripeId('pi')), a.secret);
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ['refund', refundOf, 'payment.refunded'],
    ['dispute', disputeOf, 'payment.dispute.created'],
  ])('holds an early %s whose event names no clinic, by asking Stripe whose payment it is', async (_label, eventFor, action) => {
    const a = await makeClinic();
    const pr = await makeRequest(a);
    const intent = stripeId('pi');
    intents.set(intent, { carecommandClinicId: a.id });
    const early = eventFor(intent);

    const held = await deliver(stripeWebhookUrl(a.id), early, a.secret);
    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({ retryable: true });
    expect(stripeCalls()).toEqual([[`https://api.stripe.com/v1/payment_intents/${intent}`, `Bearer sk_test_${a.id.slice(0, 8)}`]]);

    await deliver(stripeWebhookUrl(a.id), completed({ id: pr.providerReference, payment_intent: intent, amount_total: 5000 }), a.secret);
    expect((await deliver(stripeWebhookUrl(a.id), early, a.secret)).statusCode).toBe(200);
    expect(await db.auditEvent.count({ where: { tenantId: a.id, resourceId: pr.id, action } })).toBe(1);
  });

  it.each([
    ['cannot be reached', () => Promise.reject(new TypeError('fetch failed'))],
    ['is failing', async () => new Response('{}', { status: 500 })],
  ])('asks for redelivery when Stripe %s', async (_label, answer) => {
    const a = await makeClinic();
    stripeApi.mockImplementationOnce(answer);
    const res = await deliver(stripeWebhookUrl(a.id), refundOf(stripeId('pi')), a.secret);
    expect(res.statusCode).toBe(503);
  });

  // Retrying cannot fix either answer, and an endpoint that keeps failing gets switched off.
  it.each([
    ['it has no such payment', 404],
    ['the clinic key may not read payments', 403],
  ])('does not hold a refund when Stripe says %s', async (_label, status) => {
    const a = await makeClinic();
    stripeApi.mockImplementationOnce(async () => new Response('{"error":{}}', { status }));
    const res = await deliver(stripeWebhookUrl(a.id), refundOf(stripeId('pi')), a.secret);
    expect(res.statusCode).toBe(200);
  });
});

const eventOf = (type: string, object: Record<string, unknown>) =>
  JSON.stringify({ id: stripeId('evt'), type, data: { object } });
const tasksFor = async (tenantId: string) => db.staffTask.findMany({ where: { tenantId } });

describe('payment links and delayed payment methods', () => {
  it('keeps a payment link open when one visit to it is abandoned', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a, `plink_${randomUUID()}`);

    const res = await deliver(stripeWebhookUrl(a.id), eventOf('checkout.session.expired', { id: stripeId('cs'), payment_link: pr.providerReference, payment_status: 'unpaid' }), a.secret);

    expect(res.statusCode).toBe(200);
    expect(await statusOf(pr.id)).toBe('link_sent');
    expect(await tasksFor(a.id)).toEqual([]);
  });

  it('does not record a checkout that finished without the money yet', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);
    const session = { id: pr.providerReference, payment_intent: stripeId('pi'), amount_total: 5000 };

    await deliver(stripeWebhookUrl(a.id), completed({ ...session, payment_status: 'unpaid' }), a.secret);
    expect(await statusOf(pr.id)).toBe('link_sent');
    expect(await ledgerCount(pr.id)).toBe(0);

    await deliver(stripeWebhookUrl(a.id), eventOf('checkout.session.async_payment_succeeded', { ...session, payment_status: 'paid' }), a.secret);
    expect(await statusOf(pr.id)).toBe('collected');
    expect(await ledgerCount(pr.id)).toBe(1);
  });

  it('marks a delayed payment that bounces as failed', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);

    await deliver(stripeWebhookUrl(a.id), eventOf('checkout.session.async_payment_failed', { id: pr.providerReference, payment_status: 'unpaid' }), a.secret);

    expect(await statusOf(pr.id)).toBe('failed');
    expect(await ledgerCount(pr.id)).toBe(0);
  });

  const urlOf = async (id: string) => (await db.paymentRequest.findUniqueOrThrow({ where: { id } })).paymentUrl;

  it('stops offering a single-use link that a bounced bank debit used up', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a, `plink_${randomUUID()}`);
    const session = { id: stripeId('cs'), payment_link: pr.providerReference, payment_status: 'unpaid' };

    await deliver(stripeWebhookUrl(a.id), completed(session), a.secret);
    await deliver(stripeWebhookUrl(a.id), eventOf('checkout.session.async_payment_failed', session), a.secret);

    expect(await statusOf(pr.id)).toBe('failed');
    expect(await urlOf(pr.id)).toBeNull();
  });

  it('keeps the link after a declined card, which the patient can retry', async () => {
    const a = await makeClinic();
    const pr = await makeRequest(a);

    await deliver(stripeWebhookUrl(a.id), eventOf('payment_intent.payment_failed', { id: pr.providerReference }), a.secret);

    expect(await statusOf(pr.id)).toBe('failed');
    expect(await urlOf(pr.id)).toBe('https://pay.example/checkout/abc');
  });

  it('asks staff to look at a second payment on the same link', async () => {
    const a = await makeClinic();
    const { pr, intent } = await makePaidRequest(a, `plink_${randomUUID()}`);
    // Another event about the first payment is not a second payment.
    await deliver(stripeWebhookUrl(a.id), eventOf('payment_intent.succeeded', { id: intent, amount_received: 5000 }), a.secret);
    expect(await tasksFor(a.id)).toEqual([]);

    const second = { id: stripeId('cs'), payment_link: pr.providerReference, payment_status: 'paid', amount_total: 5000 };
    await deliver(stripeWebhookUrl(a.id), completed(second), a.secret);
    await deliver(stripeWebhookUrl(a.id), completed(second), a.secret);

    const tasks = await tasksFor(a.id);
    expect(tasks.map(task => task.title)).toEqual(['Check a second payment for one request']);
    expect(tasks[0].metadata).toMatchObject({ paymentRequestId: pr.id, checkoutSession: second.id });
    expect(await ledgerCount(pr.id)).toBe(1);
  });
});
