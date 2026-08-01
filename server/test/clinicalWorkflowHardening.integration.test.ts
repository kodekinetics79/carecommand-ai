import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const { recomputeEntitlements } = await import('../lib/entitlements');
const { readingTrendMap } = await import('../modules/monitoring/routes');
const { insuranceCardState } = await import('../modules/portal/routes');
const { issuePortalSession } = await import('../lib/portalAuth');
const { setPortalIdentityFenceTestHookForTests } = await import('../lib/portalIdentityFence');
const { env } = await import('../config/env');

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  const slug = `clinical-${tenantId.slice(0, 8)}`;
  await db.tenant.create({ data: { id: tenantId, name: 'Clinical hardening', slug } });
  const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);
  const [branchA, branchB] = await Promise.all([
    db.branch.create({ data: { tenantId, name: 'A', location: 'A' } }),
    db.branch.create({ data: { tenantId, name: 'B', location: 'B' } }),
  ]);
  const [patientA, patientB] = await Promise.all([
    db.patient.create({ data: { tenantId, branchId: branchA.id, firstName: 'Alice', lastName: 'A', email: `victim-${tenantId}@test.invalid`, phone: '+15550100001', dateOfBirth: new Date('1990-01-01T00:00:00.000Z') } }),
    db.patient.create({ data: { tenantId, branchId: branchB.id, firstName: 'Bob', lastName: 'B', email: `b-${tenantId}@test.invalid`, phone: '+15550100002' } }),
  ]);
  const admin = await db.user.create({ data: { tenantId, branchId: branchA.id, email: `admin-${tenantId}@test.invalid`, displayName: 'Branch A Admin', role: 'ADMIN' } });
  const portalReviewer = await db.user.create({ data: { tenantId, email: `reviewer-${tenantId}@test.invalid`, displayName: 'Tenant Reviewer', role: 'OWNER' } });
  const account = await db.patientPortalAccount.create({ data: { tenantId, patientId: patientA.id, email: patientA.email, phone: patientA.phone, status: 'active' } });
  return { tenantId, slug, branchA, branchB, patientA, patientB, admin, portalReviewer, account };
}

const staff = (t: Awaited<ReturnType<typeof fixture>>) => ({
  authorization: `Bearer ${app.jwt.sign({ tenantId: t.tenantId, userId: t.admin.id, role: 'ADMIN', type: 'access' })}`,
  'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
});
const reviewStaff = (t: Awaited<ReturnType<typeof fixture>>) => ({
  authorization: `Bearer ${app.jwt.sign({ tenantId: t.tenantId, userId: t.portalReviewer.id, role: 'OWNER', type: 'access' })}`,
  'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
});

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  setPortalIdentityFenceTestHookForTests(null);
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});

async function waitForLockWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const rows = await db.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count FROM pg_locks WHERE NOT granted`;
    if ((rows[0]?.count ?? 0) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('portal_identity_fence_waiter_not_observed');
}

describe('portal identity and insurance truthfulness', () => {
  it('does not grant or deliver a token when valid victim phone is paired with attacker email', async () => {
    const t = await fixture();
    const attackerEmail = `attacker-${randomUUID()}@test.invalid`;
    const before = await db.patientPortalToken.count({ where: { tenantId: t.tenantId } });

    const signup = await app.inject({ method: 'POST', url: '/v1/portal/auth/signup', payload: { clinicSlug: t.slug, email: attackerEmail, phone: t.patientA.phone } });
    const requestLink = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', payload: { clinicSlug: t.slug, email: attackerEmail, phone: t.patientA.phone } });

    expect(signup.statusCode).toBe(200);
    expect(signup.json()).not.toHaveProperty('devToken');
    expect(requestLink.statusCode).toBe(200);
    expect(requestLink.json()).not.toHaveProperty('devToken');
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId } })).toBe(before);
    expect(await db.portalAccessRequest.count({ where: { tenantId: t.tenantId, email: attackerEmail, status: 'pending' } })).toBe(1);
  });

  it('fails closed when either supplied contact maps to another active identity on either identity plane', async () => {
    const t = await fixture();
    const duplicateEmail = t.patientA.email!;
    const duplicatePhone = t.patientA.phone!;
    await db.patientPortalAccount.create({
      data: { tenantId: t.tenantId, patientId: t.patientB.id, email: duplicateEmail.toUpperCase(), phone: t.patientB.phone, status: 'active' },
    });
    const before = await db.patientPortalToken.count({ where: { tenantId: t.tenantId, type: 'magic_login' } });

    const duplicateAcrossPlanes = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', payload: { clinicSlug: t.slug, email: duplicateEmail } });
    const splitIdentity = await app.inject({ method: 'POST', url: '/v1/portal/auth/signup', payload: { clinicSlug: t.slug, email: duplicateEmail, phone: t.patientB.phone } });
    const duplicatePhoneSignup = await app.inject({ method: 'POST', url: '/v1/portal/auth/signup', payload: { clinicSlug: t.slug, email: duplicateEmail, phone: duplicatePhone } });

    for (const response of [duplicateAcrossPlanes, splitIdentity, duplicatePhoneSignup]) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).not.toHaveProperty('devToken');
    }
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId, type: 'magic_login' } })).toBe(before);
  });

  it('blocks an active portal JWT as soon as its patient is soft-deleted', async () => {
    const t = await fixture();
    const token = await issuePortalSession(app, t.account, db);
    await db.patient.update({ where: { id: t.patientA.id }, data: { deletedAt: new Date() } });
    const headers = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/portal/dashboard', headers })).statusCode).toBe(401);
  });

  it('allows exactly one concurrent access-request approval and one credential/audit', async () => {
    const t = await fixture();
    const accessRequest = await db.portalAccessRequest.create({ data: { tenantId: t.tenantId, email: t.patientA.email, status: 'pending', matchCount: 0 } });
    const beforeTokens = await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id } });
    const approve = () => app.inject({ method: 'POST', url: `/v1/portal-admin/access-requests/${accessRequest.id}/approve`, headers: reviewStaff(t), payload: { patientId: t.patientA.id, authority: 'self', authorityConfirmed: true } });
    const responses = await Promise.all([approve(), approve()]);
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id } })).toBe(beforeTokens + 1);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.access_request.approved', resourceId: accessRequest.id } })).toBe(1);
  });

  it('rolls back patient and portal-account identity when critical profile audit persistence fails, then retries once', async () => {
    const t = await fixture();
    const token = await issuePortalSession(app, t.account, db);
    const headers = { authorization: `Bearer ${token}` };
    const beforePatient = await db.patient.findUniqueOrThrow({ where: { id: t.patientA.id } });
    const beforeAccount = await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } });
    const email = `corrected-${t.tenantId}@test.invalid`;
    const triggerName = `reject_portal_profile_audit_${t.tenantId.replace(/-/g, '')}`;
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."tenantId" = '${t.tenantId}'::uuid AND NEW.action = 'portal.profile.updated' THEN
          RAISE EXCEPTION 'synthetic portal profile audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${triggerName} BEFORE INSERT ON "AuditEvent"
      FOR EACH ROW EXECUTE FUNCTION ${triggerName}();
    `);
    try {
      const failed = await app.inject({ method: 'PATCH', url: '/v1/portal/profile', headers, payload: {
        email, expectedUpdatedAt: beforePatient.updatedAt.toISOString(),
      } });
      expect(failed.statusCode).toBe(500);
      expect((await db.patient.findUniqueOrThrow({ where: { id: t.patientA.id } })).email).toBe(beforePatient.email);
      expect((await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } })).email).toBe(beforeAccount.email);
      expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.profile.updated', resourceId: t.patientA.id } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON "AuditEvent"; DROP FUNCTION IF EXISTS ${triggerName}();`);
    }

    const retry = await app.inject({ method: 'PATCH', url: '/v1/portal/profile', headers, payload: {
      email, expectedUpdatedAt: beforePatient.updatedAt.toISOString(),
    } });
    expect(retry.statusCode).toBe(200);
    expect((await db.patient.findUniqueOrThrow({ where: { id: t.patientA.id } })).email).toBe(email);
    expect((await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } })).email).toBe(email);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.profile.updated', resourceId: t.patientA.id } })).toBe(1);
  });

  it('atomically reconciles a stale same-value portal correction with its login destination and critical audit', async () => {
    const t = await fixture();
    const portalToken = await issuePortalSession(app, t.account, db);
    const originalUpdatedAt = t.patientA.updatedAt.toISOString();
    const correctedEmail = `staff-portal-race-${t.tenantId}@test.invalid`;
    const staffCorrection = await app.inject({
      method: 'PATCH', url: `/v1/patients/${t.patientA.id}`, headers: staff(t),
      payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
    });
    expect(staffCorrection.statusCode).toBe(200);

    const portalCorrection = await app.inject({
      method: 'PATCH', url: '/v1/portal/profile', headers: { authorization: `Bearer ${portalToken}` },
      payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
    });
    expect(portalCorrection.statusCode).toBe(200);
    expect(await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } })).toMatchObject({
      tenantId: t.tenantId, patientId: t.patientA.id, email: correctedEmail, phone: t.patientA.phone, status: 'active',
    });
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'patient.updated', resourceId: t.patientA.id } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.profile.reconciled', resourceId: t.patientA.id } })).toBe(1);

    const beforeMagicTokens = await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id, type: 'magic_login' } });
    const requestHeaders = { 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 200) + 1}` };
    const oldDestination = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: t.patientA.email } });
    expect(oldDestination.statusCode).toBe(200);
    expect(oldDestination.json()).not.toHaveProperty('devToken');
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id, type: 'magic_login' } })).toBe(beforeMagicTokens);
    const currentDestination = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: correctedEmail } });
    expect(currentDestination.statusCode).toBe(200);
    expect(currentDestination.json()).toHaveProperty('devToken');
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id, type: 'magic_login' } })).toBe(beforeMagicTokens + 1);
  });

  it('revokes an old-destination credential when issuance wins the account fence', async () => {
    const t = await fixture();
    const session = await issuePortalSession(app, t.account, db);
    const originalUpdatedAt = t.patientA.updatedAt.toISOString();
    const correctedEmail = `issuance-wins-${t.tenantId}@test.invalid`;
    expect((await app.inject({
      method: 'PATCH', url: `/v1/patients/${t.patientA.id}`, headers: staff(t),
      payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
    })).statusCode).toBe(200);

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const issuanceLocked = new Promise<void>(resolve => { reached = resolve; });
    setPortalIdentityFenceTestHookForTests(async input => {
      if (input.accountId === t.account.id && input.purpose === 'request_link_issuance') {
        reached();
        await held;
      }
    });
    const requestHeaders = { 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 200) + 1}` };
    const oldIssuance = app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: t.patientA.email } });
    let correction: typeof oldIssuance | undefined;
    try {
      await issuanceLocked;
      const startedCorrection = app.inject({
        method: 'PATCH', url: '/v1/portal/profile', headers: { authorization: `Bearer ${session}` },
        payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
      });
      correction = startedCorrection;
      await waitForLockWaiter();
      release();
      const [issued, corrected] = await Promise.all([oldIssuance, startedCorrection]);
      expect(issued.statusCode).toBe(200);
      expect(corrected.statusCode).toBe(200);
      const staleToken = issued.json().devToken as string;
      expect(staleToken).toBeTruthy();
      expect((await app.inject({ method: 'POST', url: '/v1/portal/auth/verify', headers: requestHeaders, payload: { token: staleToken } })).statusCode).toBe(401);
    } finally {
      setPortalIdentityFenceTestHookForTests(null);
      release();
      await oldIssuance.catch(() => undefined);
      await correction?.catch(() => undefined);
    }
    expect(await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } })).toMatchObject({ email: correctedEmail, status: 'active' });
    expect((await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: { authorization: `Bearer ${session}` } })).statusCode).toBe(200);
    const current = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: correctedEmail } });
    expect(current.json().devToken).toBeTruthy();
    expect((await app.inject({ method: 'POST', url: '/v1/portal/auth/verify', headers: requestHeaders, payload: { token: current.json().devToken } })).statusCode).toBe(200);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.profile.reconciled', resourceId: t.patientA.id } })).toBe(1);
  });

  it('revokes an already-delivered old-destination credential when pending-token promotion wins the account fence', async () => {
    const t = await fixture();
    const session = await issuePortalSession(app, t.account, db);
    const originalUpdatedAt = t.patientA.updatedAt.toISOString();
    const correctedEmail = `promotion-wins-${t.tenantId}@test.invalid`;
    expect((await app.inject({
      method: 'PATCH', url: `/v1/patients/${t.patientA.id}`, headers: staff(t),
      payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
    })).statusCode).toBe(200);

    const outboxDirectory = await mkdtemp(join(tmpdir(), 'portal-promotion-fence-'));
    const outboxPath = join(outboxDirectory, 'outbox.jsonl');
    const priorOutbox = env.PORTAL_TOKEN_OUTBOX_PATH;
    Object.assign(env, { PORTAL_TOKEN_OUTBOX_PATH: outboxPath });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const promotionLocked = new Promise<void>(resolve => { reached = resolve; });
    setPortalIdentityFenceTestHookForTests(async input => {
      if (input.accountId === t.account.id && input.purpose === 'request_link_promotion') {
        reached();
        await held;
      }
    });
    const requestHeaders = { 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 200) + 1}` };
    const oldIssuance = app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: t.patientA.email } });
    let correction: typeof oldIssuance | undefined;
    try {
      await promotionLocked;
      const startedCorrection = app.inject({
        method: 'PATCH', url: '/v1/portal/profile', headers: { authorization: `Bearer ${session}` },
        payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
      });
      correction = startedCorrection;
      await waitForLockWaiter();
      release();
      const [issued, corrected] = await Promise.all([oldIssuance, startedCorrection]);
      expect(issued.statusCode).toBe(200);
      expect(issued.json()).not.toHaveProperty('devToken');
      expect(corrected.statusCode).toBe(200);
      const deliveries = (await readFile(outboxPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { token: string; accountId: string });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].accountId).toBe(t.account.id);
      expect((await app.inject({ method: 'POST', url: '/v1/portal/auth/verify', headers: requestHeaders, payload: { token: deliveries[0].token } })).statusCode).toBe(401);
    } finally {
      setPortalIdentityFenceTestHookForTests(null);
      release();
      await oldIssuance.catch(() => undefined);
      await correction?.catch(() => undefined);
      Object.assign(env, { PORTAL_TOKEN_OUTBOX_PATH: priorOutbox });
      await rm(outboxDirectory, { recursive: true, force: true });
    }
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id, type: { in: ['magic_login', 'pending_magic_login'] }, usedAt: null } })).toBe(0);
    expect(await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } })).toMatchObject({ email: correctedEmail, status: 'active' });
    expect((await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: { authorization: `Bearer ${session}` } })).statusCode).toBe(200);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.login.delivered', resourceId: t.account.id } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.profile.reconciled', resourceId: t.patientA.id } })).toBe(1);
  });

  it('creates no credential for an old destination when correction wins the account fence', async () => {
    const t = await fixture();
    const session = await issuePortalSession(app, t.account, db);
    const originalUpdatedAt = t.patientA.updatedAt.toISOString();
    const correctedEmail = `correction-wins-${t.tenantId}@test.invalid`;
    expect((await app.inject({
      method: 'PATCH', url: `/v1/patients/${t.patientA.id}`, headers: staff(t),
      payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
    })).statusCode).toBe(200);

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const correctionLocked = new Promise<void>(resolve => { reached = resolve; });
    setPortalIdentityFenceTestHookForTests(async input => {
      if (input.accountId === t.account.id && input.purpose === 'profile_reconciliation') {
        reached();
        await held;
      }
    });
    const correction = app.inject({
      method: 'PATCH', url: '/v1/portal/profile', headers: { authorization: `Bearer ${session}` },
      payload: { email: correctedEmail, expectedUpdatedAt: originalUpdatedAt },
    });
    const requestHeaders = { 'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}` };
    let staleRequest: typeof correction | undefined;
    try {
      await correctionLocked;
      const startedStaleRequest = app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: t.patientA.email } });
      staleRequest = startedStaleRequest;
      await waitForLockWaiter();
      release();
      const [corrected, stale] = await Promise.all([correction, startedStaleRequest]);
      expect(corrected.statusCode).toBe(200);
      expect(stale.statusCode).toBe(200);
      expect(stale.json()).not.toHaveProperty('devToken');
    } finally {
      setPortalIdentityFenceTestHookForTests(null);
      release();
      await correction.catch(() => undefined);
      await staleRequest?.catch(() => undefined);
    }
    expect(await db.patientPortalToken.count({ where: { tenantId: t.tenantId, accountId: t.account.id, type: { in: ['magic_login', 'pending_magic_login'] }, usedAt: null } })).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/v1/portal/auth/me', headers: { authorization: `Bearer ${session}` } })).statusCode).toBe(200);
    const current = await app.inject({ method: 'POST', url: '/v1/portal/auth/request-link', headers: requestHeaders, payload: { clinicSlug: t.slug, email: correctedEmail } });
    expect(current.json().devToken).toBeTruthy();
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.login.requested', resourceId: t.account.id } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'portal.profile.reconciled', resourceId: t.patientA.id } })).toBe(1);
  });

  it('never labels pending, unknown, failed, or expired insurance as complete', () => {
    expect(insuranceCardState('verified_recently')).toBe('completed');
    expect(insuranceCardState('pending_review')).toBe('pending_review');
    expect(insuranceCardState('on_file')).toBe('pending_review');
    expect(insuranceCardState('unable_to_verify')).toBe('action_required');
    expect(insuranceCardState('expired')).toBe('action_required');
  });
});

describe('clinical workflow integrity', () => {
  it('rejects terminal-state creation, future DOB, spoofed provenance, and inconsistent readings', async () => {
    const t = await fixture();
    const headers = staff(t);
    const startsAt = new Date(Date.now() + 3_600_000);
    const appointment = await app.inject({ method: 'POST', url: '/v1/appointments', headers, payload: {
      branchId: t.branchA.id, patientId: t.patientA.id, service: 'Review', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), timezone: t.branchA.timezone, channel: 'EMAIL', status: 'COMPLETED',
    } });
    const futureDob = await app.inject({ method: 'POST', url: '/v1/patients', headers, payload: {
      branchId: t.branchA.id, firstName: 'Future', lastName: 'Patient', dateOfBirth: '2999-01-01',
    } });
    const spoofed = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers, payload: {
      clientEventId: randomUUID(), patientId: t.patientA.id, readingType: 'glucose', value: '120', source: 'webhook',
    } });
    const inconsistent = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers, payload: {
      clientEventId: randomUUID(), patientId: t.patientA.id, readingType: 'glucose', value: '120', numericValue: 330, unit: 'mg/dL', source: 'manual',
    } });

    expect(appointment.statusCode).toBe(400);
    expect(futureDob.statusCode).toBe(400);
    expect(spoofed.statusCode).toBe(400);
    expect(inconsistent.statusCode).toBe(400);
  });

  it('blocks patient deactivation while a future active appointment still requires disposition', async () => {
    const t = await fixture();
    const startsAt = new Date(Date.now() + 86_400_000);
    await db.appointment.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patientA.id, service: 'Future visit', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), channel: 'EMAIL' } });
    const response = await app.inject({ method: 'DELETE', url: `/v1/patients/${t.patientA.id}`, headers: staff(t) });
    expect(response.statusCode).toBe(409);
    expect((await db.patient.findUniqueOrThrow({ where: { id: t.patientA.id } })).deletedAt).toBeNull();
    expect((await db.patientPortalAccount.findUniqueOrThrow({ where: { id: t.account.id } })).status).toBe('active');
  });

  it('atomically persists an abnormal reading with its alert, notification, and audit', async () => {
    const t = await fixture();
    const response = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers: staff(t), payload: {
      clientEventId: randomUUID(), patientId: t.patientA.id, readingType: 'glucose', value: '330', numericValue: 330, unit: 'mg/dL', source: 'manual',
    } });
    expect(response.statusCode).toBe(201);
    const result = response.json();
    expect(result.severity).toBe('critical');
    const [alert, notification, audit] = await Promise.all([
      db.readingAlert.findUnique({ where: { id: result.alertId } }),
      db.notificationEvent.findFirst({ where: { tenantId: t.tenantId, alertId: result.alertId } }),
      db.auditEvent.findFirst({ where: { tenantId: t.tenantId, action: 'monitoring.reading.ingested', resourceId: result.readingId } }),
    ]);
    expect(alert?.readingId).toBe(result.readingId);
    expect(notification).not.toBeNull();
    expect(audit).not.toBeNull();
  });

  it('enforces patient branch on manual ingestion and branch-scopes monitoring summaries', async () => {
    const t = await fixture();
    const headers = staff(t);
    const crossBranch = await app.inject({ method: 'POST', url: '/v1/monitoring/readings/ingest', headers, payload: {
      clientEventId: randomUUID(), patientId: t.patientB.id, readingType: 'glucose', value: '120', unit: 'mg/dL', source: 'manual',
    } });
    expect(crossBranch.statusCode).toBe(403);

    const today = new Date(); today.setHours(8, 0, 0, 0);
    await Promise.all([
      db.morningBriefingSignal.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patientA.id, signalType: 'review', title: 'A-only', forDate: today } }),
      db.morningBriefingSignal.create({ data: { tenantId: t.tenantId, branchId: t.branchB.id, patientId: t.patientB.id, signalType: 'review', title: 'B-secret', forDate: today } }),
      db.notificationEvent.create({ data: { tenantId: t.tenantId, patientId: t.patientA.id, recipientType: 'nurse', recipientLabel: 'A queue', channel: 'in_app', status: 'sent' } }),
      db.notificationEvent.create({ data: { tenantId: t.tenantId, patientId: t.patientB.id, recipientType: 'nurse', recipientLabel: 'B queue', channel: 'in_app', status: 'sent' } }),
    ]);
    const briefing = (await app.inject({ method: 'GET', url: '/v1/monitoring/morning-briefing', headers })).json();
    const overview = (await app.inject({ method: 'GET', url: '/v1/monitoring/overview', headers })).json();
    expect(briefing.signals.map((s: { title: string }) => s.title)).toContain('A-only');
    expect(briefing.signals.map((s: { title: string }) => s.title)).not.toContain('B-secret');
    expect(briefing.ai).toBeNull();
    expect(overview.notifications.map((n: { patientName: string | null }) => n.patientName)).toContain('Alice A');
    expect(overview.notifications.map((n: { patientName: string | null }) => n.patientName)).not.toContain('Bob B');
  });

  it('does not count ordinary valid readings as abnormal risk and computes trend direction chronologically', async () => {
    const t = await fixture();
    const now = new Date();
    await db.deviceReading.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patientA.id, readingType: 'glucose', value: '110', numericValue: 110, capturedAt: now } });
    await db.readingAlert.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patientA.id, severity: 'warning', alertType: 'device_offline', status: 'open' } });
    const atRisk = (await app.inject({ method: 'GET', url: '/v1/monitoring/patients-at-risk', headers: staff(t) })).json();
    expect(atRisk.map((p: { patientId: string }) => p.patientId)).not.toContain(t.patientA.id);

    const trends = readingTrendMap([
      { id: 'new', patientId: t.patientA.id, readingType: 'glucose', numericValue: 130, capturedAt: new Date('2026-01-02') },
      { id: 'old', patientId: t.patientA.id, readingType: 'glucose', numericValue: 100, capturedAt: new Date('2026-01-01') },
    ]);
    expect(trends.get('new')).toBe('up');
    expect(trends.get('old')).toBe('flat');
  });
});
