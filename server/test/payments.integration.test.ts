import 'dotenv/config';
// Enforce signed Stripe webhooks in this suite — set before app/env import so
// the env schema picks it up (vitest isolates modules per test file).
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_money_path_secret';

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID, createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Proves the money path is backend-enforced: the Stripe webhook verifies its
// signature, is idempotent on the Stripe event id (no double transaction), and
// only a verified success event collects a payment; the public checkout route is
// tokenized + patient-safe (no internal ids/PHI); authed payment routes require auth.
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
const { claimPaymentLink, persistProviderOutcome, finalizePaymentLink } = await import('../modules/payments/checkout');
const { runInTenantContext } = await import('../lib/tenantContext');
const { processAppointmentPaymentAuthorityIntents, processPendingPaymentAuthorityIntents } = await import('../lib/paymentAuthority');
const { acquireAppointmentPaymentAuthorityFence } = await import('../lib/appointmentPaymentAuthorityFence');
const { handleAppointmentCancellationDepositTx, synchronizeDepositForAppointmentTx } = await import('../lib/deposits');
const { env } = await import('../config/env');

let app: FastifyInstance;
const createdTenantIds: string[] = [];
const databaseCleanup: Array<() => Promise<void>> = [];
const SECRET = process.env.STRIPE_WEBHOOK_SECRET!;

function stripeSignature(body: string, secret = SECRET, ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `pay-${id.slice(0, 6)}`, slug: `pay-${id.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.create({ data: { tenantId: id, featureKey: 'payments_deposits', enabled: true, source: 'test' } });
  createdTenantIds.push(id);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const billing = await db.user.create({ data: {
    tenantId: id, branchId: branch.id, role: 'BILLING', active: true,
    email: `runtime-billing-${id.slice(0, 8)}@payment.test`, displayName: 'Runtime billing actor',
  } });
  return { id, branchId: branch.id, billingId: billing.id };
}

async function makePaymentRequest(tenantId: string, branchId: string, overrides: Record<string, unknown> = {}) {
  return db.paymentRequest.create({
    data: {
      tenantId, branchId, amount: 50, currency: 'USD', status: 'link_sent', reason: 'Appointment deposit',
      mode: 'live', providerReference: `cs_${randomUUID()}`, publicToken: randomUUID(),
      paymentUrl: 'https://pay.example/checkout/abc', ...overrides,
    },
  });
}

const webhook = (body: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/v1/revenue-protection/webhooks/stripe', headers: { 'content-type': 'application/json', ...headers }, payload: body });

const billingAuth = (tenant: Awaited<ReturnType<typeof makeTenant>>) => ({
  authorization: `Bearer ${app.jwt.sign({ userId: tenant.billingId, tenantId: tenant.id, branchId: tenant.branchId, role: 'BILLING', type: 'access' })}`,
  'content-type': 'application/json',
});

async function installPaymentAuditFailure(
  tenantId: string,
  action: 'payment.webhook.received' | 'payment.succeeded' | 'payment.refunded' | 'payment.dispute.created' | 'payment.failed' | 'payment.expired',
) {
  const suffix = randomUUID().replaceAll('-', '');
  const functionName = `test_payment_audit_fail_fn_${suffix}`;
  const triggerName = `test_payment_audit_fail_trg_${suffix}`;
  await db.$executeRawUnsafe(`
    CREATE FUNCTION public."${functionName}"() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW."tenantId" = '${tenantId}'::uuid AND NEW.action = '${action}' THEN
        RAISE EXCEPTION 'injected mandatory payment audit failure';
      END IF;
      RETURN NEW;
    END
    $fn$
  `);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
  const remove = async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AuditEvent"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
  };
  databaseCleanup.push(remove);
  return async () => { await remove(); databaseCleanup.pop(); };
}

async function installPaymentSuccessFanoutFailure(tenantId: string) {
  const suffix = randomUUID().replaceAll('-', '');
  const functionName = `test_payment_fanout_fail_fn_${suffix}`;
  const triggerName = `test_payment_fanout_fail_trg_${suffix}`;
  await db.$executeRawUnsafe(`
    CREATE FUNCTION public."${functionName}"() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW."tenantId" = '${tenantId}'::uuid AND NEW."eventType" = 'payment.succeeded' THEN
        RAISE EXCEPTION 'injected optional payment success fan-out failure';
      END IF;
      RETURN NEW;
    END
    $fn$
  `);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."BusinessEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
  const remove = async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."BusinessEvent"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
  };
  databaseCleanup.push(remove);
  return async () => { await remove(); databaseCleanup.pop(); };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);

afterAll(async () => {
  for (const cleanup of databaseCleanup.reverse()) await cleanup().catch(() => {});
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('money path — Stripe webhook is signature-verified and idempotent', () => {
  it('deactivates a Stripe Payment Link truthfully and marks the durable intent complete only after provider success', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Provider', lastName: 'Deactivation' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Provider deactivation',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id, appointmentId: appointment.id, status: 'cancelled', providerReference: `plink_${randomUUID()}`, paymentUrl: null, publicToken: null });
    const intent = await db.paymentAuthorityIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id, paymentRequestId: pr.id,
      operation: 'deactivate', provider: 'stripe', providerReference: pr.providerReference, status: 'pending',
    } });
    const priorSecret = env.STRIPE_SECRET_KEY;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: pr.providerReference, active: false }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_synthetic_provider_deactivation' });
      await processAppointmentPaymentAuthorityIntents(t.id, appointment.id);
    } finally {
      Object.assign(env, { STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.stripe.com/v1/payment_links/${pr.providerReference}`);
    expect(init.method).toBe('POST');
    expect(String(init.body)).toBe('active=false');
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'completed', attemptCount: 1, lastErrorCode: null });
  });

  it('does not claim remote revocation on an unconfirmed Stripe 2xx and safely retries the durable intent', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Provider', lastName: 'Unconfirmed' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Provider confirmation',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id, appointmentId: appointment.id, status: 'cancelled', providerReference: `plink_${randomUUID()}`, paymentUrl: null, publicToken: null });
    const intent = await db.paymentAuthorityIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id, paymentRequestId: pr.id,
      operation: 'deactivate', provider: 'stripe', providerReference: pr.providerReference, status: 'pending',
    } });
    const priorSecret = env.STRIPE_SECRET_KEY;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: pr.providerReference, active: true }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: pr.providerReference, active: false }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_synthetic_provider_deactivation' });
      await processAppointmentPaymentAuthorityIntents(t.id, appointment.id);
      expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'failed', attemptCount: 1, lastErrorCode: 'stripe_deactivation_unconfirmed' });
      await processAppointmentPaymentAuthorityIntents(t.id, appointment.id);
    } finally {
      Object.assign(env, { STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'completed', attemptCount: 2, lastErrorCode: null });
  });

  it('reclaims an expired processing lease in the scheduled drain after a worker crash', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Crash', lastName: 'Recovery' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Lease recovery',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, {
      patientId: patient.id, appointmentId: appointment.id, status: 'cancelled',
      mode: 'mock', providerReference: null, paymentUrl: null, publicToken: null,
    });
    const intent = await db.paymentAuthorityIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
      paymentRequestId: pr.id, operation: 'deactivate', provider: 'mock', status: 'processing',
      attemptCount: 1, lastAttemptAt: new Date(Date.now() - 10 * 60_000),
    } });

    const summary = await processPendingPaymentAuthorityIntents([t.id]);

    expect(summary).toMatchObject({ inspected: 1, claimed: 1, completed: 1, recoveredLeases: 1, tenantErrors: 0 });
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'completed', attemptCount: 2 });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'payment.authority.processing_lease_recovered', resourceId: intent.id } })).toBe(1);
  });

  it('terminalizes an exhausted lease with an atomic critical task and permits only a reasoned privileged requeue', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Terminal', lastName: 'Recovery' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Recovery control',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, {
      patientId: patient.id, appointmentId: appointment.id, status: 'cancelled', mode: 'mock',
      providerReference: null, paymentUrl: null, publicToken: null,
    });
    const intent = await db.paymentAuthorityIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
      paymentRequestId: pr.id, operation: 'deactivate', provider: 'mock', status: 'processing',
      attemptCount: 10, lastAttemptAt: new Date(Date.now() - 10 * 60_000),
    } });
    const otherBranch = await db.branch.create({ data: { tenantId: t.id, name: 'Other recovery branch', location: 'elsewhere' } });
    const [billing, frontDesk, otherBranchBilling] = await Promise.all([
      db.user.create({ data: { tenantId: t.id, role: 'BILLING', active: true, email: `billing-${randomUUID()}@payment.test`, displayName: 'Billing recovery' } }),
      db.user.create({ data: { tenantId: t.id, role: 'FRONT_DESK', active: true, email: `desk-${randomUUID()}@payment.test`, displayName: 'Front desk' } }),
      db.user.create({ data: { tenantId: t.id, branchId: otherBranch.id, role: 'BILLING', active: true, email: `other-billing-${randomUUID()}@payment.test`, displayName: 'Other branch billing' } }),
    ]);

    const summary = await processPendingPaymentAuthorityIntents([t.id]);
    expect(summary).toMatchObject({ inspected: 1, failed: 1, claimed: 0 });
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'failed', attemptCount: 10, lastErrorCode: 'processing_lease_exhausted' });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'payment.authority.processing_lease_exhausted', resourceId: intent.id } })).toBe(1);
    const terminalTask = await db.staffTask.findFirstOrThrow({
      where: { tenantId: t.id, status: 'OPEN', priority: 'CRITICAL', metadata: { path: ['paymentAuthorityIntentId'], equals: intent.id } },
    });

    const auth = (userId: string, role: 'BILLING' | 'FRONT_DESK', branchId?: string) => ({
      authorization: `Bearer ${app.jwt.sign({ userId, tenantId: t.id, branchId, role, type: 'access' })}`,
    });
    expect((await app.inject({
      method: 'POST', url: `/v1/payments/payment-authority-intents/${intent.id}/requeue`,
      headers: auth(frontDesk.id, 'FRONT_DESK'), payload: { reason: 'Reviewed provider state and approved retry.' },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST', url: `/v1/payments/payment-authority-intents/${intent.id}/requeue`,
      headers: auth(billing.id, 'BILLING'), payload: { reason: 'short' },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST', url: `/v1/payments/payment-authority-intents/${intent.id}/requeue`,
      headers: auth(otherBranchBilling.id, 'BILLING', otherBranch.id), payload: { reason: 'Reviewed provider state and approved retry.' },
    })).statusCode).toBe(403);
    const recovered = await app.inject({
      method: 'POST', url: `/v1/payments/payment-authority-intents/${intent.id}/requeue`,
      headers: auth(billing.id, 'BILLING'), payload: { reason: 'Provider state was reviewed; retry is approved.' },
    });
    expect(recovered.statusCode).toBe(202);
    expect(recovered.json()).toMatchObject({ id: intent.id, status: 'completed', attemptCount: 1 });
    expect((await db.staffTask.findUniqueOrThrow({ where: { id: terminalTask.id } })).status).toBe('COMPLETED');
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'payment.authority.exhaustion_requeued', resourceId: intent.id, actorUserId: billing.id } })).toBe(1);
  });

  it('raises terminal evidence when the final ordinary provider retry fails', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Provider', lastName: 'Unsupported' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Unsupported provider',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, {
      appointmentId: appointment.id, status: 'cancelled', providerReference: `external_${randomUUID()}`, paymentUrl: null, publicToken: null,
    });
    const intent = await db.paymentAuthorityIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, appointmentId: appointment.id, paymentRequestId: pr.id,
      operation: 'deactivate', provider: 'unsupported', providerReference: pr.providerReference, status: 'pending', attemptCount: 9,
    } });

    await processAppointmentPaymentAuthorityIntents(t.id, appointment.id);

    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'failed', attemptCount: 10, lastErrorCode: 'provider_deactivation_not_supported' });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'payment.authority.retry_exhausted', resourceId: intent.id } })).toBe(1);
    expect(await db.staffTask.count({ where: { tenantId: t.id, status: 'OPEN', priority: 'CRITICAL', metadata: { path: ['paymentAuthorityIntentId'], equals: intent.id } } })).toBe(1);
  });

  it('never creates or reclaims payment authority for a sequentially cancelled appointment', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Cancelled', lastName: 'Sequential' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Cancelled deposit', value: 100,
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    await db.depositRule.create({ data: {
      tenantId: t.id, branchId: t.branchId, name: 'General deposit', ruleType: 'appointment', description: 'all', amountType: 'fixed', amountValue: 25,
    } });

    const sync = await runInTenantContext({ tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING', source: 'request' },
      () => db.$transaction(tx => synchronizeDepositForAppointmentTx(tx, t.id, appointment.id)));
    expect(sync).toMatchObject({ applied: false, created: false, reason: 'appointment_not_collectible' });
    expect(await db.depositRequirement.count({ where: { tenantId: t.id, appointmentId: appointment.id } })).toBe(0);

    const staleRequirement = await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
      status: 'required', requiredAmount: 25, reason: 'manual stale requirement', mode: 'live',
    } });
    const claim = await runInTenantContext({ tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING', source: 'request' }, () => claimPaymentLink(t.id, appointment.id, {
      branchId: t.branchId, patientId: patient.id, mode: 'live',
    }));
    expect(claim).toEqual({ kind: 'ineligible', reason: 'appointment_cancelled_or_deleted' });
    expect(await db.paymentRequest.count({ where: { tenantId: t.id, appointmentId: appointment.id } })).toBe(0);

    const settled = await makePaymentRequest(t.id, t.branchId, {
      patientId: patient.id,
      appointmentId: appointment.id,
      status: 'collected',
      mode: 'mock',
      providerReference: `mock_${randomUUID()}`,
    });
    await db.depositRequirement.update({
      where: { id: staleRequirement.id },
      data: { status: 'collected', collectedAmount: 25, paymentRequestId: settled.id },
    });
    await runInTenantContext({ tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING', source: 'request' },
      () => db.$transaction(tx => handleAppointmentCancellationDepositTx(tx, t.id, appointment.id)));
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: settled.id } })).toMatchObject({ status: 'collected', paymentUrl: null, publicToken: null });
    expect(await db.depositRequirement.findUniqueOrThrow({ where: { id: staleRequirement.id } })).toMatchObject({ status: 'collected', paymentRequestId: settled.id });
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { paymentRequestId_operation: { paymentRequestId: settled.id, operation: 'deactivate' } } })).toMatchObject({ status: 'completed' });

    const untraceableExternalLink = await makePaymentRequest(t.id, t.branchId, {
      patientId: patient.id,
      appointmentId: appointment.id,
      status: 'link_sent',
      mode: 'live',
      providerReference: null,
      paymentUrl: 'https://provider.example/untraceable-authority',
    });
    await runInTenantContext({ tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING', source: 'request' },
      () => db.$transaction(tx => handleAppointmentCancellationDepositTx(tx, t.id, appointment.id)));
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: untraceableExternalLink.id } })).toMatchObject({ status: 'cancelled', paymentUrl: null, publicToken: null });
    const quarantined = await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { paymentRequestId_operation: { paymentRequestId: untraceableExternalLink.id, operation: 'deactivate' } } });
    expect(quarantined).toMatchObject({ status: 'quarantined', lastErrorCode: 'provider_reference_missing' });
    expect(await db.staffTask.count({ where: { tenantId: t.id, status: 'OPEN', priority: 'CRITICAL', metadata: { path: ['paymentAuthorityIntentId'], equals: quarantined.id } } })).toBe(1);
  });

  it('revokes a provider link immediately when cancellation wins while the provider call is in flight', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Controlled', lastName: 'Race' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Controlled cancellation race', value: 100,
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'EMAIL',
    } });
    await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
      status: 'required', requiredAmount: 25, reason: 'Race deposit', mode: 'live',
    } });
    const context = { tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING' as const, source: 'request' as const };
    const claim = await runInTenantContext(context, () => claimPaymentLink(t.id, appointment.id, { branchId: t.branchId, patientId: patient.id, mode: 'live' }));
    if (!claim || claim.kind !== 'claimed') throw new Error('expected provider reservation');

    const providerReference = `plink_${randomUUID()}`;
    let signalCancellationFence!: () => void;
    const cancellationFenceHeld = new Promise<void>(resolve => { signalCancellationFence = resolve; });
    let releaseCancellation!: () => void;
    const cancellationCommitGate = new Promise<void>(resolve => { releaseCancellation = resolve; });
    const cancellationFlow = runInTenantContext(context, () => db.$transaction(async tx => {
      await acquireAppointmentPaymentAuthorityFence(tx, t.id, appointment.id);
      await tx.appointment.update({ where: { id: appointment.id }, data: { status: 'CANCELED' } });
      await handleAppointmentCancellationDepositTx(tx, t.id, appointment.id);
      signalCancellationFence();
      await cancellationCommitGate;
    }));
    await cancellationFenceHeld;

    let signalProviderBoundary!: () => void;
    const providerBoundaryStarted = new Promise<void>(resolve => { signalProviderBoundary = resolve; });
    const priorSecret = env.STRIPE_SECRET_KEY;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: providerReference, active: false }) });
    vi.stubGlobal('fetch', fetchMock);
    let persisted;
    try {
      Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_controlled_cancellation_race' });
      const providerFlow = (async () => {
        signalProviderBoundary();
        return runInTenantContext(context, () => persistProviderOutcome(t.id, appointment.id, claim.paymentRequestId, {
          currency: 'USD', status: 'pending', providerMode: 'live', providerReference,
          paymentUrl: 'https://pay.example/provider-race',
        }, new Date(Date.now() + 3_600_000), 'stripe'));
      })();
      await providerBoundaryStarted;
      releaseCancellation();
      [persisted] = await Promise.all([providerFlow, cancellationFlow]);
    } finally {
      releaseCancellation();
      await cancellationFlow.catch(() => undefined);
      Object.assign(env, { STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }

    expect(persisted).toMatchObject({ count: 0, revocationQueued: true, appointmentIneligible: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: claim.paymentRequestId } })).toMatchObject({ status: 'cancelled', paymentUrl: null, publicToken: null, providerReference });
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { paymentRequestId_operation: { paymentRequestId: claim.paymentRequestId, operation: 'deactivate' } } })).toMatchObject({ status: 'completed', providerReference });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'payment.authority.provider_return_revoked', resourceId: claim.paymentRequestId } })).toBe(1);
  });

  it('quarantines a cancelled provider return with no reference for explicit operator reconciliation', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Missing', lastName: 'Reference' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Unknown provider outcome',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, {
      patientId: patient.id, appointmentId: appointment.id, status: 'provider_pending', providerReference: null, paymentUrl: null,
    });

    const result = await runInTenantContext({ tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING', source: 'request' }, () => persistProviderOutcome(
      t.id, appointment.id, pr.id,
      { currency: 'USD', status: 'unknown', providerMode: 'live' },
      new Date(), 'stripe',
    ));

    expect(result).toMatchObject({ count: 0, revocationQueued: false, appointmentIneligible: true });
    const intent = await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { paymentRequestId_operation: { paymentRequestId: pr.id, operation: 'deactivate' } } });
    expect(intent).toMatchObject({ status: 'quarantined', attemptCount: 0, lastErrorCode: 'provider_reference_missing' });
    expect(await db.staffTask.count({ where: { tenantId: t.id, status: 'OPEN', priority: 'CRITICAL', metadata: { path: ['paymentRequestId'], equals: pr.id } } })).toBe(1);
    expect(await processPendingPaymentAuthorityIntents([t.id])).toMatchObject({ inspected: 0, claimed: 0, completed: 0 });
    expect((await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { id: intent.id } })).status).toBe('quarantined');
  });

  it('deactivates an exact provider return after the appointment was hard-deleted in flight', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Deleted', lastName: 'Race' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Deleted provider race',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, {
      patientId: appointment.patientId, appointmentId: appointment.id, status: 'provider_pending', providerReference: null, paymentUrl: null,
    });
    await db.appointment.delete({ where: { id: appointment.id } });
    const providerReference = `plink_${randomUUID()}`;
    const priorSecret = env.STRIPE_SECRET_KEY;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: providerReference, active: false }) });
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_deleted_appointment_race' });
      const result = await runInTenantContext({ tenantId: t.id, actorId: t.billingId, actorRole: 'BILLING', source: 'request' }, () => persistProviderOutcome(
        t.id, appointment.id, pr.id,
        { currency: 'USD', status: 'pending', providerMode: 'live', providerReference, paymentUrl: 'https://pay.example/deleted-race' },
        new Date(Date.now() + 3_600_000), 'stripe',
      ));
      expect(result).toMatchObject({ appointmentIneligible: true, revocationQueued: true });
    } finally {
      Object.assign(env, { STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).toMatchObject({ appointmentId: null, status: 'cancelled', paymentUrl: null, publicToken: null, providerReference });
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { paymentRequestId_operation: { paymentRequestId: pr.id, operation: 'deactivate' } } })).toMatchObject({ appointmentId: null, status: 'completed', providerReference });
  });

  it.each([
    ['/v1/revenue-protection/payment-link', 'legacy payment link'],
    ['/v1/revenue-protection/payment/request', 'legacy payment request'],
  ])('blocks %s before provider dispatch for an already-cancelled appointment', async (url, reason) => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Cancelled', lastName: 'Revenue Route' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Cancelled revenue route',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });

    const priorProvider = env.PAYMENT_PROVIDER;
    const priorSecret = env.STRIPE_SECRET_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    let response;
    try {
      Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_cancelled_revenue_route' });
      response = await app.inject({
        method: 'POST', url, headers: billingAuth(t),
        payload: { appointmentId: appointment.id, amount: 25, reason },
      });
    } finally {
      Object.assign(env, { PAYMENT_PROVIDER: priorProvider, STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ status: 'appointment_cancelled', error: 'payment_authority_revoked' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await db.paymentRequest.count({ where: { tenantId: t.id, appointmentId: appointment.id } })).toBe(0);
  });

  it.each([
    { kind: 'canonical', url: (id: string) => `/v1/payments/appointments/${id}/payment-link`, payload: {} },
    { kind: 'legacy request', url: () => '/v1/revenue-protection/payment/request', payload: { amount: 25, reason: 'Correlated request' } },
    { kind: 'legacy link', url: () => '/v1/revenue-protection/payment-link', payload: { amount: 25, reason: 'Correlated link' } },
  ])('binds the $kind Stripe form and idempotency header to the reserved local request', async ({ kind, url, payload }) => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Provider', lastName: 'Correlation' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Correlation contract', value: 100,
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'EMAIL',
    } });
    await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
      status: 'required', requiredAmount: 25, reason: 'Correlation deposit', mode: 'live',
    } });
    const providerReference = `cs_${randomUUID()}`;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: providerReference, url: 'https://checkout.example.test/correlated', payment_status: 'unpaid' }),
      text: async () => '',
    });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorSecret = env.STRIPE_SECRET_KEY;
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_exact_provider_correlation' });
      const response = await app.inject({
        method: 'POST', url: url(appointment.id), headers: billingAuth(t),
        payload: kind === 'canonical' ? payload : { ...payload, appointmentId: appointment.id },
      });
      expect([200, 201]).toContain(response.statusCode);
      const row = await db.paymentRequest.findFirstOrThrow({ where: { tenantId: t.id, appointmentId: appointment.id } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [providerUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(new URL(providerUrl).pathname).toBe('/v1/checkout/sessions');
      const headers = new Headers(init.headers);
      const form = new URLSearchParams(String(init.body));
      expect(headers.get('idempotency-key')).toBe(`carecommand-payment-request:${row.id}`);
      expect(form.get('client_reference_id')).toBe(row.id);
      expect(form.get('metadata[carecommand_payment_request_id]')).toBe(row.id);
      expect(form.get('payment_intent_data[metadata][carecommand_payment_request_id]')).toBe(row.id);
      expect(row).toMatchObject({ providerReference, status: kind === 'legacy request' ? 'pending' : 'link_sent' });
    } finally {
      Object.assign(env, { PAYMENT_PROVIDER: priorProvider, STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
  });

  it('serializes concurrent and repeated canonical/legacy calls to one provider session', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Single', lastName: 'Authority' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Cross-route authority', value: 100,
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'EMAIL',
    } });
    await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
      status: 'required', requiredAmount: 25, reason: 'Single authority deposit', mode: 'live',
    } });
    let providerStarted!: () => void;
    const started = new Promise<void>(resolve => { providerStarted = resolve; });
    let releaseProvider!: () => void;
    const gate = new Promise<void>(resolve => { releaseProvider = resolve; });
    const fetchMock = vi.fn(async () => {
      providerStarted();
      await gate;
      return { ok: true, json: async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.example.test/single', payment_status: 'unpaid' }), text: async () => '' };
    });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorSecret = env.STRIPE_SECRET_KEY;
    vi.stubGlobal('fetch', fetchMock);
    const calls = [
      () => app.inject({ method: 'POST', url: `/v1/payments/appointments/${appointment.id}/payment-link`, headers: billingAuth(t), payload: {} }),
      () => app.inject({ method: 'POST', url: '/v1/revenue-protection/payment/request', headers: billingAuth(t), payload: { appointmentId: appointment.id, amount: 25, reason: 'Cross-route request' } }),
      () => app.inject({ method: 'POST', url: '/v1/revenue-protection/payment-link', headers: billingAuth(t), payload: { appointmentId: appointment.id, amount: 25, reason: 'Cross-route link' } }),
    ];
    try {
      Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_cross_route_authority' });
      const concurrent = Promise.all(calls.map(call => call()));
      await started;
      releaseProvider();
      const firstResponses = await concurrent;
      expect(firstResponses.every(response => [200, 201, 202, 409].includes(response.statusCode))).toBe(true);
      const repeated = await Promise.all(calls.map(call => call()));
      expect(repeated.every(response => [200, 201, 202, 409].includes(response.statusCode))).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const requests = await db.paymentRequest.findMany({ where: { tenantId: t.id, appointmentId: appointment.id } });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.providerReference).toMatch(/^cs_/);
    } finally {
      releaseProvider();
      Object.assign(env, { PAYMENT_PROVIDER: priorProvider, STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
  });

  it.each(['/v1/revenue-protection/payment/request', '/v1/revenue-protection/payment-link'])('blocks patient-only live authority before provider dispatch on %s', async url => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Patient', lastName: 'Only' } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorSecret = env.STRIPE_SECRET_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_patient_only_block' });
      const response = await app.inject({ method: 'POST', url, headers: billingAuth(t), payload: { patientId: patient.id, amount: 25, reason: 'Patient-only live request' } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ status: 'appointment_checkout_required', retryable: false });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await db.paymentRequest.count({ where: { tenantId: t.id, patientId: patient.id } })).toBe(0);
    } finally {
      Object.assign(env, { PAYMENT_PROVIDER: priorProvider, STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
  });

  it('retains recoverable local correlation when a legacy provider success cannot be persisted', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Persistence', lastName: 'Recovery' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Persistence recovery',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'EMAIL',
    } });
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_provider_persist_fail_fn_${suffix}`;
    const triggerName = `test_provider_persist_fail_trg_${suffix}`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${t.id}'::uuid AND OLD.status = 'provider_pending' AND NEW.status LIKE 'reconciliation_required%' THEN
          RAISE EXCEPTION 'injected provider outcome persistence failure';
        END IF;
        RETURN NEW;
      END
      $fn$
    `);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE UPDATE ON public."PaymentRequest" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
    const cleanup = async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."PaymentRequest"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
    };
    databaseCleanup.push(cleanup);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.example.test/recoverable', payment_status: 'unpaid' }), text: async () => '' });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorSecret = env.STRIPE_SECRET_KEY;
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_persistence_recovery' });
      const route = { method: 'POST' as const, url: '/v1/revenue-protection/payment-link', headers: billingAuth(t), payload: { appointmentId: appointment.id, amount: 25, reason: 'Recoverable provider success' } };
      const first = await app.inject(route);
      expect(first.statusCode).toBe(503);
      expect(first.json()).toMatchObject({ status: 'reconciliation_required', error: 'payment_provider_outcome_persistence_failed', retryable: false });
      const paymentRequestId = String(first.json().paymentRequestId);
      expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: paymentRequestId } })).status).toBe('provider_pending');
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const form = new URLSearchParams(String(init.body));
      expect(new Headers(init.headers).get('idempotency-key')).toBe(`carecommand-payment-request:${paymentRequestId}`);
      expect(form.get('client_reference_id')).toBe(paymentRequestId);
      expect(form.get('metadata[carecommand_payment_request_id]')).toBe(paymentRequestId);
      expect(form.get('payment_intent_data[metadata][carecommand_payment_request_id]')).toBe(paymentRequestId);
      const retry = await app.inject(route);
      expect(retry.statusCode).toBe(202);
      expect(retry.json()).toMatchObject({ paymentRequestId, status: 'link_creation_in_progress' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await cleanup();
      databaseCleanup.pop();
      Object.assign(env, { PAYMENT_PROVIDER: priorProvider, STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { url: '/v1/revenue-protection/payment-link', referencePrefix: 'cs_', createPath: '/v1/checkout/sessions', reason: 'concurrent legacy link' },
    { url: '/v1/revenue-protection/payment/request', referencePrefix: 'cs_', createPath: '/v1/checkout/sessions', reason: 'concurrent legacy request' },
  ])('revokes the exact provider authority when cancellation wins during $url', async ({ url, referencePrefix, createPath, reason }) => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Concurrent', lastName: 'Revenue Route' } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Concurrent revenue route',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'EMAIL',
    } });
    const providerReference = `${referencePrefix}${randomUUID()}`;
    let signalProviderStarted!: () => void;
    const providerStarted = new Promise<void>(resolve => { signalProviderStarted = resolve; });
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
    const responseFor = (payload: Record<string, unknown>) => ({ ok: true, json: async () => payload, text: async () => JSON.stringify(payload) });
    const fetchMock = vi.fn(async (requestUrl: string) => {
      const path = new URL(requestUrl).pathname;
      if (path === createPath) {
        signalProviderStarted();
        await providerGate;
        return responseFor({ id: providerReference, url: 'https://pay.example/concurrent-revenue-route', active: true, payment_status: 'unpaid' });
      }
      return responseFor(referencePrefix === 'plink_' ? { id: providerReference, active: false } : { id: providerReference, status: 'expired' });
    });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorSecret = env.STRIPE_SECRET_KEY;
    vi.stubGlobal('fetch', fetchMock);
    try {
      Object.assign(env, { PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_synthetic_revenue_route_race' });
      const routeResponse = app.inject({
        method: 'POST', url, headers: billingAuth(t),
        payload: { appointmentId: appointment.id, amount: 25, reason },
      });
      await providerStarted;
      await db.$transaction(async tx => {
        await acquireAppointmentPaymentAuthorityFence(tx, t.id, appointment.id);
        await tx.appointment.update({ where: { id: appointment.id }, data: { status: 'CANCELED' } });
        await handleAppointmentCancellationDepositTx(tx, t.id, appointment.id, t.billingId);
      });
      releaseProvider();
      const response = await routeResponse;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ status: 'appointment_cancelled', error: 'provider_authority_revoked' });
    } finally {
      releaseProvider();
      Object.assign(env, { PAYMENT_PROVIDER: priorProvider, STRIPE_SECRET_KEY: priorSecret });
      vi.unstubAllGlobals();
    }
    const request = await db.paymentRequest.findFirstOrThrow({ where: { tenantId: t.id, appointmentId: appointment.id } });
    expect(request).toMatchObject({ status: 'cancelled', paymentUrl: null, publicToken: null, providerReference });
    expect(await db.paymentAuthorityIntent.findUniqueOrThrow({ where: { paymentRequestId_operation: { paymentRequestId: request.id, operation: 'deactivate' } } })).toMatchObject({ status: 'completed', providerReference });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects a webhook with an invalid signature (400)', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: Math.round(Number(pr.amount) * 100), currency: pr.currency.toLowerCase() } } });
    const res = await webhook(body, { 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=deadbeef` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('INVALID_SIGNATURE');
    // nothing collected
    const after = await db.paymentRequest.findUnique({ where: { id: pr.id }, select: { status: true } });
    expect(after?.status).toBe('link_sent');
  });

  it('collects on a verified success event and is idempotent on redelivery', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: Math.round(Number(pr.amount) * 100), currency: pr.currency.toLowerCase() } } });

    const first = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(first.statusCode).toBe(200);

    const collected = await db.paymentRequest.findUnique({ where: { id: pr.id }, select: { status: true } });
    expect(collected?.status).toBe('collected');
    let txns = await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } });
    expect(txns).toBe(1);
    const audit = await db.auditEvent.findFirst({ where: { tenantId: t.id, action: 'payment.succeeded', resourceId: pr.id } });
    expect(audit).not.toBeNull();

    // Redelivery of the SAME event id → acknowledged as duplicate, NOT reprocessed.
    const replay = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().duplicate).toBe(true);
    txns = await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } });
    expect(txns).toBe(1); // still exactly one — no double charge recorded
  });

  it('quarantines settlement after local checkout revocation without applying it to AR or the deposit', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Late', lastName: 'Settlement', outstandingBalance: 100 } });
    const appointment = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Cancelled visit',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id, appointmentId: appointment.id, status: 'cancelled', paymentUrl: null, publicToken: null });
    const deposit = await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id, paymentRequestId: pr.id,
      status: 'cancelled', requiredAmount: 50, collectedAmount: 0, reason: 'Appointment deposit', mode: 'live',
    } });
    await db.paymentAuthorityIntent.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id, paymentRequestId: pr.id,
      operation: 'deactivate', provider: 'stripe', providerReference: pr.providerReference, status: 'completed', completedAt: new Date(),
    } });
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: 5000, currency: pr.currency.toLowerCase() } } });

    const response = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ reconciliationRequired: true, settlementApplied: false });
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('reconciliation_required_paid');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'quarantined' } })).toBe(1);
    expect((await db.depositRequirement.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe('cancelled');
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(100);
    expect(await db.paymentAuthorityIntent.findUnique({ where: { paymentRequestId_operation: { paymentRequestId: pr.id, operation: 'reconcile_late_settlement' } } })).toMatchObject({ status: 'quarantined' });
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.late_settlement.quarantined' } })).toBe(1);

    const replay = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(replay.json().duplicate).toBe(true);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'quarantined' } })).toBe(1);
  });

  it('acknowledges a durably committed success when optional workflow fan-out fails', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Optional', lastName: 'Fanout', outstandingBalance: 100 },
    });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id });
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: 5000, currency: 'usd' } } });
    const removeFault = await installPaymentSuccessFanoutFailure(t.id);

    const response = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ received: true });
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('collected');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(50);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(1);
    expect(await db.businessEvent.count({ where: { tenantId: t.id, entityId: pr.id, eventType: 'payment.succeeded' } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBe(pr.id);

    await removeFault();
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(50);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(1);
    expect(await db.businessEvent.count({ where: { tenantId: t.id, entityId: pr.id, eventType: 'payment.succeeded' } })).toBe(0);
  });

  it('serializes simultaneous delivery of the same success event to one money and audit effect', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Concurrent', lastName: 'Payment', outstandingBalance: 100 },
    });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id });
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: 5000, currency: 'usd' } } });

    const responses = await Promise.all([
      webhook(body, { 'stripe-signature': stripeSignature(body) }),
      webhook(body, { 'stripe-signature': stripeSignature(body) }),
    ]);
    expect(responses.every(response => response.statusCode === 200)).toBe(true);
    expect(responses.filter(response => response.json().duplicate === true)).toHaveLength(1);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(50);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('collected');
  });

  it('collapses related distinct Stripe success event ids onto one payment transition', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Related', lastName: 'Events', outstandingBalance: 100 },
    });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id });
    const checkout = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: 5000, currency: 'usd' } } });
    const paymentIntent = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment_intent.succeeded', data: { object: { id: pr.providerReference, amount_received: 5000, currency: 'usd' } } });

    const responses = await Promise.all([
      webhook(checkout, { 'stripe-signature': stripeSignature(checkout) }),
      webhook(paymentIntent, { 'stripe-signature': stripeSignature(paymentIntent) }),
    ]);
    expect(responses.every(response => response.statusCode === 200)).toBe(true);
    expect(responses.filter(response => response.json().ignored === 'terminal_payment_state')).toHaveLength(1);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(50);
    const completedClaims = await db.idempotencyKey.count({ where: { scope: 'stripe.webhook', tenantId: t.id, resultId: pr.id } });
    expect(completedClaims).toBe(2);
  });

  it.each(['reconciliation_required', 'reconciliation_required_paid'])('reconciles success from %s and later checkout finalization cannot regress collected', async initialStatus => {
    const t = await makeTenant();
    const patient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Checkout', lastName: 'Race', outstandingBalance: 100 },
    });
    const appointment = await db.appointment.create({
      data: {
        tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Race test',
        startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000),
        status: 'CONFIRMED', channel: 'EMAIL', value: 50,
      },
    });
    const requirement = await db.depositRequirement.create({
      data: {
        tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id,
        status: 'requested', requiredAmount: 50, collectedAmount: 0,
        reason: 'Appointment deposit', mode: 'live',
      },
    });
    const finalizeActor = await db.user.create({
      data: {
        tenantId: t.id,
        email: `billing-${randomUUID()}@payment.test`,
        displayName: 'Payment finalizer',
        role: 'BILLING',
        active: true,
      },
    });
    const runAsBilling = <T>(fn: () => Promise<T>) => runInTenantContext({
      tenantId: t.id,
      actorId: finalizeActor.id,
      actorRole: 'BILLING',
      source: 'request',
    }, fn);
    const claim = await runAsBilling(() => claimPaymentLink(t.id, appointment.id, {
      branchId: t.branchId,
      patientId: patient.id,
      mode: 'live',
    }));
    expect(claim?.kind).toBe('claimed');
    if (!claim || claim.kind !== 'claimed') throw new Error('expected a fresh provider claim');
    expect((await db.depositRequirement.findUniqueOrThrow({ where: { id: requirement.id } })).paymentRequestId).toBe(claim.paymentRequestId);

    const providerReference = `pi_${randomUUID()}`;
    const outcome = {
      currency: 'USD',
      status: initialStatus === 'reconciliation_required_paid' ? 'paid' : 'pending',
      providerMode: 'live',
      providerReference,
      paymentUrl: 'https://pay.example/checkout/race',
    };
    const persisted = await runAsBilling(() => persistProviderOutcome(
      t.id,
      appointment.id,
      claim.paymentRequestId,
      outcome,
      new Date(Date.now() + 3_600_000),
    ));
    expect(persisted.count).toBe(1);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: claim.paymentRequestId } })).status).toBe(initialStatus);

    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'payment_intent.succeeded', data: { object: { id: providerReference, amount_received: 5000, currency: 'usd' } } });

    const response = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(response.statusCode).toBe(200);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: claim.paymentRequestId } })).status).toBe('collected');
    const reconciledRequirement = await db.depositRequirement.findUniqueOrThrow({ where: { id: requirement.id } });
    expect(reconciledRequirement.status).toBe('collected');
    expect(reconciledRequirement.paymentRequestId).toBe(claim.paymentRequestId);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: claim.paymentRequestId, status: 'succeeded' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: claim.paymentRequestId, action: 'payment.succeeded' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(50);

    const finalizeActorId = finalizeActor.id;
    const finalizeRequest = {
      id: `finalize-${randomUUID()}`,
      ip: '203.0.113.25',
      headers: { 'user-agent': 'payment-race-test' },
      auth: { tenantId: t.id, userId: finalizeActorId, role: 'BILLING' },
    } as never;
    const finalized = await runAsBilling(() => finalizePaymentLink(finalizeRequest, {
        appointmentId: appointment.id,
        requirementId: requirement.id,
        paymentRequestId: claim.paymentRequestId,
        amount: 50,
        providerKey: 'stripe',
        outcome,
      }));
    expect(finalized?.status).toBe('collected');
    const afterFinalizeRequirement = await db.depositRequirement.findUniqueOrThrow({ where: { id: requirement.id } });
    expect(afterFinalizeRequirement.status).toBe('collected');
    expect(afterFinalizeRequirement.paymentRequestId).toBe(claim.paymentRequestId);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: claim.paymentRequestId, status: 'succeeded' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: claim.paymentRequestId, action: 'payment.succeeded' } })).toBe(1);
  });

  it('does not reconcile or acknowledge success when mandatory webhook-receipt audit persistence fails', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: Math.round(Number(pr.amount) * 100), currency: pr.currency.toLowerCase() } } });
    const removeFault = await installPaymentAuditFailure(t.id, 'payment.webhook.received');

    const failed = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(failed.statusCode).toBe(500);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('link_sent');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBeNull();

    await removeFault();
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('collected');
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.webhook.received' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(1);
  });

  it('rolls back money movement and completion claim when the mandatory success audit fails', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: 5000, currency: 'usd' } } });
    const removeFault = await installPaymentAuditFailure(t.id, 'payment.succeeded');

    const failed = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(failed.statusCode).toBe(500);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('link_sent');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(0);

    await removeFault();
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('collected');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.succeeded' } })).toBe(1);
  });

  it('rolls back every refund state change when the mandatory refund audit fails, then retries exactly once', async () => {
    const t = await makeTenant();
    const patient = await db.patient.create({
      data: { tenantId: t.id, branchId: t.branchId, firstName: 'Refund', lastName: 'Patient', outstandingBalance: 10 },
    });
    const pr = await makePaymentRequest(t.id, t.branchId, { patientId: patient.id, status: 'collected' });
    const deposit = await db.depositRequirement.create({
      data: {
        tenantId: t.id, branchId: t.branchId, patientId: patient.id, paymentRequestId: pr.id,
        status: 'collected', requiredAmount: 50, collectedAmount: 50, collectedAt: new Date(), reason: 'Appointment deposit', mode: 'live',
      },
    });
    await db.paymentTransaction.create({
      data: {
        tenantId: t.id, branchId: t.branchId, patientId: patient.id, paymentRequestId: pr.id,
        amount: 50, currency: 'USD', status: 'succeeded', mode: 'live', providerReference: pr.providerReference,
        receivedAt: new Date(), rawResponse: { source: 'synthetic_prior_settlement' },
      },
    });
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'charge.refunded', data: { object: { id: pr.providerReference, amount_refunded: 5000, currency: 'usd' } } });
    const removeFault = await installPaymentAuditFailure(t.id, 'payment.refunded');

    const failed = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(failed.statusCode).toBe(500);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('collected');
    expect((await db.depositRequirement.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe('collected');
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(10);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'refunded' } })).toBe(0);
    expect(await db.integrationRunLog.count({ where: { tenantId: t.id, operation: 'webhook.refund' } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.refunded' } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBeNull();

    await removeFault();
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('refunded');
    expect((await db.depositRequirement.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe('refunded');
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(60);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'refunded' } })).toBe(1);
    expect(await db.integrationRunLog.count({ where: { tenantId: t.id, operation: 'webhook.refund' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.refunded' } })).toBe(1);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBe(pr.id);
  });

  it('rolls back the durable dispute fact when its mandatory audit fails, then retries without duplication', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId, { status: 'collected' });
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'charge.dispute.created', data: { object: { id: pr.providerReference, amount: 5000 } } });
    const removeFault = await installPaymentAuditFailure(t.id, 'payment.dispute.created');

    const failed = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(failed.statusCode).toBe(500);
    expect(await db.integrationRunLog.count({ where: { tenantId: t.id, operation: 'webhook.dispute' } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.dispute.created' } })).toBe(0);
    expect(await db.revenueProtectionAlert.count({ where: { tenantId: t.id, sourceType: 'payment_dispute' } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBeNull();

    await removeFault();
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect(await db.integrationRunLog.count({ where: { tenantId: t.id, operation: 'webhook.dispute' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: 'payment.dispute.created' } })).toBe(1);
    expect(await db.revenueProtectionAlert.count({ where: { tenantId: t.id, sourceType: 'payment_dispute' } })).toBe(1);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBe(pr.id);
  });

  it.each([
    { eventType: 'payment_intent.payment_failed', action: 'payment.failed' as const, status: 'failed' },
    { eventType: 'checkout.session.expired', action: 'payment.expired' as const, status: 'expired' },
  ])('rolls back $action state and evidence on audit failure, then cleanly retries', async ({ eventType, action, status }) => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: eventType, data: { object: { id: pr.providerReference, amount_total: Math.round(Number(pr.amount) * 100), currency: pr.currency.toLowerCase() } } });
    const removeFault = await installPaymentAuditFailure(t.id, action);

    const failed = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(failed.statusCode).toBe(500);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe('link_sent');
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action } })).toBe(0);
    expect(await db.staffTask.count({ where: { tenantId: t.id, metadata: { path: ['paymentRequestId'], equals: pr.id } } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBeNull();

    await removeFault();
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe(status);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action } })).toBe(1);
    expect(await db.staffTask.count({ where: { tenantId: t.id, metadata: { path: ['paymentRequestId'], equals: pr.id } } })).toBe(1);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBe(pr.id);

    const duplicate = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().duplicate).toBe(true);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action } })).toBe(1);
    expect(await db.staffTask.count({ where: { tenantId: t.id, metadata: { path: ['paymentRequestId'], equals: pr.id } } })).toBe(1);
  });

  it.each([
    { eventType: 'payment_intent.payment_failed', terminalStatus: 'refunded' },
    { eventType: 'checkout.session.expired', terminalStatus: 'failed' },
  ])('does not regress $terminalStatus on a later $eventType event', async ({ eventType, terminalStatus }) => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId, { status: terminalStatus });
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: eventType, data: { object: { id: pr.providerReference, amount_total: Math.round(Number(pr.amount) * 100), currency: pr.currency.toLowerCase() } } });

    const response = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(response.statusCode).toBe(200);
    expect(response.json().ignored).toBe('terminal_payment_state');
    expect((await db.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe(terminalStatus);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: pr.id, action: { in: ['payment.failed', 'payment.expired'] } } })).toBe(0);
    expect((await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } })).resultId).toBe(pr.id);
  });

  it('acknowledges (200) a verified event with no matching payment request', async () => {
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'charge.succeeded', data: { object: { id: `cs_unmatched_${randomUUID()}` } } });
    const res = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(res.statusCode).toBe(200);
  });

  it('is crash-safe: a webhook that throws before completing is REPROCESSED on retry, not permanently skipped', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { object: { id: pr.providerReference, amount_total: Math.round(Number(pr.amount) * 100), currency: pr.currency.toLowerCase() } } });

    // Inject the failure in the real PostgreSQL engine. Mocking the fixture
    // client cannot affect the restricted runtime transaction and would not be
    // valid rollback evidence. A non-transactional sequence makes the trigger
    // fail exactly once for this payment request; the second delivery exercises
    // the real retry path. Identifiers contain only generated hex characters.
    const suffix = randomUUID().replaceAll('-', '');
    const sequenceName = `test_payment_fail_seq_${suffix}`;
    const functionName = `test_payment_fail_fn_${suffix}`;
    const triggerName = `test_payment_fail_trg_${suffix}`;
    await db.$executeRawUnsafe(`CREATE SEQUENCE public."${sequenceName}"`);
    await db.$executeRawUnsafe(`GRANT USAGE, SELECT, UPDATE ON SEQUENCE public."${sequenceName}" TO app_rls`);
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."paymentRequestId" = '${pr.id}'::uuid
           AND nextval('public."${sequenceName}"') = 1 THEN
          RAISE EXCEPTION 'injected payment reconciliation failure';
        END IF;
        RETURN NEW;
      END
      $fn$
    `);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER "${triggerName}"
      BEFORE INSERT ON public."PaymentTransaction"
      FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()
    `);
    databaseCleanup.push(async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."PaymentTransaction"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
      await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS public."${sequenceName}"`);
    });

    const first = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(first.statusCode).toBeGreaterThanOrEqual(500);

    // Nothing collected, no transaction recorded, and the claim is left INCOMPLETE
    // (no resultId) so it remains reprocessable.
    expect((await db.paymentRequest.findUnique({ where: { id: pr.id }, select: { status: true } }))?.status).toBe('link_sent');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id } })).toBe(0);
    const key = await db.idempotencyKey.findUnique({ where: { scope_key: { scope: 'stripe.webhook', key: eventId } } });
    expect(key).not.toBeNull();
    expect(key?.resultId ?? null).toBeNull();

    // Stripe retries the SAME event id → MUST be reprocessed (not acknowledged as a
    // duplicate) so the payment is finally reconciled exactly once.
    const retry = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBeUndefined();
    expect((await db.paymentRequest.findUnique({ where: { id: pr.id }, select: { status: true } }))?.status).toBe('collected');
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);

    // A FURTHER redelivery after completion IS acknowledged as a duplicate — no double record.
    const dup = await webhook(body, { 'stripe-signature': stripeSignature(body) });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: pr.id, status: 'succeeded' } })).toBe(1);

  });
});

describe('money path — public checkout is tokenized and patient-safe', () => {
  it('returns a minimal patient-safe summary for a valid token and 404 for unknown', async () => {
    const t = await makeTenant();
    const pr = await makePaymentRequest(t.id, t.branchId);

    const ok = await app.inject({ method: 'GET', url: `/v1/payments/public/checkout/${pr.publicToken}` });
    expect(ok.statusCode).toBe(200);
    const bodyText = ok.body;
    // never leak internal identifiers/PHI through the public route
    expect(bodyText).not.toContain(t.id);
    expect(bodyText).not.toContain(pr.id);
    expect(bodyText).not.toContain('tenantId');
    const json = ok.json();
    expect(json.status).toBe('pending');
    expect(typeof json.amount).toBe('number');
    expect(json.checkoutUrl).toBe('https://pay.example/checkout/abc');

    const missing = await app.inject({ method: 'GET', url: `/v1/payments/public/checkout/${randomUUID()}` });
    expect(missing.statusCode).toBe(404);
  });
});

describe('money path — authed payment routes require auth', () => {
  it('rejects unauthenticated access to the payment-request queue (401)', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/payments/payment-requests' });
    expect(res.statusCode).toBe(401);
  });
});
