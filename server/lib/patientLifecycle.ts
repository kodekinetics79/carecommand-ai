import type { Prisma } from '../generated/prisma/client';

export const PATIENT_LIFECYCLE_LOCK_PREFIX = 'patient-lifecycle';
export const PATIENT_LIFECYCLE_LOCK_TIMEOUT_MS = 5_000;
export const PATIENT_MUTATION_BUSY_CODE = 'patient_mutation_busy';
export const PATIENT_MUTATION_BUSY_MESSAGE = 'The patient record is busy. Retry after the current patient operation completes.';
const MAX_PATIENT_LIFECYCLE_LOCK_TIMEOUT_MS = 30_000;

export function patientLifecycleLockKey(tenantId: string, patientId: string): string {
  if (!tenantId.trim() || !patientId.trim()) throw new Error('invalid_patient_lifecycle_lock_identity');
  return `${PATIENT_LIFECYCLE_LOCK_PREFIX}:${tenantId}:${patientId}`;
}

/**
 * Canonical patient lifecycle lock. Call-derived booking flows must retain their
 * existing call/slot lock order and acquire this lock only afterwards.
 */
export async function acquirePatientLifecycleLock(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; patientId: string; timeoutMs?: number },
): Promise<string> {
  const timeoutMs = input.timeoutMs ?? PATIENT_LIFECYCLE_LOCK_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_PATIENT_LIFECYCLE_LOCK_TIMEOUT_MS) {
    throw new Error('invalid_patient_lifecycle_lock_timeout');
  }
  const key = patientLifecycleLockKey(input.tenantId, input.patientId);
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${timeoutMs}ms`}, true)`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
  return key;
}

/** Acquires the lifecycle lock and re-reads the canonical patient row under it. */
export async function lockActivePatient(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; patientId: string; branchId?: string },
): Promise<{ id: string; branchId: string; updatedAt: Date } | null> {
  await acquirePatientLifecycleLock(tx, input);
  const rows = await tx.$queryRaw<Array<{ id: string; branchId: string; updatedAt: Date; deletedAt: Date | null }>>`
    SELECT id, "branchId", "updatedAt", "deletedAt"
    FROM "Patient"
    WHERE id = ${input.patientId}::uuid
      AND "tenantId" = ${input.tenantId}::uuid
      AND (${input.branchId ?? null}::uuid IS NULL OR "branchId" = ${input.branchId ?? null}::uuid)
    FOR UPDATE
  `;
  const patient = rows[0];
  if (!patient || patient.deletedAt) return null;
  return { id: patient.id, branchId: patient.branchId, updatedAt: patient.updatedAt };
}

export function isPatientLifecycleLockTimeout(error: unknown): boolean {
  return patientMutationPgCode(error) === '55P03'
    || patientMutationErrorMessage(error).includes('lock timeout');
}

/** Lock timeout/deadlock errors are safe to expose only as one retry contract. */
export function isPatientMutationRetryableConflict(error: unknown): boolean {
  const code = patientMutationPgCode(error);
  return code === '55P03' || code === '40P01'
    || patientMutationErrorMessage(error).includes('lock timeout')
    || patientMutationErrorMessage(error).includes('deadlock detected');
}

export function patientMutationBusyPayload(error: unknown): { error: string; message: string } | null {
  return isPatientMutationRetryableConflict(error)
    ? { error: PATIENT_MUTATION_BUSY_CODE, message: PATIENT_MUTATION_BUSY_MESSAGE }
    : null;
}

function patientMutationPgCode(error: unknown): unknown {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { code?: unknown; meta?: { code?: unknown }; cause?: unknown };
  const code = candidate.meta?.code ?? candidate.code;
  if (code === '55P03' || code === '40P01') return code;
  return patientMutationPgCode(candidate.cause) ?? code ?? null;
}

function patientMutationErrorMessage(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const candidate = error as { meta?: { message?: unknown }; message?: unknown; cause?: unknown };
  const message = typeof candidate.meta?.message === 'string'
    ? candidate.meta.message
    : typeof candidate.message === 'string' ? candidate.message : '';
  return `${message} ${patientMutationErrorMessage(candidate.cause)}`.toLowerCase();
}
