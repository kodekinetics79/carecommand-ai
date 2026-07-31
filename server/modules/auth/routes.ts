import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import { db } from '../../lib/db';
import { enterTenantContext } from '../../lib/tenantContext';
import {
  resolveAuthLoginCandidates,
  resolveIngressTenant,
  revokeInactiveRefreshToken,
  type AuthLoginCandidate,
} from '../../lib/tenantIngressResolvers';
import {
  createCsrfToken, createRefreshToken, hashRefreshToken, verifyPassword,
  validatePassword, createResetToken, hashResetToken, generatePasswordHash,
  encryptSecret, decryptSecret,
} from '../../lib/security';
import { generateTotpSecret, verifyTotp, totpAuthUri } from '../../lib/totp';
import { resolvePermissions } from '../../lib/permissions';
import type { Prisma } from '../../generated/prisma/client';

const loginSchema = z.object({
  email: z.string().email().trim().toLowerCase(),
  password: z.string().min(1).max(200),
  tenantSlug: z.string().trim().toLowerCase().min(2).max(80).optional(),
});

const refreshCookieName = 'cc_refresh';
const csrfCookieName = 'cc_csrf';
const refreshCookiePath = '/v1/auth';
const csrfCookiePath = '/';
const refreshTokenTtlSeconds = 60 * 60 * 24 * 30;
const accessTokenTtl = '15m';
const accessTokenTtlMinutes = 15;
const authErrorMessage = 'Session expired. Please sign in again.';
const csrfErrorMessage = 'Invalid request token';
// Identical generic response for invalid creds AND lockout, so probes cannot
// tell whether an account exists or is locked.
const genericAuthError = 'Invalid credentials or account temporarily unavailable.';

function isProduction() {
  return env.NODE_ENV === 'production';
}

// SameSite policy (env.COOKIE_SAMESITE): 'lax' for same-origin; 'none' for a
// cross-site frontend (e.g. Vercel UI + Render API). 'none' requires Secure.
const sameSiteAttr = `SameSite=${env.COOKIE_SAMESITE.charAt(0).toUpperCase()}${env.COOKIE_SAMESITE.slice(1)}`;
function cookieSecure() { return isProduction() || env.COOKIE_SAMESITE === 'none'; }

function cookieFlags(name: string, path: string, httpOnly: boolean, maxAgeSeconds: number, value: string) {
  const attributes = [
    `${name}=${encodeURIComponent(value)}`,
    `Max-Age=${maxAgeSeconds}`,
    httpOnly ? 'HttpOnly' : undefined,
    `Path=${path}`,
    sameSiteAttr,
    cookieSecure() ? 'Secure' : undefined,
  ].filter(Boolean);
  return attributes.join('; ');
}

function setAuthCookies(reply: FastifyReply, refreshToken: string, csrfToken: string) {
  reply.raw.setHeader('Set-Cookie', [
    cookieFlags(refreshCookieName, refreshCookiePath, true, refreshTokenTtlSeconds, refreshToken),
    cookieFlags(csrfCookieName, csrfCookiePath, false, refreshTokenTtlSeconds, csrfToken),
  ]);
}

function setCsrfCookie(reply: FastifyReply, csrfToken: string) {
  reply.header('Cache-Control', 'no-store');
  reply.raw.setHeader('Set-Cookie', cookieFlags(csrfCookieName, csrfCookiePath, false, refreshTokenTtlSeconds, csrfToken));
}

function clearAuthCookies(reply: FastifyReply) {
  reply.raw.setHeader('Set-Cookie', [
    `${refreshCookieName}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Path=${refreshCookiePath}; ${sameSiteAttr}${cookieSecure() ? '; Secure' : ''}`,
    `${csrfCookieName}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=${csrfCookiePath}; ${sameSiteAttr}${cookieSecure() ? '; Secure' : ''}`,
  ]);
}

function readCookieValue(request: FastifyRequest, cookieName: string) {
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return null;
  const cookie = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`));
  if (!cookie) return null;
  return decodeURIComponent(cookie.slice(cookieName.length + 1));
}

function readCsrfHeader(request: FastifyRequest) {
  const header = request.headers['x-csrf-token'];
  return Array.isArray(header) ? header[0] : header;
}

function verifyCsrf(request: FastifyRequest) {
  const cookieToken = readCookieValue(request, csrfCookieName);
  const headerToken = readCsrfHeader(request);
  if (!cookieToken || !headerToken) return false;
  const cookieBuffer = Buffer.from(cookieToken);
  const headerBuffer = Buffer.from(headerToken);
  if (cookieBuffer.length !== headerBuffer.length) return false;
  return timingSafeEqual(cookieBuffer, headerBuffer);
}

type SessionUserShape = { id: string; tenantId: string; role: string; branchId: string | null };
type SessionResolvedUser = NonNullable<Awaited<ReturnType<typeof resolveSessionUser>>>;
type LoginUser = AuthLoginCandidate;

function tenantBlocksSessions(status: string) {
  return status !== 'active';
}

async function tenantPolicy(tenantId: string) {
  return db.tenantSecurityPolicy.findUnique({ where: { tenantId } });
}

async function lockSecurityPolicy(tx: Prisma.TransactionClient, tenantId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`security-policy:${tenantId}`}, 0))`;
}

async function lockAuthUser(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`auth-user:${userId}`}, 0))`;
}

// Access-token TTL honours the tenant's sessionTimeoutMinutes (clamped), while
// the secure 30-day refresh token is unchanged.
function accessTtlSeconds(sessionTimeoutMinutes?: number | null) {
  const minutes = Math.min(Math.max(sessionTimeoutMinutes ?? accessTokenTtlMinutes, 5), 1440);
  return minutes * 60;
}

function buildSession(app: FastifyInstance, user: SessionUserShape, ttlSeconds: number, revokedAt?: Date | null) {
  const sessionIssuedAtMs = Math.max(Date.now(), (revokedAt?.getTime() ?? 0) + 1);
  return app.jwt.sign(
    { userId: user.id, tenantId: user.tenantId, role: user.role, branchId: user.branchId ?? undefined, type: 'access', sessionIssuedAtMs },
    { expiresIn: ttlSeconds },
  );
}

function buildMfaToken(
  app: FastifyInstance,
  user: Pick<SessionUserShape, 'id' | 'tenantId'>,
  type: 'mfa-challenge' | 'mfa-setup',
) {
  return app.jwt.sign({
    userId: user.id,
    tenantId: user.tenantId,
    type,
    challengeId: randomUUID(),
    challengeIssuedAtMs: Date.now(),
  }, { expiresIn: type === 'mfa-challenge' ? '5m' : '10m' });
}

async function issueSession(
  app: FastifyInstance,
  user: SessionUserShape,
  ttlSeconds: number,
  revokedAt?: Date | null,
  tx?: Prisma.TransactionClient,
) {
  const client = tx ?? db;
  if (tx) await lockAuthUser(tx, user.id);
  const userRevocation = await client.auditEvent.findFirst({
    where: { tenantId: user.tenantId, action: 'controlPlane.session.revoked', resource: 'session', resourceId: user.id },
    orderBy: { occurredAt: 'desc' },
    select: { occurredAt: true },
  });
  const effectiveRevocation = userRevocation && (!revokedAt || userRevocation.occurredAt > revokedAt)
    ? userRevocation.occurredAt
    : revokedAt;
  const refreshToken = createRefreshToken();
  const csrfToken = createCsrfToken();
  const refreshTokenHash = hashRefreshToken(refreshToken);
  const refreshTokenExpiresAt = new Date(Date.now() + 1000 * refreshTokenTtlSeconds);
  await client.user.update({
    where: { id: user.id },
    data: { refreshTokenHash, refreshTokenExpiresAt, lastLoginAt: new Date(), failedLoginCount: 0, lockedUntil: null },
  });
  return { accessToken: buildSession(app, user, ttlSeconds, effectiveRevocation), refreshToken, csrfToken };
}

async function resolveSessionUser(userId: string) {
  return db.user.findFirst({
    where: { id: userId, active: true },
    include: { tenant: { select: { id: true, name: true, slug: true, status: true } }, branch: { select: { id: true, name: true, location: true } } },
  });
}

function serializeUser(user: SessionResolvedUser | LoginUser) {
  return {
    id: user.id, email: user.email, displayName: user.displayName, role: user.role,
    branchId: user.branchId, branch: user.branch,
    tenant: { id: user.tenant.id, name: user.tenant.name, slug: user.tenant.slug },
    active: user.active,
    mfaEnabled: user.mfaEnabled,
  };
}

async function loginCandidates(email: string, tenantSlug?: string): Promise<LoginUser[]> {
  return resolveAuthLoginCandidates(email, tenantSlug);
}

async function auditAuth(
  request: FastifyRequest,
  tenantId: string,
  userId: string | null,
  action: string,
  metadata?: Record<string, unknown>,
  tx?: Prisma.TransactionClient,
) {
  const client = tx ?? db;
  await client.auditEvent.create({
    data: {
      tenantId, actorUserId: userId ?? undefined, action, resource: 'session',
      requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
      metadata: metadata as never,
    },
  });
}

export const authRoutes: FastifyPluginAsync = async app => {
  // The real-backend browser certification intentionally performs more than
  // ten sequential synthetic role logins from one loopback IP. Production
  // retains the strict limit; only the explicit E2E harness receives headroom.
  const rateLogin = { config: { rateLimit: { max: env.E2E_TEST_MODE ? 100 : 10, timeWindow: '1 minute' } } };
  const rateSensitive = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

  app.post('/dev-token', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (_request, reply) => {
    if (env.NODE_ENV === 'production' || !env.DEV_USER_ID || !env.DEV_TENANT_ID) {
      return reply.code(404).send({ message: 'Not found' });
    }
    return {
      token: app.jwt.sign({ userId: env.DEV_USER_ID, tenantId: env.DEV_TENANT_ID, role: 'OWNER', type: 'access' }, { expiresIn: accessTokenTtl }),
    };
  });

  // The SPA may be hosted on a different origin from the API. JavaScript on
  // that origin cannot read an API-domain CSRF cookie, so expose the matching
  // double-submit value through an allowlisted CORS response and keep it out of
  // persistent browser storage. This endpoint never exposes session state.
  app.get('/csrf', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (_request, reply) => {
    const csrfToken = createCsrfToken();
    setCsrfCookie(reply, csrfToken);
    return { csrfToken };
  });

  // ===== Login (lockout + expiry + MFA gating) =============================
  app.post('/login', rateLogin, async (request, reply) => {
    const input = loginSchema.parse(request.body);
    const now = new Date();
    const candidates = await loginCandidates(input.email, input.tenantSlug);

    // Do not reveal duplicate workspace membership to an unauthenticated email
    // probe. Only a caller who has supplied a valid password for at least one of
    // the duplicate accounts receives the neutral tenant-selector challenge;
    // tenant names and slugs are never enumerated by this response.
    if (!input.tenantSlug && candidates.length > 1) {
      const passwordMatches = await Promise.all(candidates.map(candidate =>
        candidate.passwordHash ? verifyPassword(input.password, candidate.passwordHash) : Promise.resolve(false),
      ));
      if (!passwordMatches.some(Boolean)) throw app.httpErrors.unauthorized(genericAuthError);
      return reply.code(409).send({
        status: 'tenant_required',
        message: 'This email is linked to more than one workspace. Enter your clinic workspace identifier.',
      });
    }

    const user = candidates[0] ?? null;
    const passwordOk = Boolean(user && user.passwordHash && await verifyPassword(input.password, user.passwordHash));

    // A tenant context can be activated only after the bounded credential
    // resolver identifies a candidate. Inactive tenants fail before scoped DB
    // work because the RLS context validator intentionally accepts only active
    // tenants.
    if (user && tenantBlocksSessions(user.tenant.status)) {
      if (passwordOk) {
        return reply.code(403).send({ status: 'suspended_tenant', message: 'This account is suspended. Please contact support.' });
      }
      throw app.httpErrors.unauthorized(genericAuthError);
    }
    if (user) {
      enterTenantContext({
        tenantId: user.tenantId,
        actorId: user.id,
        actorRole: user.role,
        source: 'request',
        requestId: request.id,
      });
    }
    const policy = user ? await tenantPolicy(user.tenantId) : null;

    // Locked account → generic error (no existence/lock leak), still audited.
    if (user && user.lockedUntil && user.lockedUntil > now) {
      await auditAuth(request, user.tenantId, user.id, 'auth.login.failed', { reason: 'locked' });
      throw app.httpErrors.unauthorized(genericAuthError);
    }

    if (!user || !passwordOk) {
      if (user) {
        const lockoutEnabled = policy?.failedLoginLockout ?? false;
        await db.$transaction(async tx => {
          await lockAuthUser(tx, user.id);
          const fresh = await tx.user.findUnique({
            where: { id: user.id },
            select: { failedLoginCount: true, lockedUntil: true },
          });
          if (!fresh) return;
          if (fresh.lockedUntil && fresh.lockedUntil > now) {
            await auditAuth(request, user.tenantId, user.id, 'auth.login.failed', { reason: 'locked' }, tx);
            return;
          }
          const nextCount = fresh.failedLoginCount + 1;
          const shouldLock = lockoutEnabled && nextCount >= env.AUTH_LOCKOUT_THRESHOLD;
          await tx.user.update({
            where: { id: user.id },
            data: shouldLock
              ? { failedLoginCount: 0, lockedUntil: new Date(now.getTime() + env.AUTH_LOCKOUT_DURATION_MINUTES * 60000) }
              : { failedLoginCount: nextCount },
          });
          await auditAuth(request, user.tenantId, user.id, 'auth.login.failed', { reason: 'invalid-credentials', attempt: nextCount }, tx);
          if (shouldLock) {
            await auditAuth(request, user.tenantId, user.id, 'auth.login.lockout', { threshold: env.AUTH_LOCKOUT_THRESHOLD, durationMinutes: env.AUTH_LOCKOUT_DURATION_MINUTES }, tx);
          }
        });
      }
      throw app.httpErrors.unauthorized(genericAuthError);
    }

    // Password expiry → require reset (no session issued).
    if (policy?.passwordExpiryDays && policy.passwordExpiryDays > 0 && user.passwordChangedAt) {
      const expiresAt = new Date(user.passwordChangedAt.getTime() + policy.passwordExpiryDays * 86400000);
      if (expiresAt < now) {
        await db.$transaction(async tx => {
          await lockAuthUser(tx, user.id);
          await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
          await auditAuth(request, user.tenantId, user.id, 'auth.password.expired', undefined, tx);
        });
        return reply.send({ status: 'password_expired', message: 'Your password has expired. Please reset it before signing in.' });
      }
    }

    // MFA challenge (user has verified MFA).
    if (user.mfaEnabled) {
      const mfaToken = await db.$transaction(async tx => {
        await lockAuthUser(tx, user.id);
        const fresh = await tx.user.findUnique({ where: { id: user.id }, select: { passwordHash: true, lockedUntil: true } });
        if ((fresh?.lockedUntil && fresh.lockedUntil > new Date())
          || !fresh?.passwordHash || !(await verifyPassword(input.password, fresh.passwordHash))) {
          throw app.httpErrors.unauthorized(genericAuthError);
        }
        await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
        await auditAuth(request, user.tenantId, user.id, 'auth.login.mfaChallenge', undefined, tx);
        return buildMfaToken(app, user, 'mfa-challenge');
      });
      return reply.send({ status: 'mfa_required', mfaToken });
    }
    // MFA required by policy but not yet set up.
    if (policy?.requireMfa && !user.mfaEnabled) {
      const mfaToken = await db.$transaction(async tx => {
        await lockAuthUser(tx, user.id);
        const fresh = await tx.user.findUnique({ where: { id: user.id }, select: { passwordHash: true, lockedUntil: true } });
        if ((fresh?.lockedUntil && fresh.lockedUntil > new Date())
          || !fresh?.passwordHash || !(await verifyPassword(input.password, fresh.passwordHash))) {
          throw app.httpErrors.unauthorized(genericAuthError);
        }
        await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
        await auditAuth(request, user.tenantId, user.id, 'auth.login.mfaSetupRequired', undefined, tx);
        return buildMfaToken(app, user, 'mfa-setup');
      });
      return reply.send({ status: 'mfa_setup_required', mfaToken });
    }

    const loginResult = await db.$transaction(async tx => {
      await lockSecurityPolicy(tx, user.tenantId);
      const freshPolicy = await tx.tenantSecurityPolicy.findUnique({ where: { tenantId: user.tenantId } });
      await lockAuthUser(tx, user.id);
      const freshUser = await tx.user.findUnique({ where: { id: user.id }, select: { mfaEnabled: true, passwordHash: true, lockedUntil: true } });
      if ((freshUser?.lockedUntil && freshUser.lockedUntil > new Date())
        || !freshUser?.passwordHash || !(await verifyPassword(input.password, freshUser.passwordHash))) {
        throw app.httpErrors.unauthorized(genericAuthError);
      }
      if (freshUser.mfaEnabled) {
        await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
        await auditAuth(request, user.tenantId, user.id, 'auth.login.mfaChallenge', undefined, tx);
        return { kind: 'mfa_challenge' as const, mfaToken: buildMfaToken(app, user, 'mfa-challenge') };
      }
      if (freshPolicy?.requireMfa) {
        await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
        await auditAuth(request, user.tenantId, user.id, 'auth.login.mfaSetupRequired', undefined, tx);
        return { kind: 'mfa_setup' as const, mfaToken: buildMfaToken(app, user, 'mfa-setup') };
      }
      const issued = await issueSession(app, user, accessTtlSeconds(freshPolicy?.sessionTimeoutMinutes), freshPolicy?.sessionsRevokedAt, tx);
      await auditAuth(request, user.tenantId, user.id, 'auth.login.success', undefined, tx);
      return { kind: 'session' as const, session: issued };
    });
    if (loginResult.kind === 'mfa_challenge') {
      return reply.send({ status: 'mfa_required', mfaToken: loginResult.mfaToken });
    }
    if (loginResult.kind === 'mfa_setup') {
      return reply.send({ status: 'mfa_setup_required', mfaToken: loginResult.mfaToken });
    }
    setAuthCookies(reply, loginResult.session.refreshToken, loginResult.session.csrfToken);
    return { accessToken: loginResult.session.accessToken, csrfToken: loginResult.session.csrfToken, user: serializeUser(user) };
  });

  // ===== Refresh / logout / me / session-info =============================
  app.post('/refresh', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!verifyCsrf(request)) throw app.httpErrors.unauthorized(csrfErrorMessage);
    const refreshToken = readCookieValue(request, refreshCookieName);
    if (!refreshToken) throw app.httpErrors.unauthorized(authErrorMessage);
    const refreshTokenHash = hashRefreshToken(refreshToken);
    const resolved = await resolveIngressTenant('refresh_token_hash', refreshTokenHash);
    if (!resolved) {
      const revoked = await revokeInactiveRefreshToken(refreshTokenHash);
      clearAuthCookies(reply);
      if (revoked) {
        return reply.code(403).send({ status: 'suspended_tenant', message: 'This account is suspended. Please contact support.' });
      }
      return reply.code(401).send({ statusCode: 401, error: 'Unauthorized', message: authErrorMessage });
    }
    enterTenantContext({
      tenantId: resolved.tenantId,
      actorId: resolved.resourceId,
      actorRole: 'SESSION_REFRESH',
      source: 'request',
      requestId: request.id,
    });
    const refreshResult = await db.$transaction(async tx => {
      // Share the policy lock with every MFA-policy writer, then serialize on
      // the refresh-token owner. A policy enable and a refresh can therefore
      // never interleave to mint a post-revocation session from stale state.
      await lockSecurityPolicy(tx, resolved.tenantId);
      await lockAuthUser(tx, resolved.resourceId);
      const user = await tx.user.findFirst({
        where: { id: resolved.resourceId, refreshTokenHash, refreshTokenExpiresAt: { gt: new Date() }, active: true },
        include: { tenant: { select: { id: true, name: true, slug: true, status: true } }, branch: { select: { id: true, name: true, location: true } } },
      });
      if (!user) throw app.httpErrors.unauthorized(authErrorMessage);
      if (tenantBlocksSessions(user.tenant.status)) {
        await tx.user.update({ where: { id: user.id }, data: { refreshTokenHash: null, refreshTokenExpiresAt: null } });
        await auditAuth(request, user.tenantId, user.id, 'auth.refresh.denied', { reason: `${user.tenant.status}_tenant` }, tx);
        return { kind: 'suspended' as const };
      }
      const policy = await tx.tenantSecurityPolicy.findUnique({ where: { tenantId: user.tenantId } });
      if (policy?.requireMfa && !user.mfaEnabled) {
        await tx.user.update({ where: { id: user.id }, data: { refreshTokenHash: null, refreshTokenExpiresAt: null } });
        await auditAuth(request, user.tenantId, user.id, 'auth.refresh.denied', { reason: 'mfa_policy_enrollment_required' }, tx);
        return { kind: 'mfa_setup' as const, mfaToken: buildMfaToken(app, user, 'mfa-setup') };
      }
      const issued = await issueSession(app, user, accessTtlSeconds(policy?.sessionTimeoutMinutes), policy?.sessionsRevokedAt, tx);
      await auditAuth(request, user.tenantId, user.id, 'auth.refresh.success', undefined, tx);
      return { kind: 'session' as const, user, session: issued };
    });
    if (refreshResult.kind === 'suspended') {
      clearAuthCookies(reply);
      return reply.code(403).send({ status: 'suspended_tenant', message: 'This account is suspended. Please contact support.' });
    }
    if (refreshResult.kind === 'mfa_setup') {
      clearAuthCookies(reply);
      return reply.code(403).send({ status: 'mfa_setup_required', message: 'Multi-factor authentication enrollment is required.', mfaToken: refreshResult.mfaToken });
    }
    setAuthCookies(reply, refreshResult.session.refreshToken, refreshResult.session.csrfToken);
    return { accessToken: refreshResult.session.accessToken, csrfToken: refreshResult.session.csrfToken, user: serializeUser(refreshResult.user) };
  });

  app.post('/logout', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!verifyCsrf(request)) { clearAuthCookies(reply); return reply.code(204).send(); }
    const refreshToken = readCookieValue(request, refreshCookieName);
    if (refreshToken) {
      const refreshTokenHash = hashRefreshToken(refreshToken);
      const resolved = await resolveIngressTenant('refresh_token_hash', refreshTokenHash);
      if (resolved) {
        enterTenantContext({
          tenantId: resolved.tenantId,
          actorId: resolved.resourceId,
          actorRole: 'SESSION_LOGOUT',
          source: 'request',
          requestId: request.id,
        });
        const user = await db.user.findFirst({ where: { id: resolved.resourceId, refreshTokenHash }, select: { id: true, tenantId: true } });
        if (user) {
          await db.$transaction(async tx => {
            await lockAuthUser(tx, resolved.resourceId);
            const revoked = await tx.user.updateMany({ where: { id: resolved.resourceId, refreshTokenHash }, data: { refreshTokenHash: null, refreshTokenExpiresAt: null } });
            if (revoked.count === 1) {
              await auditAuth(request, user.tenantId, user.id, 'auth.logout', { reason: 'user-initiated' }, tx);
            }
          });
        }
      }
    }
    clearAuthCookies(reply);
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: app.authenticate }, async request => {
    const user = await resolveSessionUser(request.auth.userId);
    if (!user) throw app.httpErrors.unauthorized(authErrorMessage);
    const permissions = [...await resolvePermissions(user.tenantId, user.role)];
    return {
      user: { ...serializeUser(user), permissions },
      access: { tenantId: user.tenantId, branchId: user.branchId, role: user.role, permissions },
    };
  });

  app.get('/session-info', { preHandler: app.authenticate }, async request => {
    const policy = await tenantPolicy(request.auth.tenantId);
    return {
      accessTokenTtlMinutes: Math.round(accessTtlSeconds(policy?.sessionTimeoutMinutes) / 60),
      refreshTokenTtlDays: Math.round(refreshTokenTtlSeconds / 86400),
      csrfEnabled: true, cookiePath: refreshCookiePath, csrfCookiePath, sameSite: env.COOKIE_SAMESITE, secure: cookieSecure(),
      httpOnlyRefreshCookie: true, devTokenEnabled: env.NODE_ENV !== 'production', productionHttpsRequired: isProduction(),
      rbacEnabled: true, auditLoggingEnabled: true,
      accountLockoutEnabled: policy?.failedLoginLockout ?? false,
      requireMfa: policy?.requireMfa ?? false,
    };
  });

  // ===== Password reset ===================================================
  app.post('/password-reset/request', rateSensitive, async request => {
    const { email } = z.object({ email: z.string().email().trim().toLowerCase() }).parse(request.body);
    // Always return a generic response (no account-existence leak).
    const generic = { status: 'ok', message: 'If an account exists for that email, a password reset has been initiated.' } as Record<string, unknown>;
    const candidates = await resolveAuthLoginCandidates(email);
    // Password-reset URLs do not currently carry a workspace selector. Fail
    // closed for an ambiguous multi-workspace email instead of resetting an
    // arbitrary account.
    if (candidates.length !== 1 || tenantBlocksSessions(candidates[0].tenant.status)) return generic;
    const candidate = candidates[0];
    enterTenantContext({
      tenantId: candidate.tenantId,
      actorId: candidate.id,
      actorRole: 'PASSWORD_RESET',
      source: 'request',
      requestId: request.id,
    });
    const user = await db.user.findFirst({ where: { id: candidate.id, email, active: true } });
    if (!user) return generic;

    const rawToken = createResetToken();
    const tokenHash = hashResetToken(rawToken);
    const expiresAt = new Date(Date.now() + env.PASSWORD_RESET_TTL_MINUTES * 60000);
    // Invalidate any prior unused tokens, issue the replacement, and append its
    // mandatory receipt as one DB commit. If evidence persistence fails, no
    // usable reset credential is created and the previous token remains valid.
    await db.$transaction(async tx => {
      await lockAuthUser(tx, user.id);
      await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
      await tx.passwordResetToken.create({ data: { tenantId: user.tenantId, userId: user.id, tokenHash, expiresAt } });
      await auditAuth(request, user.tenantId, user.id, 'auth.password.reset.requested', { ttlMinutes: env.PASSWORD_RESET_TTL_MINUTES }, tx);
    });

    // No email provider is integrated. In non-production we return the token so
    // the flow is testable; in production the raw token is NEVER exposed.
    if (!isProduction()) {
      request.log.info({ userId: user.id }, 'password reset token issued (dev-only echo)');
      return { ...generic, devToken: rawToken, emailDelivered: false, note: 'Dev mode: token returned for testing only. No email provider integrated.' };
    }
    return generic;
  });

  app.post('/password-reset/confirm', rateSensitive, async (request, reply) => {
    const { token, newPassword } = z.object({ token: z.string().min(10).max(200), newPassword: z.string().min(1).max(200) }).parse(request.body);
    const policyCheck = validatePassword(newPassword);
    if (!policyCheck.ok) throw app.httpErrors.badRequest(policyCheck.message ?? 'Password does not meet policy.');

    const tokenHash = hashResetToken(token);
    const passwordHash = await generatePasswordHash(newPassword);
    const userAgentHeader = request.headers['user-agent'];
    const userAgent = (Array.isArray(userAgentHeader) ? userAgentHeader[0] : userAgentHeader) ?? '';
    const rows = await db.$queryRaw<Array<{ consumed: boolean }>>`
      SELECT public.app_consume_password_reset(
        ${tokenHash},
        ${passwordHash},
        ${request.id.slice(0, 200)},
        ${request.ip.slice(0, 128)},
        ${userAgent.slice(0, 1000)}
      ) AS consumed
    `;
    if (rows[0]?.consumed !== true) {
      throw app.httpErrors.badRequest('This reset link is invalid or has expired.');
    }
    return reply.send({ status: 'ok', message: 'Your password has been reset. Please sign in.' });
  });

  // ===== MFA (TOTP) =======================================================
  // Manual token resolution so these endpoints accept a full session token OR a
  // short-lived login-flow mfa token (setup/challenge).
  type MfaActor = {
    userId: string;
    tenantId: string;
    type: string;
    challengeId?: string;
    challengeIssuedAtMs?: number;
  };

  async function resolveMfaActor(request: FastifyRequest): Promise<MfaActor> {
    const payload = await request.jwtVerify<MfaActor>();
    const actor = {
      userId: payload.userId,
      tenantId: payload.tenantId,
      type: payload.type ?? 'access',
      challengeId: payload.challengeId,
      challengeIssuedAtMs: payload.challengeIssuedAtMs,
    };
    enterTenantContext({
      tenantId: actor.tenantId,
      actorId: actor.userId,
      actorRole: actor.type === 'access' ? 'AUTHENTICATED_USER' : 'MFA_CHALLENGE',
      source: 'request',
      requestId: request.id,
    });
    if (actor.type === 'mfa-challenge' || actor.type === 'mfa-setup') {
      if (!actor.challengeId || !Number.isFinite(actor.challengeIssuedAtMs)) {
        throw app.httpErrors.unauthorized('This MFA challenge is invalid or expired.');
      }
      const current = await db.user.findFirst({
        where: { id: actor.userId, tenantId: actor.tenantId, active: true },
        select: { passwordChangedAt: true },
      });
      if (!current || (current.passwordChangedAt && actor.challengeIssuedAtMs! < current.passwordChangedAt.getTime())) {
        throw app.httpErrors.unauthorized('This MFA challenge is invalid or expired.');
      }
    }
    return actor;
  }

  async function consumeMfaChallenge(tx: Prisma.TransactionClient, request: FastifyRequest, actor: MfaActor) {
    if (actor.type !== 'mfa-challenge' && actor.type !== 'mfa-setup') return;
    if (!actor.challengeId) throw app.httpErrors.unauthorized('This MFA challenge is invalid or expired.');
    const current = await tx.user.findFirst({
      where: { id: actor.userId, tenantId: actor.tenantId, active: true },
      select: { passwordChangedAt: true },
    });
    if (!current || (current.passwordChangedAt && actor.challengeIssuedAtMs! < current.passwordChangedAt.getTime())) {
      throw app.httpErrors.unauthorized('This MFA challenge is invalid or expired.');
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa-challenge:${actor.challengeId}`}, 0))`;
    const consumed = await tx.auditEvent.findFirst({
      where: {
        tenantId: actor.tenantId,
        action: 'auth.mfa.challenge.consumed',
        resource: 'mfaChallenge',
        resourceId: actor.challengeId,
      },
      select: { id: true },
    });
    if (consumed) throw app.httpErrors.unauthorized('This MFA challenge has already been used.');
    await tx.auditEvent.create({
      data: {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: 'auth.mfa.challenge.consumed',
        resource: 'mfaChallenge',
        resourceId: actor.challengeId,
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
      },
    });
  }

  app.get('/mfa/status', async request => {
    const actor = await resolveMfaActor(request);
    const [user, policy] = await Promise.all([
      db.user.findFirst({ where: { id: actor.userId, active: true }, select: { mfaEnabled: true, mfaEnrolledAt: true } }),
      tenantPolicy(actor.tenantId),
    ]);
    if (!user) throw app.httpErrors.unauthorized(authErrorMessage);
    return { enabled: user.mfaEnabled, enrolledAt: user.mfaEnrolledAt?.toISOString() ?? null, requireMfa: policy?.requireMfa ?? false };
  });

  app.post('/mfa/setup', rateSensitive, async request => {
    const actor = await resolveMfaActor(request);
    if (!['access', 'mfa-setup'].includes(actor.type)) throw app.httpErrors.unauthorized('A valid session is required to set up MFA.');
    const user = await db.user.findFirst({ where: { id: actor.userId, active: true }, select: { id: true, email: true, mfaEnabled: true } });
    if (!user) throw app.httpErrors.unauthorized(authErrorMessage);
    if (user.mfaEnabled) throw app.httpErrors.conflict('MFA is already enabled. Disable it first to re-enroll.');

    const secret = generateTotpSecret();
    await db.$transaction(async tx => {
      await lockAuthUser(tx, user.id);
      if (actor.type === 'mfa-setup') {
        const current = await tx.user.findUnique({ where: { id: user.id }, select: { passwordChangedAt: true } });
        if (!current || (current.passwordChangedAt && actor.challengeIssuedAtMs! < current.passwordChangedAt.getTime())) {
          throw app.httpErrors.unauthorized('This MFA challenge is invalid or expired.');
        }
      }
      await tx.user.update({ where: { id: user.id }, data: { mfaSecretEnc: encryptSecret(secret), mfaEnabled: false } });
      await auditAuth(request, actor.tenantId, user.id, 'auth.mfa.setup', undefined, tx);
    });
    // Secret + URI are shown once to the user for authenticator enrollment.
    return { secret, otpauthUri: totpAuthUri(secret, user.email), enabled: false };
  });

  app.post('/mfa/verify', rateSensitive, async (request, reply) => {
    const { code } = z.object({ code: z.string().min(6).max(10) }).parse(request.body);
    const actor = await resolveMfaActor(request);
    const user = await db.user.findFirst({
      where: { id: actor.userId, active: true },
      include: { tenant: { select: { id: true, name: true, slug: true, status: true } }, branch: { select: { id: true, name: true, location: true } } },
    });
    if (!user || !user.mfaSecretEnc) throw app.httpErrors.badRequest('MFA is not set up for this account.');
    if (tenantBlocksSessions(user.tenant.status)) throw app.httpErrors.forbidden('suspended_tenant');
    const secret = decryptSecret(user.mfaSecretEnc);
    if (!secret || !verifyTotp(secret, code)) {
      await auditAuth(request, actor.tenantId, user.id, 'auth.mfa.verify.failed');
      throw app.httpErrors.unauthorized('Invalid verification code.');
    }

    // First successful verify enables MFA. State, session rotation, and every
    // mandatory evidence row are committed together, so an audit outage cannot
    // leave MFA or a login session partially enabled.
    const justEnabled = !user.mfaEnabled;
    const enrolledAt = justEnabled ? new Date() : user.mfaEnrolledAt;

    // Login-flow tokens complete the sign-in by issuing a real session.
    if (actor.type === 'mfa-challenge' || actor.type === 'mfa-setup') {
      const session = await db.$transaction(async tx => {
        await lockSecurityPolicy(tx, user.tenantId);
        await lockAuthUser(tx, user.id);
        await consumeMfaChallenge(tx, request, actor);
        const policy = await tx.tenantSecurityPolicy.findUnique({ where: { tenantId: user.tenantId } });
        if (justEnabled) {
          await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: true, mfaEnrolledAt: enrolledAt } });
          await auditAuth(request, actor.tenantId, user.id, 'auth.mfa.enabled', undefined, tx);
        } else {
          await auditAuth(request, actor.tenantId, user.id, 'auth.mfa.verify.success', undefined, tx);
        }
        const issued = await issueSession(app, user, accessTtlSeconds(policy?.sessionTimeoutMinutes), policy?.sessionsRevokedAt, tx);
        await auditAuth(request, user.tenantId, user.id, 'auth.login.success', { mfa: true }, tx);
        return issued;
      });
      setAuthCookies(reply, session.refreshToken, session.csrfToken);
      return {
        status: 'ok', accessToken: session.accessToken, csrfToken: session.csrfToken,
        user: serializeUser({ ...user, mfaEnabled: true, mfaEnrolledAt: enrolledAt }),
      };
    }
    await db.$transaction(async tx => {
      await lockAuthUser(tx, user.id);
      if (justEnabled) {
        await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: true, mfaEnrolledAt: enrolledAt } });
        await auditAuth(request, actor.tenantId, user.id, 'auth.mfa.enabled', undefined, tx);
      } else {
        await auditAuth(request, actor.tenantId, user.id, 'auth.mfa.verify.success', undefined, tx);
      }
    });
    return { status: 'ok', enabled: true };
  });

  app.post('/mfa/disable', { preHandler: app.authenticate, ...rateSensitive }, async request => {
    const { password } = z.object({ password: z.string().min(1).max(200) }).parse(request.body);
    const session = await request.jwtVerify<{
      userId: string;
      tenantId: string;
      type?: string;
      iat?: number;
      sessionIssuedAtMs?: number;
    }>();
    if (session.type && session.type !== 'access') throw app.httpErrors.unauthorized(authErrorMessage);
    const sessionIssuedAtMs = Number.isFinite(session.sessionIssuedAtMs)
      ? session.sessionIssuedAtMs!
      : Number.isFinite(session.iat) ? session.iat! * 1000 : 0;
    await db.$transaction(async tx => {
      // Password verification belongs behind the same policy -> user fences as
      // the mutation. A reset can otherwise replace the credential after a
      // stale verification and before MFA is disabled.
      await lockSecurityPolicy(tx, request.auth.tenantId);
      await lockAuthUser(tx, request.auth.userId);
      const policy = await tx.tenantSecurityPolicy.findUnique({ where: { tenantId: request.auth.tenantId } });
      if (policy?.requireMfa) {
        throw app.httpErrors.conflict('MFA is required by your organization and cannot be disabled.');
      }
      const user = await tx.user.findFirst({
        where: { id: request.auth.userId, tenantId: request.auth.tenantId, active: true, tenant: { status: 'active' } },
        select: { id: true, passwordHash: true },
      });
      if (!user) throw app.httpErrors.unauthorized(authErrorMessage);

      const latestRevocation = await tx.auditEvent.findFirst({
        where: {
          tenantId: request.auth.tenantId,
          action: 'controlPlane.session.revoked',
          resource: 'session',
          resourceId: user.id,
        },
        orderBy: { occurredAt: 'desc' },
        select: { occurredAt: true },
      });
      const tenantRevokedAtMs = policy?.sessionsRevokedAt?.getTime() ?? 0;
      const userRevokedAtMs = latestRevocation?.occurredAt.getTime() ?? 0;
      if (session.userId !== user.id || session.tenantId !== request.auth.tenantId
          || sessionIssuedAtMs <= Math.max(tenantRevokedAtMs, userRevokedAtMs)) {
        throw app.httpErrors.unauthorized('session_revoked');
      }
      if (!user.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
        throw app.httpErrors.unauthorized('Password confirmation failed.');
      }
      await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: false, mfaSecretEnc: null, mfaEnrolledAt: null } });
      await auditAuth(request, request.auth.tenantId, user.id, 'auth.mfa.disabled', undefined, tx);
    });
    return { status: 'ok', enabled: false };
  });
};
