import 'dotenv/config';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: `Branch auth ${tenantId.slice(0, 8)}`, slug: `branch-auth-${tenantId.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.create({ data: { tenantId, featureKey: 'ai_receptionist', enabled: true, source: 'test' } });
  const [branchA, branchB] = await Promise.all([
    db.branch.create({ data: { tenantId, name: 'Branch A', location: 'A', timezone: 'UTC' } }),
    db.branch.create({ data: { tenantId, name: 'Branch B', location: 'B', timezone: 'UTC' } }),
  ]);
  const [frontDeskA, frontDeskB, tenantAdmin, providerUserA, providerUserB] = await Promise.all([
    db.user.create({ data: { tenantId, branchId: branchA.id, role: 'FRONT_DESK', active: true, email: `fda-${tenantId}@test.invalid`, displayName: 'Front Desk A' } }),
    db.user.create({ data: { tenantId, branchId: branchB.id, role: 'FRONT_DESK', active: true, email: `fdb-${tenantId}@test.invalid`, displayName: 'Front Desk B' } }),
    db.user.create({ data: { tenantId, role: 'ADMIN', active: true, email: `admin-${tenantId}@test.invalid`, displayName: 'Tenant Admin' } }),
    db.user.create({ data: { tenantId, branchId: branchA.id, role: 'PROVIDER', active: true, email: `pa-${tenantId}@test.invalid`, displayName: 'Provider A' } }),
    db.user.create({ data: { tenantId, branchId: branchB.id, role: 'PROVIDER', active: true, email: `pb-${tenantId}@test.invalid`, displayName: 'Provider B' } }),
  ]);
  const [providerA, providerB, patientA, patientB] = await Promise.all([
    db.providerProfile.create({ data: { tenantId, branchId: branchA.id, userId: providerUserA.id, specialty: 'Primary Care' } }),
    db.providerProfile.create({ data: { tenantId, branchId: branchB.id, userId: providerUserB.id, specialty: 'Primary Care' } }),
    db.patient.create({ data: { tenantId, branchId: branchA.id, firstName: 'Synthetic', lastName: 'Alpha', lifecycleStage: 'ACTIVE' } }),
    db.patient.create({ data: { tenantId, branchId: branchB.id, firstName: 'Synthetic', lastName: 'Beta', lifecycleStage: 'ACTIVE' } }),
  ]);

  const makeCallRequest = async (branchId: string, patientId: string, label: string) => {
    const call = await db.receptionistCallLog.create({ data: {
      tenantId, retellCallId: `branch-${label}-${randomUUID()}`, direction: 'inbound', outcome: 'IN_PROGRESS',
    } });
    const request = await db.appointmentRequest.create({ data: {
      tenantId, branchId, patientId, callLogId: call.id, source: 'ai_receptionist',
      status: 'PENDING_REVIEW', requestedService: 'Consultation', missingFields: [],
    } });
    return { call, request };
  };
  const requestA = await makeCallRequest(branchA.id, patientA.id, 'a');
  const requestAReject = await makeCallRequest(branchA.id, patientA.id, 'a-reject');
  const requestB = await makeCallRequest(branchB.id, patientB.id, 'b');
  const requestBTenantAdmin = await makeCallRequest(branchB.id, patientB.id, 'b-admin');
  const requestUnscoped = await db.appointmentRequest.create({ data: {
    tenantId, source: 'manual_unresolved', status: 'PENDING_REVIEW', missingFields: [],
  } });

  const startsAt = new Date(Date.now() + 7 * 86_400_000);
  const makeAppointment = (branchId: string, patientId: string, providerProfileId: string, offset: number) => db.appointment.create({ data: {
    tenantId, branchId, patientId, providerProfileId, providerRef: providerProfileId,
    service: 'Consultation', startsAt: new Date(startsAt.getTime() + offset * 3_600_000),
    endsAt: new Date(startsAt.getTime() + offset * 3_600_000 + 30 * 60_000),
    status: 'CONFIRMED', channel: 'CALL',
  } });
  const [appointmentA, appointmentAOtherPatient, appointmentB, appointmentBAdmin] = await Promise.all([
    makeAppointment(branchA.id, patientA.id, providerA.id, 0),
    db.patient.create({ data: { tenantId, branchId: branchA.id, firstName: 'Synthetic', lastName: 'Other', lifecycleStage: 'ACTIVE' } })
      .then(patient => makeAppointment(branchA.id, patient.id, providerA.id, 1)),
    makeAppointment(branchB.id, patientB.id, providerB.id, 2),
    makeAppointment(branchB.id, patientB.id, providerB.id, 3),
  ]);

  const auth = (user: { id: string; role: string }) => ({ authorization: `Bearer ${app.jwt.sign({
    userId: user.id, tenantId, role: user.role, type: 'access',
  })}` });
  return {
    tenantId, branchA, branchB, patientA, patientB, providerA,
    requestA, requestAReject, requestB, requestBTenantAdmin, requestUnscoped,
    appointmentA, appointmentAOtherPatient, appointmentB, appointmentBAdmin,
    headersA: auth(frontDeskA), headersB: auth(frontDeskB), headersAdmin: auth(tenantAdmin),
  };
}

const reconcilePayload = (appointmentId: string) => ({
  appointmentId,
  outcomeReason: 'Canonical appointment independently verified by staff.',
  acknowledgeRequestDifferences: true,
});

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});

describe('receptionist booking-request branch authorization', () => {
  it('scopes queue reads, permits same-branch rejection, and denies cross-branch rejection with zero side effects', async () => {
    const t = await fixture();
    const [listA, listB, tenantWide] = await Promise.all([
      app.inject({ method: 'GET', url: '/v1/receptionist/booking-requests', headers: t.headersA }),
      app.inject({ method: 'GET', url: '/v1/receptionist/booking-requests', headers: t.headersB }),
      app.inject({ method: 'GET', url: '/v1/receptionist/booking-requests', headers: t.headersAdmin }),
    ]);
    expect(listA.statusCode).toBe(200);
    expect(listB.statusCode).toBe(200);
    expect((listA.json() as Array<{ id: string }>).map(row => row.id)).toEqual(expect.arrayContaining([t.requestA.request.id, t.requestAReject.request.id]));
    expect(listA.body).not.toContain(t.requestB.request.id);
    expect(listB.body).toContain(t.requestB.request.id);
    expect(listB.body).not.toContain(t.requestA.request.id);
    expect(tenantWide.body).toContain(t.requestA.request.id);
    expect(tenantWide.body).toContain(t.requestB.request.id);
    expect(tenantWide.body).toContain(t.requestUnscoped.id);

    const cross = await app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestB.request.id}`, headers: t.headersA,
      payload: { status: 'REJECTED', outcomeReason: 'Attempted from another branch.' },
    });
    expect(cross.statusCode).toBe(403);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestB.request.id } })).status).toBe('PENDING_REVIEW');
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, resourceId: t.requestB.request.id, action: 'receptionist.appointmentRequest.reviewTransitioned' } })).toBe(0);
    expect(await db.businessEvent.count({ where: { tenantId: t.tenantId, entityId: t.requestB.request.id, eventType: 'receptionist.appointmentRequest.reviewTransitioned' } })).toBe(0);

    const own = await app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`, headers: t.headersA,
      payload: { status: 'REJECTED', outcomeReason: 'Caller asked staff not to proceed.' },
    });
    expect(own.statusCode).toBe(200);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestAReject.request.id } })).status).toBe('REJECTED');

    const unresolved = await app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestUnscoped.id}`, headers: t.headersAdmin,
      payload: { status: 'REJECTED', outcomeReason: 'No branch can be proven.' },
    });
    expect(unresolved.statusCode).toBe(403);
  });

  it('denies cross-branch and forged reconciliation IDs, then permits same-branch and tenant-wide authorized work', async () => {
    const t = await fixture();
    const beforeAudit = await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'receptionist.appointmentRequest.reconciledToCanonicalAppointment' } });
    const crossRequest = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestB.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentB.id),
    });
    expect(crossRequest.statusCode).toBe(403);

    const crossAppointment = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentB.id),
    });
    expect(crossAppointment.statusCode).toBe(403);

    const forgedPatient = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentAOtherPatient.id),
    });
    expect(forgedPatient.statusCode).toBe(409);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestA.request.id } })).status).toBe('PENDING_REVIEW');
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'receptionist.appointmentRequest.reconciledToCanonicalAppointment' } })).toBe(beforeAudit);
    expect(await db.businessEvent.count({ where: { tenantId: t.tenantId, eventType: 'receptionist.appointmentRequest.reconciled' } })).toBe(0);

    const own = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentA.id),
    });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ status: 'BOOKED', appointmentId: t.appointmentA.id, duplicate: false });

    const tenantWide = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestBTenantAdmin.request.id}/reconcile`, headers: t.headersAdmin,
      payload: reconcilePayload(t.appointmentBAdmin.id),
    });
    expect(tenantWide.statusCode).toBe(200);
    expect(tenantWide.json()).toMatchObject({ status: 'BOOKED', appointmentId: t.appointmentBAdmin.id });
  });

  it('enforces branch tuples in PostgreSQL and prevents a concurrent branch swap from changing reconciliation authority', async () => {
    const t = await fixture();
    await expect(db.appointment.create({ data: {
      tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patientB.id,
      providerProfileId: t.providerA.id, service: 'Forged branch', startsAt: new Date(Date.now() + 20 * 86_400_000),
      endsAt: new Date(Date.now() + 20 * 86_400_000 + 30 * 60_000), channel: 'CALL',
    } })).rejects.toThrow();
    await expect(db.appointmentRequest.update({
      where: { id: t.requestA.request.id }, data: { branchId: t.branchB.id },
    })).rejects.toThrow();
    await expect(db.appointmentRequest.create({ data: {
      tenantId: t.tenantId, patientId: t.patientA.id, source: 'forged_unscoped_patient', missingFields: [],
    } })).rejects.toThrow();

    const [branchMutation, reconciliation] = await Promise.allSettled([
      db.appointmentRequest.update({ where: { id: t.requestA.request.id }, data: { branchId: t.branchB.id } }),
      app.inject({
        method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersA,
        payload: reconcilePayload(t.appointmentA.id),
      }),
    ]);
    expect(branchMutation.status).toBe('rejected');
    expect(reconciliation.status).toBe('fulfilled');
    if (reconciliation.status === 'fulfilled') expect(reconciliation.value.statusCode).toBe(200);
    expect(await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestA.request.id } })).toMatchObject({
      branchId: t.branchA.id, status: 'BOOKED', bookedAppointmentId: t.appointmentA.id,
    });
  });
});
