// Browser side of the portal session. The session JWT also travels in an
// httpOnly cookie, so a page refresh does not sign the patient out. The mobile
// app keeps sending it as a bearer token.
//
// The cookie is only sent cross-site when COOKIE_SAMESITE=none, and Safari
// blocks it there regardless. The portal page therefore still holds the token in
// memory until it is reloaded.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../../config/env';
import { portalConfig, requirePortalAccess } from '../../lib/portalAuth';

const COOKIE = 'cc_portal';
const COOKIE_PATH = '/v1/portal';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SAME_SITE = { lax: 'Lax', none: 'None', strict: 'Strict' } as const;

function setCookie(reply: FastifyReply, value: string, maxAgeSeconds: number) {
  const secure = env.NODE_ENV === 'production' || env.COOKIE_SAMESITE === 'none';
  reply.header('set-cookie', `${COOKIE}=${value}; Max-Age=${maxAgeSeconds}; HttpOnly; Path=${COOKIE_PATH}; SameSite=${SAME_SITE[env.COOKIE_SAMESITE]}${secure ? '; Secure' : ''}`);
}

export const setSessionCookie = (reply: FastifyReply, sessionToken: string) =>
  setCookie(reply, sessionToken, portalConfig.SESSION_TTL_MINUTES * 60);
export const clearSessionCookie = (reply: FastifyReply) => setCookie(reply, '', 0);

function readCookie(request: FastifyRequest): string | null {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=') || null;
  }
  return null;
}

// Bound to one session: it cannot be planted or reused on another.
export function csrfTokenFor(sessionIdHash: string): string {
  return createHmac('sha256', env.JWT_SECRET).update(`portal-csrf:${sessionIdHash}`).digest('base64url');
}

function csrfMatches(request: FastifyRequest, sessionIdHash: string): boolean {
  const supplied = Buffer.from(String(request.headers['x-csrf-token'] ?? ''));
  const expected = Buffer.from(csrfTokenFor(sessionIdHash));
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** requirePortalAccess(), also accepting the session cookie. */
export function requirePortalSession() {
  const requireBearer = requirePortalAccess();
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const cookie = request.headers.authorization ? null : readCookie(request);
    if (cookie) request.headers.authorization = `Bearer ${cookie}`;
    await requireBearer(request, reply);
    if (!request.portal) return reply; // already refused
    // Only the browser attaches a cookie by itself; a bearer header has to be
    // set by code that already holds the token.
    if (cookie && !SAFE_METHODS.has(request.method) && !csrfMatches(request, request.portal.sessionIdHash)) {
      return reply.code(403).send({ error: 'csrf_failed', message: 'Refresh the page and try again.' });
    }
  };
}
