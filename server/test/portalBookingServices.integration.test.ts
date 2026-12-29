import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// A clinic with a service list only accepts a listed service. These prove the
// portal can tell the patient what the list is, and can ask for reschedule times
// for the service already on the appointment.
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

function nextMondayISO(): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() !== 1);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}
const MONDAY = nextMondayISO();

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `svc-${id.slice(0, 6)}`, slug: `svc-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x', timezone: 'UTC' } });
  const provUser = await db.user.create({ data: { tenantId: id, role: 'PROVIDER', active: true, email: `pv-${id.slice(0, 8)}@svc.test`, displayName: 'Dr Who' } });
  const provider = await db.providerProfile.create({ data: { tenantId: id, branchId: branch.id, userId: provUser.id, specialty: 'Primary Care', rating: 4.8, reviewCount: 12 } });
  await db.providerAvailability.create({ data: { tenantId: id, branchId: branch.id, providerProfileId: provider.id, dayOfWeek: 1, startMinute: 540, endMinute: 720, slotMinutes: 30 } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId: id, patientId: patient.id, status: 'active', email: `pat-${id.slice(0, 8)}@svc.test` } });
  const token = await issuePortalSession(app, account, db);
  return { id, branchId: branch.id, providerId: provider.id, patientId: patient.id, headers: { authorization: `Bearer ${token}` } };
}

const addService = (tenantId: string, name: string, defaultDurationMinutes: number, active = true) =>
  db.serviceCatalogItem.create({ data: { tenantId, name, defaultDurationMinutes, active } });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('portal booking with a clinic service list', () => {
  it('lists only this clinic\'s active services', async () => {
    const t = await makeTenant();
    const other = await makeTenant();
    const cleaning = await addService(t.id, 'Cleaning', 60);
    const checkup = await addService(t.id, 'Checkup', 30);
    await addService(t.id, 'Retired service', 30, false);
    await addService(other.id, 'Other clinic service', 30);

    const res = await app.inject({ method: 'GET', url: '/v1/portal/booking/services', headers: t.headers });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual([
      { id: checkup.id, name: 'Checkup', durationMin: 30 },
      { id: cleaning.id, name: 'Cleaning', durationMin: 60 },
    ]);
  });

  it('offers slots for a listed service and books it', async () => {
    const t = await makeTenant();
    const cleaning = await addService(t.id, 'Cleaning', 60);

    const slots = await app.inject({ method: 'GET', url: `/v1/portal/booking/providers/${t.providerId}/slots?date=${MONDAY}&serviceCatalogItemId=${cleaning.id}`, headers: t.headers });
    expect(slots.statusCode, slots.body).toBe(200);
    const first = slots.json().slots[0];
    expect(new Date(first.endsAt).getTime() - new Date(first.startsAt).getTime()).toBe(60 * 60_000);

    const booked = await app.inject({ method: 'POST', url: `/v1/portal/booking/providers/${t.providerId}/book`, headers: t.headers, payload: { startsAt: first.startsAt, serviceCatalogItemId: cleaning.id, reason: 'Cleaning' } });
    expect(booked.statusCode, booked.body).toBe(201);
    expect(booked.json()).toMatchObject({ service: 'Cleaning', serviceCatalogItemId: cleaning.id });
  });

  it('explains a slot request without a listed service in words a patient can act on', async () => {
    const t = await makeTenant();
    await addService(t.id, 'Checkup', 30);

    const res = await app.inject({ method: 'GET', url: `/v1/portal/booking/providers/${t.providerId}/slots?date=${MONDAY}`, headers: t.headers });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_service', message: 'Choose a service to see open times.' });
  });

  it('returns the appointment\'s service id so reschedule times can be requested for it', async () => {
    const t = await makeTenant();
    const checkup = await addService(t.id, 'Checkup', 30);
    const startsAt = new Date(`${MONDAY}T09:00:00.000Z`);
    const appt = await db.appointment.create({ data: { tenantId: t.id, branchId: t.branchId, patientId: t.patientId, providerProfileId: t.providerId, providerRef: t.providerId, service: 'Checkup', serviceCatalogItemId: checkup.id, startsAt, endsAt: new Date(startsAt.getTime() + 30 * 60_000), status: 'CONFIRMED', channel: 'EMAIL' } });

    const res = await app.inject({ method: 'GET', url: '/v1/portal/appointments', headers: t.headers });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().upcoming.find((row: { id: string }) => row.id === appt.id)).toMatchObject({ serviceCatalogItemId: checkup.id });
  });
});
