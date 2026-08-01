import type { Prisma } from '../generated/prisma/client';

export const PATIENT_LIFECYCLE_LOCK_PREFIX = 'patient-lifecycle';
export const PATIENT_LIFECYCLE_LOCK_TIMEOUT_MS = 5_000;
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
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; meta?: { code?: unknown; message?: unknown }; message?: unknown };
  return candidate.code === '55P03'
    || candidate.meta?.code === '55P03'
    || (typeof candidate.meta?.message === 'string' && candidate.meta.message.includes('lock timeout'))
    || (typeof candidate.message === 'string' && candidate.message.includes('lock timeout'));
}
