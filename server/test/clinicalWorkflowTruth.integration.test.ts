import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
  await db.tenant.create({ data: { id: tenantId, name: `clinical-${tenantId.slice(0, 8)}`, slug: `clinical-${tenantId.slice(0, 8)}` } });
  const [branch, otherBranch] = await Promise.all([
    db.branch.create({ data: { tenantId, name: 'Clinical UTC', location: 'Test', timezone: 'UTC' } }),
    db.branch.create({ data: { tenantId, name: 'Clinical Pacific', location: 'Test', timezone: 'America/Los_Angeles' } }),
  ]);
  const [owner, providerUser] = await Promise.all([
    db.user.create({ data: { tenantId, email: `owner-${tenantId}@test.invalid`, displayName: 'Owner', role: 'OWNER' } }),
    db.user.create({ data: { tenantId, branchId: branch.id, email: `provider-${tenantId}@test.invalid`, displayName: 'Dr Canonical', role: 'PROVIDER' } }),
  ]);
  const provider = await db.providerProfile.create({
    data: {
      tenantId, branchId: branch.id, userId: providerUser.id, specialty: 'Primary Care',
      utilization: 99, appointmentsToday: 88, appointmentsThisMonth: 77,
      revenueThisMonth: 9999, rating: 4.9, reviewCount: 999, repeatVisitRate: 98, followUpRate: 97,
    },
  });
  const patient = await db.patient.create({ data: { tenantId, branchId: branch.id, firstName: 'Synthetic', lastName: 'Patient' } });
  const token = app.jwt.sign({ userId: owner.id, tenantId, role: 'OWNER', type: 'access' });
  const providerToken = app.jwt.sign({ userId: providerUser.id, tenantId, role: 'PROVIDER', type: 'access' });
  return {
    tenantId, branch, otherBranch, owner, providerUser, provider, patient,
    headers: { authorization: `Bearer ${token}` },
    providerHeaders: { authorization: `Bearer ${providerToken}` },
  };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app.close();
  await db.$disconnect();
});

describe('clinical workflow truth and integrity', () => {
  it('returns only each branch clinical day, canonical local time/provider, and dedicated intake status', async () => {
    const t = await fixture();
    const now = new Date();
    const inactivePatient = await db.patient.create({ data: {
      tenantId: t.tenantId, branchId: t.otherBranch.id, firstName: 'Inactive', lastName: 'Branch',
    } });
    const today = await db.appointment.create({ data: {
      tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, providerProfileId: t.provider.id,
      providerRef: 'Untrusted fallback', service: 'Synthetic virtual visit', startsAt: now,
      endsAt: new Date(now.getTime() + 1_800_000), channel: 'VIDEO', status: 'CONFIRMED', value: 125,
    } });
    await db.patientIntakePacket.create({ data: {
      tenantId: t.tenantId, patientId: t.patient.id, appointmentId: today.id, status: 'approved', readinessScore: 100,
    } });
    await Promise.all([
      db.appointment.create({ data: {
        tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, service: 'Past virtual visit',
        startsAt: new Date(now.getTime() - 2 * 86_400_000), endsAt: new Date(now.getTime() - 2 * 86_400_000 + 1_800_000), channel: 'VIDEO',
      } }),
      db.appointment.create({ data: {
        tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, service: 'Not video',
        startsAt: now, endsAt: new Date(now.getTime() + 1_800_000), channel: 'CALL',
      } }),
      db.appointment.create({ data: {
        tenantId: t.tenantId, branchId: t.otherBranch.id, patientId: inactivePatient.id, service: 'Inactive branch virtual visit',
        startsAt: now, endsAt: new Date(now.getTime() + 1_800_000), channel: 'VIDEO',
      } }),
    ]);
    await db.branch.update({ where: { id: t.otherBranch.id }, data: { active: false } });

    const response = await app.inject({ method: 'GET', url: '/v1/telehealth/sessions', headers: t.headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: [expect.objectContaining({
      id: today.id,
      provider: 'Dr Canonical',
      providerSource: 'provider_profile',
      intakeStatus: 'approved',
      intakeComplete: true,
      startsAtLocal: expect.objectContaining({ timezone: 'UTC' }),
      capabilities: expect.objectContaining({ videoSession: false, waitingRoom: false, sessionNotes: false }),
    })], meta: {
      totalCount: 1,
      capabilities: expect.objectContaining({ videoSession: false, waitingRoom: false, sessionNotes: false }),
    } });
  });

  it('derives provider appointment metrics at request time and quarantines unproven stored aggregates', async () => {
    const t = await fixture();
    const now = new Date();
    await Promise.all([
      db.appointment.create({ data: {
        tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, providerProfileId: t.provider.id,
        service: 'Counted appointment', startsAt: now, endsAt: new Date(now.getTime() + 1_800_000), channel: 'VIDEO', value: 120,
      } }),
      db.appointment.create({ data: {
        tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, providerProfileId: t.provider.id,
        service: 'Canceled appointment', startsAt: now, endsAt: new Date(now.getTime() + 1_800_000), channel: 'VIDEO', status: 'CANCELED', value: 999,
      } }),
    ]);
    const response = await app.inject({ method: 'GET', url: '/v1/providers/overview?limit=100', headers: t.headers });
    expect(response.statusCode).toBe(200);
    const row = response.json().data.find((item: { id: string }) => item.id === t.provider.id);
    expect(row).toMatchObject({
      appointmentsToday: 1,
      appointmentsThisMonth: 1,
      scheduledValueThisMonth: '120.00',
      utilization: null,
      rating: null,
      reviewCount: null,
      repeatVisitRate: null,
      followUpRate: null,
      metrics: expect.objectContaining({ source: 'appointment_records', timezone: 'UTC', excludesCanceledAndDeleted: true }),
    });
    expect(row).not.toHaveProperty('revenueThisMonth');
  });

  it('preserves historical appointment branch/timezone attribution after provider reassignment', async () => {
    const t = await fixture();
    const historical = await db.appointment.create({ data: {
      tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, providerProfileId: t.provider.id,
      service: 'Historical branch appointment', startsAt: new Date(), endsAt: new Date(Date.now() + 1_800_000), channel: 'VIDEO', value: 75,
    } });
    await db.providerProfile.update({ where: { id: t.provider.id }, data: { branchId: t.otherBranch.id } });
    const response = await app.inject({ method: 'GET', url: '/v1/providers/overview?limit=100', headers: t.headers });
    const row = response.json().data.find((item: { id: string }) => item.id === t.provider.id);
    expect(row).toMatchObject({
      appointmentsToday: 1,
      scheduledValueThisMonth: '75.00',
      metrics: { attribution: 'appointment_branch', timezone: 'UTC' },
      appointmentBranchBreakdown: [expect.objectContaining({ branchId: t.branch.id, timezone: 'UTC', appointmentsToday: 1 })],
    });
    expect((await db.appointment.findUniqueOrThrow({ where: { id: historical.id } })).branchId).toBe(t.branch.id);
    await expect(db.appointment.create({ data: {
      tenantId: t.tenantId, branchId: t.branch.id, patientId: t.patient.id, providerProfileId: t.provider.id,
      service: 'Stale assignment', startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), channel: 'VIDEO',
    } })).rejects.toThrow(/current branch/i);
  });

  it('closes partner-report creation and review states with stale-write rejection and durable audit evidence', async () => {
    const t = await fixture();
    const fabricated = await app.inject({
      method: 'POST', url: '/v1/partner-reports', headers: t.headers,
      payload: { branchId: t.branch.id, reportType: 'Synthetic document', partner: 'Synthetic partner', urgency: 'arbitrary', status: 'doctor-reviewed' },
    });
    expect(fabricated.statusCode).toBe(400);

    const createdResponse = await app.inject({
      method: 'POST', url: '/v1/partner-reports', headers: t.headers,
      payload: { branchId: t.branch.id, patientId: t.patient.id, reportType: 'Synthetic document', partner: 'Synthetic partner', urgency: 'routine' },
    });
    expect(createdResponse.statusCode).toBe(201);
    const created = createdResponse.json();
    expect(created).toMatchObject({ status: 'ordered', reviewedAt: null });

    const receivedResponse = await app.inject({
      method: 'PATCH', url: `/v1/partner-reports/${created.id}/status`, headers: t.headers,
      payload: {
        status: 'result-received', expectedUpdatedAt: created.updatedAt,
        evidence: { source: 'staff_observation', reference: 'Synthetic receipt log' },
      },
    });
    expect(receivedResponse.statusCode).toBe(200);
    const received = receivedResponse.json();
    const statusAudit = await db.auditEvent.findFirstOrThrow({
      where: { tenantId: t.tenantId, resourceId: created.id, action: 'partnerReport.statusChanged' },
    });
    expect(statusAudit.metadata).toMatchObject({
      evidenceSource: 'staff_observation',
      evidenceReferenceHmac: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(statusAudit.metadata)).not.toContain('Synthetic receipt log');
    const otherTenant = await fixture();
    const otherCreated = (await app.inject({
      method: 'POST', url: '/v1/partner-reports', headers: otherTenant.headers,
      payload: { branchId: otherTenant.branch.id, reportType: 'Synthetic document', partner: 'Synthetic partner', urgency: 'routine' },
    })).json();
    await app.inject({
      method: 'PATCH', url: `/v1/partner-reports/${otherCreated.id}/status`, headers: otherTenant.headers,
      payload: { status: 'result-received', expectedUpdatedAt: otherCreated.updatedAt, evidence: { source: 'staff_observation', reference: 'Synthetic receipt log' } },
    });
    const otherAudit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: otherTenant.tenantId, resourceId: otherCreated.id, action: 'partnerReport.statusChanged' } });
    expect((otherAudit.metadata as Record<string, unknown>).evidenceReferenceHmac).not.toBe((statusAudit.metadata as Record<string, unknown>).evidenceReferenceHmac);

    const missingAttestation = await app.inject({
      method: 'PATCH', url: `/v1/partner-reports/${created.id}/review`, headers: t.providerHeaders,
      payload: { status: 'doctor-reviewed', expectedUpdatedAt: received.updatedAt },
    });
    expect(missingAttestation.statusCode).toBe(400);

    const nonClinicianOwner = await app.inject({
      method: 'PATCH', url: `/v1/partner-reports/${created.id}/review`, headers: t.headers,
      payload: {
        status: 'doctor-reviewed', expectedUpdatedAt: received.updatedAt,
        attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true },
      },
    });
    expect(nonClinicianOwner.statusCode).toBe(403);
    expect(nonClinicianOwner.json()).toMatchObject({ error: 'clinical_reviewer_authority_required' });

    const reviewPayload = {
      status: 'doctor-reviewed', expectedUpdatedAt: received.updatedAt, summary: 'Synthetic review attestation',
      attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true },
    };
    const [first, duplicate] = await Promise.all([
      app.inject({ method: 'PATCH', url: `/v1/partner-reports/${created.id}/review`, headers: t.providerHeaders, payload: reviewPayload }),
      app.inject({ method: 'PATCH', url: `/v1/partner-reports/${created.id}/review`, headers: t.providerHeaders, payload: reviewPayload }),
    ]);
    expect([first.statusCode, duplicate.statusCode].sort()).toEqual([200, 409]);
    const stored = await db.partnerReport.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored).toMatchObject({ status: 'doctor-reviewed', reviewedByUserId: t.providerUser.id, summary: 'Synthetic review attestation' });
    expect(stored.reviewedAt).not.toBeNull();
    const reviewAudit = await db.auditEvent.findMany({ where: { tenantId: t.tenantId, resourceId: created.id, action: 'partnerReport.reviewed' } });
    expect(reviewAudit).toHaveLength(1);
    expect(reviewAudit[0]?.metadata).toMatchObject({
      attestationVersion: 'partner-report-review-v3', reviewerAuthority: 'active_provider_profile',
      sourceDocumentReviewed: true, finalityAcknowledged: true,
    });
    await expect(db.partnerReport.update({ where: { id: created.id }, data: { status: 'ordered' } })).rejects.toThrow(/immutable/i);
  });

  it('returns stable pages with exact all-record and urgent totals plus permission-derived review capability', async () => {
    const t = await fixture();
    await db.partnerReport.createMany({ data: Array.from({ length: 105 }, (_, index) => ({
      tenantId: t.tenantId, branchId: t.branch.id, reportType: `Synthetic ${index}`, partner: 'Synthetic partner',
      urgency: index >= 100 ? 'urgent' : 'routine', status: 'ordered',
    })) });
    const ownerPage = await app.inject({ method: 'GET', url: '/v1/partner-reports?limit=100', headers: t.headers });
    expect(ownerPage.statusCode).toBe(200);
    expect(ownerPage.json()).toMatchObject({
      data: expect.any(Array), nextCursor: expect.any(String),
      totals: { all: 105, open: 105, urgent: 5, received: 0, reviewed: 0 },
      capabilities: { canReview: false, reviewIsFinal: true, reviewRequiresSourceDocumentAttestation: true },
    });
    expect(ownerPage.json().data.every((row: { reviewEligible: boolean }) => row.reviewEligible === false)).toBe(true);
    expect(ownerPage.json().data).toHaveLength(100);
    const second = await app.inject({ method: 'GET', url: `/v1/partner-reports?limit=100&cursor=${ownerPage.json().nextCursor}`, headers: t.headers });
    expect(second.json().data).toHaveLength(5);
    const providerPage = await app.inject({ method: 'GET', url: '/v1/partner-reports?limit=1', headers: t.providerHeaders });
    expect(providerPage.json().capabilities).toMatchObject({ canReview: true, canReconcileLegacy: false });
    expect(providerPage.json().data[0]).toMatchObject({ reviewEligible: true });
  });

  it('requires the restricted audited path to reconcile a quarantined legacy report', async () => {
    const t = await fixture();
    const quarantined = await db.partnerReport.create({ data: {
      tenantId: t.tenantId, branchId: t.branch.id, reportType: 'Legacy record', partner: 'Legacy source',
      urgency: 'legacy-unclassified', status: 'legacy-quarantined',
    } });
    const runtimeGrants = await db.$queryRaw<Array<{ privilege_type: string }>>`
      SELECT privilege_type FROM information_schema.role_table_grants
      WHERE grantee='app_rls' AND table_name='PartnerReport'
    `;
    expect(runtimeGrants.map(grant => grant.privilege_type)).not.toContain('UPDATE');
    const denied = await app.inject({
      method: 'POST', url: `/v1/partner-reports/${quarantined.id}/reconcile-legacy`, headers: t.providerHeaders,
      payload: { expectedUpdatedAt: quarantined.updatedAt.toISOString(), status: 'ordered', urgency: 'routine', evidence: { sourceRecordChecked: true, reasonCode: 'source_record_verified' } },
    });
    expect(denied.statusCode).toBe(403);
    const reconciled = await app.inject({
      method: 'POST', url: `/v1/partner-reports/${quarantined.id}/reconcile-legacy`, headers: t.headers,
      payload: { expectedUpdatedAt: quarantined.updatedAt.toISOString(), status: 'ordered', urgency: 'urgent', evidence: { sourceRecordChecked: true, reasonCode: 'partner_confirmed' } },
    });
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.json()).toMatchObject({ status: 'ordered', urgency: 'urgent' });
    const audit = await db.auditEvent.findFirstOrThrow({ where: { tenantId: t.tenantId, resourceId: quarantined.id, action: 'partnerReport.legacyReconciled' } });
    expect(audit.metadata).toMatchObject({ sourceRecordChecked: true, reasonCode: 'partner_confirmed' });
  });
});
