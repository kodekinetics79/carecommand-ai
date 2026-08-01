import { db } from '../db';
import { computeRpmReadiness } from './rpmReadiness';
import {
  buildRpmEvidenceSnapshot,
  invalidateRpmProviderSignoff,
  lockRpmEvidence,
  rpmPeriodBounds,
} from './rpmEvidence';

export const RPM_AGGREGATE_LOCK_TIMEOUT_MS = 500;

export async function computeAndStoreRpmReadiness(
  tenantId: string,
  patientId: string,
  referenceTime: Date,
  lifecycleLockTimeoutMs?: number,
) {
  const period = rpmPeriodBounds(referenceTime);
  return db.$transaction(async tx => {
    await lockRpmEvidence(tx, tenantId, patientId, period.start, undefined, lifecycleLockTimeoutMs);
    const evidence = await buildRpmEvidenceSnapshot(tx, tenantId, patientId, period);
    const existing = await tx.rPMBillingReadiness.findFirst({ where: { tenantId, patientId, periodStart: period.start } });
    const providerSignoff = Boolean(
      existing?.providerSignoffAt
        && existing.providerSignoffEvidenceVersion === evidence.version
        && existing.providerSignoffEvidenceHash === evidence.hash,
    );
    if (existing?.providerSignoffAt && !providerSignoff) {
      await invalidateRpmProviderSignoff(tx, {
        tenantId,
        patientId,
        period,
        reason: 'evidence_snapshot_mismatch_detected',
      });
    }
    const result = computeRpmReadiness({
      consentGranted: evidence.consentGranted,
      enrollmentActive: evidence.enrollmentActive,
      readingDays: evidence.readingDays,
      reviewMinutes: evidence.reviewMinutes,
      communicationFlag: evidence.communicationFlag,
      providerSignoff,
    });
    const row = await tx.rPMBillingReadiness.upsert({
      where: { tenantId_patientId_periodStart: { tenantId, patientId, periodStart: period.start } },
      create: {
        tenantId, patientId, periodStart: period.start, periodEnd: period.end,
        readingDays: evidence.readingDays, reviewMinutes: evidence.reviewMinutes,
        communicationFlag: evidence.communicationFlag, status: result.status,
        missingRequirements: result.missing,
      },
      update: {
        readingDays: evidence.readingDays, reviewMinutes: evidence.reviewMinutes,
        communicationFlag: evidence.communicationFlag, periodEnd: period.end,
        status: result.status, missingRequirements: result.missing,
      },
    });
    return { row, result, readingDays: evidence.readingDays, period, evidence };
  });
}

/**
 * READY is never counted directly from cached/history rows. Every consumer
 * recomputes the current UTC evidence period, which also invalidates a stale
 * evidence-bound signoff before returning the aggregate.
 */
export async function countProviderReviewedRpmEvidencePatients(
  tenantId: string,
  referenceTime: Date,
  patientIds?: string[] | null,
): Promise<number> {
  if (patientIds && patientIds.length === 0) return 0;
  const uniquePatientIds = await activeRpmEnrollmentPatientIds(tenantId, { patientIds });
  const readiness = await Promise.all(uniquePatientIds.map(async patientId => {
    try {
      return await computeAndStoreRpmReadiness(tenantId, patientId, referenceTime, RPM_AGGREGATE_LOCK_TIMEOUT_MS);
    } catch (error) {
      if (isRpmAggregateQuarantineError(error)) return null;
      throw error;
    }
  }));
  return readiness.filter(item => item?.result.status === 'READY').length;
}

/** Active RPM enrollments whose patient still exists in the same branch. */
export async function activeRpmEnrollmentPatientIds(
  tenantId: string,
  input: { patientIds?: string[] | null; branchId?: string | null } = {},
): Promise<string[]> {
  const enrollments = await db.patientDeviceEnrollment.findMany({
    where: {
      tenantId,
      status: 'active',
      programType: 'rpm',
      ...(input.patientIds ? { patientId: { in: input.patientIds } } : {}),
      ...(input.branchId ? { branchId: input.branchId } : {}),
    },
    select: { patientId: true, branchId: true },
  });
  const candidateIds = [...new Set(enrollments.map(enrollment => enrollment.patientId))];
  if (!candidateIds.length) return [];
  const patients = await db.patient.findMany({
    where: { tenantId, id: { in: candidateIds }, deletedAt: null },
    select: { id: true, branchId: true },
  });
  const activeBranchByPatient = new Map(patients.map(patient => [patient.id, patient.branchId]));
  return [...new Set(enrollments
    .filter(enrollment => enrollment.branchId !== null && activeBranchByPatient.get(enrollment.patientId) === enrollment.branchId)
    .map(enrollment => enrollment.patientId))]
    .sort();
}

export function isRpmAggregateQuarantineError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; cause?: unknown };
  return candidate.code === 'patient_lifecycle_changed'
    || isRpmAggregateQuarantineError(candidate.cause);
}
