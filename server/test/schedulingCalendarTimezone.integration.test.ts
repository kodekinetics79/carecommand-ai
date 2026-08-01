import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  await db.tenant.create({ data: { id: tenantId, name: `tz-${tenantId.slice(0, 6)}`, slug: `tz-${tenantId.slice(0, 8)}` } });
  const [east, west] = await Promise.all([
    db.branch.create({ data: { tenantId, name: 'East Clinic', location: 'New York', timezone: 'America/New_York' } }),
    db.branch.create({ data: { tenantId, name: 'West Clinic', location: 'Los Angeles', timezone: 'America/Los_Angeles' } }),
  ]);
  const [owner, restricted] = await Promise.all([
    db.user.create({ data: { tenantId, role: 'OWNER', active: true, email: `owner-${tenantId.slice(0, 8)}@tz.test`, displayName: 'Owner' } }),
    db.user.create({ data: { tenantId, branchId: east.id, role: 'ADMIN', active: true, email: `east-${tenantId.slice(0, 8)}@tz.test`, displayName: 'East Admin' } }),
  ]);
  const [eastPatient, westPatient] = await Promise.all([
    db.patient.create({ data: { tenantId, branchId: east.id, firstName: 'East', lastName: 'Patient', lifecycleStage: 'ACTIVE' } }),
    db.patient.create({ data: { tenantId, branchId: west.id, firstName: 'West', lastName: 'Patient', lifecycleStage: 'ACTIVE' } }),
  ]);
  const providerUser = await db.user.create({ data: { tenantId, branchId: east.id, role: 'PROVIDER', active: true, email: `provider-${tenantId.slice(0, 8)}@tz.test`, displayName: 'Dr East' } });
  const provider = await db.providerProfile.create({ data: { tenantId, branchId: east.id, userId: providerUser.id, specialty: 'Primary Care' } });
  await db.providerAvailability.create({ data: { tenantId, branchId: east.id, providerProfileId: provider.id, dayOfWeek: 1, startMinute: 540, endMinute: 720, slotMinutes: 30 } });
  const token = (user: { id: string; role: string }) => ({ authorization: `Bearer ${app.jwt.sign({ userId: user.id, tenantId, role: user.role, type: 'access' })}` });
  return { tenantId, east, west, owner, restricted, eastPatient, westPatient, provider, ownerHeaders: token(owner), restrictedHeaders: token(restricted) };
}

async function appointment(input: { tenantId: string; branchId: string; patientId: string; startsAt: string; providerProfileId?: string }) {
  const startsAt = new Date(input.startsAt);
  return db.appointment.create({ data: {
    tenantId: input.tenantId,
    branchId: input.branchId,
    patientId: input.patientId,
    providerProfileId: input.providerProfileId,
    providerRef: input.providerProfileId,
    service: 'Timezone review',
    startsAt,
    endsAt: new Date(startsAt.getTime() + 30 * 60_000),
    status: input.providerProfileId ? 'CONFIRMED' : 'WAITLIST',
    channel: 'EMAIL',
  } });
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app.close();
  await db.$disconnect();
});

describe('scheduling calendar — authoritative branch-local presentation', () => {
  it('uses separate local-day UTC ranges for different-zone branches on the same selected civil date', async () => {
    const t = await fixture();
    const east = await appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, startsAt: '2026-07-04T04:30:00.000Z' }); // 00:30 EDT
    const west = await appointment({ tenantId: t.tenantId, branchId: t.west.id, patientId: t.westPatient.id, startsAt: '2026-07-05T06:30:00.000Z' }); // 23:30 PDT
    await appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, startsAt: '2026-07-04T03:59:00.000Z' }); // prior East local day

    const response = await app.inject({ method: 'GET', url: '/v1/appointments?localDate=2026-07-04&limit=100', headers: t.ownerHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.json().calendar).toMatchObject({ localDate: '2026-07-04', scope: 'all_branches' });
    const rows = response.json().data as Array<Record<string, unknown>>;
    expect(rows.map(row => row.id)).toEqual(expect.arrayContaining([east.id, west.id]));
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: east.id, branchTimezone: 'America/New_York', startsAtLocal: expect.objectContaining({ date: '2026-07-04', time: '00:30' }) }),
      expect.objectContaining({ id: west.id, branchTimezone: 'America/Los_Angeles', startsAtLocal: expect.objectContaining({ date: '2026-07-04', time: '23:30' }) }),
    ]));
    expect(rows).toHaveLength(2);
  });

  it('returns cursor metadata and all records across a calendar with more than 100 appointments', async () => {
    const t = await fixture();
    await db.appointment.createMany({ data: Array.from({ length: 105 }, (_, index) => ({
      tenantId: t.tenantId,
      branchId: t.east.id,
      patientId: t.eastPatient.id,
      service: `Queue ${index}`,
      startsAt: new Date(`2026-07-04T${String(12 + Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00.000Z`),
      endsAt: new Date(`2026-07-04T${String(12 + Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:30.000Z`),
      status: 'WAITLIST' as const,
      channel: 'EMAIL' as const,
    })) });
    const first = await app.inject({ method: 'GET', url: `/v1/appointments?localDate=2026-07-04&branchId=${t.east.id}&limit=100`, headers: t.ownerHeaders });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ hasMore: true, limit: 100 });
    expect(first.json().data).toHaveLength(100);
    const second = await app.inject({ method: 'GET', url: `/v1/appointments?localDate=2026-07-04&branchId=${t.east.id}&limit=100&cursor=${first.json().nextCursor}`, headers: t.ownerHeaders });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ hasMore: false, limit: 100 });
    expect(second.json().data).toHaveLength(5);
    expect(new Set([...first.json().data, ...second.json().data].map((row: { id: string }) => row.id)).size).toBe(105);
  });

  it('preserves branch authorization for all-branch and explicit-branch local calendars', async () => {
    const t = await fixture();
    await Promise.all([
      appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, startsAt: '2026-07-04T14:00:00.000Z' }),
      appointment({ tenantId: t.tenantId, branchId: t.west.id, patientId: t.westPatient.id, startsAt: '2026-07-04T17:00:00.000Z' }),
    ]);
    const scoped = await app.inject({ method: 'GET', url: '/v1/appointments?localDate=2026-07-04', headers: t.restrictedHeaders });
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json().data).toHaveLength(1);
    expect(scoped.json().data[0].branchId).toBe(t.east.id);
    const denied = await app.inject({ method: 'GET', url: `/v1/appointments?localDate=2026-07-04&branchId=${t.west.id}`, headers: t.restrictedHeaders });
    expect(denied.statusCode).toBe(403);
  });

  it('fails closed when any selected branch timezone is invalid', async () => {
    const t = await fixture();
    await db.branch.update({ where: { id: t.west.id }, data: { timezone: 'Mars/Olympus' } });
    const response = await app.inject({ method: 'GET', url: '/v1/appointments?localDate=2026-07-04', headers: t.ownerHeaders });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toMatch(/Invalid branch timezone/);
  });
});

describe('staff reschedule — explicit branch timezone and DST validation', () => {
  it('requires strict offset-bearing instants plus the authoritative timezone on generic and legacy writes', async () => {
    const t = await fixture();
    const base = { branchId: t.east.id, patientId: t.eastPatient.id, providerProfileId: t.provider.id, service: 'Timezone review', channel: 'EMAIL' };
    const missingZone = await app.inject({ method: 'POST', url: '/v1/appointments', headers: t.ownerHeaders, payload: { ...base, startsAt: '2030-07-01T13:00:00.000Z', endsAt: '2030-07-01T13:30:00.000Z' } });
    expect(missingZone.statusCode).toBe(400);
    const zoneLess = await app.inject({ method: 'POST', url: '/v1/appointments', headers: t.ownerHeaders, payload: { ...base, startsAt: '2030-07-01T09:00:00', endsAt: '2030-07-01T09:30:00', timezone: 'America/New_York' } });
    expect(zoneLess.statusCode).toBe(400);
    const staleZone = await app.inject({ method: 'POST', url: '/v1/appointments', headers: t.ownerHeaders, payload: { ...base, startsAt: '2030-07-01T13:00:00.000Z', endsAt: '2030-07-01T13:30:00.000Z', timezone: 'UTC' } });
    expect(staleZone.statusCode).toBe(409);
    const created = await app.inject({ method: 'POST', url: '/v1/appointments', headers: t.ownerHeaders, payload: { ...base, startsAt: '2030-07-01T13:00:00.000Z', endsAt: '2030-07-01T13:30:00.000Z', timezone: 'America/New_York' } });
    expect(created.statusCode).toBe(201);
    const legacyMissingZone = await app.inject({ method: 'PATCH', url: `/v1/appointments/${created.json().id}/reschedule`, headers: t.ownerHeaders, payload: { startsAt: '2030-07-01T14:00:00.000Z', endsAt: '2030-07-01T14:30:00.000Z' } });
    expect(legacyMissingZone.statusCode).toBe(400);
    const legacyZoneLess = await app.inject({ method: 'PATCH', url: `/v1/appointments/${created.json().id}/reschedule`, headers: t.ownerHeaders, payload: { startsAt: '2030-07-01T10:00:00', endsAt: '2030-07-01T10:30:00', timezone: 'America/New_York' } });
    expect(legacyZoneLess.statusCode).toBe(400);
  });

  it('maps an exact branch-local reschedule to the canonical UTC instant', async () => {
    const t = await fixture();
    const row = await appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, providerProfileId: t.provider.id, startsAt: '2030-07-01T14:00:00.000Z' });
    const response = await app.inject({ method: 'PATCH', url: `/v1/appointments/${row.id}/reschedule`, headers: t.ownerHeaders, payload: {
      localDate: '2030-07-01', localTime: '09:00', timezone: 'America/New_York',
    } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ startsAt: '2030-07-01T13:00:00.000Z', branchTimezone: 'America/New_York', startsAtLocal: expect.objectContaining({ date: '2030-07-01', time: '09:00' }) });
    expect((await db.appointment.findUniqueOrThrow({ where: { id: row.id } })).startsAt.toISOString()).toBe('2030-07-01T13:00:00.000Z');
  });

  it.each([
    ['2026-03-08', '02:30', /does not exist/],
    ['2026-11-01', '01:30', /occurs twice/],
  ])('rejects DST gap/fold wall time %s %s', async (localDate, localTime, expected) => {
    const t = await fixture();
    const row = await appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, providerProfileId: t.provider.id, startsAt: '2030-07-01T14:00:00.000Z' });
    const response = await app.inject({ method: 'PATCH', url: `/v1/appointments/${row.id}/reschedule`, headers: t.ownerHeaders, payload: { localDate, localTime, timezone: 'America/New_York' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toMatch(expected);
  });

  it('rejects a client timezone that differs from the appointment branch', async () => {
    const t = await fixture();
    const row = await appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, providerProfileId: t.provider.id, startsAt: '2030-07-01T14:00:00.000Z' });
    const response = await app.inject({ method: 'PATCH', url: `/v1/appointments/${row.id}/reschedule`, headers: t.ownerHeaders, payload: { localDate: '2030-07-01', localTime: '09:00', timezone: 'UTC' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toMatch(/authoritative branch timezone/);
  });

  it('rechecks active branch state inside the reschedule transaction', async () => {
    const t = await fixture();
    const row = await appointment({ tenantId: t.tenantId, branchId: t.east.id, patientId: t.eastPatient.id, providerProfileId: t.provider.id, startsAt: '2030-07-01T14:00:00.000Z' });
    await db.branch.update({ where: { id: t.east.id }, data: { active: false } });
    const response = await app.inject({ method: 'PATCH', url: `/v1/appointments/${row.id}/reschedule`, headers: t.ownerHeaders, payload: { localDate: '2030-07-01', localTime: '09:00', timezone: 'America/New_York' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toMatch(/inactive/);
    expect((await db.appointment.findUniqueOrThrow({ where: { id: row.id } })).startsAt.toISOString()).toBe('2030-07-01T14:00:00.000Z');
  });
});
