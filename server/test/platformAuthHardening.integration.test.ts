import 'dotenv/config';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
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

const previousIngressMode = process.env.INGRESS_MODE;
const previousTrustedProxyCidrs = process.env.TRUSTED_PROXY_CIDRS;
process.env.INGRESS_MODE = 'trusted_proxy';
process.env.TRUSTED_PROXY_CIDRS = '127.0.0.1/32';

const { buildApp } = await import('../app');
const { platformDb } = await import('../lib/platformDb');
const { fixtureDb } = await import('./helpers/fixtureDb');
const { encryptSecret, generatePasswordHash } = await import('../lib/security');
const { generateTotp, generateTotpSecret } = await import('../lib/totp');
const { hashV, signPlatformToken, platformSessionIdHash } = await import('../lib/platformAuth');
const { env } = await import('../config/env');
const {
  PLATFORM_AUTH_RATE_LIMIT,
  PLATFORM_LOGIN_DUMMY_HASH,
  verifyPlatformLoginPassword,
} = await import('../modules/platform/auth');
const { assertProductionRateLimitStore, skipRateLimitStoreErrors } = await import('../lib/rateLimitPolicy');

let app: FastifyInstance;
const userIds: string[] = [];

beforeAll(async () => {
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  try {
    if (userIds.length) {
      await fixtureDb.platformAuditEvent.deleteMany({ where: { platformUserId: { in: userIds } } });
      await fixtureDb.platformUser.deleteMany({ where: { id: { in: userIds } } });
      const remaining = await fixtureDb.platformUser.count({ where: { id: { in: userIds } } });
      if (remaining !== 0) throw new Error('Platform auth hardening fixture cleanup was incomplete');
    }
  } finally {
    await app?.close();
    await platformDb.$disconnect();
    await fixtureDb.$disconnect();
    if (previousIngressMode === undefined) delete process.env.INGRESS_MODE;
    else process.env.INGRESS_MODE = previousIngressMode;
    if (previousTrustedProxyCidrs === undefined) delete process.env.TRUSTED_PROXY_CIDRS;
    else process.env.TRUSTED_PROXY_CIDRS = previousTrustedProxyCidrs;
  }
});

async function platformUser(input: { email: string; password: string; status?: string; failedLoginCount?: number; lockedUntil?: Date | null; mfaEnabled?: boolean; mfaSecretEnc?: string }) {
  const row = await platformDb.platformUser.create({
    data: {
      email: input.email,
      name: 'Platform auth hardening fixture',
      passwordHash: await generatePasswordHash(input.password),
      role: 'PLATFORM_ADMIN',
      status: input.status ?? 'active',
      failedLoginCount: input.failedLoginCount ?? 0,
      lockedUntil: input.lockedUntil,
      mfaEnabled: input.mfaEnabled ?? false,
      mfaSecretEnc: input.mfaSecretEnc,
    },
  });
  userIds.push(row.id);
  return row;
}

function setCookieHeaders(response: { headers: Record<string, string | string[] | number | undefined> }): string[] {
  const value = response.headers['set-cookie'];
  return Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
}

function cookieValue(cookies: string[], name: string): string | null {
  const entry = cookies.find(cookie => cookie.startsWith(`${name}=`));
  return entry?.split(';', 1)[0]?.slice(name.length + 1) ?? null;
}

function auditMetadata(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

describe('platform authentication enumeration resistance', () => {
  it('normalizes email and uses a short HttpOnly cookie session with CSRF and audited revocation', async () => {
    const suffix = randomUUID();
    const user = await platformUser({ email: `cookie-${suffix}@platform.test`, password: 'Correct-Cookie-Password!' });
    const login = await app.inject({
      method: 'POST',
      url: '/v1/platform/auth/login',
      payload: { email: `  COOKIE-${suffix.toUpperCase()}@PLATFORM.TEST  `, password: 'Correct-Cookie-Password!' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ csrfToken: expect.any(String), user: { id: user.id, email: user.email } });
    expect(login.json()).not.toHaveProperty('token');

    const cookies = setCookieHeaders(login);
    const session = cookieValue(cookies, 'cc_platform_session');
    const csrf = cookieValue(cookies, 'cc_platform_csrf');
    expect(session).toBeTruthy();
    expect(csrf).toBe(login.json().csrfToken);
    expect(cookies.find(value => value.startsWith('cc_platform_session='))).toContain('HttpOnly');
    expect(cookies.find(value => value.startsWith('cc_platform_session='))).toContain('Max-Age=900');
    expect(cookies.find(value => value.startsWith('cc_platform_session='))).toContain('SameSite=Lax');

    const cookie = `cc_platform_session=${session}; cc_platform_csrf=${csrf}`;
    expect((await app.inject({ method: 'GET', url: '/v1/platform/auth/me', headers: { cookie } })).statusCode).toBe(200);
    const missingCsrf = await app.inject({ method: 'POST', url: '/v1/platform/auth/logout', headers: { cookie } });
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingCsrf.json()).toMatchObject({ error: 'platform_csrf_invalid' });

    const logout = await app.inject({
      method: 'POST', url: '/v1/platform/auth/logout', headers: { cookie, 'x-csrf-token': csrf! },
    });
    expect(logout.statusCode).toBe(200);
    const cleared = setCookieHeaders(logout);
    expect(cleared.find(value => value.startsWith('cc_platform_session='))).toContain('Max-Age=0');
    expect((await app.inject({ method: 'GET', url: '/v1/platform/auth/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('revokes only the invoking high-privilege JWT even when two sessions are issued in the same millisecond', async () => {
    const suffix = randomUUID();
    const user = await platformUser({ email: `logout-${suffix}@platform.test`, password: 'Correct-Logout-Password!' });
    const frozenNow = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(frozenNow);
    const tokenA = signPlatformToken(app, user);
    const tokenB = signPlatformToken(app, user);
    now.mockRestore();
    expect(tokenA).not.toBe(tokenB);
    const headersA = { authorization: `Bearer ${tokenA}`, 'x-forwarded-for': '203.0.113.120' };
    const headersB = { authorization: `Bearer ${tokenB}`, 'x-forwarded-for': '203.0.113.121' };
    expect((await app.inject({ method: 'GET', url: '/v1/platform/auth/me', headers: headersA })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/platform/auth/me', headers: headersB })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/platform/auth/logout', headers: headersA })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/platform/auth/me', headers: headersA })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/platform/auth/me', headers: headersB })).statusCode).toBe(200);
    expect(await platformDb.platformAuditEvent.count({ where: { platformUserId: user.id, action: 'platform.logout', targetId: user.id } })).toBe(1);
    const receipt = await platformDb.platformAuditEvent.findFirstOrThrow({ where: { platformUserId: user.id, action: 'platform.logout', targetId: user.id } });
    const payloadA = app.jwt.decode<{ sessionId: string }>(tokenA);
    if (!payloadA) throw new Error('synthetic platform token did not decode');
    expect(receipt.metadata).toEqual({ sessionIdHash: platformSessionIdHash(payloadA.sessionId) });
    expect(JSON.stringify(receipt.metadata)).not.toContain(payloadA.sessionId);
  });

  it('canonicalizes newly created platform operator email addresses at the API boundary', async () => {
    const suffix = randomUUID();
    const actor = await platformUser({ email: `creator-${suffix}@platform.test`, password: 'Creator-Password-2026!' });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/platform/users',
      headers: { authorization: `Bearer ${signPlatformToken(app, actor)}` },
      payload: {
        email: `  NEW-OPERATOR-${suffix.toUpperCase()}@PLATFORM.TEST  `,
        name: ' New Operator ',
        password: 'New-Operator-Password-2026!',
        role: 'PLATFORM_SUPPORT',
      },
    });
    expect(response.statusCode).toBe(201);
    const created = response.json();
    userIds.push(created.id);
    expect(created).toMatchObject({
      email: `new-operator-${suffix.toLowerCase()}@platform.test`,
      name: 'New Operator',
    });
  });

  it('always invokes one verifier with valid scrypt work, including the unknown-account path', async () => {
    const verifier = vi.fn(async () => false);
    await expect(verifyPlatformLoginPassword('submitted-password', undefined, verifier)).resolves.toBe(false);
    expect(verifier).toHaveBeenCalledOnce();
    expect(verifier).toHaveBeenCalledWith('submitted-password', PLATFORM_LOGIN_DUMMY_HASH);
    expect(PLATFORM_LOGIN_DUMMY_HASH).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    await expect(verifyPlatformLoginPassword('arbitrary-unknown-account-password', undefined)).resolves.toBe(false);

    verifier.mockClear();
    await expect(verifyPlatformLoginPassword('submitted-password', 'scrypt$stored$hash', verifier)).resolves.toBe(false);
    expect(verifier).toHaveBeenCalledOnce();
    expect(verifier).toHaveBeenCalledWith('submitted-password', 'scrypt$stored$hash');
  });

  it('returns one generic response for unknown, inactive, locked, and wrong-password accounts without mutating locked/inactive state', async () => {
    const suffix = randomUUID();
    const inactive = await platformUser({ email: `inactive-${suffix}@platform.test`, password: 'Correct-Inactive-Password!', status: 'inactive', failedLoginCount: 2 });
    const lockedUntil = new Date(Date.now() + 15 * 60_000);
    const locked = await platformUser({ email: `locked-${suffix}@platform.test`, password: 'Correct-Locked-Password!', failedLoginCount: 3, lockedUntil });
    const wrong = await platformUser({ email: `wrong-${suffix}@platform.test`, password: 'Correct-Active-Password!' });
    const startedAt = new Date();

    const attempts = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/platform/auth/login', headers: { 'x-forwarded-for': '203.0.113.101', 'user-agent': `platform-auth-unknown-${suffix}` }, payload: { email: `unknown-${suffix}@platform.test`, password: 'Submitted-Password!' } }),
      app.inject({ method: 'POST', url: '/v1/platform/auth/login', headers: { 'x-forwarded-for': '203.0.113.102', 'user-agent': `platform-auth-inactive-${suffix}` }, payload: { email: inactive.email, password: 'Correct-Inactive-Password!' } }),
      app.inject({ method: 'POST', url: '/v1/platform/auth/login', headers: { 'x-forwarded-for': '203.0.113.103', 'user-agent': `platform-auth-locked-${suffix}` }, payload: { email: locked.email, password: 'Correct-Locked-Password!' } }),
      app.inject({ method: 'POST', url: '/v1/platform/auth/login', headers: { 'x-forwarded-for': '203.0.113.104', 'user-agent': `platform-auth-wrong-${suffix}` }, payload: { email: wrong.email, password: 'Submitted-Password!' } }),
    ]);

    const expected = { error: 'invalid_credentials', message: 'Invalid email or password.' };
    for (const response of attempts) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual(expected);
    }

    const [inactiveAfter, lockedAfter, wrongAfter] = await Promise.all([
      platformDb.platformUser.findUniqueOrThrow({ where: { id: inactive.id } }),
      platformDb.platformUser.findUniqueOrThrow({ where: { id: locked.id } }),
      platformDb.platformUser.findUniqueOrThrow({ where: { id: wrong.id } }),
    ]);
    expect(inactiveAfter).toMatchObject({ failedLoginCount: 2, lockedUntil: null, lastLoginAt: null });
    expect(lockedAfter.failedLoginCount).toBe(3);
    expect(lockedAfter.lockedUntil?.toISOString()).toBe(lockedUntil.toISOString());
    expect(lockedAfter.lastLoginAt).toBeNull();
    expect(wrongAfter.failedLoginCount).toBe(1);
    expect(wrongAfter.lastLoginAt).toBeNull();

    const auditRows = await platformDb.platformAuditEvent.findMany({
      where: { action: 'platform.login.failed', createdAt: { gte: startedAt } },
      select: { platformUserId: true, targetId: true, ipHash: true, userAgentHash: true, metadata: true },
    });
    const reasons = auditRows.flatMap(row => {
      const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : null;
      return typeof metadata?.reason === 'string' ? [metadata.reason] : [];
    });
    expect(reasons).toEqual(expect.arrayContaining(['unknown_account', 'inactive', 'locked', 'bad_password']));

    const byReason = (reason: string) => auditRows.find(row => {
      const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : null;
      return metadata?.reason === reason;
    });
    expect(byReason('unknown_account')).toMatchObject({
      platformUserId: null,
      targetId: null,
      ipHash: hashV('203.0.113.101'),
      userAgentHash: hashV(`platform-auth-unknown-${suffix}`),
    });
    expect(byReason('inactive')).toMatchObject({
      platformUserId: inactive.id,
      targetId: inactive.id,
      ipHash: hashV('203.0.113.102'),
      userAgentHash: hashV(`platform-auth-inactive-${suffix}`),
    });
    expect(byReason('locked')).toMatchObject({
      platformUserId: locked.id,
      targetId: locked.id,
      ipHash: hashV('203.0.113.103'),
      userAgentHash: hashV(`platform-auth-locked-${suffix}`),
    });
    expect(byReason('bad_password')).toMatchObject({
      platformUserId: wrong.id,
      targetId: wrong.id,
      ipHash: hashV('203.0.113.104'),
      userAgentHash: hashV(`platform-auth-wrong-${suffix}`),
    });
  });

  it('serializes concurrent wrong-password attempts without losing authoritative increments', async () => {
    const suffix = randomUUID();
    const attempts = Math.max(1, env.AUTH_LOCKOUT_THRESHOLD - 1);
    const user = await platformUser({
      email: `concurrent-increments-${suffix}@platform.test`,
      password: 'Correct-Concurrent-Increment-Password!',
    });
    const startedAt = new Date();

    const responses = await Promise.all(Array.from({ length: attempts }, (_, index) => app.inject({
      method: 'POST',
      url: '/v1/platform/auth/login',
      headers: { 'x-forwarded-for': `198.51.100.${index + 1}`, 'user-agent': `concurrent-increment-${suffix}-${index}` },
      payload: { email: user.email, password: 'Wrong-Concurrent-Increment-Password!' },
    })));
    expect(responses.every(response => response.statusCode === 401)).toBe(true);

    const after = await platformDb.platformUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.failedLoginCount).toBe(attempts);
    expect(after.lockedUntil).toBeNull();
    const events = await platformDb.platformAuditEvent.findMany({
      where: { platformUserId: user.id, action: 'platform.login.failed', createdAt: { gte: startedAt } },
    });
    const counts = events
      .map(event => auditMetadata(event.metadata))
      .filter(metadata => metadata.reason === 'bad_password')
      .map(metadata => metadata.authoritativeCount)
      .sort((left, right) => Number(left) - Number(right));
    expect(counts).toEqual(Array.from({ length: attempts }, (_, index) => index + 1));
  });

  it('locks and emits the threshold audit exactly once under concurrent wrong-password attempts', async () => {
    const suffix = randomUUID();
    const startingCount = Math.max(0, env.AUTH_LOCKOUT_THRESHOLD - 2);
    const attempts = 4;
    const user = await platformUser({
      email: `concurrent-lock-${suffix}@platform.test`,
      password: 'Correct-Concurrent-Lock-Password!',
      failedLoginCount: startingCount,
    });
    const startedAt = new Date();

    const responses = await Promise.all(Array.from({ length: attempts }, (_, index) => app.inject({
      method: 'POST',
      url: '/v1/platform/auth/login',
      headers: { 'x-forwarded-for': `198.51.101.${index + 1}`, 'user-agent': `concurrent-lock-${suffix}-${index}` },
      payload: { email: user.email, password: 'Wrong-Concurrent-Lock-Password!' },
    })));
    expect(responses.every(response => response.statusCode === 401)).toBe(true);

    const after = await platformDb.platformUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.failedLoginCount).toBe(0);
    expect(after.lockedUntil).not.toBeNull();
    const events = await platformDb.platformAuditEvent.findMany({
      where: { platformUserId: user.id, action: 'platform.login.failed', createdAt: { gte: startedAt } },
    });
    const thresholdEvents = events
      .map(event => auditMetadata(event.metadata))
      .filter(metadata => metadata.reason === 'bad_password' && metadata.locked === true);
    expect(thresholdEvents).toEqual([expect.objectContaining({
      authoritativeCount: env.AUTH_LOCKOUT_THRESHOLD,
      locked: true,
    })]);
    expect(events.filter(event => auditMetadata(event.metadata).reason === 'locked')).toHaveLength(
      attempts - (env.AUTH_LOCKOUT_THRESHOLD - startingCount),
    );
  });

  it('serializes a successful reset racing the threshold wrong-password attempt', async () => {
    const suffix = randomUUID();
    const correctPassword = 'Correct-Success-Reset-Race-Password!';
    const user = await platformUser({
      email: `success-reset-race-${suffix}@platform.test`,
      password: correctPassword,
      failedLoginCount: env.AUTH_LOCKOUT_THRESHOLD - 1,
    });
    const startedAt = new Date();

    const [successAttempt, failureAttempt] = await Promise.all([
      app.inject({
        method: 'POST', url: '/v1/platform/auth/login',
        headers: { 'x-forwarded-for': '198.51.102.1', 'user-agent': `success-reset-race-success-${suffix}` },
        payload: { email: user.email, password: correctPassword },
      }),
      app.inject({
        method: 'POST', url: '/v1/platform/auth/login',
        headers: { 'x-forwarded-for': '198.51.102.2', 'user-agent': `success-reset-race-failure-${suffix}` },
        payload: { email: user.email, password: 'Wrong-Success-Reset-Race-Password!' },
      }),
    ]);
    expect(failureAttempt.statusCode).toBe(401);

    const after = await platformDb.platformUser.findUniqueOrThrow({ where: { id: user.id } });
    const events = await platformDb.platformAuditEvent.findMany({
      where: { platformUserId: user.id, createdAt: { gte: startedAt } },
    });
    const lockEvents = events.filter(event => {
      const metadata = auditMetadata(event.metadata);
      return event.action === 'platform.login.failed' && metadata.reason === 'bad_password' && metadata.locked === true;
    });
    if (successAttempt.statusCode === 200) {
      expect(after.lockedUntil).toBeNull();
      expect(after.failedLoginCount).toBe(1);
      expect(events.filter(event => event.action === 'platform.login.success')).toHaveLength(1);
      expect(lockEvents).toHaveLength(0);
    } else {
      expect(successAttempt.statusCode).toBe(401);
      expect(after.lockedUntil).not.toBeNull();
      expect(after.failedLoginCount).toBe(0);
      expect(events.filter(event => event.action === 'platform.login.success')).toHaveLength(0);
      expect(lockEvents).toHaveLength(1);
    }
  });

  it('preserves actor and request metadata through MFA password, failure, and success audits', async () => {
    const suffix = randomUUID();
    const secret = generateTotpSecret();
    const expiredLock = new Date(Date.now() - 60_000);
    const user = await platformUser({
      email: `mfa-audit-${suffix}@platform.test`,
      password: 'Correct-MFA-Password!',
      mfaEnabled: true,
      mfaSecretEnc: encryptSecret(secret),
      failedLoginCount: 3,
      lockedUntil: expiredLock,
    });

    const passwordResponse = await app.inject({
      method: 'POST',
      url: '/v1/platform/auth/login',
      headers: { 'x-forwarded-for': '203.0.113.111', 'user-agent': `platform-mfa-password-${suffix}` },
      payload: { email: user.email, password: 'Correct-MFA-Password!' },
    });
    expect(passwordResponse.statusCode).toBe(200);
    const mfaToken = passwordResponse.json().mfaToken as string;
    const afterPassword = await platformDb.platformUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterPassword.failedLoginCount).toBe(3);
    expect(afterPassword.lockedUntil?.toISOString()).toBe(expiredLock.toISOString());
    expect(afterPassword.lastLoginAt).toBeNull();

    const failedResponse = await app.inject({
      method: 'POST',
      url: '/v1/platform/auth/mfa/verify',
      headers: { authorization: `Bearer ${mfaToken}`, 'x-forwarded-for': '203.0.113.112', 'user-agent': `platform-mfa-failed-${suffix}` },
      payload: { code: 'xxxxxx' },
    });
    expect(failedResponse.statusCode).toBe(401);
    const afterFailedMfa = await platformDb.platformUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterFailedMfa.failedLoginCount).toBe(3);
    expect(afterFailedMfa.lockedUntil?.toISOString()).toBe(expiredLock.toISOString());
    expect(afterFailedMfa.lastLoginAt).toBeNull();

    const successResponse = await app.inject({
      method: 'POST',
      url: '/v1/platform/auth/mfa/verify',
      headers: { authorization: `Bearer ${mfaToken}`, 'x-forwarded-for': '203.0.113.113', 'user-agent': `platform-mfa-success-${suffix}` },
      payload: { code: generateTotp(secret) },
    });
    expect(successResponse.statusCode).toBe(200);
    expect(successResponse.json()).not.toHaveProperty('token');
    expect(successResponse.json().csrfToken).toEqual(expect.any(String));
    expect(successResponse.json().user.lastLoginAt).toEqual(expect.any(String));
    const afterSuccessfulMfa = await platformDb.platformUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterSuccessfulMfa.failedLoginCount).toBe(0);
    expect(afterSuccessfulMfa.lockedUntil).toBeNull();
    expect(afterSuccessfulMfa.lastLoginAt).not.toBeNull();

    const events = await platformDb.platformAuditEvent.findMany({
      where: { platformUserId: user.id, targetId: user.id },
      orderBy: { createdAt: 'asc' },
    });
    const passwordEvent = events.find(event => event.action === 'platform.login.password_verified');
    const failedEvent = events.find(event => event.action === 'platform.login.failed');
    const successEvent = events.find(event => event.action === 'platform.login.success');
    expect(passwordEvent).toMatchObject({
      ipHash: hashV('203.0.113.111'),
      userAgentHash: hashV(`platform-mfa-password-${suffix}`),
      metadata: { mfa: false, mfaRequired: true },
    });
    expect(failedEvent).toMatchObject({
      ipHash: hashV('203.0.113.112'),
      userAgentHash: hashV(`platform-mfa-failed-${suffix}`),
      metadata: { reason: 'bad_mfa' },
    });
    expect(successEvent).toMatchObject({
      ipHash: hashV('203.0.113.113'),
      userAgentHash: hashV(`platform-mfa-success-${suffix}`),
      metadata: { mfa: true },
    });
  });
});

describe('production rate-limit fail-closed policy', () => {
  it('requires a distributed store in production and permits local fallback only outside production', () => {
    expect(() => assertProductionRateLimitStore('production', undefined)).toThrow('distributed store is required in production');
    expect(() => assertProductionRateLimitStore('development', undefined)).not.toThrow();
    expect(skipRateLimitStoreErrors('production')).toBe(false);
    expect(skipRateLimitStoreErrors('development')).toBe(true);
  });

  it('rejects privileged platform authentication when the configured store errors', async () => {
    let handlerCalled = false;
    class FailingStore {
      incr(_key: string, callback: (error: Error | null, result?: { current: number; ttl: number }) => void) {
        callback(new Error('synthetic distributed rate-limit store outage'));
      }
      child() { return this; }
    }

    const isolated = Fastify({ logger: false });
    await isolated.register(rateLimit, { global: false, store: FailingStore, skipOnError: true });
    isolated.post('/v1/platform/auth/login', { config: { rateLimit: PLATFORM_AUTH_RATE_LIMIT } }, async () => {
      handlerCalled = true;
      return { authenticated: true };
    });

    const response = await isolated.inject({ method: 'POST', url: '/v1/platform/auth/login' });
    expect(response.statusCode).toBe(500);
    expect(handlerCalled).toBe(false);
    await isolated.close();
  });
});
