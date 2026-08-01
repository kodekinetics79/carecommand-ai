import 'dotenv/config';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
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
const {
  BOOKING_REQUEST_LOCK_TIMEOUT_MS,
  setBookingRequestLockTestHookForTests,
} = await import('../lib/receptionist/bookingRequestBranch');
const {
  acquireReceptionistCallLifecycleLock,
  receptionistCallLifecycleLockKey,
} = await import('../lib/receptionist/callLifecycleLock');
const branchScopeMigrationSql = readFileSync(new URL(
  '../../prisma/migrations/20260731071000_receptionist_booking_request_branch_scope/migration.sql',
  import.meta.url,
), 'utf8');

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
  const clinic = await db.receptionistClinic.create({ data: {
    tenantId,
    name: 'Branch authorization clinic',
    phone: `+1${tenantId.replace(/\D/g, '').padEnd(10, '0').slice(0, 10)}`,
  } });
  const [outboundA, outboundB] = await Promise.all([
    db.receptionistOutboundCampaign.create({ data: {
      tenantId, clinicId: clinic.id, name: 'Branch A campaign', script: 'Synthetic test script',
      requiredFields: [], defaultBranchId: branchA.id,
    } }),
    db.receptionistOutboundCampaign.create({ data: {
      tenantId, clinicId: clinic.id, name: 'Branch B campaign', script: 'Synthetic test script',
      requiredFields: [], defaultBranchId: branchB.id,
    } }),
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
  const makeNullCampaignRequest = async (campaignId: string, label: string) => {
    const call = await db.receptionistCallLog.create({ data: {
      tenantId, outboundCampaignId: campaignId, retellCallId: `null-${label}-${randomUUID()}`,
      direction: 'outbound', outcome: 'IN_PROGRESS',
    } });
    const request = await db.appointmentRequest.create({ data: {
      tenantId, branchId: null, campaignId, callLogId: call.id, source: 'ai_receptionist',
      status: 'MISSING_INFO', missingFields: ['preferredBranch'],
    } });
    return { call, request };
  };
  const [nullCampaignA, nullCampaignB] = await Promise.all([
    makeNullCampaignRequest(outboundA.id, 'a'),
    makeNullCampaignRequest(outboundB.id, 'b'),
  ]);
  const crossTarget = await db.receptionistCallTarget.create({ data: {
    tenantId,
    campaignId: outboundA.id,
    patientId: patientB.id,
    firstName: 'Synthetic',
    lastName: 'Cross-target',
    phone: `+1${randomUUID().replace(/\D/g, '').padEnd(10, '7').slice(0, 10)}`,
  } });
  const ambiguousCall = await db.receptionistCallLog.create({ data: {
    tenantId,
    outboundCampaignId: outboundA.id,
    targetId: crossTarget.id,
    retellCallId: `ambiguous-${randomUUID()}`,
    direction: 'outbound',
    outcome: 'IN_PROGRESS',
  } });
  const ambiguousRequest = await db.appointmentRequest.create({ data: {
    tenantId,
    branchId: null,
    campaignId: outboundA.id,
    callLogId: ambiguousCall.id,
    source: 'ai_receptionist',
    status: 'MISSING_INFO',
    missingFields: ['preferredBranch'],
  } });
  const targetA = await db.receptionistCallTarget.create({ data: {
    tenantId,
    campaignId: outboundA.id,
    patientId: patientA.id,
    firstName: 'Synthetic',
    lastName: 'Target-A',
    phone: `+1${randomUUID().replace(/\D/g, '').padEnd(10, '8').slice(0, 10)}`,
  } });
  const targetCallA = await db.receptionistCallLog.create({ data: {
    tenantId,
    outboundCampaignId: outboundA.id,
    targetId: targetA.id,
    retellCallId: `target-a-${randomUUID()}`,
    direction: 'outbound',
    outcome: 'IN_PROGRESS',
  } });
  const targetRequestA = await db.appointmentRequest.create({ data: {
    tenantId,
    branchId: null,
    campaignId: outboundA.id,
    callLogId: targetCallA.id,
    source: 'ai_receptionist',
    status: 'MISSING_INFO',
    missingFields: ['preferredBranch'],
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
    tenantId, branchA, branchB, patientA, patientB, providerA, outboundA, outboundB,
    requestA, requestAReject, requestB, requestBTenantAdmin, requestUnscoped,
    nullCampaignA, nullCampaignB, ambiguousRequest, targetA, targetRequestA,
    appointmentA, appointmentAOtherPatient, appointmentB, appointmentBAdmin,
    headersA: auth(frontDeskA), headersB: auth(frontDeskB), headersAdmin: auth(tenantAdmin),
  };
}

const reconcilePayload = (appointmentId: string) => ({
  appointmentId,
  outcomeReason: 'Canonical appointment independently verified by staff.',
  acknowledgeRequestDifferences: true,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});
afterEach(() => setBookingRequestLockTestHookForTests(null));

describe('receptionist booking-request branch authorization', () => {
  it('keeps the provider-call lifecycle namespace and SQL semantics in the sole shared helper', () => {
    const serverRoot = new URL('../', import.meta.url).pathname;
    const helperPath = join(serverRoot, 'lib/receptionist/callLifecycleLock.ts');
    const thisTestPath = new URL(import.meta.url).pathname;
    const sourceFiles: string[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        const path = join(directory, entry);
        if (statSync(path).isDirectory()) visit(path);
        else if (path.endsWith('.ts')) sourceFiles.push(path);
      }
    };
    visit(serverRoot);
    const namespace = ['receptionist', 'call', 'lifecycle'].join('-');
    const duplicates = sourceFiles
      .filter(path => path !== helperPath && path !== thisTestPath)
      .filter(path => readFileSync(path, 'utf8').includes(namespace));
    expect(duplicates).toEqual([]);

    const helper = readFileSync(helperPath, 'utf8');
    expect(helper.match(new RegExp(namespace, 'g'))).toHaveLength(1);
    expect(helper).toContain('pg_advisory_xact_lock(hashtextextended(${key}::text, 0))');
    for (const [relativePath, participant] of [
      ['lib/receptionist/liveTools.ts', 'autonomous_booking'],
      ['lib/receptionist/bookingRequestBranch.ts', 'staff_booking_review'],
      ['lib/receptionist/privacyLifecycle.ts', 'privacy_consent'],
      ['lib/receptionist/privacyLifecycle.ts', 'privacy_artifacts'],
      ['lib/receptionist/providerIntentRecovery.ts', 'provider_intent_recovery'],
      ['modules/receptionist/routes.ts', 'webhook_persistence'],
      ['modules/receptionist/routes.ts', 'webhook_review'],
      ['modules/receptionist/routes.ts', 'webhook_bootstrap'],
    ] as const) {
      const source = readFileSync(join(serverRoot, relativePath), 'utf8');
      expect(source).toContain('acquireReceptionistCallLifecycleLock');
      expect(source).toContain(`participant: '${participant}'`);
    }
  });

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
    expect(listA.body).toContain(t.nullCampaignA.request.id);
    expect(listA.body).not.toContain(t.nullCampaignB.request.id);
    expect(listB.body).toContain(t.requestB.request.id);
    expect(listB.body).not.toContain(t.requestA.request.id);
    expect(listB.body).toContain(t.nullCampaignB.request.id);
    expect(listB.body).not.toContain(t.nullCampaignA.request.id);
    expect(tenantWide.body).toContain(t.requestA.request.id);
    expect(tenantWide.body).toContain(t.requestB.request.id);
    expect(tenantWide.body).toContain(t.requestUnscoped.id);

    const cross = await app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestB.request.id}`, headers: t.headersA,
      payload: { status: 'REJECTED', outcomeReason: 'Attempted from another branch.' },
    });
    expect(cross.statusCode).toBe(404);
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
    expect(unresolved.statusCode).toBe(404);
  });

  it('denies cross-branch and forged reconciliation IDs, then permits same-branch and tenant-wide authorized work', async () => {
    const t = await fixture();
    const beforeAudit = await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'receptionist.appointmentRequest.reconciledToCanonicalAppointment' } });
    const crossRequest = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestB.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentB.id),
    });
    expect(crossRequest.statusCode).toBe(404);

    const crossAppointment = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentB.id),
    });
    expect(crossAppointment.statusCode).toBe(404);

    const forgedPatient = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentAOtherPatient.id),
    });
    expect(forgedPatient.statusCode).toBe(404);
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
    const foreignTenantId = randomUUID();
    tenantIds.push(foreignTenantId);
    const foreignTenant = await db.tenant.create({ data: {
      id: foreignTenantId, name: 'Foreign branch tenant', slug: `foreign-branch-${foreignTenantId.slice(0, 8)}`,
    } });
    const foreignBranch = await db.branch.create({ data: {
      tenantId: foreignTenant.id, name: 'Foreign branch', location: 'Foreign', timezone: 'UTC',
    } });
    await expect(db.appointmentRequest.update({
      where: { id: t.requestUnscoped.id }, data: { branchId: foreignBranch.id },
    })).rejects.toThrow();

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

  it('normalizes missing, unauthorized, ambiguous, and appointment-mismatch responses while auditing safe reason codes', async () => {
    const t = await fixture();
    const missing = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${randomUUID()}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentA.id),
    });
    const unauthorized = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestB.request.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentB.id),
    });
    const ambiguous = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.ambiguousRequest.id}/reconcile`, headers: t.headersA,
      payload: reconcilePayload(t.appointmentA.id),
    });
    const mismatch = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`, headers: t.headersAdmin,
      payload: reconcilePayload(t.appointmentB.id),
    });
    const missingPublic = missing.json() as Record<string, unknown>;
    delete missingPublic.requestId;
    for (const response of [missing, unauthorized, ambiguous, mismatch]) {
      expect(response.statusCode).toBe(404);
      const publicBody = response.json() as Record<string, unknown>;
      delete publicBody.requestId;
      expect(publicBody).toEqual(missingPublic);
      expect(response.body).not.toMatch(/branch|patient|appointment|ambiguous|mismatch/i);
    }
    const denied = await db.auditEvent.findMany({
      where: { tenantId: t.tenantId, action: 'receptionist.appointmentRequest.accessDenied' },
      select: { metadata: true },
    });
    expect(denied).toHaveLength(4);
    expect(denied.map(row => (row.metadata as { reasonCode?: string })?.reasonCode)).toEqual(expect.arrayContaining([
      'request_not_found', 'branch_access_denied', 'ambiguous_branch', 'appointment_branch_mismatch',
    ]));
  });

  it('supports OWNER/ADMIN branch remediation with authorization, CAS, safe audit, and transactional rollback', async () => {
    const t = await fixture();
    const current = await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestUnscoped.id } });
    const body = {
      branchId: t.branchA.id,
      expectedUpdatedAt: current.updatedAt.toISOString(),
      reason: 'Verified branch against the non-PHI operational call routing record.',
    };
    const denied = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${current.id}/branch-remediation`, headers: t.headersA,
      payload: body,
    });
    expect(denied.statusCode).toBe(403);

    const stale = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${current.id}/branch-remediation`, headers: t.headersAdmin,
      payload: { ...body, expectedUpdatedAt: new Date(current.updatedAt.getTime() - 1_000).toISOString() },
    });
    expect(stale.statusCode).toBe(409);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: current.id } })).branchId).toBeNull();

    const incompatible = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${t.nullCampaignB.request.id}/branch-remediation`, headers: t.headersAdmin,
      payload: {
        branchId: t.branchA.id,
        expectedUpdatedAt: t.nullCampaignB.request.updatedAt.toISOString(),
        reason: 'Synthetic mismatch must roll back without a remediation audit event.',
      },
    });
    expect(incompatible.statusCode).toBe(404);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.nullCampaignB.request.id } })).branchId).toBeNull();
    expect(await db.auditEvent.count({
      where: {
        tenantId: t.tenantId,
        resourceId: t.nullCampaignB.request.id,
        action: 'receptionist.appointmentRequest.branchRemediated',
      },
    })).toBe(0);

    const repaired = await app.inject({
      method: 'POST', url: `/v1/receptionist/booking-requests/${current.id}/branch-remediation`, headers: t.headersAdmin,
      payload: body,
    });
    expect(repaired.statusCode).toBe(200);
    expect(repaired.json()).toMatchObject({ status: 'BRANCH_BOUND', requestId: current.id, branchId: t.branchA.id });
    const remediationAudit = await db.auditEvent.findFirstOrThrow({
      where: { tenantId: t.tenantId, resourceId: current.id, action: 'receptionist.appointmentRequest.branchRemediated' },
    });
    expect(JSON.stringify(remediationAudit.metadata)).not.toContain(body.reason);
    expect(remediationAudit.metadata).toMatchObject({ reasonRecorded: true });

    const reject = await app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${current.id}`, headers: t.headersA,
      payload: { status: 'REJECTED', outcomeReason: 'Verified remediation completed before rejection.' },
    });
    expect(reject.statusCode).toBe(200);
  });

  it('re-reads raced outbound campaign evidence before authorization and leaves the request unchanged', async () => {
    const t = await fixture();
    const evidenceRead = deferred();
    const release = deferred();
    let intercepted = false;
    setBookingRequestLockTestHookForTests(async stage => {
      if (stage === 'evidence_read_before_lock' && !intercepted) {
        intercepted = true;
        evidenceRead.resolve();
        await release.promise;
      }
    });

    const mutation = app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.nullCampaignA.request.id}`, headers: t.headersA,
      payload: { status: 'REJECTED', outcomeReason: 'Race must not authorize stale evidence.' },
    });
    await evidenceRead.promise;
    await db.receptionistOutboundCampaign.update({
      where: { id: t.outboundA.id }, data: { defaultBranchId: t.branchB.id },
    });
    release.resolve();
    const response = await mutation;
    expect(response.statusCode).toBe(404);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.nullCampaignA.request.id } })).status).toBe('MISSING_INFO');
  });

  it('re-reads source-call, target-patient, and selected-appointment evidence races before mutation', async () => {
    const runRace = async (start: () => Promise<Awaited<ReturnType<typeof app.inject>>>, mutate: () => Promise<unknown>) => {
      const evidenceRead = deferred();
      const release = deferred();
      let intercepted = false;
      setBookingRequestLockTestHookForTests(async stage => {
        if (stage === 'evidence_read_before_lock' && !intercepted) {
          intercepted = true;
          evidenceRead.resolve();
          await release.promise;
        }
      });
      const pending = start();
      await evidenceRead.promise;
      await mutate();
      release.resolve();
      const response = await pending;
      setBookingRequestLockTestHookForTests(null);
      return response;
    };

    const source = await fixture();
    const sourceRace = await runRace(
      () => app.inject({
        method: 'PATCH', url: `/v1/receptionist/booking-requests/${source.nullCampaignA.request.id}`, headers: source.headersA,
        payload: { status: 'REJECTED', outcomeReason: 'Source-call evidence race.' },
      }),
      () => db.receptionistCallLog.update({
        where: { id: source.nullCampaignA.call.id }, data: { outboundCampaignId: source.outboundB.id },
      }),
    );
    expect(sourceRace.statusCode).toBe(404);

    const target = await fixture();
    const targetRace = await runRace(
      () => app.inject({
        method: 'PATCH', url: `/v1/receptionist/booking-requests/${target.targetRequestA.id}`, headers: target.headersA,
        payload: { status: 'REJECTED', outcomeReason: 'Target-patient evidence race.' },
      }),
      () => db.receptionistCallTarget.update({
        where: { id: target.targetA.id }, data: { patientId: target.patientB.id },
      }),
    );
    expect(targetRace.statusCode).toBe(404);

    const appointment = await fixture();
    const appointmentRace = await runRace(
      () => app.inject({
        method: 'POST', url: `/v1/receptionist/booking-requests/${appointment.requestA.request.id}/reconcile`, headers: appointment.headersA,
        payload: reconcilePayload(appointment.appointmentA.id),
      }),
      () => db.appointment.update({
        where: { id: appointment.appointmentA.id }, data: { patientId: appointment.appointmentAOtherPatient.patientId },
      }),
    );
    expect(appointmentRace.statusCode).toBe(404);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: appointment.requestA.request.id } })).status).toBe('PENDING_REVIEW');
  });

  it('serializes concurrent idempotent rejection and emits terminal evidence once', async () => {
    const t = await fixture();
    const locked = deferred();
    const release = deferred();
    let intercepted = false;
    setBookingRequestLockTestHookForTests(async stage => {
      if (stage === 'evidence_locked' && !intercepted) {
        intercepted = true;
        locked.resolve();
        await release.promise;
      }
    });
    const payload = { status: 'REJECTED' as const, outcomeReason: 'One idempotent terminal decision.' };
    const first = app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`, headers: t.headersA, payload,
    });
    await locked.promise;
    const second = app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`, headers: t.headersA, payload,
    });
    release.resolve();
    const results = await Promise.race([
      Promise.all([first, second]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('concurrent_reject_timeout')), 5_000)),
    ]);
    expect(results.map(response => response.statusCode)).toEqual([200, 200]);
    expect(await db.auditEvent.count({
      where: {
        tenantId: t.tenantId,
        resourceId: t.requestAReject.request.id,
        action: 'receptionist.appointmentRequest.reviewTransitioned',
      },
    })).toBe(1);
    expect(await db.businessEvent.count({
      where: {
        tenantId: t.tenantId,
        entityId: t.requestAReject.request.id,
        eventType: 'receptionist.appointmentRequest.reviewTransitioned',
      },
    })).toBe(1);
  });

  it('returns a finite retry response when the request row exceeds the bounded lock timeout', async () => {
    const t = await fixture();
    const held = deferred();
    const release = deferred();
    const holder = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "AppointmentRequest" WHERE id = ${t.requestAReject.request.id}::uuid FOR UPDATE`;
      held.resolve();
      await release.promise;
    }, { timeout: 10_000 });
    await held.promise;
    const started = Date.now();
    const response = await app.inject({
      method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`, headers: t.headersA,
      payload: { status: 'REJECTED', outcomeReason: 'Bounded lock timeout fixture.' },
    });
    const elapsed = Date.now() - started;
    release.resolve();
    await holder;
    expect(response.statusCode).toBe(409);
    expect(elapsed).toBeGreaterThanOrEqual(BOOKING_REQUEST_LOCK_TIMEOUT_MS - 250);
    expect(elapsed).toBeLessThan(BOOKING_REQUEST_LOCK_TIMEOUT_MS + 2_500);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestAReject.request.id } })).status).toBe('PENDING_REVIEW');
    expect(await db.auditEvent.count({
      where: { tenantId: t.tenantId, resourceId: t.requestAReject.request.id, action: 'receptionist.appointmentRequest.lockTimedOut' },
    })).toBe(1);
  });

  it('bounds staff reject and reconcile behind the autonomous booking lock, then retries idempotently', async () => {
    const t = await fixture();
    const held = deferred();
    const release = deferred();
    const holder = db.$transaction(async tx => {
      await acquireReceptionistCallLifecycleLock(tx, {
        tenantId: t.tenantId,
        providerCallId: t.requestAReject.call.retellCallId!,
        participant: 'autonomous_booking',
      });
      await acquireReceptionistCallLifecycleLock(tx, {
        tenantId: t.tenantId,
        providerCallId: t.requestA.call.retellCallId!,
        participant: 'autonomous_booking',
      });
      held.resolve();
      await release.promise;
    }, { timeout: 10_000 });
    await held.promise;

    const rejectPayload = { status: 'REJECTED' as const, outcomeReason: 'Retry after autonomous booking contention.' };
    const started = Date.now();
    const [blockedReject, blockedReconcile] = await Promise.all([
      app.inject({
        method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`,
        headers: t.headersA, payload: rejectPayload,
      }),
      app.inject({
        method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`,
        headers: t.headersA, payload: reconcilePayload(t.appointmentA.id),
      }),
    ]);
    const elapsed = Date.now() - started;
    expect([blockedReject.statusCode, blockedReconcile.statusCode]).toEqual([409, 409]);
    expect(elapsed).toBeGreaterThanOrEqual(BOOKING_REQUEST_LOCK_TIMEOUT_MS - 250);
    expect(elapsed).toBeLessThan(BOOKING_REQUEST_LOCK_TIMEOUT_MS + 2_500);
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestAReject.request.id } })).status).toBe('PENDING_REVIEW');
    expect((await db.appointmentRequest.findUniqueOrThrow({ where: { id: t.requestA.request.id } })).status).toBe('PENDING_REVIEW');

    release.resolve();
    await holder;
    const [rejectRetry, reconcileRetry] = await Promise.all([
      app.inject({
        method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`,
        headers: t.headersA, payload: rejectPayload,
      }),
      app.inject({
        method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`,
        headers: t.headersA, payload: reconcilePayload(t.appointmentA.id),
      }),
    ]);
    expect(rejectRetry.statusCode).toBe(200);
    expect(reconcileRetry.statusCode).toBe(200);
    expect(reconcileRetry.json()).toMatchObject({ duplicate: false, status: 'BOOKED', appointmentId: t.appointmentA.id });

    const [rejectReplay, reconcileReplay] = await Promise.all([
      app.inject({
        method: 'PATCH', url: `/v1/receptionist/booking-requests/${t.requestAReject.request.id}`,
        headers: t.headersA, payload: rejectPayload,
      }),
      app.inject({
        method: 'POST', url: `/v1/receptionist/booking-requests/${t.requestA.request.id}/reconcile`,
        headers: t.headersA, payload: reconcilePayload(t.appointmentA.id),
      }),
    ]);
    expect(rejectReplay.statusCode).toBe(200);
    expect(reconcileReplay.statusCode).toBe(200);
    expect(reconcileReplay.json()).toMatchObject({ duplicate: true, status: 'BOOKED', appointmentId: t.appointmentA.id });
    expect(await db.auditEvent.count({
      where: {
        tenantId: t.tenantId,
        resourceId: t.requestAReject.request.id,
        action: 'receptionist.appointmentRequest.reviewTransitioned',
      },
    })).toBe(1);
    expect(await db.auditEvent.count({
      where: {
        tenantId: t.tenantId,
        resourceId: t.requestA.request.id,
        action: 'receptionist.appointmentRequest.reconciledToCanonicalAppointment',
      },
    })).toBe(1);
  }, 20_000);

  it('maps privacy, webhook, and provider recovery participants to the same PostgreSQL numeric lock', async () => {
    const tenantId = randomUUID();
    const providerCallId = `numeric-key-${randomUUID()}`;
    const key = receptionistCallLifecycleLockKey(tenantId, providerCallId);
    const numeric = await db.$queryRaw<Array<{ lock_id: string }>>`
      SELECT hashtextextended(${key}::text, 0)::text AS lock_id
    `;
    expect(numeric).toHaveLength(1);
    expect(numeric[0]?.lock_id).toMatch(/^-?\d+$/);

    const held = deferred();
    const release = deferred();
    const holder = db.$transaction(async tx => {
      await acquireReceptionistCallLifecycleLock(tx, {
        tenantId, providerCallId, participant: 'privacy_consent', timeoutMs: 500,
      });
      held.resolve();
      await release.promise;
    }, { timeout: 10_000 });
    await held.promise;
    try {
      const contenders = await Promise.allSettled([
        db.$transaction(tx => acquireReceptionistCallLifecycleLock(tx, {
          tenantId, providerCallId, participant: 'webhook_persistence', timeoutMs: 100,
        })),
        db.$transaction(tx => acquireReceptionistCallLifecycleLock(tx, {
          tenantId, providerCallId, participant: 'provider_intent_recovery', timeoutMs: 100,
        })),
      ]);
      expect(contenders.map(result => result.status)).toEqual(['rejected', 'rejected']);
    } finally {
      release.resolve();
      await holder;
    }
  }, 10_000);

  it('quarantines a legacy cross-tenant branch during a dirty forward upgrade and restores tuple enforcement', async () => {
    const local = await fixture();
    const foreignTenantId = randomUUID();
    tenantIds.push(foreignTenantId);
    await db.tenant.create({ data: {
      id: foreignTenantId, name: 'Dirty upgrade foreign tenant', slug: `dirty-foreign-${foreignTenantId.slice(0, 8)}`,
    } });
    const foreignBranch = await db.branch.create({ data: {
      tenantId: foreignTenantId, name: 'Dirty foreign branch', location: 'Foreign', timezone: 'UTC',
    } });

    await db.$executeRawUnsafe('ALTER TABLE "AppointmentRequest" DROP CONSTRAINT "AppointmentRequest_branchId_fkey"');
    const generatedScopeConstraints = await db.$queryRaw<Array<{ conname: string }>>`
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class parent ON parent.oid = con.confrelid
      WHERE con.conrelid = '"AppointmentRequest"'::regclass
        AND con.contype = 'f'
        AND parent.relname = 'Branch'
    `;
    for (const { conname } of generatedScopeConstraints) {
      if (!/^rls_fk_[a-f0-9]+$/.test(conname)) throw new Error('unexpected_generated_branch_constraint_name');
      await db.$executeRawUnsafe(`ALTER TABLE "AppointmentRequest" DROP CONSTRAINT "${conname}"`);
    }
    await db.$executeRawUnsafe(`ALTER TABLE "AppointmentRequest"
      ADD CONSTRAINT "AppointmentRequest_branchId_fkey"
      FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE`);
    await db.$executeRaw`UPDATE "AppointmentRequest" SET "branchId" = ${foreignBranch.id}::uuid WHERE id = ${local.requestUnscoped.id}::uuid`;

    await db.$executeRawUnsafe(branchScopeMigrationSql);
    expect(await db.appointmentRequest.findUniqueOrThrow({ where: { id: local.requestUnscoped.id } })).toMatchObject({
      branchId: null,
      status: 'MISSING_INFO',
      outcomeReason: 'Branch assignment requires administrator verification.',
    });
    await expect(db.appointmentRequest.update({
      where: { id: local.requestUnscoped.id }, data: { branchId: foreignBranch.id },
    })).rejects.toThrow();
  });
});
