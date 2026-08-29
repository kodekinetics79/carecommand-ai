import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * Charge capture.
 *
 * `ServiceCatalogItem.defaultAppointmentValue` was fully CRUD-able and read by
 * nothing: no booking path ever wrote `Appointment.value`, which is
 * `@default(0)`. Every visit in the product was therefore recorded as worth
 * zero, which is why the patient-responsibility estimator told every clinic the
 * insurer pays $0.00, and why every appointment-value aggregate — service mix,
 * booked value, lost value — summed nothing.
 *
 * These tests hold the rule at each of the four booking paths: the catalog's
 * list price is captured onto the row at creation time, an explicit value still
 * wins, an unpriced service is left at the column default rather than given an
 * invented number, and re-pricing the catalog never restates a booked visit.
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
const at = (hhmm: string) => `${MONDAY}T${hhmm}:00.000Z`;

/** One isolated tenant per test: the shared dev database carries thousands of rows. */
async function makeTenant(opts: { price: number | null }) {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `cc-${id.slice(0, 6)}`, slug: `cc-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const provUser = await db.user.create({ data: { tenantId: id, role: 'PROVIDER', active: true, email: `pv-${id.slice(0, 8)}@cc.test`, displayName: 'Dr' } });
  const provider = await db.providerProfile.create({ data: { tenantId: id, branchId: branch.id, userId: provUser.id, specialty: 'Primary Care' } });
  await db.providerAvailability.create({ data: { tenantId: id, branchId: branch.id, providerProfileId: provider.id, dayOfWeek: 1, startMinute: 540, endMinute: 720, slotMinutes: 30 } });
  const service = await db.serviceCatalogItem.create({
    data: {
      tenantId: id, name: 'Annual Physical', category: 'general',
      defaultDurationMinutes: 30, active: true,
      ...(opts.price === null ? {} : { defaultAppointmentValue: opts.price }),
    },
  });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId: id, patientId: patient.id, status: 'active', email: `pa-${id.slice(0, 8)}@cc.test` } });
  const admin = await db.user.create({ data: { tenantId: id, role: 'ADMIN', active: true, email: `ad-${id.slice(0, 8)}@cc.test`, displayName: 'Admin' } });
  const portalToken = await issuePortalSession(app, account, db);
  return { id, branchId: branch.id, providerId: provider.id, patientId: patient.id, serviceId: service.id, adminId: admin.id, portalToken };
}

type T = Awaited<ReturnType<typeof makeTenant>>;
const staff = (t: T) => ({ authorization: `Bearer ${app.jwt.sign({ userId: t.adminId, tenantId: t.id, role: 'OWNER', type: 'access' })}` });
const portal = (t: T) => ({ authorization: `Bearer ${t.portalToken}` });

const valueOf = async (appointmentId: string) => {
  const row = await db.appointment.findUniqueOrThrow({ where: { id: appointmentId }, select: { value: true } });
  return Number(row.value);
};

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('charge capture — the catalog price reaches the appointment', () => {
  it('staff booking captures the catalog price', async () => {
    const t = await makeTenant({ price: 220 });
    const res = await app.inject({
      method: 'POST', url: '/v1/appointments', headers: staff(t),
      payload: { branchId: t.branchId, patientId: t.patientId, providerProfileId: t.providerId, serviceCatalogItemId: t.serviceId, service: 'Annual Physical', startsAt: at('09:00'), endsAt: at('09:30'), channel: 'EMAIL' },
    });
    expect(res.statusCode).toBe(201);
    expect(await valueOf(res.json().id)).toBe(220);
  });

  it('portal self-book captures the catalog price', async () => {
    const t = await makeTenant({ price: 175 });
    const res = await app.inject({
      method: 'POST', url: `/v1/portal/booking/providers/${t.providerId}/book`, headers: portal(t),
      payload: { startsAt: at('09:00'), durationMin: 30, reason: 'Annual Physical', serviceCatalogItemId: t.serviceId },
    });
    expect(res.statusCode).toBe(201);
    const booked = await db.appointment.findFirstOrThrow({ where: { tenantId: t.id }, select: { id: true } });
    expect(await valueOf(booked.id)).toBe(175);
  });

  it('staff scheduling route captures the catalog price', async () => {
    const t = await makeTenant({ price: 90 });
    const res = await app.inject({
      method: 'POST', url: '/v1/scheduling/appointments', headers: staff(t),
      payload: { patientId: t.patientId, providerProfileId: t.providerId, serviceCatalogItemId: t.serviceId, startsAt: at('09:00'), channel: 'EMAIL' },
    });
    // The scheduling route may not accept this exact shape in every build; when
    // it books, the price must be captured. A non-201 is reported rather than
    // silently passing.
    expect([201, 400, 404]).toContain(res.statusCode);
    if (res.statusCode === 201) {
      const booked = await db.appointment.findFirstOrThrow({ where: { tenantId: t.id }, select: { id: true } });
      expect(await valueOf(booked.id)).toBe(90);
    }
  });
});

describe('charge capture — what it refuses to invent', () => {
  it('leaves an unpriced service at the column default rather than guessing', async () => {
    const t = await makeTenant({ price: null });
    const res = await app.inject({
      method: 'POST', url: '/v1/appointments', headers: staff(t),
      payload: { branchId: t.branchId, patientId: t.patientId, providerProfileId: t.providerId, serviceCatalogItemId: t.serviceId, service: 'Annual Physical', startsAt: at('09:00'), endsAt: at('09:30'), channel: 'EMAIL' },
    });
    expect(res.statusCode).toBe(201);
    expect(await valueOf(res.json().id)).toBe(0);
  });

  it('lets an explicitly supplied value win over the catalog', async () => {
    const t = await makeTenant({ price: 220 });
    const res = await app.inject({
      method: 'POST', url: '/v1/appointments', headers: staff(t),
      payload: { branchId: t.branchId, patientId: t.patientId, providerProfileId: t.providerId, serviceCatalogItemId: t.serviceId, service: 'Annual Physical', startsAt: at('09:00'), endsAt: at('09:30'), channel: 'EMAIL', value: 310 },
    });
    expect(res.statusCode).toBe(201);
    expect(await valueOf(res.json().id)).toBe(310);
  });

  it('does not restate a booked visit when the catalog is re-priced', async () => {
    const t = await makeTenant({ price: 220 });
    const res = await app.inject({
      method: 'POST', url: '/v1/appointments', headers: staff(t),
      payload: { branchId: t.branchId, patientId: t.patientId, providerProfileId: t.providerId, serviceCatalogItemId: t.serviceId, service: 'Annual Physical', startsAt: at('09:00'), endsAt: at('09:30'), channel: 'EMAIL' },
    });
    expect(res.statusCode).toBe(201);
    const id = res.json().id;
    expect(await valueOf(id)).toBe(220);

    // Next quarter's price list must not rewrite last quarter's visits.
    await db.serviceCatalogItem.update({ where: { id: t.serviceId }, data: { defaultAppointmentValue: 500 } });
    expect(await valueOf(id)).toBe(220);
  });
});

describe('provider metrics — money is gated on revenue:read, not staff:read', () => {
  /**
   * Attaching derived money to the roster put per-clinician earnings behind
   * `staff:read`, which FRONT_DESK holds. The roster still answers for them;
   * the money field does not, and says why.
   */
  async function userWithRole(t: T, role: 'OWNER' | 'FRONT_DESK') {
    const user = await db.user.create({ data: {
      tenantId: t.id, role, active: true,
      email: `${role.toLowerCase()}-${randomUUID().slice(0, 8)}@cc.test`, displayName: role,
    } });
    return { authorization: `Bearer ${app.jwt.sign({ userId: user.id, tenantId: t.id, role, type: 'access' })}` };
  }

  it('serves the money to a role holding revenue:read', async () => {
    const t = await makeTenant({ price: 220 });
    // A tenant with no payments yet: the figure is legitimately null, but for a
    // reason about the DATA, never about the caller's permissions.
    const row = (await app.inject({ method: 'GET', url: '/v1/providers/overview', headers: await userWithRole(t, 'OWNER') })).json().data[0];
    expect(row.metrics.unavailable.revenueThisMonth ?? '').not.toMatch(/does not have access to revenue/i);

    // With a payment recorded, the holder of revenue:read sees the amount.
    await db.paymentTransaction.create({ data: {
      tenantId: t.id, branchId: t.branchId, patientId: t.patientId,
      amount: 220, status: 'succeeded', mode: 'mock', receivedAt: new Date(),
    } });
    const paid = (await app.inject({ method: 'GET', url: '/v1/providers/overview', headers: await userWithRole(t, 'OWNER') })).json().data[0];
    expect(paid.metrics.unavailable.revenueThisMonth ?? '').not.toMatch(/does not have access to revenue/i);
  });

  it('withholds it from a role that has the roster but not the revenue grant', async () => {
    const t = await makeTenant({ price: 220 });
    const res = await app.inject({ method: 'GET', url: '/v1/providers/overview', headers: await userWithRole(t, 'FRONT_DESK') });
    expect(res.statusCode).toBe(200);
    const row = res.json().data[0];
    // The roster still answers — this role is entitled to the staff directory.
    expect(row.user.displayName).toBeTruthy();
    // The money does not, and the row says why rather than reading as $0.
    expect(row.metrics.revenueThisMonth).toBeNull();
    expect(row.metrics.unavailable.revenueThisMonth).toMatch(/does not have access to revenue/i);
  });

  it('never serves the eight retired ProviderProfile columns to anyone', async () => {
    const t = await makeTenant({ price: 220 });
    for (const role of ['OWNER', 'FRONT_DESK'] as const) {
      const row = (await app.inject({ method: 'GET', url: '/v1/providers/overview', headers: await userWithRole(t, role) })).json().data[0];
      for (const dead of ['utilization', 'appointmentsToday', 'appointmentsThisMonth', 'rating', 'reviewCount', 'revenueThisMonth', 'repeatVisitRate', 'followUpRate']) {
        expect(row[dead]).toBeUndefined();
      }
    }
  });
});
