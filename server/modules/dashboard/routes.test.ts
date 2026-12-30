import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../../app');
const { fixtureDb: db } = await import('../../test/helpers/fixtureDb');

// 13:00 UTC: already 16 June in Auckland, still 15 June in UTC and Los Angeles.
const NOW = new Date('2026-06-15T13:00:00.000Z');

let app: FastifyInstance;
const tenantId = randomUUID();
const emptyTenantId = randomUUID();
const originalTz = process.env.TZ;

async function seedTenant(id: string) {
  await db.tenant.create({ data: { id, name: 'Dashboard Truth', slug: `dash-${id.slice(0, 8)}` } });
  return db.user.create({
    data: { tenantId: id, role: 'OWNER', active: true, email: `owner-${id.slice(0, 8)}@dash.test`, displayName: 'Dashboard Owner' },
  });
}

async function summaryFor(id: string, userId: string) {
  const response = await app.inject({
    method: 'GET',
    url: '/v1/dashboard/summary',
    headers: { authorization: `Bearer ${app.jwt.sign({ userId, tenantId: id, role: 'OWNER', type: 'access' })}` },
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

describe('dashboard summary', () => {
  let ownerId: string;
  let emptyOwnerId: string;

  beforeAll(async () => {
    process.env.TZ = 'UTC';
    app = await buildApp();
    await app.ready();
    ownerId = (await seedTenant(tenantId)).id;
    emptyOwnerId = (await seedTenant(emptyTenantId)).id;

    const auckland = await db.branch.create({ data: { tenantId, name: 'Auckland', location: 'Test', timezone: 'Pacific/Auckland' } });
    const losAngeles = await db.branch.create({ data: { tenantId, name: 'Los Angeles', location: 'Test', timezone: 'America/Los_Angeles' } });
    const patient = await db.patient.create({ data: { tenantId, branchId: auckland.id, firstName: 'Day', lastName: 'Boundary' } });
    const appointment = (branchId: string, iso: string, status: 'CONFIRMED' | 'RISKY' = 'CONFIRMED') => ({
      tenantId, branchId, patientId: patient.id, service: 'Visit', channel: 'VIDEO' as const, status,
      startsAt: new Date(iso), endsAt: new Date(new Date(iso).getTime() + 30 * 60 * 1000),
    });
    await db.appointment.createMany({
      data: [
        // Today at the clinic (Auckland 16 June).
        appointment(auckland.id, '2026-06-15T13:30:00.000Z'),
        appointment(auckland.id, '2026-06-16T02:00:00.000Z', 'RISKY'),
        // Yesterday at the clinic, though it is today in UTC.
        appointment(auckland.id, '2026-06-15T09:00:00.000Z'),
        // Today at the clinic (Los Angeles 15 June, 22:00), tomorrow in UTC.
        appointment(losAngeles.id, '2026-06-16T05:00:00.000Z'),
      ],
    });
    await db.revenueSnapshot.create({ data: { tenantId, period: new Date('2026-06-01T00:00:00.000Z'), revenue: 0, recovered: 0 } });
  });

  afterAll(async () => {
    vi.useRealTimers();
    process.env.TZ = originalTz;
    await db.tenant.deleteMany({ where: { id: { in: [tenantId, emptyTenantId] } } });
    await app.close();
  });

  it('counts today in each branch timezone, not the server timezone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      const summary = await summaryFor(tenantId, ownerId);
      expect(summary.todaysAppointments).toBe(3);
      expect(summary.noShowRisk).toBe(1);
      expect(summary.timezones).toEqual(['America/Los_Angeles', 'Pacific/Auckland']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the same clinic-local day of video visits in telehealth', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/telehealth/sessions',
        headers: { authorization: `Bearer ${app.jwt.sign({ userId: ownerId, tenantId, role: 'OWNER', type: 'access' })}` },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(Array.isArray(body) ? body : body.data).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports revenue as unknown, not zero, when nothing has been recorded', async () => {
    const summary = await summaryFor(emptyTenantId, emptyOwnerId);
    expect(summary.networkRevenue).toBeNull();
    expect(summary.revenueRecovered).toBeNull();
  });

  it('keeps a recorded zero as zero', async () => {
    const summary = await summaryFor(tenantId, ownerId);
    expect(summary.networkRevenue).toBe(0);
    expect(summary.revenueRecovered).toBe(0);
  });
});
