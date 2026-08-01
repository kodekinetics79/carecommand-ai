import { createHash } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client';
import { isVerifiedRpmConsentMetadata } from './rpmConsent';
import {
  lockActivePatient,
  isPatientMutationRetryableConflict,
  PATIENT_MUTATION_BUSY_CODE,
  PATIENT_MUTATION_BUSY_MESSAGE,
} from '../patientLifecycle';

export const RPM_EVIDENCE_VERSION = 'rpm-evidence-completeness-v3';
export const RPM_PERIOD_TIMEZONE = 'UTC' as const;

export interface RpmPeriod {
  /** Inclusive immutable UTC calendar-month evidence boundary. */
  start: Date;
  /** Exclusive immutable UTC calendar-month evidence boundary. */
  end: Date;
  /** Current evidence cutoff within the fixed UTC evidence period. */
  asOf: Date;
  /** Stable YYYY-MM identifier for API, audit, and UI correlation. */
  key: string;
  /** Evidence boundaries are intentionally UTC and never server-local time. */
  timeZone: typeof RPM_PERIOD_TIMEZONE;
}

export interface RpmEvidenceSnapshot {
  version: typeof RPM_EVIDENCE_VERSION;
  hash: string;
  consentGranted: boolean;
  enrollmentActive: boolean;
  readingDays: number;
  reviewMinutes: number;
  communicationFlag: boolean;
  qualifyingReadingCount: number;
  excludedReadingCount: number;
}

export function rpmPeriodBounds(referenceTime: Date): RpmPeriod {
  const requestedAsOf = new Date(referenceTime);
  if (!Number.isFinite(requestedAsOf.getTime())) throw new RangeError('RPM reference time must be a valid Date');
  const start = new Date(Date.UTC(requestedAsOf.getUTCFullYear(), requestedAsOf.getUTCMonth(), 1));
  const end = new Date(Date.UTC(requestedAsOf.getUTCFullYear(), requestedAsOf.getUTCMonth() + 1, 1));
  const asOf = new Date(Math.min(requestedAsOf.getTime(), end.getTime() - 1));
  const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start, end, asOf, key, timeZone: RPM_PERIOD_TIMEZONE };
}

export async function lockRpmEvidence(
  tx: Prisma.TransactionClient,
  tenantId: string,
  patientId: string,
  periodStart: Date,
  expectedBranchId?: string | null,
  lifecycleLockTimeoutMs?: number,
): Promise<void> {
  // Global patient evidence lock MUST precede the period lock. It serializes a
  // mutation admitted immediately before UTC midnight with a signoff admitted
  // immediately after it, even when each operation resolves a different month.
  await lockConnectedCarePatientLifecycle(tx, tenantId, patientId, expectedBranchId, lifecycleLockTimeoutMs);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rpm-evidence-global:${tenantId}:${patientId}`})::bigint)`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rpm-evidence:${tenantId}:${patientId}:${periodStart.toISOString()}`})::bigint)`;
}

/** Revalidates active patient and branch authority under the shared row lock. */
export async function lockConnectedCarePatientLifecycle(
  tx: Prisma.TransactionClient,
  tenantId: string,
  patientId: string,
  expectedBranchId?: string | null,
  lifecycleLockTimeoutMs?: number,
): Promise<void> {
  let patient: { id: string; branchId: string; updatedAt: Date } | null;
  try {
    patient = await lockActivePatient(tx, {
      tenantId, patientId,
      ...(expectedBranchId ? { branchId: expectedBranchId } : {}),
      ...(lifecycleLockTimeoutMs ? { timeoutMs: lifecycleLockTimeoutMs } : {}),
    });
  } catch (error) {
    if (!isPatientMutationRetryableConflict(error)) throw error;
    const busy = new Error(PATIENT_MUTATION_BUSY_MESSAGE) as Error & { statusCode: number; code: string };
    busy.statusCode = 409;
    busy.code = PATIENT_MUTATION_BUSY_CODE;
    throw busy;
  }
  if (!patient) {
    const changed = new Error('Patient lifecycle or branch authority changed; refresh before changing clinical evidence') as Error & { statusCode: number; code: string };
    changed.statusCode = 409;
    changed.code = 'patient_lifecycle_changed';
    throw changed;
  }
}

export function rpmPeriodAuditMetadata(period: RpmPeriod) {
  return {
    referencePeriod: period.key,
    periodTimeZone: period.timeZone,
    periodStart: period.start.toISOString(),
    periodEndExclusive: period.end.toISOString(),
    evidenceAsOf: period.asOf.toISOString(),
  } as const;
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
}

function metadataObject(value: Prisma.JsonValue | null): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function buildRpmEvidenceSnapshot(
  tx: Prisma.TransactionClient,
  tenantId: string,
  patientId: string,
  period: RpmPeriod,
): Promise<RpmEvidenceSnapshot> {
  const enrollments = await tx.patientDeviceEnrollment.findMany({
    where: { tenantId, patientId, programType: 'rpm' },
    orderBy: { id: 'asc' },
    select: {
      id: true, branchId: true, providerKey: true, deviceId: true, programType: true,
      status: true, externalRef: true, enrolledAt: true, endedAt: true, updatedAt: true,
    },
  });
  const consent = await tx.patientConsent.findFirst({
    where: { tenantId, patientId, consentType: 'rpm' },
    select: { id: true, granted: true, active: true, method: true, grantedAt: true, revokedAt: true, updatedAt: true },
  });
  const consentVersions = await tx.auditEvent.findMany({
    where: { tenantId, action: 'connectedcare.consent.version_created', resource: 'patientConsent', resourceId: patientId },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    select: { id: true, occurredAt: true, metadata: true },
  });
  const readings = await tx.deviceReading.findMany({
    where: { tenantId, patientId, validationStatus: 'valid', capturedAt: { gte: period.start, lte: period.asOf } },
    orderBy: { id: 'asc' },
    select: {
      id: true, deviceId: true, branchId: true, readingType: true, value: true,
      numericValue: true, valueSecondary: true, unit: true, capturedAt: true,
      receivedAt: true, source: true, validationStatus: true, dedupeKey: true,
      ingestIdentityKey: true, payloadFingerprint: true, createdAt: true,
    },
  });
  const reviewEvents = await tx.auditEvent.findMany({
    where: {
      tenantId,
      action: 'connectedcare.rpm.review_evidence_recorded',
      resource: 'rpmReviewSession',
      occurredAt: { gte: period.start, lte: period.asOf },
    },
    orderBy: { id: 'asc' },
    select: { id: true, resourceId: true, occurredAt: true, metadata: true },
  });

  const deviceIds = [...new Set(enrollments.map(enrollment => enrollment.deviceId).filter((id): id is string => Boolean(id)))];
  const devices = deviceIds.length
    ? await tx.device.findMany({
        where: { tenantId, id: { in: deviceIds } },
        orderBy: { id: 'asc' },
        select: {
          id: true, branchId: true, deviceType: true, vendor: true, model: true,
          serialNumber: true, firmwareVersion: true, status: true, active: true, updatedAt: true,
        },
      })
    : [];

  const matchingConsentVersion = consentVersions.find(version => {
    const metadata = metadataObject(version.metadata);
    const decisionAt = consent?.granted ? consent.grantedAt : consent?.revokedAt;
    return metadata?.consentType === 'rpm'
      && metadata.granted === consent?.granted
      && metadata.evidenceCapturedAt === decisionAt?.toISOString();
  });
  const consentMetadata = metadataObject(matchingConsentVersion?.metadata ?? null);
  const consentGranted = Boolean(
    consent?.granted
      && consent.active
      && consentMetadata?.granted === true
      && typeof consentMetadata.evidenceVersion === 'string'
      && isVerifiedRpmConsentMetadata(consentMetadata),
  );
  // Only automated provider transmissions with a durable provider dedupe key
  // and one unambiguous non-manual RPM enrollment can satisfy transmission-day
  // evidence. Staff-entered/imported observations remain clinically visible but
  // are unverified provenance and never qualify by default.
  const qualifyingReadings = readings.filter(reading => {
    if (reading.source !== 'webhook' || !reading.dedupeKey) return false;
    const covering = enrollments.filter(enrollment => enrollment.providerKey !== 'manual'
      && enrollment.enrolledAt <= reading.capturedAt
      && (!enrollment.endedAt || reading.capturedAt < enrollment.endedAt));
    return covering.length === 1;
  });
  const readingDays = new Set(qualifyingReadings.map(reading => reading.capturedAt.toISOString().slice(0, 10))).size;
  // Review totals are derived exclusively from append-only audit evidence.
  // Mutable evidence-completeness totals are only a display cache and can never
  // satisfy the provider-signoff gate. Minutes are recalculated from the
  // attested timestamps so even forged/stale aggregate fields are irrelevant.
  const patientReviewEvents = reviewEvents.flatMap(event => {
    const metadata = metadataObject(event.metadata);
    if (metadata?.patientId !== patientId) return [];
    const startedAt = typeof metadata.startedAt === 'string' ? new Date(metadata.startedAt) : null;
    const endedAt = typeof metadata.endedAt === 'string' ? new Date(metadata.endedAt) : null;
    if (!startedAt || !endedAt || !Number.isFinite(startedAt.getTime()) || !Number.isFinite(endedAt.getTime())) return [];
    const elapsedMs = endedAt.getTime() - startedAt.getTime();
    if (startedAt < period.start || endedAt > period.asOf || elapsedMs < 60_000 || elapsedMs > 4 * 60 * 60_000) return [];
    return [{
      auditEventId: event.id,
      reviewEventId: event.resourceId,
      occurredAt: event.occurredAt,
      sourceRef: typeof metadata.sourceRef === 'string' ? metadata.sourceRef : null,
      provenance: typeof metadata.provenance === 'string' ? metadata.provenance : null,
      startedAt,
      endedAt,
      reviewMinutes: Math.floor(elapsedMs / 60_000),
      communicationFlag: metadata.communicationFlag === true,
    }];
  });
  const reviewMinutes = patientReviewEvents.reduce((total, event) => total + event.reviewMinutes, 0);
  const communicationFlag = patientReviewEvents.some(event => event.communicationFlag);
  const evidenceAsOf = new Date(Math.max(
    period.start.getTime(),
    ...enrollments.map(enrollment => enrollment.updatedAt.getTime()),
    ...(consent ? [consent.updatedAt.getTime()] : []),
    ...(matchingConsentVersion ? [matchingConsentVersion.occurredAt.getTime()] : []),
    ...devices.map(device => device.updatedAt.getTime()),
    ...readings.flatMap(reading => [reading.createdAt.getTime(), reading.receivedAt.getTime(), reading.capturedAt.getTime()]),
    ...patientReviewEvents.flatMap(event => [event.occurredAt.getTime(), event.endedAt.getTime()]),
  ));

  const canonicalSnapshot = canonicalize({
    version: RPM_EVIDENCE_VERSION,
    tenantId,
    patientId,
    periodSemantics: 'utc-calendar-month',
    periodStart: period.start,
    periodEndExclusive: period.end,
    evidenceAsOf,
    consent: consent ? {
      ...consent,
      evidenceAuditId: matchingConsentVersion?.id ?? null,
      evidenceVersion: typeof consentMetadata?.evidenceVersion === 'string' ? consentMetadata.evidenceVersion : null,
      evidenceCapturedAt: consentMetadata?.evidenceCapturedAt ?? null,
      evidenceGranted: consentMetadata?.granted ?? null,
    } : null,
    enrollments,
    devices,
    readings: readings.map(reading => ({ ...reading, qualifiesAsDeviceTransmission: qualifyingReadings.some(candidate => candidate.id === reading.id) })),
    reviewEvidence: patientReviewEvents,
  });
  const hash = createHash('sha256').update(JSON.stringify(canonicalSnapshot)).digest('hex');

  return {
    version: RPM_EVIDENCE_VERSION,
    hash,
    consentGranted,
    enrollmentActive: enrollments.some(enrollment => enrollment.status === 'active' && Boolean(enrollment.branchId)),
    readingDays,
    reviewMinutes,
    communicationFlag,
    qualifyingReadingCount: qualifyingReadings.length,
    excludedReadingCount: readings.length - qualifyingReadings.length,
  };
}

export interface SignoffInvalidationInput {
  tenantId: string;
  patientId: string;
  period: RpmPeriod;
  reason: string;
  actorUserId?: string | null;
  requestId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  mutationResourceId?: string | null;
  readinessId?: string;
  auditAction?: 'connectedcare.rpm.signoff_invalidated' | 'rpm.provider_signoff_invalidated';
  auditSource?: string;
  occurredAt?: Date;
}

export async function invalidateRpmProviderSignoff(
  tx: Prisma.TransactionClient,
  input: SignoffInvalidationInput,
): Promise<boolean> {
  const current = await tx.rPMBillingReadiness.findFirst({
    where: {
      tenantId: input.tenantId,
      patientId: input.patientId,
      ...(input.readinessId ? { id: input.readinessId } : { periodStart: input.period.start }),
    },
    select: {
      id: true,
      providerSignoffUserId: true,
      providerSignoffAt: true,
      providerSignoffEvidenceHash: true,
      providerSignoffEvidenceVersion: true,
    },
  });
  if (!current?.providerSignoffAt) return false;

  // Persist the immutable record of exactly what is about to be cleared first.
  // Both statements share the caller's transaction, so either both commit or
  // neither does.
  await tx.auditEvent.create({
    data: {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId ?? null,
      action: input.auditAction ?? 'connectedcare.rpm.signoff_invalidated',
      resource: 'rpmEvidenceCompleteness',
      resourceId: input.patientId,
      requestId: input.requestId ?? null,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      metadata: {
        reason: input.reason,
        mutationResourceId: input.mutationResourceId ?? null,
        priorProviderSignoffUserId: current.providerSignoffUserId,
        priorProviderSignoffAt: current.providerSignoffAt.toISOString(),
        priorEvidenceVersion: current.providerSignoffEvidenceVersion,
        priorEvidenceHash: current.providerSignoffEvidenceHash,
        source: input.auditSource ?? 'evidence_mutation',
        provenance: input.reason,
        ...rpmPeriodAuditMetadata(input.period),
      },
      occurredAt: input.occurredAt,
    },
  });
  await tx.rPMBillingReadiness.update({
    where: { id: current.id },
    data: {
      providerSignoffUserId: null,
      providerSignoffAt: null,
      providerSignoffEvidenceHash: null,
      providerSignoffEvidenceVersion: null,
      status: 'NEEDS_REVIEW',
      missingRequirements: ['Provider signoff'],
    },
  });
  return true;
}

export async function invalidateRpmSignoffsForDevice(
  tx: Prisma.TransactionClient,
  input: Omit<SignoffInvalidationInput, 'patientId'> & { deviceId: string },
): Promise<number> {
  const patientIds = await lockRpmEvidenceForDevice(tx, input.tenantId, input.deviceId, input.period.start);
  let invalidated = 0;
  for (const patientId of patientIds) {
    if (await invalidateRpmProviderSignoff(tx, { ...input, patientId, mutationResourceId: input.deviceId })) invalidated++;
  }
  return invalidated;
}

export async function lockRpmEvidenceForDevice(
  tx: Prisma.TransactionClient,
  tenantId: string,
  deviceId: string,
  periodKey: Date,
): Promise<string[]> {
  const enrollments = await tx.patientDeviceEnrollment.findMany({
    where: { tenantId, deviceId, programType: 'rpm' },
    orderBy: { patientId: 'asc' },
    select: { patientId: true },
  });
  const enrolledPatientIds = [...new Set(enrollments.map(enrollment => enrollment.patientId))];
  const activePatients = enrolledPatientIds.length
    ? await tx.patient.findMany({
        where: { tenantId, id: { in: enrolledPatientIds }, deletedAt: null },
        orderBy: { id: 'asc' },
        select: { id: true },
      })
    : [];
  const patientIds = activePatients.map(patient => patient.id);
  for (const patientId of patientIds) {
    await lockRpmEvidence(tx, tenantId, patientId, periodKey);
  }
  return patientIds;
}
