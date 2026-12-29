import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// The patient session survives a page refresh in an httpOnly cookie. A cookie is
// sent by the browser on its own, so a change made with one must also prove it
// came from the portal page. The mobile app keeps using the bearer token.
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
const { createMagicToken } = await import('../lib/portalAuth');
const { env } = await import('../config/env');

let app: FastifyInstance;
const createdTenantIds: string[] = [];

async function signIn() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `ck-${id.slice(0, 6)}`, slug: `ck-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId: id, planId: plan!.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(id, db);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x', timezone: 'UTC' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId: id, patientId: patient.id, status: 'active', email: `pat-${id.slice(0, 8)}@ck.test` } });
  const magic = createMagicToken();
  await db.patientPortalToken.create({ data: { tenantId: id, accountId: account.id, tokenHash: magic.hash, type: 'magic_login', expiresAt: new Date(Date.now() + 600_000) } });
  const res = await app.inject({ method: 'POST', url: '/v1/portal/auth/verify', payload: { token: magic.raw } });
  expect(res.statusCode, res.body).toBe(200);
  const setCookie = String(res.headers['set-cookie']);
  return { setCookie, cookie: setCookie.split(';')[0], csrf: String(res.json().csrfToken), bearer: String(res.json().token) };
}

const requestAppointment = (headers: Record<string, string>) =>
  app.inject({ method: 'POST', url: '/v1/portal/appointment-requests', headers, payload: { service: `Visit ${randomUUID().slice(0, 6)}` } });

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('patient portal cookie session', () => {
  it('sets an httpOnly cookie scoped to the portal when a sign-in code is verified', async () => {
    const session = await signIn();

    expect(session.cookie).toMatch(/^cc_portal=.+/);
    expect(session.setCookie).toContain('HttpOnly');
    expect(session.setCookie).toContain('Path=/v1/portal');
    expect(session.setCookie).toContain('SameSite=Lax');
    expect(session.setCookie).toContain('Max-Age=1800');
    expect(session.csrf.length).toBeGreaterThanOrEqual(32);
  });

  it('marks the cookie Secure when it must travel cross-site', async () => {
    const before = env.COOKIE_SAMESITE;
    Object.assign(env, { COOKIE_SAMESITE: 'none' });
    try {
      const session = await signIn();
      expect(session.setCookie).toContain('SameSite=None');
      expect(session.setCookie).toContain('Secure');
    } finally {
      Object.assign(env, { COOKIE_SAMESITE: before });
    }
  });

  it('restores the session from the cookie alone, as after a page refresh', async () => {
    const session = await signIn();

    const me = await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: { cookie: session.cookie } });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json()).toMatchObject({ displayName: 'Pat Roe', csrfToken: session.csrf, clinicSlug: expect.stringMatching(/^ck-/) });
    expect(me.headers['cache-control']).toContain('no-store');

    const dashboard = await app.inject({ method: 'GET', url: '/v1/portal/dashboard', headers: { cookie: session.cookie } });
    expect(dashboard.statusCode, dashboard.body).toBe(200);
  });

  it('refuses a change made with the cookie unless it carries the session\'s CSRF token', async () => {
    const session = await signIn();
    const other = await signIn();

    const attempts: Array<Record<string, string>> = [
      { cookie: session.cookie },
      { cookie: session.cookie, 'x-csrf-token': 'wrong' },
      { cookie: session.cookie, 'x-csrf-token': other.csrf },
    ];
    for (const headers of attempts) {
      const refused = await requestAppointment(headers);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error).toBe('csrf_failed');
    }

    const accepted = await requestAppointment({ cookie: session.cookie, 'x-csrf-token': session.csrf });
    expect(accepted.statusCode, accepted.body).toBe(201);
  });

  it('still accepts the bearer token without a CSRF token, for the mobile app', async () => {
    const session = await signIn();
    const res = await requestAppointment({ authorization: `Bearer ${session.bearer}` });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('ends the session and clears the cookie on sign-out', async () => {
    const session = await signIn();

    const forged = await app.inject({ method: 'POST', url: '/v1/portal/auth/logout', headers: { cookie: session.cookie } });
    expect(forged.statusCode).toBe(403);

    const res = await app.inject({ method: 'POST', url: '/v1/portal/auth/logout', headers: { cookie: session.cookie, 'x-csrf-token': session.csrf } });
    expect(res.statusCode, res.body).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('cc_portal=; Max-Age=0');

    const after = await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: { cookie: session.cookie } });
    expect(after.statusCode).toBe(401);
  });
});
