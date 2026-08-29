import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * The revenue journey, end to end.
 *
 * The module's central failure was that nothing a clinic did ever reached the
 * numbers on its revenue screens: RevenueSnapshot had no writer, so the trend
 * was permanently empty, and Appointment.value was never written, so the service
 * mix summed zeros. A clinic could book, deliver and get paid for a hundred
 * visits and /revenue would look exactly as it did on day one.
 *
 * This test walks the actual journey through the public API — book a catalog
 * service, complete it, record the payment, refund part of it — and asserts that
 * each step moves the figure it should. If any link in that chain is broken
 * again, this fails.
 */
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

/**
 * Booking goes through the real API, which rightly refuses a slot in the past,
 * so the appointment is created in the future and then dated back for the
 * aggregate assertions. Both halves matter: the future booking proves charge
 * capture on the live route, and the past date is what "this month" can sum.
 */
function nextWeekdayFromNow(): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 2);
  d.setUTCHours(14, 0, 0, 0);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

/** An instant already past, guaranteed to sit inside the current calendar month. */
function pastInstantThisMonth(): Date {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 1, 0, 0));
  const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000);
  return threeDaysAgo > monthStart ? threeDaysAgo : monthStart;
}

const BOOK_AT = nextWeekdayFromNow();
const VISIT = pastInstantThisMonth();

/** Books through the API, then dates the visit into the current month. */
async function bookAndDate(t: T, status: 'COMPLETED' | 'NO_SHOW' | 'CONFIRMED') {
  const res = await app.inject({
    method: 'POST', url: '/v1/appointments', headers: auth(t),
    payload: {
      branchId: t.branchId, patientId: t.patientId, providerProfileId: t.providerId,
      serviceCatalogItemId: t.serviceId, service: 'Skin Consultation',
      startsAt: BOOK_AT.toISOString(), endsAt: new Date(BOOK_AT.getTime() + 3_600_000).toISOString(), channel: 'EMAIL',
    },
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().id;
  // The catalog price reached the row on the live route — the point of the whole
  // charge-capture change.
  expect(Number((await db.appointment.findUniqueOrThrow({ where: { id }, select: { value: true } })).value)).toBe(220);
  await db.appointment.update({
    where: { id },
    data: { status, startsAt: VISIT, endsAt: new Date(VISIT.getTime() + 3_600_000) },
  });
  return id;
}

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `rj-${id.slice(0, 6)}`, slug: `rj-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'Downtown', location: 'x', timezone: 'America/New_York' } });
  const provUser = await db.user.create({ data: { tenantId: id, role: 'PROVIDER', active: true, email: `pv-${id.slice(0, 8)}@rj.test`, displayName: 'Dr Ada' } });
  const provider = await db.providerProfile.create({ data: { tenantId: id, branchId: branch.id, userId: provUser.id, specialty: 'Dermatology' } });
  for (const dayOfWeek of [1, 2, 3, 4, 5]) {
    await db.providerAvailability.create({ data: { tenantId: id, branchId: branch.id, providerProfileId: provider.id, dayOfWeek, startMinute: 540, endMinute: 1020, slotMinutes: 30 } });
  }
  const service = await db.serviceCatalogItem.create({ data: { tenantId: id, name: 'Skin Consultation', category: 'dermatology', defaultDurationMinutes: 60, defaultAppointmentValue: 220, active: true } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const owner = await db.user.create({ data: { tenantId: id, role: 'OWNER', active: true, email: `ow-${id.slice(0, 8)}@rj.test`, displayName: 'Owner' } });
  return { id, branchId: branch.id, providerId: provider.id, patientId: patient.id, serviceId: service.id, ownerId: owner.id };
}

type T = Awaited<ReturnType<typeof makeTenant>>;
const auth = (t: T) => ({ authorization: `Bearer ${app.jwt.sign({ userId: t.ownerId, tenantId: t.id, role: 'OWNER', type: 'access' })}` });

const get = async (t: T, url: string) => {
  const res = await app.inject({ method: 'GET', url, headers: auth(t) });
  expect(res.statusCode).toBe(200);
  return res.json();
};

/** Total of a per-currency bucket list, as the UI does for a single-currency tenant. */
const bucketTotal = (buckets: Array<{ amount: number }>) => buckets.reduce((s, b) => s + b.amount, 0);
const thisMonth = (trend: { points: Array<{ periodStart: string }> }) => trend.points[trend.points.length - 1];

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('revenue journey — a clinic\'s work reaches its revenue figures', () => {
  it('walks book -> complete -> pay -> refund and moves the right figure each time', async () => {
    const t = await makeTenant();

    // --- Day zero: a real tenant with no activity. Empty, and honestly so. ---
    const empty = await get(t, '/v1/revenue/trend?months=1');
    expect(bucketTotal(thisMonth(empty).collected)).toBe(0);
    expect(bucketTotal(thisMonth(empty).bookedValue)).toBe(0);
    expect((await get(t, '/v1/revenue/by-service')).rows).toEqual([]);

    // --- Book a catalog service. It is not delivered work yet. ---
    const appointmentId = await bookAndDate(t, 'CONFIRMED');

    // A CONFIRMED appointment is not yet delivered work, so booked value — which
    // counts COMPLETED and ARRIVED — must still be zero. Booking is not revenue.
    expect(bucketTotal(thisMonth(await get(t, '/v1/revenue/trend?months=1')).bookedValue)).toBe(0);

    // --- Deliver it. Now it is booked value, and it appears in the mix. ---
    await db.appointment.update({ where: { id: appointmentId }, data: { status: 'COMPLETED' } });
    const delivered = thisMonth(await get(t, '/v1/revenue/trend?months=1'));
    expect(bucketTotal(delivered.bookedValue)).toBe(220);
    // Still nothing collected: delivering work is not the same as being paid.
    expect(bucketTotal(delivered.collected)).toBe(0);

    const mix = await get(t, '/v1/revenue/by-service');
    expect(mix.rows).toHaveLength(1);
    expect(mix.rows[0]).toMatchObject({ service: 'Skin Consultation', appointments: 1, value: 220 });

    // --- Get paid. Collected moves; booked value does not double count. ---
    await db.paymentTransaction.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId,
      amount: 220, status: 'succeeded', mode: 'mock', receivedAt: VISIT,
    } });
    const paid = thisMonth(await get(t, '/v1/revenue/trend?months=1'));
    expect(bucketTotal(paid.collected)).toBe(220);
    expect(bucketTotal(paid.bookedValue)).toBe(220);
    expect((await get(t, '/v1/revenue/summary')).revenueProtected).toBe(220);

    // The clinician's own figure moves with it.
    const providers = await get(t, '/v1/providers/overview');
    const metrics = providers.data[0].metrics;
    expect(metrics.appointmentsThisMonth).toBe(1);
    expect(metrics.revenueThisMonth).toEqual([{ currency: 'USD', amount: 220 }]);

    // --- Refund part of it. Collected falls; nothing else does. ---
    await db.paymentTransaction.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId, appointmentId,
      amount: 50, status: 'refunded', mode: 'mock', receivedAt: VISIT,
    } });
    const refunded = thisMonth(await get(t, '/v1/revenue/trend?months=1'));
    expect(bucketTotal(refunded.collected)).toBe(170);
    expect(bucketTotal(refunded.bookedValue)).toBe(220);
    expect((await get(t, '/v1/revenue/summary')).revenueProtected).toBe(170);
  });

  it('counts a no-show as lost value, never as collected or booked', async () => {
    const t = await makeTenant();
    await bookAndDate(t, 'NO_SHOW');

    const point = thisMonth(await get(t, '/v1/revenue/trend?months=1'));
    expect(bucketTotal(point.lostValue)).toBe(220);
    expect(bucketTotal(point.bookedValue)).toBe(0);
    expect(bucketTotal(point.collected)).toBe(0);
    // A no-show is not a service delivered, so it stays out of the mix.
    expect((await get(t, '/v1/revenue/by-service')).rows).toEqual([]);
  });

  it('keeps one tenant\'s money entirely out of another\'s figures', async () => {
    const [a, b] = [await makeTenant(), await makeTenant()];
    await db.paymentTransaction.create({ data: {
      tenantId: a.id, branchId: a.branchId, patientId: a.patientId,
      amount: 999, status: 'succeeded', mode: 'mock', receivedAt: VISIT,
    } });

    expect((await get(a, '/v1/revenue/summary')).revenueProtected).toBe(999);
    expect((await get(b, '/v1/revenue/summary')).revenueProtected).toBe(0);
    expect(bucketTotal(thisMonth(await get(b, '/v1/revenue/trend?months=1')).collected)).toBe(0);
  });
});
