import 'dotenv/config';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_revenue_findings_adversarial';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

vi.mock('../workers/queues', () => ({
  redisConnection: {}, autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined, complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined, campaignQueue: { add: async () => undefined }, registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { runInTenantContext } = await import('../lib/tenantContext');
const { cancelAppointmentWithFinancialFence } = await import('../lib/deposits');
const { PLANS } = await import('../modules/subscriptions/catalog');
const { env } = await import('../config/env');
const { integrationCorrelationDigest } = await import('../lib/integrationRunLog');

let app: FastifyInstance;
const tenants: string[] = [];
const secret = process.env.STRIPE_WEBHOOK_SECRET!;

function signature(body: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}
const webhook = (event: unknown) => {
  const body = JSON.stringify(event);
  return app.inject({ method: 'POST', url: '/v1/revenue-protection/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': signature(body) }, payload: body });
};

async function tenant() {
  const id = randomUUID();
  tenants.push(id);
  await db.tenant.create({ data: { id, name: `Revenue findings ${id.slice(0, 6)}`, slug: `rev-find-${id.slice(0, 8)}` } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'Revenue branch', location: 'Synthetic' } });
  const owner = await db.user.create({ data: { tenantId: id, role: 'OWNER', email: `owner-${id}@invalid.test`, displayName: 'Owner' } });
  const reviewer = await db.user.create({ data: { tenantId: id, role: 'OWNER', email: `reviewer-${id}@invalid.test`, displayName: 'Reviewer' } });
  return { id, branchId: branch.id, ownerId: owner.id, reviewerId: reviewer.id };
}
const headers = (t: { id: string }, userId: string, role = 'OWNER', branchId?: string) => ({ authorization: `Bearer ${app.jwt.sign({ userId, tenantId: t.id, role, branchId, type: 'access' })}`, 'content-type': 'application/json' });

beforeAll(async () => {
  const definition = PLANS.find(plan => plan.key === 'enterprise')!;
  const plan = await db.subscriptionPlan.upsert({ where: { key: definition.key }, update: {}, create: { key: definition.key, name: definition.name, description: definition.description, tier: definition.tier } });
  for (const feature of definition.features) await db.subscriptionPlanFeature.upsert({
    where: { planId_featureKey: { planId: plan.id, featureKey: feature.featureKey } }, update: { included: true },
    create: { planId: plan.id, featureKey: feature.featureKey, included: true },
  });
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  for (const id of tenants) await db.tenant.delete({ where: { id } }).catch(() => undefined);
  await app.close();
  await db.$disconnect();
});

describe('independent revenue/payments findings closure', () => {
  it('applies Stripe cumulative refunds as monotonic deltas across partial, replay, out-of-order, and full events', async () => {
    const t = await tenant();
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 100, currency: 'USD', status: 'link_sent', reason: 'Cumulative refund', mode: 'live', providerReference: `ch_${randomUUID()}` } });
    expect((await webhook({ id: `evt_${randomUUID()}`, type: 'charge.succeeded', data: { object: { id: payment.providerReference, amount: 10000, currency: 'usd' } } })).statusCode).toBe(200);

    for (const cumulative of [2500, 6000, 6000, 4000, 10000]) {
      expect((await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: payment.providerReference, amount_refunded: cumulative, currency: 'usd' } } })).statusCode).toBe(200);
    }
    const refunds = await db.paymentTransaction.findMany({ where: { paymentRequestId: payment.id, status: 'refunded' }, orderBy: { createdAt: 'asc' } });
    expect(refunds.map(row => Number(row.amount))).toEqual([25, 35, 40]);
    expect(refunds.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(100);
    const current = await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } });
    expect(Number(current.providerRefundedAmount)).toBe(100);
    expect(current.status).toBe('refunded');
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: { in: ['payment.refund.cumulative_replay_ignored', 'payment.refund.out_of_order_ignored'] }, resourceId: payment.id } })).toBe(2);
  });

  it('reserves manual reconciliation capacity and invalidates stale evidence when the ledger generation changes', async () => {
    const t = await tenant();
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 100, currency: 'USD', status: 'link_sent', reason: 'Reservation race', mode: 'live', providerReference: `cs_${randomUUID()}` } });
    const submit = (amount: number) => app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/reconciliations`, headers: headers(t, t.ownerId), payload: { amount, evidenceReference: `evidence-${randomUUID()}`, note: 'Independent evidence retained for controller review.' } });
    const race = await Promise.all([submit(70), submit(70)]);
    expect(race.filter(result => result.statusCode === 201)).toHaveLength(1);
    expect(race.filter(result => [400, 409].includes(result.statusCode))).toHaveLength(1);
    const reserved = await db.paymentReconciliationCase.aggregate({ _sum: { amount: true }, where: { tenantId: t.id, paymentRequestId: payment.id, status: 'pending_review' } });
    expect(Number(reserved._sum.amount)).toBe(70);

    const valid = await submit(30);
    expect(valid.statusCode).toBe(201);
    await db.paymentRequest.update({ where: { id: payment.id }, data: { ledgerVersion: { increment: 1 } } });
    const review = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-reconciliations/${valid.json().id}/review`, headers: headers(t, t.reviewerId), payload: { decision: 'approve', note: 'The evidence was reviewed after a ledger change.' } });
    expect(review.statusCode).toBe(409);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id } })).toBe(0);
  });

  it('runs an operable two-person refund queue without claiming provider success before the signed webhook', async () => {
    const t = await tenant();
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 80, currency: 'USD', status: 'link_sent', reason: 'Refund workflow', mode: 'live', providerReference: `ch_${randomUUID()}` } });
    await webhook({ id: `evt_${randomUUID()}`, type: 'charge.succeeded', data: { object: { id: payment.providerReference, amount: 8000, currency: 'usd' } } });
    const requested = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/refunds`, headers: headers(t, t.ownerId), payload: { amount: 30, reason: 'Patient refund requested after payment review.', evidenceReferences: ['provider-receipt-30'] } });
    expect(requested.statusCode).toBe(201);
    const operation = requested.json();
    expect((await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/approve`, headers: headers(t, t.ownerId), payload: { version: operation.version, note: 'Self approval must never be accepted here.' } })).statusCode).toBe(403);
    const approved = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/approve`, headers: headers(t, t.reviewerId), payload: { version: operation.version, note: 'Independent reviewer verified the refund evidence.' } });
    expect(approved.statusCode).toBe(200);
    const initiated = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.reviewerId), payload: { version: approved.json().version } });
    expect(initiated.statusCode).toBe(409);
    expect(initiated.json()).toMatchObject({ status: 'provider_failed', manualProviderActionRequired: true, providerOperationSucceeded: false });
    await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: payment.providerReference, amount_refunded: 3000, currency: 'usd' } } });
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } })).toMatchObject({ status: 'succeeded', providerAppliedAmount: expect.anything() });
    expect(Number((await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } })).providerAppliedAmount)).toBe(30);
    const queue = await app.inject({ method: 'GET', url: '/v1/revenue-protection/payment-operations', headers: headers(t, t.ownerId) });
    expect(queue.statusCode).toBe(200);
    expect(queue.json().cases.some((row: { id: string }) => row.id === operation.id)).toBe(true);
    const detail = await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-operations/${operation.id}`, headers: headers(t, t.ownerId) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: operation.id, status: 'succeeded' });

    const reserved = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/refunds`, headers: headers(t, t.ownerId), payload: { amount: 50, reason: 'Reserve the remaining refundable balance for review.', evidenceReferences: ['provider-receipt-remaining'] } });
    expect(reserved.statusCode).toBe(201);
    const cancelled = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${reserved.json().id}/cancel`, headers: headers(t, t.ownerId), payload: { version: reserved.json().version, note: 'The requester withdrew this unreviewed operation.' } });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' });
    const capacityReleased = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/refunds`, headers: headers(t, t.ownerId), payload: { amount: 50, reason: 'Create a replacement after cancellation released capacity.', evidenceReferences: ['provider-receipt-replacement'] } });
    expect(capacityReleased.statusCode).toBe(201);
  });

  it('persists a deadline-bound dispute and prepares evidence without claiming provider submission', async () => {
    const t = await tenant();
    const providerReference = `pi_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 90, currency: 'USD', status: 'link_sent', reason: 'Dispute workflow', mode: 'live', providerReference } });
    await webhook({ id: `evt_${randomUUID()}`, type: 'payment_intent.succeeded', data: { object: { id: providerReference, amount: 9000, currency: 'usd' } } });
    const disputeId = `dp_${randomUUID()}`;
    const deadline = Math.floor(Date.now() / 1000) + 86_400;
    const received = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.dispute.created', data: { object: { id: disputeId, payment_intent: providerReference, amount: 9000, currency: 'usd', status: 'needs_response', reason: 'unrecognized', evidence_details: { due_by: deadline } } } });
    expect(received.statusCode).toBe(200);
    const operation = await db.paymentOperationCase.findFirstOrThrow({ where: { tenantId: t.id, paymentRequestId: payment.id, kind: 'dispute' } });
    expect(operation).toMatchObject({ status: 'needs_response', providerReference: disputeId, fanoutStatus: 'completed' });
    expect(Math.floor(operation.deadlineAt!.getTime() / 1000)).toBe(deadline);
    const evidence = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/evidence`, headers: headers(t, t.ownerId), payload: { version: operation.version, evidenceReferences: ['secure-dispute-bundle-1'], responseNote: 'The evidence bundle was reviewed and is ready for submission.' } });
    expect(evidence.statusCode).toBe(200);
    expect(evidence.json()).toMatchObject({ status: 'response_ready' });
    const initiated = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.ownerId), payload: { version: evidence.json().version } });
    expect(initiated.statusCode).toBe(409);
    expect(initiated.json()).toMatchObject({ status: 'provider_failed', lastErrorCode: 'MANUAL_PROVIDER_DISPUTE_SUBMISSION_REQUIRED', manualProviderActionRequired: true, providerOperationSucceeded: false });
    expect(await db.paymentOperationCase.count({ where: { id: operation.id, status: 'provider_pending' } })).toBe(0);
  });

  it('atomically fences cancellation money state and quarantines a provider settlement arriving after cancellation', async () => {
    const t = await tenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Cancel', lastName: 'Fence', outstandingBalance: 100 } });
    const appointment = await db.appointment.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Visit', startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CONFIRMED', channel: 'VIDEO' } });
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id, amount: 50, currency: 'USD', status: 'link_sent', reason: 'Deposit', mode: 'live', providerReference: `ch_${randomUUID()}`, publicToken: randomUUID(), paymentUrl: 'https://checkout.example.test/session' } });
    const requirement = await db.depositRequirement.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: appointment.id, paymentRequestId: payment.id, status: 'link_sent', requiredAmount: 50, reason: 'Deposit', mode: 'live' } });
    await runInTenantContext({ tenantId: t.id, actorId: t.ownerId, actorRole: 'OWNER', source: 'request' }, () => cancelAppointmentWithFinancialFence(t.id, appointment.id, {
      actorUserId: t.ownerId, expectedAppointmentStatuses: ['CONFIRMED'], auditAction: 'appointment.cancelled', source: 'staff', sourceModule: 'appointments', reason: 'Patient cancelled',
    }));
    expect(await db.appointment.findUnique({ where: { id: appointment.id } })).toMatchObject({ status: 'CANCELED' });
    expect(await db.paymentRequest.findUnique({ where: { id: payment.id } })).toMatchObject({ status: 'cancelled_reconciliation_required', publicToken: null, paymentUrl: null });
    expect(await db.depositRequirement.findUnique({ where: { id: requirement.id } })).toMatchObject({ status: 'cancelled' });
    expect(await db.paymentOperationCase.count({ where: { paymentRequestId: payment.id, kind: 'provider_session_cancellation', status: 'requested' } })).toBe(1);

    const late = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.succeeded', data: { object: { id: payment.providerReference, amount: 5000, currency: 'usd' } } });
    expect(late.json()).toMatchObject({ reconciliationRequired: true, status: 'post_cancel_settlement_detected' });
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id, status: 'succeeded' } })).toBe(0);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id, status: 'post_cancel_succeeded' } })).toBe(1);
    expect(await db.paymentOperationCase.count({ where: { paymentRequestId: payment.id, kind: 'refund', status: 'requested' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(100);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: payment.id, action: 'payment.cancelled.fenced' } })).toBe(1);

    const paidAppointment = await db.appointment.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'Paid visit', startsAt: new Date(Date.now() + 172_800_000), endsAt: new Date(Date.now() + 174_600_000), status: 'CONFIRMED', channel: 'VIDEO' } });
    const paid = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, appointmentId: paidAppointment.id, amount: 40, currency: 'USD', status: 'link_sent', reason: 'Paid before cancellation', mode: 'live', providerReference: `ch_${randomUUID()}` } });
    await webhook({ id: `evt_${randomUUID()}`, type: 'charge.succeeded', data: { object: { id: paid.providerReference, amount: 4000, currency: 'usd' } } });
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(60);
    await runInTenantContext({ tenantId: t.id, actorId: t.ownerId, actorRole: 'OWNER', source: 'request' }, () => cancelAppointmentWithFinancialFence(t.id, paidAppointment.id, {
      actorUserId: t.ownerId, expectedAppointmentStatuses: ['CONFIRMED'], auditAction: 'appointment.cancelled', source: 'staff', sourceModule: 'appointments', reason: 'Paid appointment cancelled',
    }));
    expect(await db.paymentRequest.findUnique({ where: { id: paid.id } })).toMatchObject({ status: 'cancelled_refund_required' });
    await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: paid.providerReference, amount_refunded: 4000, currency: 'usd' } } });
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(100);
    expect(await db.paymentRequest.findUnique({ where: { id: paid.id } })).toMatchObject({ status: 'cancelled_refunded' });
  });

  it('rejects submission and review across every cancelled payment state without minting money or reducing AR', async () => {
    const t = await tenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Terminal', lastName: 'Fence', outstandingBalance: 600 } });
    const terminalStates = [
      'cancelled',
      'cancelled_reconciliation_required',
      'cancelled_refund_required',
      'cancelled_settlement_detected',
      'cancelled_partially_refunded',
      'cancelled_refunded',
    ];
    for (const [index, status] of terminalStates.entries()) {
      const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, amount: 25, currency: 'USD', status: 'link_sent', reason: `Terminal ${status}`, mode: 'live', providerReference: `ch_${randomUUID()}` } });
      const pending = await db.paymentReconciliationCase.create({ data: {
        tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, amount: 25, currency: 'USD',
        evidenceReference: `terminal-${index}-${randomUUID()}`, note: 'Evidence existed before cancellation fencing.', requestedByUserId: t.ownerId, paymentLedgerVersion: payment.ledgerVersion,
      } });
      await db.paymentRequest.update({ where: { id: payment.id }, data: { status, ledgerVersion: { increment: 1 } } });
      const submit = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/reconciliations`, headers: headers(t, t.ownerId), payload: { amount: 10, evidenceReference: `blocked-${index}-${randomUUID()}`, note: 'This terminal payment must reject new evidence.' } });
      expect(submit.statusCode, status).toBe(409);
      const review = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-reconciliations/${pending.id}/review`, headers: headers(t, t.reviewerId), payload: { decision: 'approve', note: 'This terminal payment must reject approval.' } });
      expect(review.statusCode, status).toBe(409);
      const staleView = await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-reconciliations/${pending.id}`, headers: headers(t, t.reviewerId) });
      expect(staleView.json(), status).toMatchObject({ canApprove: false, canReject: true, approvalBlockReason: 'payment_terminal', rejectionBlockReason: null });
      const rejection = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-reconciliations/${pending.id}/review`, headers: headers(t, t.reviewerId), payload: { decision: 'reject', note: 'Rejecting evidence made stale by the terminal payment lifecycle.' } });
      expect(rejection.statusCode, status).toBe(200);
      expect(rejection.json()).toMatchObject({ status: 'rejected' });
    }
    expect(await db.paymentTransaction.count({ where: { tenantId: t.id, paymentRequest: { patientId: patient.id } } })).toBe(0);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(600);
  });

  it('exposes a permissioned, branch-safe, cursor-paginated reconciliation review queue and detail', async () => {
    const t = await tenant();
    const otherBranch = await db.branch.create({ data: { tenantId: t.id, name: 'Other revenue branch', location: 'Synthetic' } });
    const branchReviewer = await db.user.create({ data: { tenantId: t.id, branchId: t.branchId, role: 'BILLING', email: `branch-reviewer-${t.id}@invalid.test`, displayName: 'Branch Reviewer' } });
    const branchRequester = await db.user.create({ data: { tenantId: t.id, branchId: t.branchId, role: 'BILLING', email: `branch-requester-${t.id}@invalid.test`, displayName: 'Branch Requester' } });
    const paymentA = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 100, currency: 'USD', status: 'link_sent', reason: 'Branch A', mode: 'mock' } });
    const paymentB = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: otherBranch.id, amount: 100, currency: 'USD', status: 'link_sent', reason: 'Branch B', mode: 'mock' } });
    const createCase = (paymentRequestId: string, branchId: string, suffix: string) => db.paymentReconciliationCase.create({ data: {
      tenantId: t.id, branchId, paymentRequestId, amount: 10, currency: 'USD', evidenceReference: `queue-${suffix}-${randomUUID()}`,
      note: 'Independent evidence retained for branch-safe review.', requestedByUserId: branchRequester.id, paymentLedgerVersion: 0,
    } });
    const a1 = await createCase(paymentA.id, t.branchId, 'a1');
    await createCase(paymentA.id, t.branchId, 'a2');
    const b1 = await createCase(paymentB.id, otherBranch.id, 'b1');

    const scopedHeaders = headers(t, branchReviewer.id, 'BILLING', t.branchId);
    const first = await app.inject({ method: 'GET', url: '/v1/revenue-protection/payment-reconciliations?limit=1', headers: scopedHeaders });
    expect(first.statusCode).toBe(200);
    expect(first.json().cases).toHaveLength(1);
    expect(first.json().cases[0]).toMatchObject({ branchId: t.branchId, canReview: true, canApprove: true, canReject: true, requestedByName: 'Branch Requester', paymentLedgerCurrent: true });
    expect(first.json().nextCursor).toEqual(expect.any(String));
    const second = await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-reconciliations?limit=1&cursor=${first.json().nextCursor}`, headers: scopedHeaders });
    expect(second.statusCode).toBe(200);
    expect(second.json().cases).toHaveLength(1);
    expect(second.json().cases[0].branchId).toBe(t.branchId);
    const foreignCursor = await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-reconciliations?cursor=${b1.id}`, headers: scopedHeaders });
    expect(foreignCursor.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-reconciliations/${a1.id}`, headers: scopedHeaders })).json()).toMatchObject({ id: a1.id, evidenceReference: a1.evidenceReference, canReview: true, canApprove: true, canReject: true });
    expect((await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-reconciliations/${b1.id}`, headers: scopedHeaders })).statusCode).toBe(403);

    const otherTenant = await tenant();
    expect((await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-reconciliations/${a1.id}`, headers: headers(otherTenant, otherTenant.ownerId) })).statusCode).toBe(404);
  });

  it('revokes checkout after partial manual reconciliation and quarantines every later processor settlement without reducing AR twice', async () => {
    const t = await tenant();
    const patient = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Partial', lastName: 'Manual', outstandingBalance: 100 } });
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: patient.id, amount: 100, currency: 'USD', status: 'link_sent', reason: 'Partial manual proof', mode: 'live',
      providerReference: `cs_${randomUUID()}`, publicToken: randomUUID(), paymentUrl: 'https://checkout.example.test/manual-partial', linkExpiresAt: new Date(Date.now() + 86_400_000),
    } });
    const submitted = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/reconciliations`, headers: headers(t, t.ownerId), payload: { amount: 40, evidenceReference: `partial-${randomUUID()}`, note: 'Independent evidence confirms a forty dollar offline payment.' } });
    expect(submitted.statusCode).toBe(201);
    const reviewed = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-reconciliations/${submitted.json().id}/review`, headers: headers(t, t.reviewerId), payload: { decision: 'approve', note: 'Independent reviewer validated the offline payment evidence.' } });
    expect(reviewed.statusCode).toBe(200);
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'manual_partial_reconciliation_required', paymentUrl: null, publicToken: null });
    expect(await db.paymentOperationCase.count({ where: { paymentRequestId: payment.id, kind: 'provider_session_cancellation', status: 'requested' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(60);

    const late = await webhook({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed', data: { object: { id: payment.providerReference, client_reference_id: payment.id, payment_status: 'paid', amount_total: 10000, currency: 'usd' } } });
    expect(late.json()).toMatchObject({ reconciliationRequired: true, status: 'post_manual_reconciliation_settlement_detected' });
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id, status: 'succeeded', mode: { not: 'manual_reconciliation' } } })).toBe(0);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id, status: 'post_reconciliation_succeeded' } })).toBe(1);
    expect(Number((await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).outstandingBalance)).toBe(60);
    expect(await db.paymentOperationCase.count({ where: { paymentRequestId: payment.id, kind: 'refund', status: 'requested' } })).toBe(1);

    const replay = await webhook({ id: `evt_${randomUUID()}`, type: 'payment_intent.succeeded', data: { object: { id: payment.providerReference, amount: 10000, currency: 'usd' } } });
    expect(replay.json()).toMatchObject({ reconciliationRequired: true, ignored: 'post_manual_reconciliation_settlement_replay' });
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id, status: 'post_reconciliation_succeeded' } })).toBe(1);
  });

  it('keeps won/lost dispute outcomes terminal and preserves their original completion instant', async () => {
    const t = await tenant();
    const providerReference = `pi_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 75, currency: 'USD', status: 'link_sent', reason: 'Terminal dispute', mode: 'live', providerReference } });
    await webhook({ id: `evt_${randomUUID()}`, type: 'payment_intent.succeeded', data: { object: { id: providerReference, amount: 7500, currency: 'usd' } } });
    const disputeId = `dp_${randomUUID()}`;
    await webhook({ id: `evt_${randomUUID()}`, type: 'charge.dispute.closed', data: { object: { id: disputeId, payment_intent: providerReference, amount: 7500, currency: 'usd', status: 'won' } } });
    const terminal = await db.paymentOperationCase.findFirstOrThrow({ where: { paymentRequestId: payment.id, kind: 'dispute', providerReference: disputeId } });
    expect(terminal.completedAt).not.toBeNull();
    for (const status of ['needs_response', 'under_review', 'lost']) {
      const result = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.dispute.updated', data: { object: { id: disputeId, payment_intent: providerReference, amount: 7500, currency: 'usd', status } } });
      expect(result.json()).toMatchObject({ received: true, ignored: 'terminal_dispute_state' });
    }
    const retained = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: terminal.id } });
    expect(retained.status).toBe('won');
    expect(retained.completedAt?.toISOString()).toBe(terminal.completedAt?.toISOString());
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'payment.dispute.out_of_order_ignored', resourceId: terminal.id } })).toBe(3);
  });

  it('manual-routes non-actionable refund initiation without leaving provider_pending work', async () => {
    const t = await tenant();
    const scenarios = [
      { mode: 'mock', providerReference: `ch_${randomUUID()}` },
      { mode: 'live', providerReference: `cs_${randomUUID()}` },
    ];
    for (const [index, scenario] of scenarios.entries()) {
      const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 30, currency: 'USD', status: 'collected', reason: 'Manual route', ...scenario } });
      await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, amount: 30, currency: 'USD', status: 'succeeded', mode: scenario.mode, providerReference: scenario.providerReference } });
      const operation = await db.paymentOperationCase.create({ data: {
        tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'approved', amount: 10, currency: 'USD', reason: 'Reviewed refund cannot call this provider reference.',
        evidence: { references: [`manual-route-${index}`] }, requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, approvedAt: new Date(), paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 10,
      } });
      const initiated = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.reviewerId), payload: { version: operation.version } });
      expect(initiated.statusCode).toBe(409);
      expect(initiated.json()).toMatchObject({
        status: 'provider_failed',
        manualProviderActionRequired: true,
        providerOperationSucceeded: false,
        fanoutStatus: 'not_required',
        refundReservationHeld: true,
        refundReservationReleaseAllowed: true,
        followUpDeliveryFailed: false,
      });
      expect(await db.paymentOperationCase.count({ where: { id: operation.id, status: 'provider_pending' } })).toBe(0);
      const cancelled = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/cancel`,
        headers: headers(t, t.reviewerId),
        payload: { version: initiated.json().version, note: 'Release the explicitly never-dispatched manual allocation.' },
      });
      expect(cancelled.statusCode).toBe(200);
      expect((await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment/${payment.id}/refunds`,
        headers: headers(t, t.ownerId),
        payload: { amount: 30, reason: 'The never-dispatched manual allocation was safely released.', evidenceReferences: [`manual-release-${index}`] },
      })).statusCode).toBe(201);
    }
  });

  it('recovers a crash-safe provider_dispatching refund from the signed webhook instead of leaving false pending state', async () => {
    const t = await tenant();
    const providerReference = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 50, currency: 'USD', status: 'collected', reason: 'Dispatch recovery', mode: 'live', providerReference } });
    await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, amount: 50, currency: 'USD', status: 'succeeded', mode: 'live', providerReference } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'provider_dispatching', amount: 20, currency: 'USD', reason: 'Provider request may have succeeded before local acknowledgement.',
      evidence: { providerDeliveryAcknowledged: false }, requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, approvedAt: new Date(), initiatedAt: new Date(), paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 20,
    } });
    const confirmed = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: providerReference, amount_refunded: 2000, currency: 'usd' } } });
    expect(confirmed.statusCode).toBe(200);
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } })).toMatchObject({ status: 'succeeded', fanoutStatus: 'completed', lastErrorCode: null });
    expect(Number((await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } })).providerAppliedAmount)).toBe(20);
  });

  it('persists normal cs/pi/ch aliases so metadata-free signed disputes resolve and refunds target the charge', async () => {
    const t = await tenant();
    const checkoutSession = `cs_${randomUUID()}`;
    const paymentIntent = `pi_${randomUUID()}`;
    const charge = `ch_${randomUUID()}`;
    const dispute = `dp_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, amount: 64, currency: 'USD', status: 'link_sent', reason: 'Stripe alias chain', mode: 'live', providerReference: checkoutSession,
    } });

    expect((await webhook({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed', data: { object: {
      id: checkoutSession, payment_intent: paymentIntent, payment_status: 'paid', amount_total: 6400, currency: 'usd',
    } } })).statusCode).toBe(200);
    expect((await webhook({ id: `evt_${randomUUID()}`, type: 'payment_intent.succeeded', data: { object: {
      id: paymentIntent, latest_charge: charge, amount_received: 6400, currency: 'usd',
    } } })).statusCode).toBe(200);
    const disputeResult = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.dispute.created', data: { object: {
      id: dispute, charge, amount: 6400, currency: 'usd', status: 'needs_response', reason: 'unrecognized',
    } } });
    expect(disputeResult.statusCode).toBe(200);
    expect(await db.paymentOperationCase.count({ where: { paymentRequestId: payment.id, kind: 'dispute', providerReference: dispute } })).toBe(1);
    expect((await db.paymentProviderReference.findMany({ where: { paymentRequestId: payment.id }, select: { reference: true } })).map(row => row.reference).sort())
      .toEqual([charge, checkoutSession, dispute, paymentIntent].sort());

    const currentPayment = await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } });
    const refund = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'approved', amount: 10, currency: 'USD', reason: 'Alias-selected refund.',
      evidence: { references: ['alias-refund-review'] }, requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, approvedAt: new Date(), paymentLedgerVersion: currentPayment.ledgerVersion, providerTargetAmount: 10,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    let capturedBody = '';
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = 'sk_test_adversarial_alias';
      globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ id: `re_${randomUUID()}`, status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      const initiated = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${refund.id}/initiate`, headers: headers(t, t.reviewerId), payload: { version: refund.version } });
      expect(initiated.statusCode).toBe(200);
      expect(initiated.json()).toMatchObject({ status: 'provider_pending', providerOperationSucceeded: false });
      expect(new URLSearchParams(capturedBody).get('charge')).toBe(charge);
      expect(new URLSearchParams(capturedBody).get('payment_intent')).toBeNull();
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it('executes legacy provider_pending session cancellation and never regresses a faster signed expiry webhook', async () => {
    const t = await tenant();
    const checkoutSession = `cs_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, amount: 45, currency: 'USD', status: 'cancelled_reconciliation_required', reason: 'Legacy cancellation recovery', mode: 'live', providerReference: checkoutSession,
    } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'provider_session_cancellation', status: 'provider_pending', amount: 0, currency: 'USD', reason: 'Recover the previously stranded provider session expiration.',
      evidence: { providerReference: checkoutSession }, providerReference: checkoutSession, requestedByUserId: t.ownerId, initiatedAt: new Date(), fanoutStatus: 'pending', paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 0,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    let idempotencyKey = '';
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = 'sk_test_adversarial_expiry';
      globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        idempotencyKey = String(new Headers(init?.headers).get('idempotency-key') ?? '');
        const signed = await webhook({ id: `evt_${randomUUID()}`, type: 'checkout.session.expired', data: { object: { id: checkoutSession } } });
        expect(signed.statusCode).toBe(200);
        throw new Error('synthetic transport loss after Stripe emitted the signed expiry');
      });
      const initiated = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.ownerId), payload: { version: operation.version } });
      expect(initiated.statusCode).toBe(200);
      expect(initiated.json()).toMatchObject({ status: 'succeeded', providerOperationSucceeded: true, lastErrorCode: null });
      expect(idempotencyKey).toBe(`carecommand-expire:${operation.id}`);
      expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'cancelled' });
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it('truthfully fails and idempotently retries a session expiration after transport failure', async () => {
    const t = await tenant();
    const checkoutSession = `cs_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, amount: 35, currency: 'USD', status: 'cancelled_reconciliation_required', reason: 'Retryable session expiration', mode: 'live', providerReference: checkoutSession,
    } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'provider_session_cancellation', status: 'requested', amount: 0, currency: 'USD', reason: 'Expire the provider checkout with a recoverable request.',
      evidence: { providerReference: checkoutSession }, providerReference: checkoutSession, requestedByUserId: t.ownerId, paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 0,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    const idempotencyKeys: string[] = [];
    let calls = 0;
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = 'sk_test_adversarial_expiry_retry';
      globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        idempotencyKeys.push(String(new Headers(init?.headers).get('idempotency-key') ?? ''));
        if (calls === 1) throw new Error('synthetic transport failure before provider acknowledgement');
        return new Response(JSON.stringify({ id: checkoutSession, status: 'expired' }), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      const failed = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.ownerId), payload: { version: operation.version } });
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({ status: 'provider_failed', providerOperationSucceeded: false, retryable: true, lastErrorCode: 'PROVIDER_OPERATION_FAILED' });

      const retried = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.ownerId), payload: { version: failed.json().version } });
      expect(retried.statusCode).toBe(200);
      expect(retried.json()).toMatchObject({ status: 'succeeded', providerOperationSucceeded: true, lastErrorCode: null });
      expect(idempotencyKeys).toEqual([`carecommand-expire:${operation.id}`, `carecommand-expire:${operation.id}`]);
      expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'cancelled' });
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it('keeps a refund webhook terminal when it wins the provider-dispatch acknowledgement race', async () => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, amount: 55, currency: 'USD', status: 'collected', reason: 'Fast refund webhook', mode: 'live', providerReference: charge,
    } });
    await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, amount: 55, currency: 'USD', status: 'succeeded', mode: 'live', providerReference: charge } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'approved', amount: 15, currency: 'USD', reason: 'Webhook acknowledgement race.',
      evidence: { references: ['fast-webhook-review'] }, requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, approvedAt: new Date(), paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 15,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = 'sk_test_adversarial_refund_race';
      globalThis.fetch = vi.fn(async () => {
        const signed = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: charge, amount_refunded: 1500, currency: 'usd' } } });
        expect(signed.statusCode).toBe(200);
        return new Response(JSON.stringify({ id: `re_${randomUUID()}`, status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      const initiated = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`, headers: headers(t, t.reviewerId), payload: { version: operation.version } });
      expect(initiated.statusCode).toBe(200);
      expect(initiated.json()).toMatchObject({ status: 'succeeded', providerOperationSucceeded: true, lastErrorCode: null });
      const final = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } });
      expect(final.status).toBe('succeeded');
      expect(Number(final.providerAppliedAmount)).toBe(15);
      expect(final.completedAt).not.toBeNull();
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it.each([
    { providerStatus: 'requires_action', expectedErrorCode: 'PROVIDER_REFUND_ACTION_REQUIRED', expectedLifecycleState: 'action_required' },
    { providerStatus: 'provider_reviewing', expectedErrorCode: 'PROVIDER_REFUND_STATUS_UNKNOWN', expectedLifecycleState: 'status_unknown' },
  ])('does not advertise retry when a normal provider response follows authenticated $providerStatus lifecycle state', async scenario => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      amount: 90,
      currency: 'USD',
      status: 'collected',
      reason: `Normal response loses ${scenario.providerStatus} lifecycle race`,
      mode: 'live',
      providerReference: charge,
    } });
    await db.paymentTransaction.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      amount: 90,
      currency: 'USD',
      status: 'succeeded',
      mode: 'live',
      providerReference: charge,
    } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      kind: 'refund',
      status: 'approved',
      amount: 30,
      currency: 'USD',
      reason: 'Authenticated provider attention must remain non-retryable after a delayed normal response.',
      evidence: { references: [`normal-response-race-${scenario.providerStatus}`] },
      requestedByUserId: t.ownerId,
      approvedByUserId: t.reviewerId,
      approvedAt: new Date(),
      paymentLedgerVersion: payment.ledgerVersion,
      providerTargetAmount: 30,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    const refundReference = `re_${randomUUID()}`;
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = `sk_test_normal_response_race_${scenario.providerStatus}`;
      globalThis.fetch = vi.fn(async () => {
        const signed = await webhook({
          id: `evt_${randomUUID()}`,
          type: 'refund.updated',
          data: { object: {
            id: refundReference,
            charge,
            amount: 3000,
            currency: 'usd',
            status: scenario.providerStatus,
            metadata: { carecommand_operation_id: operation.id },
          } },
        });
        expect(signed.statusCode).toBe(200);
        return new Response(JSON.stringify({ id: refundReference, status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } });
      });

      const initiated = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`,
        headers: headers(t, t.reviewerId),
        payload: { version: operation.version },
      });
      expect(initiated.statusCode).toBe(409);
      expect(initiated.json()).toMatchObject({
        status: 'provider_failed',
        lastErrorCode: scenario.expectedErrorCode,
        providerLifecycleState: scenario.expectedLifecycleState,
        providerOperationSucceeded: false,
        providerResponseSuperseded: true,
        retryable: false,
        refundReservationHeld: true,
        refundReservationReleaseAllowed: false,
      });
      expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } })).toMatchObject({
        status: 'provider_failed',
        lastErrorCode: scenario.expectedErrorCode,
        providerReference: refundReference,
        fanoutStatus: 'not_required',
      });
      expect(await db.auditEvent.count({ where: {
        tenantId: t.id,
        resourceId: operation.id,
        action: 'payment.refund.provider_request.accepted',
      } })).toBe(1);
      expect(await db.auditEvent.count({ where: {
        tenantId: t.id,
        resourceId: operation.id,
        action: 'payment.refund.provider_operation.failed',
      } })).toBe(0);
      const retry = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`,
        headers: headers(t, t.reviewerId),
        payload: { version: initiated.json().version },
      });
      expect(retry.statusCode).toBe(409);
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it.each([
    { providerStatus: 'pending', expectedStatus: 'provider_pending', expectedErrorCode: null, expectedLifecycleState: null },
    { providerStatus: 'requires_action', expectedStatus: 'provider_failed', expectedErrorCode: 'PROVIDER_REFUND_ACTION_REQUIRED', expectedLifecycleState: 'action_required' },
    { providerStatus: 'provider_reviewing', expectedStatus: 'provider_failed', expectedErrorCode: 'PROVIDER_REFUND_STATUS_UNKNOWN', expectedLifecycleState: 'status_unknown' },
  ])('retains authenticated $providerStatus refund lifecycle truth when its initiate request later loses transport', async scenario => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      amount: 75,
      currency: 'USD',
      status: 'collected',
      reason: `Authenticated ${scenario.providerStatus} refund transport race`,
      mode: 'live',
      providerReference: charge,
    } });
    await db.paymentTransaction.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      amount: 75,
      currency: 'USD',
      status: 'succeeded',
      mode: 'live',
      providerReference: charge,
    } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      kind: 'refund',
      status: 'approved',
      amount: 25,
      currency: 'USD',
      reason: 'Signed provider lifecycle must supersede a later local transport error.',
      evidence: { references: [`transport-race-${scenario.providerStatus}`] },
      requestedByUserId: t.ownerId,
      approvedByUserId: t.reviewerId,
      approvedAt: new Date(),
      paymentLedgerVersion: payment.ledgerVersion,
      providerTargetAmount: 25,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    const refundReference = `re_${randomUUID()}`;
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = `sk_test_authenticated_transport_race_${scenario.providerStatus}`;
      globalThis.fetch = vi.fn(async () => {
        const signed = await webhook({
          id: `evt_${randomUUID()}`,
          type: 'refund.updated',
          data: { object: {
            id: refundReference,
            charge,
            amount: 2500,
            currency: 'usd',
            status: scenario.providerStatus,
            metadata: { carecommand_operation_id: operation.id },
          } },
        });
        expect(signed.statusCode).toBe(200);
        throw new Error('synthetic transport loss after authenticated provider lifecycle delivery');
      });

      const initiated = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`,
        headers: headers(t, t.reviewerId),
        payload: { version: operation.version },
      });
      expect(initiated.statusCode).toBe(409);
      expect(initiated.json()).toMatchObject({
        status: scenario.expectedStatus,
        lastErrorCode: scenario.expectedErrorCode,
        providerLifecycleState: scenario.expectedLifecycleState,
        providerOperationSucceeded: false,
        providerResponseSuperseded: true,
        retryable: false,
        refundReservationHeld: true,
        refundReservationReleaseAllowed: false,
      });
      const retained = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } });
      expect(retained).toMatchObject({
        status: scenario.expectedStatus,
        lastErrorCode: scenario.expectedErrorCode,
        providerReference: refundReference,
        fanoutStatus: 'not_required',
      });
      expect(retained.evidence).toMatchObject({ providerRequestAccepted: true, providerStatus: scenario.providerStatus });
      expect(await db.integrationRunLog.count({ where: {
        tenantId: t.id,
        operation: 'refund.create',
        status: 'failed',
        correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, t.id, 'refund.create', operation.id),
      } })).toBe(0);
      expect(await db.integrationRunLog.count({ where: {
        tenantId: t.id,
        operation: 'refund.create',
        status: 'superseded',
        correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, t.id, 'refund.create', operation.id),
      } })).toBe(1);
      expect(await db.auditEvent.count({ where: {
        tenantId: t.id,
        resourceId: operation.id,
        action: 'payment.refund.provider_operation.failed',
      } })).toBe(0);
      expect(await db.auditEvent.count({ where: {
        tenantId: t.id,
        resourceId: operation.id,
        action: 'payment.refund.provider_transport_error.webhook_superseded',
      } })).toBe(1);
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it('never downgrades a transport-uncertain refund to a releasable manual failure when provider configuration disappears before retry', async () => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      amount: 100,
      currency: 'USD',
      status: 'collected',
      reason: 'Transport-uncertain refund retry loses configuration',
      mode: 'live',
      providerReference: charge,
    } });
    await db.paymentTransaction.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      amount: 100,
      currency: 'USD',
      status: 'succeeded',
      mode: 'live',
      providerReference: charge,
    } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      kind: 'refund',
      status: 'approved',
      amount: 60,
      currency: 'USD',
      reason: 'Retry must retain indeterminate provider dispatch evidence.',
      evidence: { references: ['transport-uncertain-config-loss'] },
      requestedByUserId: t.ownerId,
      approvedByUserId: t.reviewerId,
      approvedAt: new Date(),
      paymentLedgerVersion: payment.ledgerVersion,
      providerTargetAmount: 60,
    } });
    const priorProvider = env.PAYMENT_PROVIDER;
    const priorKey = env.STRIPE_SECRET_KEY;
    const priorFetch = globalThis.fetch;
    let providerCalls = 0;
    try {
      env.PAYMENT_PROVIDER = 'stripe';
      env.STRIPE_SECRET_KEY = 'sk_test_transport_uncertain_config_loss';
      globalThis.fetch = vi.fn(async () => {
        providerCalls += 1;
        throw new Error('synthetic indeterminate Stripe transport failure');
      });
      const failed = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`,
        headers: headers(t, t.reviewerId),
        payload: { version: operation.version },
      });
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({
        status: 'provider_failed',
        lastErrorCode: 'PROVIDER_OPERATION_FAILED',
        retryable: true,
        refundReservationHeld: true,
        refundReservationReleaseAllowed: false,
      });
      const uncertainEvidence = (await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } })).evidence as {
        providerDispatchAttempted?: boolean;
        providerRequestAccepted?: boolean;
      };
      expect(uncertainEvidence.providerDispatchAttempted).toBe(true);
      expect(uncertainEvidence.providerRequestAccepted).not.toBe(true);

      env.STRIPE_SECRET_KEY = undefined;
      const retryWithoutConfiguration = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/initiate`,
        headers: headers(t, t.reviewerId),
        payload: { version: failed.json().version },
      });
      expect(retryWithoutConfiguration.statusCode).toBe(409);
      expect(retryWithoutConfiguration.json()).toMatchObject({
        status: 'provider_failed',
        lastErrorCode: 'PROVIDER_REFUND_RECONCILIATION_REQUIRED',
        providerLifecycleState: 'reconciliation_required',
        providerReconciliationRequired: true,
        retryable: false,
        refundReservationHeld: true,
        refundReservationReleaseAllowed: false,
        followUpDeliveryFailed: false,
      });
      expect(retryWithoutConfiguration.json().providerLifecycleMessage).toContain('cannot be cancelled or replaced');
      expect(providerCalls).toBe(1);

      const retained = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } });
      expect(retained).toMatchObject({
        status: 'provider_failed',
        lastErrorCode: 'PROVIDER_REFUND_RECONCILIATION_REQUIRED',
        fanoutStatus: 'not_required',
      });
      expect(Number(retained.providerTargetAmount)).toBe(60);
      expect(retained.evidence).toMatchObject({
        providerDispatchAttempted: true,
        providerRequestAccepted: false,
        providerReconciliationRequired: true,
      });
      const detail = await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-operations/${operation.id}`, headers: headers(t, t.ownerId) });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        providerLifecycleState: 'reconciliation_required',
        providerReconciliationRequired: true,
        refundReservationHeld: true,
        refundReservationReleaseAllowed: false,
      });

      const cancelled = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment-operations/${operation.id}/cancel`,
        headers: headers(t, t.reviewerId),
        payload: { version: retained.version, note: 'Indeterminate provider dispatch must not release capacity.' },
      });
      expect(cancelled.statusCode).toBe(409);
      const replacement = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment/${payment.id}/refunds`,
        headers: headers(t, t.ownerId),
        payload: { amount: 41, reason: 'Replacement cannot consume the retained uncertain allocation.', evidenceReferences: ['blocked-uncertain-replacement'] },
      });
      expect(replacement.statusCode).toBe(409);
      const exactUnreservedRemainder = await app.inject({
        method: 'POST',
        url: `/v1/revenue-protection/payment/${payment.id}/refunds`,
        headers: headers(t, t.ownerId),
        payload: { amount: 40, reason: 'Only the genuinely unreserved settlement remainder may be reviewed.', evidenceReferences: ['exact-uncertain-remainder'] },
      });
      expect(exactUnreservedRemainder.statusCode).toBe(201);
    } finally {
      env.PAYMENT_PROVIDER = priorProvider;
      env.STRIPE_SECRET_KEY = priorKey;
      globalThis.fetch = priorFetch;
    }
  });

  it('compacts cancelled refund allocations so later cumulative confirmations cannot be stranded, including a cancel/webhook race', async () => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, amount: 100, currency: 'USD', status: 'collected', reason: 'Cancellation allocation compaction', mode: 'live', providerReference: charge,
    } });
    await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, amount: 100, currency: 'USD', status: 'succeeded', mode: 'live', providerReference: charge } });
    const cancelledAllocation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'requested', amount: 20, currency: 'USD', reason: 'Earlier reservation will be cancelled.', requestedByUserId: t.ownerId, paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 20,
    } });
    const laterAllocation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'provider_pending', amount: 20, currency: 'USD', reason: 'Later provider-confirmed reservation.', requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, approvedAt: new Date(), paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 40,
    } });

    const cancelled = await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${cancelledAllocation.id}/cancel`, headers: headers(t, t.ownerId), payload: { version: cancelledAllocation.version, note: 'Cancel the earlier unused refund allocation.' } });
    expect(cancelled.statusCode).toBe(200);
    expect(Number((await db.paymentOperationCase.findUniqueOrThrow({ where: { id: laterAllocation.id } })).providerTargetAmount)).toBe(20);
    const confirmed = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: charge, amount_refunded: 2000, currency: 'usd' } } });
    expect(confirmed.statusCode).toBe(200);
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: laterAllocation.id } })).toMatchObject({ status: 'succeeded' });
    expect(Number((await db.paymentOperationCase.findUniqueOrThrow({ where: { id: laterAllocation.id } })).providerAppliedAmount)).toBe(20);
    const replay = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: charge, amount_refunded: 2000, currency: 'usd' } } });
    expect(replay.json()).toMatchObject({ received: true, ignored: 'cumulative_refund_replay' });
    expect(Number((await db.paymentOperationCase.findUniqueOrThrow({ where: { id: laterAllocation.id } })).providerAppliedAmount)).toBe(20);

    const raceCharge = `ch_${randomUUID()}`;
    const racePayment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 60, currency: 'USD', status: 'collected', reason: 'Cancellation webhook race', mode: 'live', providerReference: raceCharge } });
    await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: racePayment.id, amount: 60, currency: 'USD', status: 'succeeded', mode: 'live', providerReference: raceCharge } });
    const raceFirst = await db.paymentOperationCase.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: racePayment.id, kind: 'refund', status: 'requested', amount: 15, currency: 'USD', reason: 'Race first allocation.', requestedByUserId: t.ownerId, paymentLedgerVersion: racePayment.ledgerVersion, providerTargetAmount: 15 } });
    const raceSecond = await db.paymentOperationCase.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: racePayment.id, kind: 'refund', status: 'provider_pending', amount: 15, currency: 'USD', reason: 'Race second allocation.', requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, paymentLedgerVersion: racePayment.ledgerVersion, providerTargetAmount: 30 } });
    const [cancelRace] = await Promise.all([
      app.inject({ method: 'POST', url: `/v1/revenue-protection/payment-operations/${raceFirst.id}/cancel`, headers: headers(t, t.ownerId), payload: { version: raceFirst.version, note: 'Race cancellation against provider confirmation.' } }),
      webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: raceCharge, amount_refunded: 1500, currency: 'usd' } } }),
    ]);
    expect([200, 409]).toContain(cancelRace.statusCode);
    const raceRows = await db.paymentOperationCase.findMany({ where: { id: { in: [raceFirst.id, raceSecond.id] } } });
    expect(raceRows.filter(row => row.status === 'succeeded')).toHaveLength(1);
    expect(raceRows.reduce((sum, row) => sum + Number(row.providerAppliedAmount), 0)).toBe(15);
    const activeRaceRows = raceRows.filter(row => ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'].includes(row.status));
    expect(activeRaceRows.every(row => Number(row.providerTargetAmount) > 15)).toBe(true);
  });

  it('handles signed refund object lifecycle events without falsely completing accounting or retaining failed allocations', async () => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 80, currency: 'USD', status: 'collected', reason: 'Refund lifecycle', mode: 'live', providerReference: charge } });
    await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, amount: 80, currency: 'USD', status: 'succeeded', mode: 'live', providerReference: charge } });
    const dispatching = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'provider_dispatching', amount: 20, currency: 'USD', reason: 'Refund object lifecycle.', requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 20,
    } });
    const later = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: payment.id, kind: 'refund', status: 'requested', amount: 20, currency: 'USD', reason: 'Later allocation must compact after failure.', requestedByUserId: t.ownerId, paymentLedgerVersion: payment.ledgerVersion, providerTargetAmount: 40,
    } });
    const refundReference = `re_${randomUUID()}`;
    const created = await webhook({ id: `evt_${randomUUID()}`, type: 'refund.created', data: { object: { id: refundReference, charge, amount: 2000, currency: 'usd', status: 'pending', metadata: { carecommand_operation_id: dispatching.id } } } });
    expect(created.statusCode).toBe(200);
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: dispatching.id } })).toMatchObject({ status: 'provider_pending', providerReference: refundReference, completedAt: null });

    const failedEventId = `evt_${randomUUID()}`;
    const failed = await webhook({ id: failedEventId, type: 'refund.failed', data: { object: { id: refundReference, charge, amount: 2000, currency: 'usd', status: 'failed', failure_reason: 'lost_or_stolen_card' } } });
    expect(failed.statusCode).toBe(200);
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: dispatching.id } })).toMatchObject({ status: 'failed', lastErrorCode: 'PROVIDER_REFUND_FAILED' });
    expect(Number((await db.paymentOperationCase.findUniqueOrThrow({ where: { id: later.id } })).providerTargetAmount)).toBe(20);
    expect((await webhook({ id: failedEventId, type: 'refund.failed', data: { object: { id: refundReference, charge, amount: 2000, currency: 'usd', status: 'failed' } } })).json()).toMatchObject({ received: true, duplicate: true });
    expect((await app.inject({ method: 'POST', url: `/v1/revenue-protection/payment/${payment.id}/refunds`, headers: headers(t, t.ownerId), payload: { amount: 60, reason: 'Failed provider allocation released refundable capacity.', evidenceReferences: ['replacement-after-provider-failure'] } })).statusCode).toBe(201);

    const accountingCharge = `ch_${randomUUID()}`;
    const accountingPayment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 40, currency: 'USD', status: 'collected', reason: 'Refund accounting lifecycle', mode: 'live', providerReference: accountingCharge } });
    await db.paymentTransaction.create({ data: { tenantId: t.id, branchId: t.branchId, paymentRequestId: accountingPayment.id, amount: 40, currency: 'USD', status: 'succeeded', mode: 'live', providerReference: accountingCharge } });
    const accountingRefund = `re_${randomUUID()}`;
    const accounting = await db.paymentOperationCase.create({ data: {
      tenantId: t.id, branchId: t.branchId, paymentRequestId: accountingPayment.id, kind: 'refund', status: 'provider_pending', amount: 20, currency: 'USD', reason: 'Successful provider lifecycle awaits cumulative accounting.', providerReference: accountingRefund, requestedByUserId: t.ownerId, approvedByUserId: t.reviewerId, paymentLedgerVersion: accountingPayment.ledgerVersion, providerTargetAmount: 20,
    } });
    await db.paymentProviderReference.create({ data: { tenantId: t.id, paymentRequestId: accountingPayment.id, provider: 'stripe', reference: accountingRefund, referenceType: 'refund', sourceEventId: 'test-setup' } });
    expect((await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refund.updated', data: { object: { id: accountingRefund, charge: accountingCharge, amount: 2000, currency: 'usd', status: 'succeeded' } } })).statusCode).toBe(200);
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: accounting.id } })).toMatchObject({ status: 'provider_pending', completedAt: null });
    expect((await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: accountingCharge, amount_refunded: 2000, currency: 'usd' } } })).statusCode).toBe(200);
    expect(await db.paymentOperationCase.findUniqueOrThrow({ where: { id: accounting.id } })).toMatchObject({ status: 'succeeded' });
  });

  it.each([
    { label: 'requires-action', providerStatus: 'requires_action', errorCode: 'PROVIDER_REFUND_ACTION_REQUIRED', lifecycleState: 'action_required' },
    { label: 'unknown-status', providerStatus: 'provider_reviewing', errorCode: 'PROVIDER_REFUND_STATUS_UNKNOWN', lifecycleState: 'status_unknown' },
  ])('retains an authenticated $label refund allocation through cancellation attempts and later success accounting', async scenario => {
    const t = await tenant();
    const charge = `ch_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      amount: 100,
      currency: 'USD',
      status: 'collected',
      reason: `Authenticated ${scenario.label} refund lifecycle`,
      mode: 'live',
      providerReference: charge,
    } });
    await db.paymentTransaction.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      amount: 100,
      currency: 'USD',
      status: 'succeeded',
      mode: 'live',
      providerReference: charge,
    } });
    const operation = await db.paymentOperationCase.create({ data: {
      tenantId: t.id,
      branchId: t.branchId,
      paymentRequestId: payment.id,
      kind: 'refund',
      status: 'provider_dispatching',
      amount: 70,
      currency: 'USD',
      reason: `Provider accepted ${scenario.label} refund.`,
      requestedByUserId: t.ownerId,
      approvedByUserId: t.reviewerId,
      paymentLedgerVersion: payment.ledgerVersion,
      providerTargetAmount: 70,
      evidence: { providerDispatchAttempted: true },
    } });
    const refundReference = `re_${randomUUID()}`;
    const attention = await webhook({
      id: `evt_${randomUUID()}`,
      type: 'refund.updated',
      data: { object: {
        id: refundReference,
        charge,
        amount: 7000,
        currency: 'usd',
        status: scenario.providerStatus,
        metadata: { carecommand_operation_id: operation.id },
      } },
    });
    expect(attention.statusCode).toBe(200);
    const held = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } });
    expect(held).toMatchObject({
      status: 'provider_failed',
      providerReference: refundReference,
      lastErrorCode: scenario.errorCode,
      fanoutStatus: 'not_required',
      completedAt: null,
    });
    expect((held.evidence as { providerRequestAccepted?: boolean }).providerRequestAccepted).toBe(true);

    const detail = await app.inject({ method: 'GET', url: `/v1/revenue-protection/payment-operations/${operation.id}`, headers: headers(t, t.ownerId) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      providerLifecycleState: scenario.lifecycleState,
      refundReservationHeld: true,
      refundReservationReleaseAllowed: false,
      followUpDeliveryFailed: false,
    });
    expect(detail.json().providerLifecycleMessage).toContain('remains reserved');

    const cancelAttention = await app.inject({
      method: 'POST',
      url: `/v1/revenue-protection/payment-operations/${operation.id}/cancel`,
      headers: headers(t, t.reviewerId),
      payload: { version: held.version, note: 'Attempt to release an accepted provider allocation.' },
    });
    expect(cancelAttention.statusCode).toBe(409);
    const replacementWhileHeld = await app.inject({
      method: 'POST',
      url: `/v1/revenue-protection/payment/${payment.id}/refunds`,
      headers: headers(t, t.ownerId),
      payload: { amount: 31, reason: 'Replacement must not exceed remaining unreserved capacity.', evidenceReferences: [`held-${scenario.label}`] },
    });
    expect(replacementWhileHeld.statusCode).toBe(409);

    const providerSucceeded = await webhook({
      id: `evt_${randomUUID()}`,
      type: 'refund.updated',
      data: { object: { id: refundReference, charge, amount: 7000, currency: 'usd', status: 'succeeded' } },
    });
    expect(providerSucceeded.statusCode).toBe(200);
    const accountingPending = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } });
    expect(accountingPending).toMatchObject({ status: 'provider_pending', fanoutStatus: 'not_required', completedAt: null, lastErrorCode: null });
    expect(Number((await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).providerRefundedAmount)).toBe(0);
    expect(await db.paymentTransaction.count({ where: { paymentRequestId: payment.id, status: 'refunded' } })).toBe(0);
    expect((await app.inject({
      method: 'POST',
      url: `/v1/revenue-protection/payment-operations/${operation.id}/cancel`,
      headers: headers(t, t.reviewerId),
      payload: { version: accountingPending.version, note: 'Provider success still awaits cumulative accounting.' },
    })).statusCode).toBe(409);

    const accounted = await webhook({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: { id: charge, amount_refunded: 7000, currency: 'usd' } } });
    expect(accounted.statusCode).toBe(200);
    const completed = await db.paymentOperationCase.findUniqueOrThrow({ where: { id: operation.id } });
    expect(completed).toMatchObject({ status: 'succeeded', lastErrorCode: null });
    expect(Number(completed.providerAppliedAmount)).toBe(70);
    const refundTransactions = await db.paymentTransaction.findMany({ where: { paymentRequestId: payment.id, status: 'refunded' } });
    expect(refundTransactions).toHaveLength(1);
    expect(Number(refundTransactions[0]!.amount)).toBe(70);

    const overRefund = await app.inject({
      method: 'POST',
      url: `/v1/revenue-protection/payment/${payment.id}/refunds`,
      headers: headers(t, t.ownerId),
      payload: { amount: 31, reason: 'Accounting must leave exactly thirty dollars refundable.', evidenceReferences: [`post-accounting-${scenario.label}`] },
    });
    expect(overRefund.statusCode).toBe(409);
    const exactRemainder = await app.inject({
      method: 'POST',
      url: `/v1/revenue-protection/payment/${payment.id}/refunds`,
      headers: headers(t, t.ownerId),
      payload: { amount: 30, reason: 'Exactly the remaining settled amount may be reviewed.', evidenceReferences: [`exact-remainder-${scenario.label}`] },
    });
    expect(exactRemainder.statusCode).toBe(201);
  });

  it('rejects caller mutation and database duplication of trusted external provider references', async () => {
    const t = await tenant();
    const reference = `cs_${randomUUID()}`;
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, amount: 25, currency: 'USD', status: 'link_sent', reason: 'Immutable provider authority', mode: 'live', providerReference: reference } });
    const attempted = await app.inject({ method: 'PATCH', url: `/v1/revenue-protection/payment/${payment.id}/status`, headers: headers(t, t.ownerId), payload: { status: 'failed', providerReference: `cs_${randomUUID()}` } });
    expect(attempted.statusCode).toBe(400);
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'link_sent', providerReference: reference });

    const other = await tenant();
    await expect(db.paymentRequest.create({ data: { tenantId: other.id, branchId: other.branchId, amount: 25, currency: 'USD', status: 'link_sent', reason: 'Cross-tenant collision', mode: 'live', providerReference: reference } })).rejects.toMatchObject({ code: 'P2002' });
    const safeStatus = await app.inject({ method: 'PATCH', url: `/v1/revenue-protection/payment/${payment.id}/status`, headers: headers(t, t.ownerId), payload: { status: 'failed' } });
    expect(safeStatus.statusCode).toBe(200);
    expect(safeStatus.json()).toMatchObject({ status: 'failed', providerReference: reference });
  });
});
