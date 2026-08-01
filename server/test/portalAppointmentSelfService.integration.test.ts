import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Proves patient SELF-SERVICE cancel + reschedule on the PORTAL identity plane:
// a patient acts only on THEIR OWN appointment (ownership scoped to session
// tenantId AND patientId → 404 otherwise), conflict-safe reschedule (excludes
// self, honours the DB exclusion constraint), and the clinic min-notice window.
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
const { db: appDb } = await import('../lib/db');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { issuePortalSession } = await import('../lib/portalAuth');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

function nextMondayISO(): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() !== 1);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}
const MONDAY = nextMondayISO();
const at = (hhmm: string) => new Date(`${MONDAY}T${hhmm}:00.000Z`);

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `ss-${id.slice(0, 6)}`, slug: `ss-${id.slice(0, 8)}` } });
  await db.schedulingPolicy.create({ data: { tenantId: id, selfBookEnabled: true } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db); // enables patient_crm (portal feature gate)
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x', timezone: 'UTC' } });
  const provUser = await db.user.create({ data: { tenantId: id, role: 'PROVIDER', active: true, email: `pv-${id.slice(0, 8)}@ss.test`, displayName: 'Dr Who' } });
  const provider = await db.providerProfile.create({ data: { tenantId: id, branchId: branch.id, userId: provUser.id, specialty: 'Primary Care', rating: 4.8, reviewCount: 12 } });
  // Mon 09:00–12:00, 30-min slots
  await db.providerAvailability.create({ data: { tenantId: id, branchId: branch.id, providerProfileId: provider.id, dayOfWeek: 1, startMinute: 540, endMinute: 720, slotMinutes: 30 } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId: id, patientId: patient.id, status: 'active', email: `pat-${id.slice(0, 8)}@ss.test` } });
  const portalToken = await issuePortalSession(app, account, db);
  return { id, branchId: branch.id, providerId: provider.id, patientId: patient.id, accountId: account.id, portalToken };
}

async function makeAppt(t: { id: string; branchId: string; providerId: string }, patientId: string, startsAt: Date, durationMin = 30, status = 'CONFIRMED') {
  return db.appointment.create({
    data: {
      tenantId: t.id, branchId: t.branchId, patientId, providerProfileId: t.providerId, providerRef: t.providerId,
      service: 'Checkup', startsAt, endsAt: new Date(startsAt.getTime() + durationMin * 60_000),
      status: status as 'CONFIRMED', channel: 'EMAIL',
    },
  });
}

const portalTok = (t: { id: string; patientId: string; accountId: string }) =>
  'portalToken' in t ? String(t.portalToken) : '';
const phdr = (t: { id: string; patientId: string; accountId: string; portalToken: string }) => ({ authorization: `Bearer ${portalTok(t)}` });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('portal self-service — patient cancels/reschedules only their own appointment', () => {
  async function depositRule(t: { id: string; branchId: string }) {
    return db.depositRule.create({ data: {
      tenantId: t.id, branchId: t.branchId, name: 'Portal booking deposit', ruleType: 'general', description: 'Synthetic fixed deposit',
      active: true, depositRequired: true, amountType: 'fixed', amountValue: 45, dueTiming: 'before_visit', cancellationWindowHours: 24,
    } });
  }

  it('creates the direct-booking deposit in the same committed booking transaction', async () => {
    const t = await makeTenant();
    const rule = await depositRule(t);
    const response = await app.inject({ method: 'POST', url: `/v1/portal/booking/providers/${t.providerId}/book`, headers: phdr(t), payload: {
      localDate: MONDAY, localTime: '10:30', timezone: 'UTC', durationMin: 30, reason: 'Checkup', channel: 'EMAIL',
    } });
    expect(response.statusCode).toBe(201);
    expect(response.json().deposit).toMatchObject({ applied: true, created: true, ruleId: rule.id, requiredAmount: 45 });
    const appointmentId = response.json().id as string;
    expect(await db.depositRequirement.findFirst({ where: { tenantId: t.id, appointmentId, depositRuleId: rule.id, status: 'required' } })).not.toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: appointmentId, action: 'portal.appointment.booked' } })).toBe(1);
  });

  it('recomputes an unpaid requirement during reschedule and invalidates stale checkout linkage', async () => {
    const t = await makeTenant();
    const rule = await depositRule(t);
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    const payment = await db.paymentRequest.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id, amount: 10, status: 'link_sent', reason: 'Old deposit', mode: 'mock', paymentUrl: 'https://checkout.example.test/stale', publicToken: randomUUID() } });
    const requirement = await db.depositRequirement.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id, depositRuleId: rule.id, paymentRequestId: payment.id, status: 'required', requiredAmount: 10, collectedAmount: 0, reason: 'Old deposit', mode: 'mock', dueAt: at('09:00') } });

    const response = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC', durationMin: 30 } });
    expect(response.statusCode).toBe(200);
    expect(response.json().deposit).toMatchObject({ updated: true, ruleId: rule.id, requiredAmount: 45, reason: 'policy_recomputed' });
    const refreshed = await db.depositRequirement.findUniqueOrThrow({ where: { id: requirement.id } });
    expect(refreshed).toMatchObject({ depositRuleId: rule.id, paymentRequestId: null, status: 'required' });
    expect(Number(refreshed.requiredAmount)).toBe(45);
    expect(refreshed.dueAt?.toISOString()).toBe(new Date(at('11:00').getTime() - 24 * 3_600_000).toISOString());
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'cancelled', paymentUrl: null, publicToken: null });
    expect(await db.paymentAuthorityIntent.findUnique({ where: { paymentRequestId_operation: { paymentRequestId: payment.id, operation: 'deactivate' } } })).toMatchObject({ status: 'completed', provider: 'mock' });
  });

  it('fails closed without moving an appointment when a collected deposit needs manual review', async () => {
    const t = await makeTenant();
    const rule = await depositRule(t);
    const original = at('09:00');
    const appt = await makeAppt(t, t.patientId, original);
    await db.depositRequirement.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id, depositRuleId: rule.id, status: 'collected', requiredAmount: 45, collectedAmount: 45, reason: rule.name, mode: 'mock', collectedAt: new Date() } });

    const response = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC', durationMin: 30 } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('deposit_manual_review_required');
    expect((await db.appointment.findUniqueOrThrow({ where: { id: appt.id } })).startsAt.toISOString()).toBe(original.toISOString());
    expect(await db.auditEvent.count({ where: { tenantId: t.id, action: 'portal.appointment.reschedule_deposit_review_required', resourceId: appt.id } })).toBe(1);
  });

  it('fails closed when a succeeded appointment payment exists without an active deposit row', async () => {
    const t = await makeTenant();
    const original = at('09:00');
    const appt = await makeAppt(t, t.patientId, original);
    await db.paymentTransaction.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id,
      amount: 45, currency: 'USD', status: 'succeeded', mode: 'mock', providerReference: `synthetic-${appt.id}`,
    } });

    const response = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC', durationMin: 30 } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: 'deposit_manual_review_required' });
    expect((await db.appointment.findUniqueOrThrow({ where: { id: appt.id } })).startsAt.toISOString()).toBe(original.toISOString());
    const audit = await db.auditEvent.findFirst({ where: { tenantId: t.id, resourceId: appt.id, action: 'portal.appointment.reschedule_deposit_review_required' } });
    expect(audit?.metadata).toMatchObject({ reason: 'succeeded_payment' });
  });

  it('returns canonical branch-local appointment fields on dashboard, list, and detail', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    const list = await app.inject({ method: 'GET', url: '/v1/portal/appointments', headers: phdr(t) });
    expect(list.statusCode).toBe(200);
    expect(list.json().upcoming).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: appt.id, branchTimezone: 'UTC', startsAtLocal: expect.objectContaining({ date: MONDAY, time: '09:00', timezone: 'UTC' }) }),
    ]));
    const detail = await app.inject({ method: 'GET', url: `/v1/portal/appointments/${appt.id}`, headers: phdr(t) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ branch: { id: t.branchId, name: 'b' }, branchTimezone: 'UTC', startsAtLocal: { date: MONDAY, time: '09:00', timezone: 'UTC' } });
    const dashboard = await app.inject({ method: 'GET', url: '/v1/portal/dashboard', headers: phdr(t) });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.json().cards.nextAppointment).toMatchObject({ id: appt.id, startsAtLocal: { date: MONDAY, time: '09:00', timezone: 'UTC' }, branchTimezone: 'UTC' });
  });

  it('cancels the session patient\'s own appointment and writes a critical audit', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: phdr(t), payload: { reason: 'Feeling better' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('CANCELED');

    const row = await db.appointment.findUnique({ where: { id: appt.id } });
    expect(row?.status).toBe('CANCELED');
    const audited = await db.auditEvent.findFirst({ where: { tenantId: t.id, action: 'portal.appointment.cancelled', resourceId: appt.id, actorUserId: null } });
    expect(audited).not.toBeNull();

    // idempotent: cancelling again is a no-op success
    const again = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: phdr(t), payload: {} });
    expect(again.statusCode).toBe(200);
    expect(again.json().deduped).toBe(true);
  });

  it('atomically revokes a cancellation checkout and creates one durable idempotent provider intent', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id,
      amount: 45, currency: 'USD', status: 'link_sent', reason: 'Deposit', mode: 'mock',
      providerReference: `mock_${randomUUID()}`, paymentUrl: 'https://checkout.example.test/active', publicToken: randomUUID(),
    } });
    await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id,
      paymentRequestId: payment.id, status: 'requested', requiredAmount: 45, collectedAmount: 0, reason: 'Deposit', mode: 'mock',
    } });

    const first = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: phdr(t), payload: {} });
    const retry = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: phdr(t), payload: {} });
    expect(first.statusCode).toBe(200);
    expect(retry.json().deduped).toBe(true);
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'cancelled', paymentUrl: null, publicToken: null });
    expect(await db.paymentAuthorityIntent.count({ where: { paymentRequestId: payment.id, operation: 'deactivate' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.id, resourceId: payment.id, action: 'payment.authority.revoked' } })).toBe(1);
  });

  it('fails closed for legacy links on cancelled appointments and repairs them on an idempotent cancellation retry', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'), 30, 'CANCELED');
    const publicToken = randomUUID();
    const payment = await db.paymentRequest.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id,
      amount: 45, currency: 'USD', status: 'link_sent', reason: 'Legacy deposit', mode: 'mock',
      providerReference: `mock_${randomUUID()}`, paymentUrl: 'https://checkout.example.test/legacy-active', publicToken,
    } });
    const requirement = await db.depositRequirement.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId: appt.id,
      paymentRequestId: payment.id, status: 'cancelled', requiredAmount: 45, collectedAmount: 0, reason: 'Legacy deposit', mode: 'mock',
    } });

    const portalPayments = await app.inject({ method: 'GET', url: '/v1/portal/payments', headers: phdr(t) });
    expect(portalPayments.statusCode).toBe(200);
    expect(portalPayments.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: payment.id, payLink: null })]));
    const publicCheckout = await app.inject({ method: 'GET', url: `/v1/payments/public/checkout/${publicToken}` });
    expect(publicCheckout.statusCode).toBe(200);
    expect(publicCheckout.json()).toMatchObject({ status: 'cancelled', checkoutUrl: null });

    const retry = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: phdr(t), payload: {} });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().deduped).toBe(true);
    expect(await db.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ status: 'cancelled', paymentUrl: null, publicToken: null });
    expect((await db.depositRequirement.findUniqueOrThrow({ where: { id: requirement.id } })).paymentRequestId).toBeNull();
    expect(await db.paymentAuthorityIntent.count({ where: { paymentRequestId: payment.id, operation: 'deactivate' } })).toBe(1);
  });

  it('cannot cancel ANOTHER patient\'s appointment (404, never touched)', async () => {
    const t = await makeTenant();
    // Second patient in the SAME tenant with their own appointment.
    const other = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'Person', lifecycleStage: 'ACTIVE' } });
    const otherAppt = await makeAppt(t, other.id, at('10:00'));
    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${otherAppt.id}/cancel`, headers: phdr(t), payload: {} });
    expect(res.statusCode).toBe(404);
    const row = await db.appointment.findUnique({ where: { id: otherAppt.id } });
    expect(row?.status).toBe('CONFIRMED'); // untouched
  });

  it('cannot reschedule ANOTHER patient\'s appointment (404, never touched)', async () => {
    const t = await makeTenant();
    const other = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'Person', lifecycleStage: 'ACTIVE' } });
    const otherAppt = await makeAppt(t, other.id, at('10:00'));
    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${otherAppt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC' } });
    expect(res.statusCode).toBe(404);
    const row = await db.appointment.findUnique({ where: { id: otherAppt.id } });
    expect(row?.startsAt.toISOString()).toBe(at('10:00').toISOString()); // untouched
  });

  it('reschedules own appointment to an open slot (200) and audits', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC', durationMin: 30 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().startsAt).toBe(at('11:00').toISOString());
    const row = await db.appointment.findUnique({ where: { id: appt.id } });
    expect(row?.startsAt.toISOString()).toBe(at('11:00').toISOString());
    const audited = await db.auditEvent.findFirst({ where: { tenantId: t.id, action: 'portal.appointment.rescheduled', resourceId: appt.id, actorUserId: null } });
    expect(audited).not.toBeNull();
  });

  it('rejects missing and stale timezone context on portal reschedule', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    const missing = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00' } });
    expect(missing.statusCode).toBe(400);
    const stale = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'America/New_York' } });
    expect(stale.statusCode).toBe(409);
    expect((await db.appointment.findUniqueOrThrow({ where: { id: appt.id } })).startsAt.toISOString()).toBe(at('09:00').toISOString());
  });

  it('reschedule onto a slot occupied by another appointment → 409', async () => {
    const t = await makeTenant();
    const mine = await makeAppt(t, t.patientId, at('09:00'));
    // A different patient occupies the 10:00 slot on the same provider.
    const other = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Occ', lastName: 'Upied', lifecycleStage: 'ACTIVE' } });
    await makeAppt(t, other.id, at('10:00'));

    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${mine.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '10:00', timezone: 'UTC', durationMin: 30 } });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('already_booked');
    // mine is unchanged
    const row = await db.appointment.findUnique({ where: { id: mine.id } });
    expect(row?.startsAt.toISOString()).toBe(at('09:00').toISOString());
  });

  it('creates a staff-review request instead of mutating a providerless appointment', async () => {
    const t = await makeTenant();
    const original = at('09:00');
    const appt = await db.appointment.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, service: 'Unassigned review',
      startsAt: original, endsAt: new Date(original.getTime() + 30 * 60_000), status: 'WAITLIST', channel: 'EMAIL',
    } });
    const response = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC' } });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ status: 'PENDING_REVIEW', reviewRequest: { id: expect.any(String), status: 'PENDING_REVIEW', deduped: false } });
    expect((await db.appointment.findUniqueOrThrow({ where: { id: appt.id } })).startsAt.toISOString()).toBe(original.toISOString());
    const review = await db.appointmentRequest.findFirstOrThrow({ where: { tenantId: t.id, patientId: t.patientId, source: 'patient_portal_reschedule' } });
    expect(review).toMatchObject({ branchId: t.branchId, requestedService: 'Unassigned review', status: 'PENDING_REVIEW' });
    expect(review.requestedDateTime?.toISOString()).toBe(at('11:00').toISOString());
  });

  it('fails closed when the appointment branch becomes inactive', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    await db.branch.update({ where: { id: t.branchId }, data: { active: false } });
    const response = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/reschedule`, headers: phdr(t), payload: { localDate: MONDAY, localTime: '11:00', timezone: 'UTC' } });
    expect(response.statusCode).toBe(409);
    expect((await db.appointment.findUniqueOrThrow({ where: { id: appt.id } })).startsAt.toISOString()).toBe(at('09:00').toISOString());
  });

  it('blocks a too-late cancel inside the clinic min-notice window (422)', async () => {
    const t = await makeTenant();
    await db.schedulingPolicy.update({ where: { tenantId: t.id }, data: { selfBookEnabled: true, minNoticeHours: 48, maxHorizonDays: 90 } });
    // Appointment starts in ~1 hour → well inside a 48-hour notice window.
    const soon = new Date(Date.now() + 60 * 60_000);
    const appt = await makeAppt(t, t.patientId, soon);
    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: phdr(t), payload: {} });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('too_late_to_cancel');
    const row = await db.appointment.findUnique({ where: { id: appt.id } });
    expect(row?.status).toBe('CONFIRMED'); // not cancelled
  });

  it('requires a portal session (401) and rejects a staff token', async () => {
    const t = await makeTenant();
    const appt = await makeAppt(t, t.patientId, at('09:00'));
    expect((await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel` })).statusCode).toBe(401);
    const staff = app.jwt.sign({ userId: randomUUID(), tenantId: t.id, role: 'OWNER', type: 'access' });
    const res = await app.inject({ method: 'POST', url: `/v1/portal/appointments/${appt.id}/cancel`, headers: { authorization: `Bearer ${staff}` } });
    expect(res.statusCode).toBe(401);
  });
});

describe('portal pay-a-bill — surfaces the real provider checkout URL, honestly', () => {
  async function makePaymentRequest(t: { id: string; branchId: string; patientId: string }, opts: { status: string; paymentUrl?: string | null; linkExpiresAt?: Date | null }) {
    return db.paymentRequest.create({
      data: {
        tenantId: t.id, branchId: t.branchId, patientId: t.patientId, amount: 42.5, currency: 'USD',
        status: opts.status, reason: 'Deposit', mode: 'mock', paymentUrl: opts.paymentUrl ?? null, linkExpiresAt: opts.linkExpiresAt ?? null,
      },
    });
  }

  it('returns the provider paymentUrl as an absolute payLink when a live link exists', async () => {
    const t = await makeTenant();
    await makePaymentRequest(t, { status: 'link_sent', paymentUrl: 'https://checkout.example.com/session_abc' });
    const res = await app.inject({ method: 'GET', url: '/v1/portal/payments', headers: phdr(t) });
    expect(res.statusCode).toBe(200);
    const row = res.json().find((p: { reason: string }) => p.reason === 'Deposit');
    expect(row.payLink).toBe('https://checkout.example.com/session_abc');
    expect(row.payLinkUnavailable).toBe(false);
    // never a broken relative /public/checkout link
    expect(res.body).not.toContain('/public/checkout/');
  });

  it('honestly reports payLinkUnavailable when a balance is owed but no link exists', async () => {
    const t = await makeTenant();
    await makePaymentRequest(t, { status: 'pending', paymentUrl: null });
    const res = await app.inject({ method: 'GET', url: '/v1/portal/payments', headers: phdr(t) });
    const row = res.json()[0];
    expect(row.payLink).toBeNull();
    expect(row.payLinkUnavailable).toBe(true);
  });

  it('does not offer a pay link for an already-settled balance', async () => {
    const t = await makeTenant();
    await makePaymentRequest(t, { status: 'collected', paymentUrl: 'https://checkout.example.com/session_done' });
    const res = await app.inject({ method: 'GET', url: '/v1/portal/payments', headers: phdr(t) });
    const row = res.json()[0];
    expect(row.payLink).toBeNull();
    expect(row.payLinkUnavailable).toBe(false);
  });

  it('drops an expired provider link (null payLink, honest unavailable)', async () => {
    const t = await makeTenant();
    await makePaymentRequest(t, { status: 'link_sent', paymentUrl: 'https://checkout.example.com/session_old', linkExpiresAt: new Date(Date.now() - 3600_000) });
    const res = await app.inject({ method: 'GET', url: '/v1/portal/payments', headers: phdr(t) });
    const row = res.json()[0];
    expect(row.payLink).toBeNull();
    expect(row.payLinkUnavailable).toBe(true);
  });
});

describe('portal intake — patient fills and submits the packet in-portal', () => {
  async function makePacket(t: { id: string; patientId: string }) {
    return db.patientIntakePacket.create({
      data: {
        tenantId: t.id, patientId: t.patientId, status: 'sent', source: 'staff',
        sections: { create: [
          { tenantId: t.id, sectionType: 'demographics', status: 'pending' },
          { tenantId: t.id, sectionType: 'communication_consent', status: 'pending' },
          { tenantId: t.id, sectionType: 'pre_visit_checklist', status: 'pending' },
        ] },
      },
      include: { sections: true },
    });
  }

  it('renders the packet sections, accepts section submissions, and submits the packet', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t);

    // GET the fillable packet view (patient-safe: sections + prompts).
    const view = await app.inject({ method: 'GET', url: `/v1/portal/intake/${packet.id}`, headers: phdr(t) });
    expect(view.statusCode).toBe(200);
    expect(view.json().sections.map((s: { sectionType: string }) => s.sectionType)).toEqual(
      expect.arrayContaining(['demographics', 'communication_consent', 'pre_visit_checklist']),
    );

    // Fill each required section from the portal.
    for (const [sectionType, data] of [
      ['demographics', { firstName: 'Pat', lastName: 'Roe', email: 'pat@ss.test', phone: '555' }],
      ['communication_consent', { sms: true, email: true, voice: false, acknowledged: true }],
      ['pre_visit_checklist', { accepted: true }],
    ] as const) {
      const r = await app.inject({ method: 'POST', url: `/v1/portal/intake/${packet.id}/sections`, headers: phdr(t), payload: { sectionType, data } });
      expect(r.statusCode).toBe(200);
    }

    const sections = await db.patientIntakeSection.findMany({ where: { packetId: packet.id } });
    expect(sections.every(s => s.status === 'completed')).toBe(true);
    const audited = await db.auditEvent.findFirst({ where: { tenantId: t.id, action: 'portal.intake.updated', resourceId: packet.id, actorUserId: null } });
    expect(audited).not.toBeNull();

    // Submit the completed packet.
    const submit = await app.inject({ method: 'POST', url: `/v1/portal/intake/${packet.id}/submit`, headers: phdr(t) });
    expect(submit.statusCode).toBe(200);
    const after = await db.patientIntakePacket.findUnique({ where: { id: packet.id } });
    expect(['submitted', 'needs_review']).toContain(after?.status);
  });

  it('cannot read or edit another patient\'s packet (404)', async () => {
    const t = await makeTenant();
    const other = await db.patient.create({ data: { tenantId: t.id, branchId: t.branchId, firstName: 'Other', lastName: 'P', lifecycleStage: 'ACTIVE' } });
    const otherPacket = await db.patientIntakePacket.create({ data: { tenantId: t.id, patientId: other.id, status: 'sent', source: 'staff', sections: { create: [{ tenantId: t.id, sectionType: 'demographics', status: 'pending' }] } } });
    const view = await app.inject({ method: 'GET', url: `/v1/portal/intake/${otherPacket.id}`, headers: phdr(t) });
    expect(view.statusCode).toBe(404);
    const edit = await app.inject({ method: 'POST', url: `/v1/portal/intake/${otherPacket.id}/sections`, headers: phdr(t), payload: { sectionType: 'demographics', data: { firstName: 'X' } } });
    expect(edit.statusCode).toBe(404);
  });

  it('rolls section, packet, and consent mutations back when the critical intake audit fails', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t);
    const section = packet.sections.find(row => row.sectionType === 'communication_consent')!;
    const originalTransaction = appDb.$transaction.bind(appDb);
    const transactionSpy = vi.spyOn(appDb, '$transaction').mockImplementation((async (callback: (tx: unknown) => unknown, options?: unknown) =>
      originalTransaction(async realTx => {
        const auditDelegate = new Proxy(realTx.auditEvent, {
          get(target, property, receiver) {
            if (property === 'create') return async (args: { data?: { action?: string } }) => {
              if (args.data?.action === 'intake.section.updated') throw new Error('injected intake section audit fault');
              return target.create(args as never);
            };
            return Reflect.get(target, property, receiver);
          },
        });
        const txProxy = new Proxy(realTx, {
          get(target, property, receiver) {
            if (property === 'auditEvent') return auditDelegate;
            return Reflect.get(target, property, receiver);
          },
        });
        return callback(txProxy);
      }, options as never)) as typeof appDb.$transaction);
    try {
      const failed = await app.inject({ method: 'POST', url: `/v1/portal/intake/${packet.id}/sections`, headers: phdr(t), payload: { sectionType: 'communication_consent', data: { sms: true, email: false, voice: false, acknowledged: true } } });
      expect(failed.statusCode).toBe(500);
    } finally {
      transactionSpy.mockRestore();
    }

    expect((await db.patientIntakeSection.findUnique({ where: { id: section.id } }))?.status).toBe('pending');
    expect((await db.patientIntakePacket.findUnique({ where: { id: packet.id } }))?.status).toBe('sent');
    expect(await db.communicationConsent.count({ where: { tenantId: t.id, patientId: t.patientId, channel: 'sms' } })).toBe(0);
  });

  it('rolls packet submission back when the critical submission audit fails', async () => {
    const t = await makeTenant();
    const packet = await makePacket(t);
    const before = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    const originalTransaction = appDb.$transaction.bind(appDb);
    const transactionSpy = vi.spyOn(appDb, '$transaction').mockImplementation((async (callback: (tx: unknown) => unknown, options?: unknown) =>
      originalTransaction(async realTx => {
        const auditDelegate = new Proxy(realTx.auditEvent, {
          get(target, property, receiver) {
            if (property === 'create') return async (args: { data?: { action?: string } }) => {
              if (args.data?.action === 'intake.packet.submitted') throw new Error('injected intake packet audit fault');
              return target.create(args as never);
            };
            return Reflect.get(target, property, receiver);
          },
        });
        const txProxy = new Proxy(realTx, {
          get(target, property, receiver) {
            if (property === 'auditEvent') return auditDelegate;
            return Reflect.get(target, property, receiver);
          },
        });
        return callback(txProxy);
      }, options as never)) as typeof appDb.$transaction);
    try {
      const failed = await app.inject({ method: 'POST', url: `/v1/portal/intake/${packet.id}/submit`, headers: phdr(t) });
      expect(failed.statusCode).toBe(500);
    } finally {
      transactionSpy.mockRestore();
    }

    const after = await db.patientIntakePacket.findUniqueOrThrow({ where: { id: packet.id } });
    expect(after.status).toBe(before.status);
    expect(after.submittedAt).toBeNull();
    expect(after.readinessScore).toBe(before.readinessScore);
  });
});
