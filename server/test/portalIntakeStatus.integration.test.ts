import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// What a patient is told about an intake form must agree with itself: the status
// word and the percentage, in the list and in the opened form.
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
const { recomputeEntitlements } = await import('../lib/entitlements');
const { issuePortalSession } = await import('../lib/portalAuth');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function makePatient() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `int-${id.slice(0, 6)}`, slug: `int-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x', timezone: 'UTC' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId: id, patientId: patient.id, status: 'active', email: `pat-${id.slice(0, 8)}@int.test` } });
  const token = await issuePortalSession(app, account, db);
  return { tenantId: id, patientId: patient.id, headers: { authorization: `Bearer ${token}` } };
}

const REQUIRED = ['demographics', 'communication_consent', 'pre_visit_checklist'];

async function makePacket(p: { tenantId: string; patientId: string }, status: string, storedScore: number, completed: number | 'no-sections') {
  return db.patientIntakePacket.create({
    data: {
      tenantId: p.tenantId, patientId: p.patientId, status, source: 'staff', readinessScore: storedScore,
      sections: completed === 'no-sections' ? undefined : {
        create: REQUIRED.map((sectionType, i) => ({ tenantId: p.tenantId, sectionType, status: i < completed ? 'completed' : 'pending' })),
      },
    },
  });
}

async function shown(p: { headers: { authorization: string } }, packetId: string) {
  const list = await app.inject({ method: 'GET', url: '/v1/portal/intake', headers: p.headers });
  const detail = await app.inject({ method: 'GET', url: `/v1/portal/intake/${packetId}`, headers: p.headers });
  expect(list.statusCode, list.body).toBe(200);
  expect(detail.statusCode, detail.body).toBe(200);
  const row = (list.json() as Array<{ id: string; label: string; readinessScore: number }>).find(r => r.id === packetId)!;
  return { label: row.label, list: row.readinessScore, opened: (detail.json() as { readinessScore: number }).readinessScore };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('portal intake status', () => {
  it('never says a submitted form with no sections is 0% complete', async () => {
    const p = await makePatient();
    const packet = await makePacket(p, 'submitted', 100, 'no-sections');
    expect(await shown(p, packet.id)).toEqual({ label: 'completed', list: 100, opened: 100 });
  });

  it('says an approved form is up to date, not waiting for review', async () => {
    const p = await makePatient();
    const packet = await makePacket(p, 'approved', 100, 3);
    expect(await shown(p, packet.id)).toEqual({ label: 'completed', list: 100, opened: 100 });
  });

  it('shows the same progress in the list and in the opened form', async () => {
    const p = await makePatient();
    const packet = await makePacket(p, 'in_progress', 0, 2);
    expect(await shown(p, packet.id)).toEqual({ label: 'action_required', list: 67, opened: 67 });
  });

  it('keeps the stored score of an unfinished form that has no sections', async () => {
    const p = await makePatient();
    const packet = await makePacket(p, 'draft', 50, 'no-sections');
    expect(await shown(p, packet.id)).toEqual({ label: 'action_required', list: 50, opened: 50 });
  });
});
