import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db';
import { Prisma } from '../generated/prisma/client';
import type { TenantTxClient } from './tenantContext';

/**
 * Idempotent replay for tenant-scoped write operations.
 *
 * A caller that sends `idempotency-key: K` is promised that repeating the exact
 * same request under K does the work AT MOST ONCE and gets back the SAME ANSWER
 * it was given the first time. Re-deriving that answer from the database is not
 * good enough: rows drift under a legitimate replay — a preset gets renamed, a
 * share label gets edited — and some of the answer was never persisted at all,
 * because a share link's plaintext token is shown once and only its hash is
 * kept. So the response is stored as the bytes that were sent and replayed
 * verbatim.
 *
 * The layer attaches PER ROUTE rather than as a plugin hook, on purpose. A key
 * belongs to one operation, not to one request. Clients legitimately reuse a
 * single key across the read-shaped calls of one screen, and a hook would either
 * replay a stale answer onto a different route or reject the second call as a
 * conflict.
 */

export const IDEMPOTENCY_HEADER = 'idempotency-key';
const MAX_KEY_LENGTH = 255;

/**
 * How long a running attempt holds a key before another attempt may take it.
 * A crash backstop only — the normal failure path releases the lease explicitly,
 * so an honest retry never waits on it.
 */
const LEASE_MS = 60_000;

/**
 * How long a completed operation stays replayable. Past this the claim is
 * treated as absent and the work runs again, which also bounds how long a stored
 * body is retained — those bodies echo the operation's own output, and for a
 * pilot import receipt or a share-link receipt that is sensitive material.
 */
const RETENTION_MS = 7 * 86_400_000;

export type IdempotentOutcome<T> = { status: number; body: T };

/** Distinguishes "the work ran and its response is stored" from a bare rejection. */
export type IdempotentResult = { status: number; serialized: string; stored: boolean };

export interface IdempotentContext {
  /**
   * Record this operation's durable intent, at most once across every attempt at
   * the key. The caller supplies the emitter because only it knows which plane
   * the evidence belongs on; this owns the once-per-key gate. A retry after a
   * failure inherits the intent the first attempt recorded instead of claiming a
   * second request arrived.
   */
  recordIntent(emit: () => Promise<unknown>): Promise<void>;
  /**
   * Run the work and store its response in ONE tenant transaction. Keeping the
   * store inside the caller's transaction is the whole design: the response is
   * recorded if and only if the work committed, so a failed attempt leaves no
   * response, the retry re-executes, and no caller is ever replayed an answer
   * describing rows that were rolled back.
   */
  commit<T>(
    work: (tx: TenantTxClient) => Promise<IdempotentOutcome<T>>,
    options?: { timeout?: number; maxWait?: number },
  ): Promise<IdempotentResult>;
}

export interface IdempotentOperationOptions {
  request: FastifyRequest;
  reply: FastifyReply;
  /** Namespace for the scope string and for the two 409 error codes. */
  namespace: string;
  /** Operation identity. Two different operations must never share a scope. */
  operation: string;
  tenantId: string;
  /**
   * The validated request payload, hashed to detect a key reused for a different
   * request. Pass the schema's PARSE OUTPUT, not the raw bytes: defaults and
   * coercions are part of the operation's identity, so `{label:'x'}` must not
   * conflict with `{label:'x',expiresInDays:14}`. Never pass anything resolved
   * from the database — the caller did not choose it, and it drifts underneath a
   * legitimate replay.
   */
  payload: unknown;
}

type ClaimRow = {
  id: string;
  requestFingerprint: string | null;
  intentRecordedAt: Date | null;
  inFlightUntil: Date | null;
  responseStatus: number | null;
  responseBody: string | null;
  expiresAt: Date | null;
};

const CLAIM_FIELDS = {
  id: true,
  requestFingerprint: true,
  intentRecordedAt: true,
  inFlightUntil: true,
  responseStatus: true,
  responseBody: true,
  expiresAt: true,
} as const;

/** Stable key order at every depth; array order is meaningful and preserved. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(source[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fingerprintOf(scope: string, payload: unknown): string {
  return createHash('sha256').update(`${scope}\n${canonicalJson(payload)}`).digest('hex');
}

function serializeBody(body: unknown): string {
  return body === undefined || body === null ? '' : JSON.stringify(body);
}

function readKey(request: FastifyRequest): string | null {
  const raw = request.headers[IDEMPOTENCY_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  // No key means the caller is asking for ordinary semantics. That is a valid
  // choice, not an error.
  return trimmed.length > 0 ? trimmed : null;
}

/** Answer with the exact bytes the operation produced, first time or replayed. */
function sendResult(reply: FastifyReply, result: { status: number; serialized: string }, replayed: boolean) {
  reply.code(result.status);
  if (replayed) reply.header('idempotent-replay', 'true');
  if (!result.serialized) return reply.send();
  return reply.type('application/json; charset=utf-8').send(result.serialized);
}

/**
 * A rejection the operation reached before doing any work — a payload it can
 * only refuse. Nothing is stored and the claim is released, because a key binds
 * to an operation only once that operation has actually done something.
 */
export function idempotentRejection<T>(status: number, body: T): IdempotentResult {
  return { status, serialized: serializeBody(body), stored: false };
}

export async function withIdempotentOperation(
  options: IdempotentOperationOptions,
  work: (ctx: IdempotentContext) => Promise<IdempotentResult>,
): Promise<unknown> {
  const { request, reply, namespace, operation, tenantId, payload } = options;

  // The unique constraint is (scope, key) with no tenant column, so tenancy has
  // to live inside the scope string or one workspace's key could collide with
  // another's. RLS is the floor underneath this, not the whole control.
  const scope = `${namespace}:${operation}:${tenantId}`;
  const key = readKey(request);
  if (!key) return sendResult(reply, await work(unclaimedContext()), false);
  if (key.length > MAX_KEY_LENGTH) {
    return reply.code(400).send({
      error: 'invalid_idempotency_key',
      message: `An idempotency key may be at most ${MAX_KEY_LENGTH} characters.`,
    });
  }

  const claim = await acquireClaim({ scope, key, tenantId, fingerprint: fingerprintOf(scope, payload) });

  if (claim.kind === 'conflict') {
    return claim.code === 'payload'
      ? reply.code(409).send({
        error: `${namespace}_idempotency_conflict`,
        message: 'This idempotency key was already used for a different request. Use a new key.',
      })
      // Its own code, because this one is worth retrying and a payload conflict is not.
      : reply.code(409).send({
        error: `${namespace}_idempotency_in_flight`,
        message: 'An identical request is still running under this idempotency key. Retry shortly.',
      });
  }
  if (claim.kind === 'replay') return sendResult(reply, claim, true);

  const row = claim.row;
  let intentRecordedAt = row.intentRecordedAt;
  const ctx: IdempotentContext = {
    async recordIntent(emit) {
      if (intentRecordedAt) return;
      await emit();
      // Committed on its own, immediately. If the work below fails and is
      // retried, the retry must inherit this intent rather than record a second
      // one. Written after the emit so that a crash in between over-records
      // intent — honest, two requests did arrive — rather than losing it.
      intentRecordedAt = new Date();
      await db.idempotencyKey.update({ where: { id: row.id }, data: { intentRecordedAt } });
    },
    commit: (runWork, transactionOptions) => storeOnCommit(row.id, runWork, transactionOptions),
  };

  let outcome: IdempotentResult;
  try {
    outcome = await work(ctx);
  } catch (error) {
    // Mandatory, not hygiene: an honest retry arrives milliseconds after the
    // failure and must not be told a twin is still running. Best-effort, on a
    // fresh statement, so it can neither fail the request nor mask the original
    // error.
    await db.idempotencyKey.update({ where: { id: row.id }, data: { inFlightUntil: null } }).catch(() => {});
    throw error;
  }

  // Nothing happened, so nothing is owed on replay and the key is free again.
  if (!outcome.stored) await db.idempotencyKey.delete({ where: { id: row.id } }).catch(() => {});
  return sendResult(reply, outcome, false);
}

async function storeOnCommit<T>(
  claimId: string | null,
  runWork: (tx: TenantTxClient) => Promise<IdempotentOutcome<T>>,
  transactionOptions?: { timeout?: number; maxWait?: number },
): Promise<IdempotentResult> {
  const completedAt = new Date();
  return db.$transaction(async tx => {
    const outcome = await runWork(tx);
    const serialized = serializeBody(outcome.body);
    if (claimId) {
      // Deliberately inside the caller's transaction. Hoisting this out reopens
      // the window where the work is committed but its receipt is not, and a
      // retry landing in that window re-runs a completed import.
      await tx.idempotencyKey.update({
        where: { id: claimId },
        data: {
          responseStatus: outcome.status,
          responseBody: serialized,
          completedAt,
          inFlightUntil: null,
          expiresAt: new Date(completedAt.getTime() + RETENTION_MS),
        },
      });
    }
    return { status: outcome.status, serialized, stored: true };
  }, transactionOptions);
}

/** No key: the work still runs in one transaction, it just records nothing. */
function unclaimedContext(): IdempotentContext {
  return {
    async recordIntent(emit) { await emit(); },
    commit: (runWork, transactionOptions) => storeOnCommit(null, runWork, transactionOptions),
  };
}

type ClaimResult =
  | { kind: 'conflict'; code: 'payload' | 'in_flight' }
  | { kind: 'replay'; status: number; serialized: string }
  | { kind: 'claimed'; row: ClaimRow };

async function acquireClaim(input: {
  scope: string;
  key: string;
  tenantId: string;
  fingerprint: string;
}): Promise<ClaimResult> {
  const existing = await db.idempotencyKey.findUnique({
    where: { scope_key: { scope: input.scope, key: input.key } },
    select: CLAIM_FIELDS,
  });

  if (existing) {
    const now = new Date();
    if (!existing.expiresAt || existing.expiresAt.getTime() > now.getTime()) {
      return resolveExisting(existing, input.fingerprint, now);
    }
    // The replay window closed. Drop the stale claim and let the key be taken
    // again rather than answering with a receipt nobody promised to keep.
    await db.idempotencyKey.delete({ where: { id: existing.id } }).catch(() => {});
  }

  const created = await createClaim(input);
  if (created) return { kind: 'claimed', row: created };

  // Lost the insert race to an identical twin. That insert ran in its own
  // transaction, so this re-read is on a clean one rather than an aborted one.
  const winner = await db.idempotencyKey.findUnique({
    where: { scope_key: { scope: input.scope, key: input.key } },
    select: CLAIM_FIELDS,
  });
  if (!winner) return { kind: 'conflict', code: 'in_flight' };
  return resolveExisting(winner, input.fingerprint, new Date());
}

async function createClaim(input: {
  scope: string;
  key: string;
  tenantId: string;
  fingerprint: string;
}): Promise<ClaimRow | null> {
  const now = new Date();
  try {
    return await db.idempotencyKey.create({
      data: {
        tenantId: input.tenantId,
        scope: input.scope,
        key: input.key,
        requestFingerprint: input.fingerprint,
        inFlightUntil: new Date(now.getTime() + LEASE_MS),
        // An attempt that never completes still expires, so an abandoned claim
        // cannot hold a key forever.
        expiresAt: new Date(now.getTime() + RETENTION_MS),
      },
      select: CLAIM_FIELDS,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return null;
    throw error;
  }
}

async function resolveExisting(row: ClaimRow, fingerprint: string, now: Date): Promise<ClaimResult> {
  // Checked before anything else, so a mismatched key is a pure short-circuit:
  // no work, no row touched, no intent recorded.
  if (row.requestFingerprint && row.requestFingerprint !== fingerprint) return { kind: 'conflict', code: 'payload' };
  if (row.responseStatus !== null && row.responseBody !== null) {
    return { kind: 'replay', status: row.responseStatus, serialized: row.responseBody };
  }

  // A prior attempt failed or crashed. Take the lease conditionally, so exactly
  // one of two racing retries proceeds.
  const taken = await db.idempotencyKey.updateMany({
    where: { id: row.id, OR: [{ inFlightUntil: null }, { inFlightUntil: { lt: now } }] },
    data: { inFlightUntil: new Date(now.getTime() + LEASE_MS) },
  });
  if (taken.count !== 1) return { kind: 'conflict', code: 'in_flight' };
  return { kind: 'claimed', row };
}

/**
 * Delete this tenant's claims whose replay window has closed. Runs inside a
 * worker tenant context, so RLS scopes the delete to that tenant; the explicit
 * tenantId keeps the intent readable. Rows with a NULL expiresAt belong to the
 * older claim-guard writers and are deliberately left alone — their subsystems
 * rely on them for their own duplicate suppression.
 */
export async function purgeExpiredIdempotencyKeys(tx: TenantTxClient, tenantId: string): Promise<number> {
  const { count } = await tx.idempotencyKey.deleteMany({
    where: { tenantId, expiresAt: { lt: new Date() } },
  });
  return count;
}
