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
  return { tenantId, branch, otherBranch, owner, provider, patient, headers: { authorization: `Bearer ${token}` } };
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
    ]);

    const response = await app.inject({ method: 'GET', url: '/v1/telehealth/sessions', headers: t.headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([expect.objectContaining({
      id: today.id,
      provider: 'Dr Canonical',
      providerSource: 'provider_profile',
      intakeStatus: 'approved',
      intakeComplete: true,
      startsAtLocal: expect.objectContaining({ timezone: 'UTC' }),
      capabilities: expect.objectContaining({ videoSession: false, waitingRoom: false, sessionNotes: false }),
    })]);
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
      evidenceReferenceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(statusAudit.metadata)).not.toContain('Synthetic receipt log');

    const reviewPayload = { status: 'doctor-reviewed', expectedUpdatedAt: received.updatedAt, summary: 'Synthetic review attestation' };
    const [first, duplicate] = await Promise.all([
      app.inject({ method: 'PATCH', url: `/v1/partner-reports/${created.id}/review`, headers: t.headers, payload: reviewPayload }),
      app.inject({ method: 'PATCH', url: `/v1/partner-reports/${created.id}/review`, headers: t.headers, payload: reviewPayload }),
    ]);
    expect([first.statusCode, duplicate.statusCode].sort()).toEqual([200, 409]);
    const stored = await db.partnerReport.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored).toMatchObject({ status: 'doctor-reviewed', reviewedByUserId: t.owner.id, summary: 'Synthetic review attestation' });
    expect(stored.reviewedAt).not.toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, resourceId: created.id, action: 'partnerReport.reviewed' } })).toBe(1);
    await expect(db.partnerReport.update({ where: { id: created.id }, data: { status: 'ordered' } })).rejects.toThrow(/backwards|immutable/i);
  });
});
