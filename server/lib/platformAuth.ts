import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { platformDb } from './platformDb';
import { enterPlatformDatabaseContext } from './platformContextStore';
import { env } from '../config/env';
import { effectivePlatformToken } from './platform';
import { safeEqual, generatePasswordHash, validatePassword, verifyPassword } from './security';
import { canonicalPlatformOwnerEmail } from './platformOwnerProvisioning';
import type { Prisma } from '../generated/prisma/client';

// ===========================================================================
// Platform Admin identity + RBAC. Separate from tenant auth: platform JWTs use
// type:'platform' and are never accepted as tenant sessions (the tenant auth
// plugin rejects any token whose type !== 'access'). The legacy static
// PLATFORM_API_TOKEN remains accepted only in non-production or explicit
// break-glass mode and maps to a synthetic PLATFORM_OWNER for backward
// compatibility.
// ===========================================================================

export const PLATFORM_ROLES = ['PLATFORM_OWNER', 'PLATFORM_ADMIN', 'PLATFORM_BILLING', 'PLATFORM_SUPPORT', 'PLATFORM_AUDITOR'] as const;
export type PlatformRole = typeof PLATFORM_ROLES[number];

export interface PlatformActor {
  id: string;
  role: PlatformRole;
  legacy: boolean;
  email?: string;
  sessionId?: string;
  sessionSource?: 'cookie' | 'bearer';
}

declare module 'fastify' {
  interface FastifyRequest { platformUser?: PlatformActor }
}

interface PlatformJwt {
  platformUserId: string;
  role: PlatformRole;
  type: 'platform';
  sessionId: string;
}

export const PLATFORM_SESSION_COOKIE = 'cc_platform_session';
export const PLATFORM_CSRF_COOKIE = 'cc_platform_csrf';
export const PLATFORM_SESSION_TTL_SECONDS = 15 * 60;

export function signPlatformToken(app: FastifyInstance, user: { id: string; role: string }, expiresIn = '15m'): string {
  return app.jwt.sign({ platformUserId: user.id, role: user.role, type: 'platform', sessionId: randomUUID() } as PlatformJwt, { expiresIn });
}

export function signPlatformMfaToken(app: FastifyInstance, userId: string): string {
  return app.jwt.sign({ platformUserId: userId, role: 'PLATFORM_MFA' as PlatformRole, type: 'platform-mfa' } as never, { expiresIn: '10m' });
}

export function platformSessionIdHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}

export async function platformSessionWasLoggedOut(platformUserId: string, sessionId: string): Promise<boolean> {
  const receipt = await platformDb.platformAuditEvent.findFirst({
    where: {
      platformUserId,
      action: 'platform.logout',
      targetType: 'platformUser',
      targetId: platformUserId,
      metadata: { path: ['sessionIdHash'], equals: platformSessionIdHash(sessionId) },
    },
    select: { id: true },
  });
  return Boolean(receipt);
}

function readCookie(request: FastifyRequest, name: string): string | null {
  const value = request.headers.cookie
    ?.split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  if (!value) return null;
  try { return decodeURIComponent(value); } catch { return null; }
}

function platformCookieSecure() {
  return env.NODE_ENV === 'production' || env.COOKIE_SAMESITE === 'none';
}

function platformSameSite() {
  return `SameSite=${env.COOKIE_SAMESITE.charAt(0).toUpperCase()}${env.COOKIE_SAMESITE.slice(1)}`;
}

function platformCookie(name: string, value: string, httpOnly: boolean, maxAge: number) {
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Max-Age=${maxAge}`,
    httpOnly ? 'HttpOnly' : undefined,
    'Path=/',
    platformSameSite(),
    platformCookieSecure() ? 'Secure' : undefined,
  ].filter(Boolean).join('; ');
}

export function setPlatformSessionCookies(reply: FastifyReply, sessionToken: string, csrfToken: string) {
  reply.header('Cache-Control', 'no-store');
  reply.raw.setHeader('Set-Cookie', [
    platformCookie(PLATFORM_SESSION_COOKIE, sessionToken, true, PLATFORM_SESSION_TTL_SECONDS),
    platformCookie(PLATFORM_CSRF_COOKIE, csrfToken, false, PLATFORM_SESSION_TTL_SECONDS),
  ]);
}

export function setPlatformCsrfCookie(reply: FastifyReply, csrfToken: string) {
  reply.header('Cache-Control', 'no-store');
  reply.raw.setHeader('Set-Cookie', platformCookie(PLATFORM_CSRF_COOKIE, csrfToken, false, PLATFORM_SESSION_TTL_SECONDS));
}

export function clearPlatformSessionCookies(reply: FastifyReply) {
  const expired = 'Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
  reply.raw.setHeader('Set-Cookie', [
    `${PLATFORM_SESSION_COOKIE}=; ${expired}; HttpOnly; Path=/; ${platformSameSite()}${platformCookieSecure() ? '; Secure' : ''}`,
    `${PLATFORM_CSRF_COOKIE}=; ${expired}; Path=/; ${platformSameSite()}${platformCookieSecure() ? '; Secure' : ''}`,
  ]);
}

export function verifyPlatformCsrf(request: FastifyRequest): boolean {
  const cookie = readCookie(request, PLATFORM_CSRF_COOKIE);
  const rawHeader = request.headers['x-csrf-token'];
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  return Boolean(cookie && header && safeEqual(cookie, header));
}

export function platformRequestToken(request: FastifyRequest): { token: string; source: 'cookie' | 'bearer' } | null {
  const cookie = readCookie(request, PLATFORM_SESSION_COOKIE);
  if (cookie) return { token: cookie, source: 'cookie' };
  const authorization = request.headers.authorization;
  const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : null;
  return bearer ? { token: bearer, source: 'bearer' } : null;
}

// PLATFORM_OWNER always passes; otherwise the role must be in the allowed list.
export function platformRoleAllowed(role: PlatformRole, allowed: PlatformRole[]): boolean {
  if (role === 'PLATFORM_OWNER') return true;
  return allowed.length === 0 || allowed.includes(role);
}

export function hashV(value?: string | null): string | null {
  if (!value) return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/** Bind a resolved database identity to request-level and database audit context. */
export function attachPlatformActorContext(
  request: FastifyRequest,
  user: { id: string; role: string; email?: string },
): PlatformActor {
  const actor: PlatformActor = { id: user.id, role: user.role as PlatformRole, legacy: false, email: user.email };
  request.platformUser = actor;
  enterPlatformDatabaseContext({ actorId: actor.id, actorRole: actor.role });
  return actor;
}

type PlatformAuditTarget = { type: string; id?: string | null; tenantId?: string | null };

function platformAuditData(
  request: FastifyRequest | null,
  action: string,
  target: PlatformAuditTarget,
  metadata?: Prisma.InputJsonObject,
): Prisma.PlatformAuditEventUncheckedCreateInput {
  return {
    platformUserId: request?.platformUser && !request.platformUser.legacy ? request.platformUser.id : undefined,
    action,
    targetType: target.type,
    targetId: target.id ?? undefined,
    tenantId: target.tenantId ?? undefined,
    ipHash: hashV(request?.ip),
    userAgentHash: hashV(typeof request?.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null),
    metadata,
  };
}

// preHandler: requires a platform JWT, or a legacy static token only when
// explicitly enabled by effectivePlatformToken(). Optional role gate.
export function requirePlatformAccess(...allowedRoles: PlatformRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    let actor: PlatformActor | null = null;

    // Browser sessions are carried only in the HttpOnly cookie. Bearer JWTs
    // remain accepted for non-browser verification/automation, but login never
    // exposes one to JavaScript.
    try {
      const presented = platformRequestToken(request);
      const payload = presented ? request.server.jwt.verify<PlatformJwt>(presented.token) : null;
      if (payload?.type === 'platform' && payload.platformUserId) {
        const [pu, loggedOut] = await Promise.all([
          platformDb.platformUser.findFirst({
            where: { id: payload.platformUserId, status: 'active' },
            select: { id: true, role: true, email: true },
          }),
          typeof payload.sessionId === 'string' && payload.sessionId.length > 0
            ? platformSessionWasLoggedOut(payload.platformUserId, payload.sessionId)
            : Promise.resolve(true),
        ]);
        if (pu && !loggedOut) {
          actor = {
            id: pu.id,
            role: pu.role as PlatformRole,
            legacy: false,
            email: pu.email,
            sessionId: payload.sessionId,
            sessionSource: presented?.source,
          };
        }
      }
    } catch { /* not a platform JWT — try legacy token */ }

    // 2) Legacy static platform token (dev/legacy) → synthetic PLATFORM_OWNER.
    if (!actor) {
      const expected = effectivePlatformToken();
      const headerToken = request.headers['x-platform-token'];
      const authHeader = request.headers.authorization;
      const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
      const providedRaw = headerToken ?? bearer;
      const provided = Array.isArray(providedRaw) ? providedRaw[0] : providedRaw;
      if (expected && provided && safeEqual(provided, expected)) actor = { id: 'legacy-token', role: 'PLATFORM_OWNER', legacy: true };
    }

    if (!actor) return reply.code(401).send({ error: 'platform_unauthorized', message: 'Platform authentication required.' });
    if (actor.sessionSource === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !verifyPlatformCsrf(request)) {
      return reply.code(403).send({ error: 'platform_csrf_invalid', message: 'Invalid request token.' });
    }
    if (allowedRoles.length && !platformRoleAllowed(actor.role, allowedRoles)) {
      return reply.code(403).send({ error: 'platform_forbidden', message: 'Your platform role cannot perform this action.' });
    }
    if (actor.legacy) request.platformUser = actor;
    else {
      attachPlatformActorContext(request, actor);
      request.platformUser!.sessionId = actor.sessionId;
      request.platformUser!.sessionSource = actor.sessionSource;
    }
  };
}

// --- Platform audit (no tenant scope required; no PHI/secrets) --------------
export async function createPlatformAuditEvent(
  client: Prisma.TransactionClient,
  request: FastifyRequest | null,
  action: string,
  target: PlatformAuditTarget,
  metadata?: Prisma.InputJsonObject,
) {
  return client.platformAuditEvent.create({ data: platformAuditData(request, action, target, metadata) });
}

/**
 * Persist a standalone platform security event. Audit failure is deliberately
 * propagated: callers must never acknowledge a privileged action without its
 * security evidence.
 */
export async function platformAuditEvent(request: FastifyRequest | null, action: string, target: PlatformAuditTarget, metadata?: Prisma.InputJsonObject) {
  return platformDb.platformAuditEvent.create({ data: platformAuditData(request, action, target, metadata) });
}

/** Execute a platform-plane mutation and its audit evidence on one connection. */
export function runPlatformAuditedMutation<T>(
  request: FastifyRequest,
  event: (result: T) => { action: string; target: PlatformAuditTarget; metadata?: Prisma.InputJsonObject },
  mutate: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T>;
export function runPlatformAuditedMutation<T>(
  request: FastifyRequest,
  event: { action: string; target: PlatformAuditTarget; metadata?: Prisma.InputJsonObject },
  mutate: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T>;
export async function runPlatformAuditedMutation<T>(
  request: FastifyRequest,
  event: { action: string; target: PlatformAuditTarget; metadata?: Prisma.InputJsonObject } | ((result: T) => { action: string; target: PlatformAuditTarget; metadata?: Prisma.InputJsonObject }),
  mutate: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return platformDb.$transaction(async tx => {
    const result = await mutate(tx);
    const resolved = typeof event === 'function' ? event(result) : event;
    await createPlatformAuditEvent(tx, request, resolved.action, resolved.target, resolved.metadata);
    return result;
  });
}

// --- First PLATFORM_OWNER seed (env-only; no weak default in production) ----
export async function ensurePlatformOwnerSeed(): Promise<{ seeded: boolean; reason: string }> {
  if (!env.PLATFORM_OWNER_EMAIL || !env.PLATFORM_OWNER_PASSWORD) return { seeded: false, reason: 'env_not_set' };
  // Canonicalization and syntax validation intentionally happen before the
  // transaction call so invalid bootstrap input cannot touch the database.
  const email = canonicalPlatformOwnerEmail(env.PLATFORM_OWNER_EMAIL);
  const password = env.PLATFORM_OWNER_PASSWORD;
  const name = env.PLATFORM_OWNER_NAME?.trim() || 'Platform Owner';
  const passwordPolicy = validatePassword(password);
  if (!passwordPolicy.ok) throw new Error(passwordPolicy.message ?? 'Platform owner password does not meet policy.');
  return platformDb.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('platform-owner-provisioning', 0))`;
    const matches = await tx.platformUser.findMany({
      where: { email: { equals: email, mode: 'insensitive' } },
      orderBy: { id: 'asc' },
      take: 2,
    });
    if (matches.length > 1) return { seeded: false, reason: 'ambiguous_existing_identity' };
    const existing = matches[0];
    if (existing) {
      if (existing.email !== email || existing.status !== 'active' || existing.role !== 'PLATFORM_OWNER') {
        return { seeded: false, reason: 'existing_identity_not_active_owner' };
      }
      if (!await verifyPassword(password, existing.passwordHash)) {
        return { seeded: false, reason: 'existing_owner_password_mismatch' };
      }
      const evidence = await tx.platformAuditEvent.findMany({
        where: {
          platformUserId: existing.id,
          action: 'platform.owner.seeded',
          targetType: 'platformUser',
          targetId: existing.id,
        },
        orderBy: { createdAt: 'asc' },
        take: 2,
      });
      const metadata = evidence[0]?.metadata;
      const validMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        && metadata.source === 'environment'
        && metadata.evidenceVersion === 1
        && metadata.canonicalEmailHash === hashV(email);
      if (evidence.length !== 1 || !validMetadata) {
        return { seeded: false, reason: 'existing_owner_evidence_invalid' };
      }
      return { seeded: false, reason: 'already_exists' };
    }
    const existingOwner = await tx.platformUser.findFirst({ where: { role: 'PLATFORM_OWNER' }, select: { id: true } });
    if (existingOwner) return { seeded: false, reason: 'owner_exists' };
    const passwordHash = await generatePasswordHash(password);
    if (!await verifyPassword(password, passwordHash)) throw new Error('Generated platform owner credential failed verification.');
    const owner = await tx.platformUser.create({
      data: { email, name, passwordHash, role: 'PLATFORM_OWNER', status: 'active' },
    });
    await tx.platformAuditEvent.create({
      data: {
        platformUserId: owner.id,
        action: 'platform.owner.seeded',
        targetType: 'platformUser',
        targetId: owner.id,
        metadata: { source: 'environment', evidenceVersion: 1, canonicalEmailHash: hashV(email) },
      },
    });
    return { seeded: true, reason: 'created' };
  });
}
