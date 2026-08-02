import type { Prisma } from '../../generated/prisma/client';

export const RECEPTIONIST_CALL_LIFECYCLE_LOCK_PREFIX = 'receptionist-call-lifecycle';
export const RECEPTIONIST_CALL_LIFECYCLE_LOCK_TIMEOUT_MS = 5_000;
const MAX_RECEPTIONIST_CALL_LIFECYCLE_LOCK_TIMEOUT_MS = 30_000;

export type ReceptionistCallLifecycleLockParticipant =
  | 'autonomous_booking'
  | 'availability_offer'
  | 'staff_booking_review'
  | 'webhook_persistence'
  | 'webhook_review'
  | 'webhook_bootstrap'
  | 'privacy_consent'
  | 'privacy_artifacts'
  | 'privacy_vendor_delete'
  | 'legal_hold'
  | 'provider_intent_recovery'
  | 'analysis_handoff';

export function receptionistCallLifecycleLockKey(tenantId: string, providerCallId: string): string {
  if (!tenantId.trim() || !providerCallId.trim()) throw new Error('invalid_receptionist_call_lifecycle_lock_identity');
  return `${RECEPTIONIST_CALL_LIFECYCLE_LOCK_PREFIX}:${tenantId}:${providerCallId}`;
}

/** Sole lock contract for any mutation derived from a receptionist provider call. */
export async function acquireReceptionistCallLifecycleLock(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    providerCallId: string;
    participant: ReceptionistCallLifecycleLockParticipant;
    timeoutMs?: number;
  },
): Promise<string> {
  const timeoutMs = input.timeoutMs ?? RECEPTIONIST_CALL_LIFECYCLE_LOCK_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_RECEPTIONIST_CALL_LIFECYCLE_LOCK_TIMEOUT_MS) {
    throw new Error('invalid_receptionist_call_lifecycle_lock_timeout');
  }
  const key = receptionistCallLifecycleLockKey(input.tenantId, input.providerCallId);
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${timeoutMs}ms`}, true)`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
  return key;
}
