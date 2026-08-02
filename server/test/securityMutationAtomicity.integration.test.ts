import 'dotenv/config';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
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
const { generatePasswordHash } = await import('../lib/security');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { generateTotp } = await import('../lib/totp');
const { signPlatformToken } = await import('../lib/platformAuth');
const { PLANS } = await import('../modules/subscriptions/catalog');

let app: FastifyInstance;
const tenants: string[] = [];
const platformUsers: string[] = [];
const installedFaults: Array<{ trigger: string; fn: string; table: 'AuditEvent' | 'PlatformAuditEvent' }> = [];

async function makeTenant() {
  const tenantId = randomUUID();
  const password = 'Atomic-Security-Password-2026!';
  await db.tenant.create({ data: { id: tenantId, name: `Atomic ${tenantId.slice(0, 6)}`, slug: `atomic-${tenantId.slice(0, 8)}` } });
  tenants.push(tenantId);
  const planDefinition = PLANS.find(plan => plan.key === 'enterprise')!;
  const plan = await db.subscriptionPlan.upsert({
    where: { key: planDefinition.key },
    update: {},
    create: {
      key: planDefinition.key,
      name: planDefinition.name,
      description: planDefinition.description,
      tier: planDefinition.tier,
    },
  });
  for (const feature of planDefinition.features) {
    await db.subscriptionPlanFeature.upsert({
      where: { planId_featureKey: { planId: plan.id, featureKey: feature.featureKey } },
      update: { included: true, limitValue: feature.limitValue, note: feature.note },
      create: { planId: plan.id, featureKey: feature.featureKey, included: true, limitValue: feature.limitValue, note: feature.note },
    });
  }
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);
  const user = await db.user.create({
    data: {
      tenantId,
      email: `owner-${tenantId.slice(0, 8)}@atomic.test`,
      displayName: 'Atomic Owner',
      role: 'OWNER',
      passwordHash: await generatePasswordHash(password),
      passwordChangedAt: new Date(),
    },
  });
  await db.tenantSecurityPolicy.create({ data: { tenantId, requireMfa: false } });
  return { tenantId, userId: user.id, email: user.email, password };
}

function access(tenantId: string, userId: string) {
  return app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access', sessionIssuedAtMs: Date.now() });
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function cookieValues(response: { headers: Record<string, string | string[] | number | undefined> }) {
  const raw = response.headers['set-cookie'];
  const values = (Array.isArray(raw) ? raw : [String(raw ?? '')]).map(value => value.split(';')[0]);
  return {
    cookie: values.join('; '),
    csrf: decodeURIComponent(values.find(value => value.startsWith('cc_csrf='))?.slice('cc_csrf='.length) ?? ''),
  };
}

async function failAudit(tenantId: string, action: string) {
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `test_security_audit_fault_fn_${suffix}`;
  const trigger = `test_security_audit_fault_trg_${suffix}`;
  await db.$executeRawUnsafe(`
    CREATE FUNCTION public."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW."tenantId" = '${tenantId}'::uuid AND NEW.action = '${action}' THEN
        RAISE EXCEPTION 'injected mandatory security audit failure';
      END IF;
      RETURN NEW;
    END $body$;
  `);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${trigger}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${fn}"()`);
  installedFaults.push({ trigger, fn, table: 'AuditEvent' });
}

async function failPlatformAudit(tenantId: string, action: string) {
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `test_platform_security_audit_fault_fn_${suffix}`;
  const trigger = `test_platform_security_audit_fault_trg_${suffix}`;
  await db.$executeRawUnsafe(`
    CREATE FUNCTION public."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW."tenantId" = '${tenantId}'::uuid AND NEW.action = '${action}' THEN
        RAISE EXCEPTION 'injected mandatory platform security audit failure';
      END IF;
      RETURN NEW;
    END $body$;
  `);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${trigger}" BEFORE INSERT ON public."PlatformAuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${fn}"()`);
  installedFaults.push({ trigger, fn, table: 'PlatformAuditEvent' });
}

async function removeFaults() {
  while (installedFaults.length) {
    const fault = installedFaults.pop()!;
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault.trigger}" ON public."${fault.table}"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${fault.fn}"()`);
  }
}

async function waitForAdvisoryWaiter() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rows = await db.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
    `;
    if (Number(rows[0]?.waiting ?? 0n) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for the request to reach its advisory-lock fence');
}

async function holdAdvisoryLock(key: string) {
  let release!: () => void;
  let acquired!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const locked = new Promise<void>(resolve => { acquired = resolve; });
  const transaction = db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    acquired();
    await released;
  }, { timeout: 15_000 });
  await locked;
  return { release, transaction };
}

beforeAll(async () => {
  app = await buildApp();
}, 60_000);

afterEach(removeFaults);

afterAll(async () => {
  await removeFaults();
  for (const tenantId of tenants) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  for (const id of platformUsers) {
    await db.platformAuditEvent.deleteMany({ where: { platformUserId: id } }).catch(() => {});
    await db.platformUser.delete({ where: { id } }).catch(() => {});
  }
  await app.close();
  await db.$disconnect();
});

describe('security mutation audit atomicity', () => {
  it('does not issue a login session when the success audit cannot persist', async () => {
    const account = await makeTenant();
    await failAudit(account.tenantId, 'auth.login.success');

    const response = await app.inject({
      method: 'POST', url: '/v1/auth/login',
      payload: { email: account.email, password: account.password },
    });

    expect(response.statusCode).toBe(500);
    const user = await db.user.findUnique({ where: { id: account.userId } });
    expect(user?.refreshTokenHash).toBeNull();
    expect(user?.refreshTokenExpiresAt).toBeNull();
    expect(user?.lastLoginAt).toBeNull();
  });

  it('does not lose concurrent failed-login increments', async () => {
    const account = await makeTenant();
    const attempt = () => app.inject({
      method: 'POST', url: '/v1/auth/login',
      payload: { email: account.email, password: 'Definitely-Wrong-Password-2026!' },
    });

    const responses = await Promise.all([attempt(), attempt(), attempt()]);
    expect(responses.map(response => response.statusCode)).toEqual([401, 401, 401]);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).failedLoginCount).toBe(3);
    expect(await db.auditEvent.count({
      where: { tenantId: account.tenantId, actorUserId: account.userId, action: 'auth.login.failed' },
    })).toBe(3);
  });

  it('rolls back password reset completion when its audit cannot persist', async () => {
    const account = await makeTenant();
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    const token = requested.json().devToken as string;
    const before = await db.user.findUniqueOrThrow({ where: { id: account.userId } });
    const reset = await db.passwordResetToken.findFirstOrThrow({ where: { userId: account.userId, usedAt: null } });
    await failAudit(account.tenantId, 'auth.password.reset.completed');

    const response = await app.inject({
      method: 'POST', url: '/v1/auth/password-reset/confirm',
      payload: { token, newPassword: 'Replacement-Atomic-Password-2026!' },
    });

    expect(response.statusCode).toBe(500);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).passwordHash).toBe(before.passwordHash);
    expect((await db.passwordResetToken.findUniqueOrThrow({ where: { id: reset.id } })).usedAt).toBeNull();
  });

  it('consumes password resets once, succeeds normally, and exposes no credential material', async () => {
    const account = await makeTenant();
    const untouched = await makeTenant();
    const untouchedBefore = await db.user.findUniqueOrThrow({ where: { id: untouched.userId } });
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    expect(requested.statusCode).toBe(200);
    const rawToken = requested.json().devToken as string;
    const replacement = 'Replacement-Once-Password-2026!';
    const confirm = () => app.inject({
      method: 'POST', url: '/v1/auth/password-reset/confirm', payload: { token: rawToken, newPassword: replacement },
    });

    const concurrent = await Promise.all([confirm(), confirm()]);
    expect(concurrent.map(response => response.statusCode).sort()).toEqual([200, 400]);
    const replay = await confirm();
    expect(replay.statusCode).toBe(400);
    expect(replay.json().message).toBe('This reset link is invalid or has expired.');
    const wrong = await app.inject({
      method: 'POST', url: '/v1/auth/password-reset/confirm',
      payload: { token: `wrong-${randomUUID()}`, newPassword: replacement },
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().message).toBe(replay.json().message);

    const login = await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: replacement },
    });
    expect(login.statusCode).toBe(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: untouched.userId } })).passwordHash).toBe(untouchedBefore.passwordHash);
    const resetRecord = await db.passwordResetToken.findFirstOrThrow({ where: { userId: account.userId } });
    expect(resetRecord.tokenHash).not.toBe(rawToken);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { tenantId: account.tenantId, action: 'auth.password.reset.completed' },
    });
    expect(JSON.stringify(audit)).not.toContain(rawToken);
    expect(JSON.stringify(audit)).not.toContain(replacement);
    expect(await db.auditEvent.count({ where: { tenantId: account.tenantId, action: 'auth.password.reset.completed' } })).toBe(1);
    const revocation = await db.auditEvent.findFirstOrThrow({
      where: {
        tenantId: account.tenantId,
        action: 'controlPlane.session.revoked',
        resource: 'session',
        resourceId: account.userId,
      },
    });
    expect(revocation.metadata).toEqual({ reason: 'password_reset' });
    expect(revocation.occurredAt.getTime()).toBe(audit.occurredAt.getTime());
  });

  it('revokes a pre-reset access JWT while the replacement password can establish a new session', async () => {
    const account = await makeTenant();
    const loginBefore = await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: account.password },
    });
    expect(loginBefore.statusCode).toBe(200);
    const oldAccess = loginBefore.json().accessToken as string;
    expect((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(oldAccess) })).statusCode).toBe(200);

    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    const replacement = 'Replacement-Revokes-Access-Password-2026!';
    const confirmed = await app.inject({
      method: 'POST', url: '/v1/auth/password-reset/confirm',
      payload: { token: requested.json().devToken, newPassword: replacement },
    });
    expect(confirmed.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(oldAccess) })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: account.password },
    })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: replacement },
    })).statusCode).toBe(200);
  });

  it('rejects an expired password reset without mutating the user or token', async () => {
    const account = await makeTenant();
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    const rawToken = requested.json().devToken as string;
    const before = await db.user.findUniqueOrThrow({ where: { id: account.userId } });
    const reset = await db.passwordResetToken.findFirstOrThrow({ where: { userId: account.userId, usedAt: null } });
    await db.passwordResetToken.update({ where: { id: reset.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });

    const response = await app.inject({
      method: 'POST', url: '/v1/auth/password-reset/confirm',
      payload: { token: rawToken, newPassword: 'Expired-Replacement-Password-2026!' },
    });
    expect(response.statusCode).toBe(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).passwordHash).toBe(before.passwordHash);
    expect((await db.passwordResetToken.findUniqueOrThrow({ where: { id: reset.id } })).usedAt).toBeNull();
  });

  it('never leaves an old-password login usable across a concurrent password reset', async () => {
    const account = await makeTenant();
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    const rawToken = requested.json().devToken as string;
    const replacement = 'Race-Safe-Replacement-Password-2026!';

    const [oldLogin, reset] = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: account.password } }),
      app.inject({ method: 'POST', url: '/v1/auth/password-reset/confirm', payload: { token: rawToken, newPassword: replacement } }),
    ]);
    expect(reset.statusCode).toBe(200);
    expect([200, 401]).toContain(oldLogin.statusCode);
    if (oldLogin.statusCode === 200) {
      const oldAccess = oldLogin.json().accessToken as string;
      expect((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(oldAccess) })).statusCode).toBe(401);
    }
    expect((await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: replacement },
    })).statusCode).toBe(200);
  });

  it('rolls back MFA setup and disable state when their audit receipts fail', async () => {
    const account = await makeTenant();
    const token = access(account.tenantId, account.userId);
    await failAudit(account.tenantId, 'auth.mfa.setup');
    const setup = await app.inject({ method: 'POST', url: '/v1/auth/mfa/setup', headers: auth(token), payload: {} });
    expect(setup.statusCode).toBe(500);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).mfaSecretEnc).toBeNull();

    await removeFaults();
    await db.user.update({ where: { id: account.userId }, data: { mfaEnabled: true, mfaSecretEnc: 'gcm$synthetic', mfaEnrolledAt: new Date() } });
    await failAudit(account.tenantId, 'auth.mfa.disabled');
    const disabled = await app.inject({
      method: 'POST', url: '/v1/auth/mfa/disable', headers: auth(token), payload: { password: account.password },
    });
    expect(disabled.statusCode).toBe(500);
    const after = await db.user.findUniqueOrThrow({ where: { id: account.userId } });
    expect(after.mfaEnabled).toBe(true);
    expect(after.mfaSecretEnc).toBe('gcm$synthetic');
  });

  it('rechecks password and session authority after locks when reset wins the MFA-disable race', async () => {
    const account = await makeTenant();
    await db.user.update({
      where: { id: account.userId },
      data: { mfaEnabled: true, mfaSecretEnc: 'gcm$synthetic', mfaEnrolledAt: new Date() },
    });
    const oldAccess = access(account.tenantId, account.userId);
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    const replacement = 'Reset-Wins-Mfa-Race-Password-2026!';
    const blocker = await holdAdvisoryLock(`security-policy:${account.tenantId}`);
    const disablePromise = app.inject({
      method: 'POST', url: '/v1/auth/mfa/disable', headers: auth(oldAccess), payload: { password: account.password },
    });
    try {
      await waitForAdvisoryWaiter();
      const reset = await app.inject({
        method: 'POST', url: '/v1/auth/password-reset/confirm',
        payload: { token: requested.json().devToken, newPassword: replacement },
      });
      expect(reset.statusCode).toBe(200);
    } finally {
      blocker.release();
      await blocker.transaction;
    }
    const disabled = await disablePromise;
    expect(disabled.statusCode).toBe(401);
    const after = await db.user.findUniqueOrThrow({ where: { id: account.userId } });
    expect(after.mfaEnabled).toBe(true);
    expect(after.mfaSecretEnc).toBe('gcm$synthetic');
  });

  it('uses the same user fence when MFA disable wins before a password reset', async () => {
    const account = await makeTenant();
    await db.user.update({
      where: { id: account.userId },
      data: { mfaEnabled: true, mfaSecretEnc: 'gcm$synthetic', mfaEnrolledAt: new Date() },
    });
    const oldAccess = access(account.tenantId, account.userId);
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: account.email } });
    const replacement = 'Disable-Wins-Mfa-Race-Password-2026!';
    const blocker = await holdAdvisoryLock(`auth-user:${account.userId}`);
    const disablePromise = app.inject({
      method: 'POST', url: '/v1/auth/mfa/disable', headers: auth(oldAccess), payload: { password: account.password },
    });
    await waitForAdvisoryWaiter();
    const resetPromise = app.inject({
      method: 'POST', url: '/v1/auth/password-reset/confirm',
      payload: { token: requested.json().devToken, newPassword: replacement },
    });
    try {
      // The disable request queued first on the shared auth-user fence.
      blocker.release();
      const disabled = await disablePromise;
      expect(disabled.statusCode).toBe(200);
      const reset = await resetPromise;
      expect(reset.statusCode).toBe(200);
    } finally {
      blocker.release();
      await blocker.transaction;
    }
    const after = await db.user.findUniqueOrThrow({ where: { id: account.userId } });
    expect(after.mfaEnabled).toBe(false);
    expect(after.passwordHash).toBeTruthy();
    expect((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(oldAccess) })).statusCode).toBe(401);
  });

  it('rolls back role create/update/delete and session revocation on audit failure', async () => {
    const account = await makeTenant();
    const token = access(account.tenantId, account.userId);

    await failAudit(account.tenantId, 'role.created');
    const create = await app.inject({
      method: 'POST', url: '/v1/settings/roles', headers: auth(token),
      payload: { name: 'Atomic Custom', description: 'Atomic role mutation test', accent: 'blue' },
    });
    expect(create.statusCode).toBe(500);
    expect(await db.roleDefinition.count({ where: { tenantId: account.tenantId, name: 'Atomic Custom' } })).toBe(0);

    await removeFaults();
    const role = await db.roleDefinition.create({ data: { tenantId: account.tenantId, name: 'Atomic Existing', description: 'Before', accent: 'blue' } });
    await failAudit(account.tenantId, 'role.updated');
    expect((await app.inject({
      method: 'PATCH', url: `/v1/settings/roles/${role.id}`, headers: auth(token), payload: { description: 'After' },
    })).statusCode).toBe(500);
    expect((await db.roleDefinition.findUniqueOrThrow({ where: { id: role.id } })).description).toBe('Before');

    await removeFaults();
    await failAudit(account.tenantId, 'role.deleted');
    expect((await app.inject({ method: 'DELETE', url: `/v1/settings/roles/${role.id}`, headers: auth(token) })).statusCode).toBe(500);
    expect(await db.roleDefinition.count({ where: { id: role.id } })).toBe(1);

    await removeFaults();
    await db.user.update({ where: { id: account.userId }, data: { refreshTokenHash: 'atomic-refresh-hash', refreshTokenExpiresAt: new Date(Date.now() + 60_000) } });
    await failAudit(account.tenantId, 'controlPlane.session.revoked');
    expect((await app.inject({ method: 'POST', url: `/v1/security/sessions/${account.userId}/revoke`, headers: auth(token) })).statusCode).toBe(500);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).refreshTokenHash).toBe('atomic-refresh-hash');
  });

  it('atomically revokes sessions when MFA policy is enabled and refresh cannot bypass it', async () => {
    const account = await makeTenant();
    const login = await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: account.password },
    });
    expect(login.statusCode).toBe(200);
    const oldAccess = login.json().accessToken as string;
    const cookies = cookieValues(login);
    const oldHash = (await db.user.findUniqueOrThrow({ where: { id: account.userId } })).refreshTokenHash;
    expect(oldHash).toBeTruthy();
    const expectedPolicyUpdatedAt = (await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: account.tenantId } })).updatedAt.toISOString();

    await failAudit(account.tenantId, 'compliance.securityPolicy.updated');
    const failed = await app.inject({
      method: 'PUT', url: '/v1/compliance/security-policy', headers: auth(oldAccess), payload: { requireMfa: true, expectedUpdatedAt: expectedPolicyUpdatedAt },
    });
    expect(failed.statusCode).toBe(500);
    expect((await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: account.tenantId } })).requireMfa).toBe(false);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).refreshTokenHash).toBe(oldHash);

    await removeFaults();
    const enabled = await app.inject({
      method: 'PUT', url: '/v1/compliance/security-policy', headers: auth(oldAccess), payload: { requireMfa: true, expectedUpdatedAt: expectedPolicyUpdatedAt },
    });
    expect(enabled.statusCode).toBe(200);
    const policy = await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: account.tenantId } });
    expect(policy.requireMfa).toBe(true);
    expect(policy.sessionsRevokedAt).not.toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).refreshTokenHash).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(oldAccess) })).statusCode).toBe(401);
    const refresh = await app.inject({
      method: 'POST', url: '/v1/auth/refresh',
      headers: { cookie: cookies.cookie, 'x-csrf-token': cookies.csrf },
    });
    expect(refresh.statusCode).toBe(401);
  });

  it('allows exactly one concurrent refresh-token rotation', async () => {
    const account = await makeTenant();
    const login = await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: account.password },
    });
    expect(login.statusCode).toBe(200);
    const cookies = cookieValues(login);
    const request = () => app.inject({
      method: 'POST', url: '/v1/auth/refresh',
      headers: { cookie: cookies.cookie, 'x-csrf-token': cookies.csrf },
    });

    const responses = await Promise.all([request(), request()]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 401]);
    expect(await db.auditEvent.count({ where: { tenantId: account.tenantId, action: 'auth.refresh.success' } })).toBe(1);
  });

  it('consumes an MFA login challenge exactly once under concurrent replay', async () => {
    const account = await makeTenant();
    await db.tenantSecurityPolicy.update({ where: { tenantId: account.tenantId }, data: { requireMfa: true } });
    const login = await app.inject({
      method: 'POST', url: '/v1/auth/login', payload: { email: account.email, password: account.password },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().status).toBe('mfa_setup_required');
    const mfaToken = login.json().mfaToken as string;
    const setup = await app.inject({ method: 'POST', url: '/v1/auth/mfa/setup', headers: auth(mfaToken), payload: {} });
    expect(setup.statusCode).toBe(200);
    const code = generateTotp(setup.json().secret as string);
    const verify = () => app.inject({
      method: 'POST', url: '/v1/auth/mfa/verify', headers: auth(mfaToken), payload: { code },
    });

    const responses = await Promise.all([verify(), verify()]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 401]);
    expect(await db.auditEvent.count({
      where: { tenantId: account.tenantId, action: 'auth.mfa.challenge.consumed', resource: 'mfaChallenge' },
    })).toBe(1);
  });

  it('makes the platform force-MFA path revoke sessions atomically with its platform audit', async () => {
    const account = await makeTenant();
    const platformUserId = randomUUID();
    await db.platformUser.create({
      data: {
        id: platformUserId,
        email: `security-${platformUserId.slice(0, 8)}@platform.test`,
        name: 'Security Test Admin',
        passwordHash: await generatePasswordHash('Platform-Security-Password-2026!'),
        role: 'PLATFORM_ADMIN',
        status: 'active',
      },
    });
    platformUsers.push(platformUserId);
    const supportUserId = randomUUID();
    await db.platformUser.create({
      data: {
        id: supportUserId,
        email: `security-support-${supportUserId.slice(0, 8)}@platform.test`,
        name: 'Security Test Support',
        passwordHash: await generatePasswordHash('Platform-Support-Password-2026!'),
        role: 'PLATFORM_SUPPORT',
        status: 'active',
      },
    });
    platformUsers.push(supportUserId);
    await expect(db.$queryRaw`SELECT public.app_platform_revoke_tenant_refresh_tokens(${account.tenantId}::uuid)`)
      .rejects.toThrow(/platform administrator context is required/);
    await expect(db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.current_platform_actor_id', ${supportUserId}, true)::text`;
      await tx.$queryRaw`SELECT set_config('app.current_platform_actor_role', 'PLATFORM_SUPPORT', true)::text`;
      await tx.$queryRaw`SELECT public.app_platform_revoke_tenant_refresh_tokens(${account.tenantId}::uuid)`;
    })).rejects.toThrow(/platform administrator context is required/);
    await expect(db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.current_platform_actor_id', ${platformUserId}, true)::text`;
      await tx.$queryRaw`SELECT set_config('app.current_platform_actor_role', 'PLATFORM_ADMIN', true)::text`;
      await tx.$queryRaw`SELECT public.app_platform_revoke_tenant_refresh_tokens(${randomUUID()}::uuid)`;
    })).rejects.toThrow(/target tenant does not exist/);
    const platformToken = signPlatformToken(app, { id: platformUserId, role: 'PLATFORM_ADMIN' });
    await db.user.update({
      where: { id: account.userId },
      data: { refreshTokenHash: 'platform-force-mfa-refresh', refreshTokenExpiresAt: new Date(Date.now() + 60_000) },
    });
    await failPlatformAudit(account.tenantId, 'security.policy.updated');

    const failed = await app.inject({
      method: 'PATCH', url: `/v1/platform/tenants/${account.tenantId}/security`,
      headers: auth(platformToken), payload: { forceMfa: true, reason: 'Pilot security requirement' },
    });
    expect(failed.statusCode).toBe(500);
    expect((await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: account.tenantId } })).requireMfa).toBe(false);
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).refreshTokenHash).toBe('platform-force-mfa-refresh');

    await removeFaults();
    const enabled = await app.inject({
      method: 'PATCH', url: `/v1/platform/tenants/${account.tenantId}/security`,
      headers: auth(platformToken), payload: { forceMfa: true, reason: 'Pilot security requirement' },
    });
    expect(enabled.statusCode).toBe(200);
    const policy = await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: account.tenantId } });
    expect(policy.requireMfa).toBe(true);
    expect(policy.sessionsRevokedAt).not.toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: account.userId } })).refreshTokenHash).toBeNull();
  });
});
