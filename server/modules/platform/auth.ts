import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { platformDb } from '../../lib/platformDb';
import { env } from '../../config/env';
import { verifyPassword, encryptSecret, decryptSecret, createCsrfToken } from '../../lib/security';
import { generateTotpSecret, verifyTotp, totpAuthUri } from '../../lib/totp';
import {
  signPlatformToken, signPlatformMfaToken, requirePlatformAccess, platformAuditEvent,
  runPlatformAuditedMutation, attachPlatformActorContext, platformSessionWasLoggedOut,
  platformSessionIdHash, platformRequestToken, setPlatformSessionCookies,
  setPlatformCsrfCookie, clearPlatformSessionCookies, verifyPlatformCsrf, createPlatformAuditEvent,
} from '../../lib/platformAuth';
import { runWithPlatformDatabaseRequest } from '../../lib/platformContextStore';
import type { Prisma } from '../../generated/prisma/client';

// ===========================================================================
// Platform Admin authentication. Separate identity from tenant auth; reuses the
// same password-hash, TOTP, lockout, and audit patterns. Generic error messages
// never reveal whether an email exists.
// ===========================================================================

const INVALID = 'Invalid email or password.';
const INVALID_RESPONSE = { error: 'invalid_credentials', message: INVALID } as const;

// Valid, fixed-cost scrypt material for unknown identities. The plaintext used
// to produce this hash is deliberately not an account credential. Keeping a
// valid hash here ensures the unknown-account path performs the same password
// derivation shape as a real PlatformUser.
export const PLATFORM_LOGIN_DUMMY_HASH = 'scrypt$5f61b7e563732ec9e637bd7918a83f12$585ece13e6d3bcc495ea16877b3c11224a5ebc3d317f689578cd0c40279344a480e2ed0a03532b1182c6793e8f59d66917feaf24ba6d6ab13c8bcf413794e7a0';

export const PLATFORM_AUTH_RATE_LIMIT = { max: 10, timeWindow: '1 minute', skipOnError: false } as const;

type PasswordVerifier = (password: string, storedHash?: string | null) => Promise<boolean>;

export async function verifyPlatformLoginPassword(
  password: string,
  storedHash: string | null | undefined,
  verifier: PasswordVerifier = verifyPassword,
): Promise<boolean> {
  return verifier(password, storedHash ?? PLATFORM_LOGIN_DUMMY_HASH);
}

export const platformAuthRoutes: FastifyPluginAsync = async app => {
  const rateLogin = { config: { rateLimit: PLATFORM_AUTH_RATE_LIMIT } };
  app.addHook('onRequest', (_request, _reply, done) => runWithPlatformDatabaseRequest(done));

  app.get('/csrf', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (_request, reply) => {
    const csrfToken = createCsrfToken();
    setPlatformCsrfCookie(reply, csrfToken);
    return { csrfToken };
  });

  app.post('/login', rateLogin, async (request, reply) => {
    const { email, password } = z.object({
      email: z.string().trim().toLowerCase().pipe(z.string().email()),
      password: z.string().min(1).max(200),
    }).parse(request.body);
    const matches = await platformDb.platformUser.findMany({
      where: { email: { equals: email, mode: 'insensitive' } },
      orderBy: { id: 'asc' },
      take: 2,
    });
    // Historical mixed-case duplicates fail closed instead of selecting an
    // arbitrary privileged identity. All new writes are canonicalized.
    const user = matches.length === 1 ? matches[0] : null;
    if (!user) {
      // Ambiguous historical identities deliberately follow the same fixed-cost
      // path as an unknown account and never select an arbitrary operator.
      await verifyPlatformLoginPassword(password, undefined);
      await platformAuditEvent(request, 'platform.login.failed', { type: 'platformUser', id: null }, { reason: 'unknown_account' });
      return reply.code(401).send(INVALID_RESPONSE);
    }

    const outcome = await platformDb.$transaction(async (tx: Prisma.TransactionClient) => {
      // Serialize every password result for one identity. The row is re-read
      // only after the advisory lock, so increments and successful resets are
      // based on one authoritative state even across API instances.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`platform-login:${user.id}`}, 0))`;
      const current = await tx.platformUser.findUnique({ where: { id: user.id } });
      if (!current) {
        await verifyPlatformLoginPassword(password, undefined);
        await createPlatformAuditEvent(tx, request, 'platform.login.failed', { type: 'platformUser', id: null }, { reason: 'unknown_account' });
        return { kind: 'failure' as const };
      }

      attachPlatformActorContext(request, current);
      // Always do one valid scrypt verification, including inactive and locked
      // accounts, before choosing the externally generic response.
      const passwordOk = await verifyPlatformLoginPassword(password, current.passwordHash);
      const accountActive = current.status === 'active';
      const accountLocked = Boolean(accountActive && current.lockedUntil && current.lockedUntil.getTime() > Date.now());
      if (!accountActive || accountLocked || !passwordOk) {
        const reason: 'inactive' | 'locked' | 'bad_password' = !accountActive
          ? 'inactive'
          : accountLocked
            ? 'locked'
            : 'bad_password';
        if (reason === 'bad_password') {
          const authoritativeCount = current.failedLoginCount + 1;
          const lockedUntil = authoritativeCount >= env.AUTH_LOCKOUT_THRESHOLD
            ? new Date(Date.now() + env.AUTH_LOCKOUT_DURATION_MINUTES * 60_000)
            : null;
          await tx.platformUser.update({
            where: { id: current.id },
            data: { failedLoginCount: lockedUntil ? 0 : authoritativeCount, lockedUntil },
          });
          await createPlatformAuditEvent(tx, request, 'platform.login.failed', { type: 'platformUser', id: current.id }, {
            reason,
            locked: Boolean(lockedUntil),
            authoritativeCount,
          });
        } else {
          await createPlatformAuditEvent(tx, request, 'platform.login.failed', { type: 'platformUser', id: current.id }, { reason });
        }
        return { kind: 'failure' as const };
      }

      if (current.mfaEnabled) {
        // Password verification is not a successful login. Preserve lockout
        // state and lastLoginAt until MFA completion and its audit both commit.
        await createPlatformAuditEvent(tx, request, 'platform.login.password_verified', { type: 'platformUser', id: current.id }, { mfa: false, mfaRequired: true });
        return { kind: 'mfa' as const, userId: current.id };
      }

      const authenticated = await tx.platformUser.update({
        where: { id: current.id },
        data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
      });
      await createPlatformAuditEvent(tx, request, 'platform.login.success', { type: 'platformUser', id: current.id }, { mfa: false, mfaRequired: false });
      return { kind: 'session' as const, user: authenticated };
    });

    if (outcome.kind === 'failure') return reply.code(401).send(INVALID_RESPONSE);
    if (outcome.kind === 'mfa') return reply.send({ mfaRequired: true, mfaToken: signPlatformMfaToken(app, outcome.userId) });
    const authenticated = outcome.user;
    const csrfToken = createCsrfToken();
    setPlatformSessionCookies(reply, signPlatformToken(app, authenticated), csrfToken);
    return reply.send({ csrfToken, user: publicUser(authenticated) });
  });

  // Resolves either a full platform session or a platform-mfa login token.
  async function resolvePlatformActor(request: FastifyRequest): Promise<{ platformUserId: string; type: string; sessionId?: string }> {
    const presented = platformRequestToken(request);
    if (!presented) throw app.httpErrors.unauthorized('A valid platform token is required.');
    const payload = request.server.jwt.verify<{ platformUserId: string; type: string; sessionId?: string }>(presented.token);
    if (!payload?.platformUserId || !['platform', 'platform-mfa'].includes(payload.type)) throw app.httpErrors.unauthorized('A valid platform token is required.');
    if (payload.type === 'platform' && presented.source === 'cookie' && !verifyPlatformCsrf(request)) {
      throw app.httpErrors.forbidden('Invalid request token.');
    }
    return payload;
  }

  app.post('/mfa/verify', { config: { rateLimit: PLATFORM_AUTH_RATE_LIMIT } }, async (request, reply) => {
    const { code } = z.object({ code: z.string().min(6).max(10) }).parse(request.body);
    const actor = await resolvePlatformActor(request);
    const user = await platformDb.platformUser.findFirst({ where: { id: actor.platformUserId, status: 'active' } });
    if (!user || !user.mfaSecretEnc) throw app.httpErrors.unauthorized('MFA is not set up.');
    if (actor.type === 'platform' && (typeof actor.sessionId !== 'string' || await platformSessionWasLoggedOut(user.id, actor.sessionId))) {
      throw app.httpErrors.unauthorized('Platform session expired. Please sign in again.');
    }
    attachPlatformActorContext(request, user);
    const secret = decryptSecret(user.mfaSecretEnc);
    if (!secret || !verifyTotp(secret, code)) {
      await platformAuditEvent(request, 'platform.login.failed', { type: 'platformUser', id: user.id }, { reason: 'bad_mfa' });
      return reply.code(401).send({ error: 'invalid_code', message: 'Invalid authentication code.' });
    }
    if (actor.type === 'platform-mfa') {
      const authenticated = await platformDb.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`platform-login:${user.id}`}, 0))`;
        const current = await tx.platformUser.findFirst({ where: { id: user.id, status: 'active' } });
        if (!current || (current.lockedUntil && current.lockedUntil.getTime() > Date.now())) {
          throw app.httpErrors.unauthorized('Platform session expired. Please sign in again.');
        }
        const currentSecret = current.mfaSecretEnc ? decryptSecret(current.mfaSecretEnc) : null;
        if (!currentSecret || !verifyTotp(currentSecret, code)) {
          throw app.httpErrors.unauthorized('Platform session expired. Please sign in again.');
        }
        attachPlatformActorContext(request, current);
        const updated = await tx.platformUser.update({ where: { id: current.id }, data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() } });
        await createPlatformAuditEvent(tx, request, 'platform.login.success', { type: 'platformUser', id: current.id }, { mfa: true });
        return updated;
      });
      const csrfToken = createCsrfToken();
      setPlatformSessionCookies(reply, signPlatformToken(app, authenticated), csrfToken);
      return reply.send({ csrfToken, user: publicUser(authenticated) });
    }
    // Enabling MFA from a full session.
    await runPlatformAuditedMutation(request, {
      action: 'platform.mfa.enabled', target: { type: 'platformUser', id: user.id },
    }, tx => tx.platformUser.update({ where: { id: user.id }, data: { mfaEnabled: true } }));
    return reply.send({ enabled: true });
  });

  app.post('/mfa/setup', { preHandler: requirePlatformAccess(), config: { rateLimit: PLATFORM_AUTH_RATE_LIMIT } }, async request => {
    const user = await platformDb.platformUser.findFirst({ where: { id: request.platformUser!.id } });
    if (!user) throw app.httpErrors.unauthorized('A valid platform session is required.');
    if (user.mfaEnabled) throw app.httpErrors.conflict('MFA is already enabled.');
    const secret = generateTotpSecret();
    await runPlatformAuditedMutation(request, {
      action: 'platform.mfa.setup.started', target: { type: 'platformUser', id: user.id },
    }, tx => tx.platformUser.update({ where: { id: user.id }, data: { mfaSecretEnc: encryptSecret(secret), mfaEnabled: false } }));
    return { secret, otpauthUri: totpAuthUri(secret, `CareCommand Platform:${user.email}`), enabled: false };
  });

  app.get('/me', { preHandler: requirePlatformAccess() }, async request => {
    if (request.platformUser!.legacy) return { id: 'legacy-token', email: null, name: 'Legacy operator token', role: 'PLATFORM_OWNER', legacy: true, mfaEnabled: false };
    const user = await platformDb.platformUser.findUnique({ where: { id: request.platformUser!.id } });
    if (!user) throw app.httpErrors.unauthorized('Platform session not found.');
    return { ...publicUser(user), legacy: false };
  });

  app.post('/logout', { preHandler: requirePlatformAccess() }, async (request, reply) => {
    if (!request.platformUser!.legacy) {
      const sessionId = request.platformUser!.sessionId;
      if (!sessionId) throw app.httpErrors.unauthorized('Platform session expired. Please sign in again.');
      await runPlatformAuditedMutation(request, {
        action: 'platform.logout', target: { type: 'platformUser', id: request.platformUser!.id }, metadata: { sessionIdHash: platformSessionIdHash(sessionId) },
      }, tx => tx.platformUser.findUniqueOrThrow({ where: { id: request.platformUser!.id } }));
    }
    clearPlatformSessionCookies(reply);
    return reply.send({ loggedOut: true });
  });
};

function publicUser(u: { id: string; email: string; name: string; role: string; status: string; mfaEnabled: boolean; lastLoginAt: Date | null }) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, status: u.status, mfaEnabled: u.mfaEnabled, lastLoginAt: u.lastLoginAt?.toISOString() ?? null };
}
