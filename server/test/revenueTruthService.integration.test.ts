import 'dotenv/config';

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// ===========================================================================
// The revenue read path must never present an unwritten column as a measurement.
//
// Before this module existed, /revenue and /doctor-workspace read
// RevenueSnapshot and ProviderProfile's eight metric columns, none of which has
// a writer anywhere in this repository. A clinician with no configured
// availability was shown "0% utilization"; a tenant that has never taken a
// payment was shown "$0 collected". Both are verdicts, and neither was
// measured. These tests hold the line: unknown is null, and null carries a
// reason.
// ===========================================================================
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

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `rt-${id.slice(0, 6)}`, slug: `rt-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  // A fixed, non-UTC zone so a server running in UTC cannot accidentally agree.
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x', timezone: 'Europe/London' } });
  const owner = await db.user.create({ data: { tenantId: id, role: 'OWNER', active: true, email: `own-${id.slice(0, 8)}@rt.test`, displayName: 'Owner' } });
  return { id, branchId: branch.id, ownerId: owner.id };
}

async function makeProvider(tenant: { id: string; branchId: string }, displayName: string) {
  const user = await db.user.create({
    data: { tenantId: tenant.id, role: 'PROVIDER', active: true, email: `p-${randomUUID().slice(0, 8)}@rt.test`, displayName, branchId: tenant.branchId },
  });
  return db.providerProfile.create({ data: { tenantId: tenant.id, branchId: tenant.branchId, userId: user.id, specialty: 'general' } });
}

async function makePatient(tenant: { id: string; branchId: string }) {
  return db.patient.create({ data: { tenantId: tenant.id, branchId: tenant.branchId, firstName: 'A', lastName: 'B' } });
}

const auth = (t: { id: string }, userId: string) => ({ authorization: `Bearer ${app.jwt.sign({ userId, tenantId: t.id, role: 'OWNER', type: 'access' })}` });

/** Midday today, so no test is sensitive to which side of local midnight it runs on. */
function todayAt(hour: number) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, 0, 0));
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('GET /v1/revenue/trend', () => {
  it('returns the requested months newest-last and keeps the four measures apart', async () => {
    const t = await makeTenant();
    const patient = await makePatient(t);
    await db.paymentTransaction.create({
      data: { tenantId: t.id, branchId: t.branchId, amount: 120.55, currency: 'USD', status: 'succeeded', mode: 'live', receivedAt: todayAt(12) },
    });
    await db.appointment.createMany({
      data: [
        { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'cleaning', startsAt: todayAt(9), endsAt: todayAt(10), status: 'COMPLETED', channel: 'EMAIL', value: 200 },
        { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'whitening', startsAt: todayAt(11), endsAt: todayAt(12), status: 'NO_SHOW', channel: 'EMAIL', value: 80 },
      ],
    });

    const res = await app.inject({ method: 'GET', url: '/v1/revenue/trend?months=3', headers: auth(t, t.ownerId) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.points).toHaveLength(3);
    expect(body.timezone).toBe('Europe/London');
    // Newest LAST: the final point is the current month.
    const current = body.points.at(-1);
    expect(current.periodStart.slice(0, 7)).toBe(new Date().toISOString().slice(0, 7));
    // Cents survive the round trip; the currency code travels with the amount.
    expect(current.collected).toEqual([{ currency: 'USD', amount: 120.55 }]);
    // Four measures, never one total. Appointment value carries no currency code
    // because Appointment has no currency column.
    expect(current.bookedValue).toEqual([{ currency: null, amount: 200 }]);
    expect(current.lostValue).toEqual([{ currency: null, amount: 80 }]);
    expect(current.campaignAttributed).toEqual([]);
  });
});

describe('GET /v1/revenue/by-service', () => {
  it('aggregates value per service over the whole window, not a page of it', async () => {
    const t = await makeTenant();
    const patient = await makePatient(t);
    await db.appointment.createMany({
      data: [
        ...Array.from({ length: 120 }, () => ({ tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'cleaning', startsAt: todayAt(9), endsAt: todayAt(10), status: 'COMPLETED' as const, channel: 'EMAIL' as const, value: 10 })),
        { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'implant', startsAt: todayAt(9), endsAt: todayAt(10), status: 'ARRIVED' as const, channel: 'EMAIL' as const, value: 500 },
        // Cancelled work is not service revenue and must not appear.
        { tenantId: t.id, branchId: t.branchId, patientId: patient.id, service: 'cancelled-thing', startsAt: todayAt(9), endsAt: todayAt(10), status: 'CANCELED' as const, channel: 'EMAIL' as const, value: 999 },
      ],
    });

    const res = await app.inject({ method: 'GET', url: '/v1/revenue/by-service', headers: auth(t, t.ownerId) });
    expect(res.statusCode).toBe(200);
    const rows: Array<{ service: string; appointments: number; value: number }> = res.json().rows;
    const cleaning = rows.find(row => row.service === 'cleaning');
    // 120 rows — a `take: 100` page would have reported 1000.
    expect(cleaning).toMatchObject({ appointments: 120, value: 1200 });
    expect(rows.find(row => row.service === 'implant')).toMatchObject({ appointments: 1, value: 500 });
    expect(rows.find(row => row.service === 'cancelled-thing')).toBeUndefined();
  });
});

describe('GET /v1/providers/overview metrics', () => {
  it('reports unknown as null with a reason — never as zero', async () => {
    const t = await makeTenant();
    const provider = await makeProvider(t, 'Zoe Absent');

    const res = await app.inject({ method: 'GET', url: '/v1/providers/overview', headers: auth(t, t.ownerId) });
    expect(res.statusCode).toBe(200);
    const row = res.json().data.find((entry: { id: string }) => entry.id === provider.id);
    // No availability, no reviews the schema can attribute, no payments, no
    // completed appointments. Every one of these is unknown, and NONE of them
    // is 0 — a zero here reads as an adverse verdict about a named clinician.
    expect(row.metrics.utilization).toBeNull();
    expect(row.metrics.rating).toBeNull();
    expect(row.metrics.reviewCount).toBeNull();
    expect(row.metrics.revenueThisMonth).toBeNull();
    expect(row.metrics.repeatVisitRate).toBeNull();
    expect(row.metrics.followUpRate).toBeNull();
    // Each null says why, so the UI can render a reason rather than a dash.
    expect(Object.keys(row.metrics.unavailable).sort()).toEqual(
      ['followUpRate', 'rating', 'repeatVisitRate', 'revenueThisMonth', 'reviewCount', 'utilization'],
    );
    // Counts ARE measurable and a real zero, so they stay numbers.
    expect(row.metrics.appointmentsToday).toBe(0);
    expect(row.metrics.appointmentsThisMonth).toBe(0);
  });

  it('computes utilization against configured availability and revenue against real payments', async () => {
    const t = await makeTenant();
    const provider = await makeProvider(t, 'Aaron Measured');
    const patient = await makePatient(t);
    // One hour of capacity on every weekday of the month.
    await db.providerAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => ({
        tenantId: t.id, branchId: t.branchId, providerProfileId: provider.id, dayOfWeek, startMinute: 540, endMinute: 600, active: true,
      })),
    });
    const appointment = await db.appointment.create({
      data: { tenantId: t.id, branchId: t.branchId, patientId: patient.id, providerProfileId: provider.id, service: 'cleaning', startsAt: todayAt(9), endsAt: todayAt(10), status: 'COMPLETED', channel: 'EMAIL', value: 300 },
    });
    await db.paymentTransaction.create({
      data: { tenantId: t.id, branchId: t.branchId, amount: 42.25, currency: 'USD', status: 'paid', mode: 'live', appointmentId: appointment.id, receivedAt: todayAt(12) },
    });

    const res = await app.inject({ method: 'GET', url: '/v1/providers/overview', headers: auth(t, t.ownerId) });
    const row = res.json().data.find((entry: { id: string }) => entry.id === provider.id);
    // 60 booked minutes against 60 minutes/day for every day of the month.
    const daysThisMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 0)).getUTCDate();
    expect(row.metrics.utilization).toBeCloseTo(60 / (60 * daysThisMonth), 6);
    expect(row.metrics.unavailable.utilization).toBeUndefined();
    expect(row.metrics.revenueThisMonth).toEqual([{ currency: 'USD', amount: 42.25 }]);
    expect(row.metrics.appointmentsThisMonth).toBe(1);
    // One completed appointment for one patient: measurable, and it is 0, not null.
    expect(row.metrics.repeatVisitRate).toBe(0);
    // Rating stays null even with the rest populated — Review cannot be attributed to a clinician.
    expect(row.metrics.rating).toBeNull();
  });

  it('orders by clinician name with a unique tiebreak so cursor paging is stable', async () => {
    const t = await makeTenant();
    for (const name of ['Carol', 'Alice', 'Bob']) await makeProvider(t, name);

    const first = await app.inject({ method: 'GET', url: '/v1/providers/overview?limit=2', headers: auth(t, t.ownerId) });
    const firstPage = first.json();
    expect(firstPage.data.map((row: { user: { displayName: string } }) => row.user.displayName)).toEqual(['Alice', 'Bob']);
    const second = await app.inject({ method: 'GET', url: `/v1/providers/overview?limit=2&cursor=${firstPage.nextCursor}`, headers: auth(t, t.ownerId) });
    expect(second.json().data.map((row: { user: { displayName: string } }) => row.user.displayName)).toEqual(['Carol']);
  });
});

describe('GET /v1/revenue/summary', () => {
  it('is the same net-collections definition the revenue-protection overview serves', async () => {
    const t = await makeTenant();
    await db.paymentTransaction.createMany({
      data: [
        { tenantId: t.id, branchId: t.branchId, amount: 80, status: 'succeeded', mode: 'live' },
        { tenantId: t.id, branchId: t.branchId, amount: 30, status: 'refunded', mode: 'live' },
      ],
    });
    const summary = (await app.inject({ method: 'GET', url: '/v1/revenue/summary', headers: auth(t, t.ownerId) })).json();
    const overview = (await app.inject({ method: 'GET', url: '/v1/revenue-protection/overview', headers: auth(t, t.ownerId) })).json();
    expect(summary.revenueProtected).toBe(50);
    expect(overview.summary).toEqual(summary);
    expect(summary.timezone).toBe('Europe/London');
  });
});
