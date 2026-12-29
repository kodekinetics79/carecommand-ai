import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db';
import type { TenantTxClient } from './tenantContext';

/**
 * Idempotent replay for the mutating platform pilot operations.
 *
 * A pilot import applies a customer's real clinic data. A double-submitted form
 * or a client retry after a timeout must not produce a second import, a second
 * share link, or a second preset — and the operator must get the SAME receipt
 * back, not a fresh one describing different rows.
 *
 * The claim lives in IdempotencyKey on the TENANT plane. That is forced, not
 * stylistic: the table carries FORCE ROW LEVEL SECURITY with four policies
 * granted to app_rls alone, and app_platform holds neither a grant nor a policy
 * on it, so a claim written through platformDb would be rejected outright. The
 * pilot preHandler already enters a tenant context (source='platform', a bare
 * active-PlatformUser id), which is exactly the shape app_rls_tenant_allowed()
 * admits, so the runtime role can read and write the claim under the same
 * policy that protects every other tenant row this route touches.
 */

/** How long a stored receipt stays replayable. Bounds the PHI it contains. */
const RECEIPT_TTL_MS = 7 * 86_400_000;
/** Crash backstop only — the normal failure path releases the lease explicitly. */
const LEASE_MS = 60_000;
const MAX_KEY_LENGTH = 255;

export type PilotIdempotentOutcome = { status: number; body?: unknown };

export type PilotIdempotencyOptions = {
  tenantId: string;
  /**
   * Operation identity. MUST embed the tenant id: @@unique([scope, key]) is
   * global and carries no tenant column, so the scope string is the only thing
   * keeping one workspace's caller-supplied key from colliding with another's.
   * Embedding it also means a claim can never be another tenant's by
   * construction, independently of RLS.
   */
  scope: string;
  /** Zod-parsed request body — never the raw bytes. See pilotRequestFingerprint. */
  payload: unknown;
  /**
   * Durable platform-plane intent, recorded once per key. Called only when this
   * request claims the key for the first time, so retries of a failed attempt
   * inherit the intent their first attempt already recorded instead of
   * duplicating it.
   */
  recordIntent: () => Promise<unknown>;
  transaction?: { timeout?: number; maxWait?: number };
};

/** Sort object keys recursively; array order is meaningful and is preserved. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map(key => [key, canonicalize(source[key])]));
  }
  return value;
}

/**
 * Fingerprints the ZOD-PARSED body, so schema defaults are already applied and
 * `{label:'x'}` does not conflict with `{label:'x',expiresInDays:14}` — the same
 * operation stated two ways. Nothing resolved from the database belongs in here:
 * the merged import preset in particular changes underneath a stored receipt,
 * and a replay must still be recognised as the same request.
 */
export function pilotRequestFingerprint(scope: string, payload: unknown): string {
  return createHash('sha256').update(`${scope}\n${JSON.stringify(canonicalize(payload))}`).digest('hex');
}

type KeyRead = { ok: true; key: string | null } | { ok: false; message: string };

function readIdempotencyKey(request: FastifyRequest): KeyRead {
  const raw = request.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return { ok: true, key: null };
  const key = value.trim();
  if (!key) return { ok: false, message: 'idempotency-key must not be blank.' };
  if (key.length > MAX_KEY_LENGTH) return { ok: false, message: `idempotency-key must be at most ${MAX_KEY_LENGTH} characters.` };
  return { ok: true, key };
}

const claimSelect = {
  id: true,
  tenantId: true,
  requestFingerprint: true,
  responseStatus: true,
  responseBody: true,
  inFlightUntil: true,
} as const;

type Claim = {
  id: string;
  tenantId: string | null;
  requestFingerprint: string | null;
  responseStatus: number | null;
  responseBody: string | null;
  inFlightUntil: Date | null;
};

/**
 * Emit an outcome. The fresh and replayed paths both send a serialized string so
 * a replay is byte-identical to the response it stands in for, rather than
 * merely equivalent after a re-serialization round trip.
 */
function sendSerialized(reply: FastifyReply, status: number, serialized: string | null): FastifyReply {
  if (serialized === null) return reply.code(status).send();
  return reply.code(status).header('content-type', 'application/json; charset=utf-8').send(serialized);
}

function serializeBody(body: unknown): string | null {
  return body === undefined ? null : JSON.stringify(body);
}

function conflict(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(409).send({ error, message });
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002';
}

export async function withPilotIdempotency(
  request: FastifyRequest,
  reply: FastifyReply,
  options: PilotIdempotencyOptions,
  work: (tx: TenantTxClient) => Promise<PilotIdempotentOutcome>,
): Promise<FastifyReply> {
  const { tenantId, scope, payload, recordIntent } = options;
  const parsedKey = readIdempotencyKey(request);
  if (!parsedKey.ok) return reply.code(400).send({ error: 'invalid_idempotency_key', message: parsedKey.message });

  const fingerprint = pilotRequestFingerprint(scope, payload);

  // Unkeyed callers get the operation with no replay protection at all. A
  // missing header is a caller who did not ask for it, not an error.
  if (!parsedKey.key) {
    await recordIntent();
    const outcome = await runWork(null, work, options);
    return sendSerialized(reply, outcome.status, serializeBody(outcome.body));
  }
  const key = parsedKey.key;

  const existing = await db.idempotencyKey.findUnique({
    where: { scope_key: { scope, key } },
    select: claimSelect,
  });

  if (existing) {
    const resolved = resolveExistingClaim(reply, existing, { tenantId, fingerprint });
    if (resolved.answered) return resolved.answered;
    // A prior attempt claimed this key and did not finish. Re-run the work, but
    // never the intent: the attempt that created the claim already recorded it.
    return execute(reply, existing.id, work, options, false);
  }

  // Intent BEFORE the claim, deliberately. The two planes cannot be atomic with
  // each other, so one order has to lose. Claiming first would mean an intent
  // write that fails leaves a claim behind, and the retry — finding that claim —
  // would skip the intent forever and complete a privileged operation with no
  // evidence that it was ever requested. This order can only ever over-record,
  // and a duplicated intent is recoverable where a missing one is not.
  await recordIntent();

  let claimId: string;
  try {
    const claimed = await db.idempotencyKey.create({
      data: {
        tenantId,
        scope,
        key,
        requestFingerprint: fingerprint,
        inFlightUntil: new Date(Date.now() + LEASE_MS),
        expiresAt: new Date(Date.now() + RECEIPT_TTL_MS),
      },
      select: { id: true },
    });
    claimId = claimed.id;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // A concurrent twin won the race. The losing transaction is aborted, so the
    // re-read has to happen on a fresh one.
    const winner = await db.idempotencyKey.findUnique({
      where: { scope_key: { scope, key } },
      select: claimSelect,
    });
    if (!winner) {
      // The row exists (the constraint says so) but this tenant cannot see it.
      // Scopes embed the tenant id, so this is not reachable through the pilot
      // routes; answer as a conflict rather than retrying into a loop.
      return conflict(reply, 'pilot_idempotency_conflict', 'That idempotency key belongs to a different operation.');
    }
    const resolved = resolveExistingClaim(reply, winner, { tenantId, fingerprint });
    if (resolved.answered) return resolved.answered;
    return execute(reply, winner.id, work, options, false);
  }

  // The insert took the lease as part of claiming the key, so there is no window
  // between claiming and holding it for a twin to slip through.
  return execute(reply, claimId, work, options, true);
}

function resolveExistingClaim(
  reply: FastifyReply,
  claim: Claim,
  input: { tenantId: string; fingerprint: string },
): { answered: FastifyReply | null } {
  // Belt and braces over the RLS policy: the scope already embeds the tenant id,
  // so a claim from another workspace cannot be reached — assert it anyway
  // rather than trusting a single control with a stored response body.
  if (claim.tenantId !== input.tenantId) {
    return { answered: conflict(reply, 'pilot_idempotency_conflict', 'That idempotency key belongs to a different workspace.') };
  }
  if (claim.requestFingerprint !== input.fingerprint) {
    return {
      answered: conflict(
        reply,
        'pilot_idempotency_conflict',
        'That idempotency key was already used for a different request. Use a new key for a new operation.',
      ),
    };
  }
  if (claim.responseStatus !== null) {
    return { answered: sendSerialized(reply, claim.responseStatus, claim.responseBody) };
  }
  if (claim.inFlightUntil && claim.inFlightUntil.getTime() > Date.now()) {
    return {
      answered: conflict(
        reply,
        'pilot_idempotency_in_flight',
        'That operation is already running. Retry shortly to collect its result.',
      ),
    };
  }
  return { answered: null };
}

async function runWork(
  claimId: string | null,
  work: (tx: TenantTxClient) => Promise<PilotIdempotentOutcome>,
  options: PilotIdempotencyOptions,
): Promise<PilotIdempotentOutcome> {
  return db.$transaction(async tx => {
    const outcome = await work(tx);
    if (claimId) {
      // Recorded in the SAME transaction as the work it describes. This line is
      // the whole design: the receipt exists if and only if the rows landed, so
      // a failed attempt stores nothing and its retry re-executes instead of
      // replaying a result that was rolled back. Do not hoist it out.
      const now = new Date();
      await tx.idempotencyKey.update({
        where: { id: claimId },
        data: {
          responseStatus: outcome.status,
          responseBody: serializeBody(outcome.body),
          completedAt: now,
          inFlightUntil: null,
          expiresAt: new Date(now.getTime() + RECEIPT_TTL_MS),
        },
      });
    }
    return outcome;
  }, options.transaction);
}

async function execute(
  reply: FastifyReply,
  claimId: string,
  work: (tx: TenantTxClient) => Promise<PilotIdempotentOutcome>,
  options: PilotIdempotencyOptions,
  leaseHeld: boolean,
): Promise<FastifyReply> {
  if (!leaseHeld) {
    // Take over the abandoned attempt's lease, but only if it really is
    // abandoned: updateMany's count is the compare-and-swap that keeps a twin
    // whose lease is still live from being trampled.
    const now = Date.now();
    const reacquired = await db.idempotencyKey.updateMany({
      where: { id: claimId, OR: [{ inFlightUntil: null }, { inFlightUntil: { lt: new Date(now) } }] },
      data: { inFlightUntil: new Date(now + LEASE_MS) },
    });
    if (reacquired.count !== 1) {
      return conflict(reply, 'pilot_idempotency_in_flight', 'That operation is already running. Retry shortly to collect its result.');
    }
  }

  try {
    const outcome = await runWork(claimId, work, options);
    return sendSerialized(reply, outcome.status, serializeBody(outcome.body));
  } catch (error) {
    // Release the lease on a fresh statement — the work transaction is aborted,
    // so nothing can be issued on it. Without this a retry arriving inside the
    // lease window is told the operation is still running, turning a recoverable
    // failure into a stuck key. Best-effort so it can never mask the real error.
    await db.idempotencyKey.update({ where: { id: claimId }, data: { inFlightUntil: null } }).catch(() => {});
    throw error;
  }
}

/**
 * Delete expired pilot receipts. Rows with a NULL expiresAt belong to the
 * webhook and receptionist claim writers that predate these columns and are left
 * alone — their replay semantics are not ours to change.
 */
export async function purgeExpiredIdempotencyReceipts(tenantId: string, now = new Date()): Promise<number> {
  const { count } = await db.idempotencyKey.deleteMany({ where: { tenantId, expiresAt: { lt: now } } });
  return count;
}
