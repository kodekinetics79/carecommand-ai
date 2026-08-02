import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { Prisma, type PatientDeviceEnrollment } from '../../generated/prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { requireRoles } from '../../plugins/roles';
import { requireFeature } from '../../lib/entitlements';
import { assertBranchAccess } from '../../lib/scope';
import { decryptSecret } from '../../lib/security';
import {
  verifyWebhookSignature,
  normalizeWebhook,
  legacyReadingDedupeKey,
  readingDedupeKey,
  readingIngestIdentityKey,
  isPlausibleNormalizedReading,
  canonicalizeExternalIdentifier,
} from '../../lib/connectedCare/deviceAdapters';
import { resolveRule, evaluateSeverity, weightBaselines, type Severity } from '../../lib/monitoring';
import { computeRpmReadiness, RPM_MIN_READING_DAYS } from '../../lib/connectedCare/rpmReadiness';
import { DEVICE_KEYS } from '../../lib/connectedCare/catalog';
import { enterTenantContext } from '../../lib/tenantContext';
import { resolveDeviceWebhookVerifier } from '../../lib/tenantIngressResolvers';
import {
  buildRpmEvidenceSnapshot,
  invalidateRpmProviderSignoff,
  lockConnectedCarePatientLifecycle,
  lockRpmEvidence,
  RPM_EVIDENCE_VERSION,
  rpmPeriodAuditMetadata,
  rpmPeriodBounds,
} from '../../lib/connectedCare/rpmEvidence';
import {
  activeRpmEnrollmentPatientIds,
  computeAndStoreRpmReadiness,
  isRpmAggregateQuarantineError,
  RPM_AGGREGATE_LOCK_TIMEOUT_MS,
} from '../../lib/connectedCare/rpmReadinessService';
import {
  isVerifiedRpmConsentMetadata,
  nextConsentEvidenceCapturedAt,
  RPM_CONSENT_TEMPLATE,
  rpmConsentDisclosureSha256,
} from '../../lib/connectedCare/rpmConsent';

const uuid = z.string().uuid();
const manageRoles = requireRoles('OWNER', 'ADMIN', 'MANAGER');
const clinicalRoles = requireRoles('OWNER', 'ADMIN', 'MANAGER', 'PROVIDER');
const tenantAdminRoles = requireRoles('OWNER', 'ADMIN');
const providerRole = requireRoles('PROVIDER');
const deviceKey = z.enum(DEVICE_KEYS as [string, ...string[]]);
const ENROLLMENT_EXTERNAL_REF_CONFLICT = 'Provider patient reference is unavailable for activation; update the provider mapping and retry';

function isEnrollmentUniqueConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

async function lockEnrollmentExternalRef(
  tx: Prisma.TransactionClient,
  tenantId: string,
  providerKey: string,
  externalRef: string,
  currentEnrollmentId?: string,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`device-enrollment:${tenantId}:${providerKey}:${externalRef}`})::bigint)`;
  return tx.patientDeviceEnrollment.findFirst({
    where: {
      tenantId,
      providerKey,
      externalRef,
      status: { not: 'ended' },
      ...(currentEnrollmentId ? { id: { not: currentEnrollmentId } } : {}),
    },
    select: { id: true },
  });
}

async function assertPatientEnrollmentAccess(request: FastifyRequest, patientId: string, requireActiveRpm = false) {
  const tenantId = request.auth.tenantId;
  const patient = await db.patient.findFirst({
    where: { id: patientId, tenantId, deletedAt: null },
    select: { id: true, branchId: true },
  });
  if (!patient) throw request.server.httpErrors.notFound('Patient not found');
  assertBranchAccess(request, patient.branchId);

  const enrollment = requireActiveRpm
    ? await db.patientDeviceEnrollment.findFirst({
        where: { tenantId, patientId, branchId: patient.branchId, status: 'active', programType: 'rpm' },
        select: { id: true, branchId: true },
      })
    : null;
  if (requireActiveRpm && !enrollment) throw request.server.httpErrors.conflict('Patient does not have an active RPM enrollment in this branch');
  return { patient, enrollment };
}

async function patientNames(tenantId: string, ids: (string | null | undefined)[]) {
  const unique = [...new Set(ids.filter((v): v is string => !!v))];
  if (!unique.length) return new Map<string, string>();
  const rows = await db.patient.findMany({ where: { id: { in: unique }, tenantId, deletedAt: null }, select: { id: true, firstName: true, lastName: true } });
  return new Map(rows.map(p => [p.id, `${p.firstName} ${p.lastName}`]));
}

// ── Protected management routes ─────────────────────────────────────────────
export const connectedCareRoutes: FastifyPluginAsync = async app => {
  app.addHook('preHandler', requireFeature('device_integration'));
  app.addHook('preHandler', clinicalRoles);

  // Enrollments
  app.get('/consent-template/rpm', async request => {
    await audit(request, { action: 'connectedcare.consent_template.read', resource: 'rpmConsentTemplate', resourceId: RPM_CONSENT_TEMPLATE.id, metadata: { templateVersion: RPM_CONSENT_TEMPLATE.version } });
    return { ...RPM_CONSENT_TEMPLATE, disclosureSha256: rpmConsentDisclosureSha256() };
  });

  app.get('/enrollments', async request => {
    const branchId = request.auth.branchId ?? null;
    // Filter archived and branch-divergent legacy rows before the limit. Doing
    // this after a capped enrollment query could let a backlog of dirty rows
    // starve valid enrollments from the response.
    const rows = await db.$queryRaw<PatientDeviceEnrollment[]>`
      SELECT enrollment.*
      FROM "PatientDeviceEnrollment" AS enrollment
      INNER JOIN "Patient" AS patient
        ON patient."tenantId" = enrollment."tenantId"
       AND patient."id" = enrollment."patientId"
       AND patient."deletedAt" IS NULL
       AND patient."branchId" = enrollment."branchId"
      WHERE enrollment."tenantId" = ${request.auth.tenantId}::uuid
        AND (${branchId}::uuid IS NULL OR enrollment."branchId" = ${branchId}::uuid)
      ORDER BY enrollment."enrolledAt" DESC
      LIMIT 200
    `;
    const names = await patientNames(request.auth.tenantId, rows.map(r => r.patientId));
    const consentRows = await db.patientConsent.findMany({
      where: { tenantId: request.auth.tenantId, patientId: { in: [...new Set(rows.map(row => row.patientId))] }, consentType: 'rpm' },
      select: { patientId: true, granted: true, method: true, grantedAt: true, revokedAt: true, updatedAt: true },
    });
    const consentEvidence = await db.auditEvent.findMany({
      where: {
        tenantId: request.auth.tenantId, resource: 'patientConsent',
        action: 'connectedcare.consent.version_created',
        resourceId: { in: [...new Set(rows.map(row => row.patientId))] },
        metadata: { path: ['consentType'], equals: 'rpm' },
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      select: { resourceId: true, metadata: true },
    });
    const evidenceByPatient = new Map<string, Record<string, unknown>[]>();
    for (const event of consentEvidence) {
      if (!event.resourceId) continue;
      const metadata = event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata) ? event.metadata as Record<string, unknown> : null;
      if (!metadata) continue;
      const versions = evidenceByPatient.get(event.resourceId) ?? [];
      versions.push(metadata);
      evidenceByPatient.set(event.resourceId, versions);
    }
    const consentByPatient = new Map(consentRows.map(consent => [consent.patientId, consent]));
    const verifiedByPatient = new Map(consentRows.map(consent => {
      const decisionAt = consent.granted ? consent.grantedAt : consent.revokedAt;
      const matchingVersion = evidenceByPatient.get(consent.patientId)?.find(metadata =>
        metadata.granted === consent.granted
        && metadata.evidenceCapturedAt === decisionAt?.toISOString(),
      );
      return [consent.patientId, isVerifiedRpmConsentMetadata(matchingVersion ?? null)] as const;
    }));
    await audit(request, { action: 'connectedcare.enrollment.list_read', resource: 'patientDeviceEnrollment', metadata: { count: rows.length, lifecycleFilter: 'active_patient_matching_branch' } });
    return rows.map(r => {
      const consent = consentByPatient.get(r.patientId);
      return {
        id: r.id, patientId: r.patientId, patientName: names.get(r.patientId) ?? 'Unknown',
        providerKey: r.providerKey, programType: r.programType, status: r.status,
        externalRef: r.externalRef, enrolledAt: r.enrolledAt, endedAt: r.endedAt,
        rpmConsent: consent ? {
          granted: consent.granted, method: consent.method, grantedAt: consent.grantedAt,
          revokedAt: consent.revokedAt, updatedAt: consent.updatedAt,
          verifiedEvidence: verifiedByPatient.get(r.patientId) === true,
        } : null,
      };
    });
  });

  app.post('/enrollments', { preHandler: manageRoles }, async (request, reply) => {
    const input = z.object({ patientId: uuid, providerKey: deviceKey, programType: z.enum(['rpm', 'ccm', 'general']).default('rpm'), externalRef: z.unknown().optional(), deviceId: uuid.optional() }).parse(request.body);
    const externalRefResult = canonicalizeExternalIdentifier(input.externalRef);
    if (!externalRefResult.valid) throw app.httpErrors.badRequest('Provider patient reference is invalid');
    const externalRef = externalRefResult.value;
    const tenantId = request.auth.tenantId;
    const patient = await db.patient.findFirst({ where: { id: input.patientId, tenantId, deletedAt: null }, select: { id: true, branchId: true } });
    if (!patient) throw app.httpErrors.notFound('Patient not found');
    assertBranchAccess(request, patient.branchId);
    if (input.deviceId) {
      const device = await db.device.findFirst({ where: { id: input.deviceId, tenantId, active: true, OR: [{ branchId: patient.branchId }, { branchId: null }] }, select: { id: true } });
      if (!device) throw app.httpErrors.badRequest('Device is not active for this tenant and branch');
    }
    const referenceTime = new Date();
    const period = rpmPeriodBounds(referenceTime);
    let row;
    try {
      row = await db.$transaction(async tx => {
        await lockRpmEvidence(tx, tenantId, input.patientId, period.start, patient.branchId);
        const current = await tx.patientDeviceEnrollment.findUnique({
          where: { tenantId_patientId_providerKey: { tenantId, patientId: input.patientId, providerKey: input.providerKey } },
          select: { id: true, externalRef: true },
        });
        // Omitting externalRef preserves an existing mapping, so that retained
        // canonical identity must be locked and checked before reactivation too.
        const effectiveExternalRef = externalRef ?? current?.externalRef ?? undefined;
        if (effectiveExternalRef) {
          const collision = await lockEnrollmentExternalRef(tx, tenantId, input.providerKey, effectiveExternalRef, current?.id);
          if (collision) throw app.httpErrors.conflict(ENROLLMENT_EXTERNAL_REF_CONFLICT);
        }
        const enrollment = await tx.patientDeviceEnrollment.upsert({
          where: { tenantId_patientId_providerKey: { tenantId, patientId: input.patientId, providerKey: input.providerKey } },
          create: { tenantId, patientId: input.patientId, branchId: patient.branchId, providerKey: input.providerKey, programType: input.programType, externalRef: effectiveExternalRef, deviceId: input.deviceId, status: 'active', enrolledAt: referenceTime },
          update: { branchId: patient.branchId, status: 'active', programType: input.programType, externalRef: effectiveExternalRef, deviceId: input.deviceId ?? undefined, endedAt: null },
          select: { id: true, status: true },
        });
        await invalidateRpmProviderSignoff(tx, {
          tenantId, patientId: input.patientId, period,
          reason: 'enrollment_mutated', actorUserId: request.auth.userId,
          requestId: request.id, ipAddress: request.ip,
          userAgent: request.headers['user-agent'], mutationResourceId: enrollment.id,
        });
        await tx.auditEvent.create({
          data: {
            tenantId, actorUserId: request.auth.userId,
            action: 'connectedcare.enrollment.created', resource: 'patientDeviceEnrollment',
            resourceId: enrollment.id, requestId: request.id, ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
            metadata: { providerKey: input.providerKey, programType: input.programType },
          },
        });
        return enrollment;
      });
    } catch (error) {
      if (isEnrollmentUniqueConflict(error)) throw app.httpErrors.conflict(ENROLLMENT_EXTERNAL_REF_CONFLICT);
      throw error;
    }
    return reply.code(201).send(row);
  });

  app.patch('/enrollments/:id', { preHandler: manageRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const { status } = z.object({ status: z.enum(['active', 'paused', 'ended']) }).parse(request.body);
    const existing = await db.patientDeviceEnrollment.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Enrollment not found');
    if (!existing.branchId) throw app.httpErrors.conflict('Enrollment is missing branch attribution');
    assertBranchAccess(request, existing.branchId);
    const referenceTime = new Date();
    const period = rpmPeriodBounds(referenceTime);
    let row;
    try {
      row = await db.$transaction(async tx => {
        await lockRpmEvidence(tx, request.auth.tenantId, existing.patientId, period.start, existing.branchId);
        const current = await tx.patientDeviceEnrollment.findFirst({
          where: { id, tenantId: request.auth.tenantId },
          select: { id: true, patientId: true, providerKey: true, externalRef: true },
        });
        if (!current) throw app.httpErrors.notFound('Enrollment not found');
        if (status === 'active' && current.externalRef) {
          const collision = await lockEnrollmentExternalRef(tx, request.auth.tenantId, current.providerKey, current.externalRef, current.id);
          if (collision) throw app.httpErrors.conflict(ENROLLMENT_EXTERNAL_REF_CONFLICT);
        }
        const updated = await tx.patientDeviceEnrollment.update({ where: { id }, data: { status, endedAt: status === 'ended' ? referenceTime : null }, select: { id: true, status: true } });
        await invalidateRpmProviderSignoff(tx, {
          tenantId: request.auth.tenantId, patientId: current.patientId,
          period, reason: 'enrollment_mutated',
          actorUserId: request.auth.userId, requestId: request.id,
          ipAddress: request.ip, userAgent: request.headers['user-agent'], mutationResourceId: id,
        });
        await tx.auditEvent.create({
          data: {
            tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
            action: 'connectedcare.enrollment.updated', resource: 'patientDeviceEnrollment',
            resourceId: id, requestId: request.id, ipAddress: request.ip,
            userAgent: request.headers['user-agent'], metadata: { status },
          },
        });
        return updated;
      });
    } catch (error) {
      if (isEnrollmentUniqueConflict(error)) throw app.httpErrors.conflict(ENROLLMENT_EXTERNAL_REF_CONFLICT);
      throw error;
    }
    return row;
  });

  // Consent
  app.get('/consent', async request => {
    const q = z.object({ patientId: uuid }).parse(request.query);
    await assertPatientEnrollmentAccess(request, q.patientId);
    const rows = await db.patientConsent.findMany({ where: { tenantId: request.auth.tenantId, patientId: q.patientId }, orderBy: { updatedAt: 'desc' } });
    await audit(request, { action: 'connectedcare.consent.read', resource: 'patientConsent', resourceId: q.patientId, metadata: { count: rows.length } });
    return rows.map(r => ({ id: r.id, consentType: r.consentType, granted: r.granted, method: r.method, grantedAt: r.grantedAt, revokedAt: r.revokedAt, evidenceModel: 'immutable_audit_version' }));
  });

  app.post('/consent', { preHandler: manageRoles }, async (request, reply) => {
    const input = z.object({
      patientId: uuid,
      consentType: z.enum(['rpm', 'communication', 'data_sharing']).default('rpm'),
      granted: z.boolean(),
      method: z.enum(['verbal', 'written', 'portal', 'esign']).optional(),
      templateId: z.literal(RPM_CONSENT_TEMPLATE.id).optional(),
      templateVersion: z.literal(RPM_CONSENT_TEMPLATE.version).optional(),
      attestationAccepted: z.literal(true).optional(),
    }).superRefine((value, context) => {
      if (value.granted && !value.method) context.addIssue({ code: 'custom', path: ['method'], message: 'Consent capture method is required when consent is granted' });
      if (value.consentType === 'rpm') {
        if (!value.templateId) context.addIssue({ code: 'custom', path: ['templateId'], message: 'The canonical RPM consent template identifier is required' });
        if (!value.templateVersion) context.addIssue({ code: 'custom', path: ['templateVersion'], message: 'The canonical RPM consent template version is required' });
        if (value.attestationAccepted !== true) context.addIssue({ code: 'custom', path: ['attestationAccepted'], message: 'The canonical RPM disclosure attestation is required' });
      }
    }).parse(request.body);
    const tenantId = request.auth.tenantId;
    const { patient } = await assertPatientEnrollmentAccess(request, input.patientId);
    const requestedPeriod = rpmPeriodBounds(new Date());
    const result = await db.$transaction(async tx => {
      if (input.consentType === 'rpm') {
        await lockRpmEvidence(tx, tenantId, input.patientId, requestedPeriod.start, patient.branchId);
      } else {
        await lockConnectedCarePatientLifecycle(tx, tenantId, input.patientId, patient.branchId);
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rpm-consent:${tenantId}:${input.patientId}:${input.consentType}`})::bigint)`;
      const previousVersion = await tx.auditEvent.findFirst({
        where: {
          tenantId,
          action: 'connectedcare.consent.version_created',
          resource: 'patientConsent',
          resourceId: input.patientId,
          metadata: { path: ['consentType'], equals: input.consentType },
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        select: { occurredAt: true },
      });
      const evidenceCapturedAt = nextConsentEvidenceCapturedAt(new Date(), previousVersion?.occurredAt);
      const evidenceVersion = randomUUID();
      const period = rpmPeriodBounds(evidenceCapturedAt);
      if (input.consentType === 'rpm' && period.start.getTime() !== requestedPeriod.start.getTime()) {
        // The global evidence lock is already held, so taking the corrected
        // UTC-period lock cannot race a signoff across the month boundary.
        await lockRpmEvidence(tx, tenantId, input.patientId, period.start, patient.branchId);
      }
      const current = await tx.patientConsent.upsert({
        where: { tenantId_patientId_consentType: { tenantId, patientId: input.patientId, consentType: input.consentType } },
        create: { tenantId, patientId: input.patientId, consentType: input.consentType, granted: input.granted, method: input.method, grantedAt: input.granted ? evidenceCapturedAt : null, revokedAt: input.granted ? null : evidenceCapturedAt },
        update: { granted: input.granted, method: input.method, grantedAt: input.granted ? evidenceCapturedAt : undefined, revokedAt: input.granted ? null : evidenceCapturedAt },
        select: { id: true, granted: true },
      });
      await tx.auditEvent.create({
        data: {
          tenantId,
          actorUserId: request.auth.userId,
          action: 'connectedcare.consent.version_created',
          resource: 'patientConsent',
          resourceId: input.patientId,
          requestId: request.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          metadata: {
            evidenceVersion, evidenceCapturedAt: evidenceCapturedAt.toISOString(), consentType: input.consentType,
            granted: input.granted, method: input.method ?? null, source: 'authenticated_staff_attestation', snapshotId: current.id,
            ...(input.consentType === 'rpm' ? {
              templateId: RPM_CONSENT_TEMPLATE.id, templateVersion: RPM_CONSENT_TEMPLATE.version,
              disclosureSnapshot: RPM_CONSENT_TEMPLATE.disclosure, disclosureSha256: rpmConsentDisclosureSha256(),
              purpose: RPM_CONSENT_TEMPLATE.purpose, jurisdiction: RPM_CONSENT_TEMPLATE.jurisdiction,
              attestationTerms: RPM_CONSENT_TEMPLATE.attestationTerms, attestationAccepted: input.attestationAccepted,
              ...rpmPeriodAuditMetadata(period),
            } : {}),
          },
          occurredAt: evidenceCapturedAt,
        },
      });
      if (input.consentType === 'rpm') {
        await invalidateRpmProviderSignoff(tx, {
          tenantId, patientId: input.patientId, period,
          reason: 'consent_evidence_mutated', actorUserId: request.auth.userId,
          requestId: request.id, ipAddress: request.ip,
          userAgent: request.headers['user-agent'], mutationResourceId: current.id,
        });
      }
      return { row: current, evidenceVersion, evidenceCapturedAt };
    });
    if (input.consentType === 'rpm') await computeAndStoreRpmReadiness(tenantId, input.patientId, result.evidenceCapturedAt).catch(() => {});
    return reply.code(201).send({ ...result.row, evidenceVersion: result.evidenceVersion, evidenceModel: 'immutable_audit_version' });
  });

  // Sync logs
  app.get('/sync-logs', async request => {
    const q = z.object({ providerKey: z.string().optional(), limit: z.coerce.number().min(1).max(200).default(50) }).parse(request.query);
    const rows = await db.deviceProviderSyncLog.findMany({ where: { tenantId: request.auth.tenantId, ...(q.providerKey ? { providerKey: q.providerKey } : {}) }, orderBy: { createdAt: 'desc' }, take: q.limit, select: { id: true, providerKind: true, providerKey: true, direction: true, event: true, status: true, httpStatus: true, signatureValid: true, readingsIngested: true, alertsCreated: true, message: true, createdAt: true } });
    await audit(request, { action: 'connectedcare.sync_log.list_read', resource: 'deviceProviderSyncLog', metadata: { count: rows.length, providerKey: q.providerKey ?? null } });
    return rows;
  });

  app.get('/sync-logs/:id', { preHandler: tenantAdminRoles }, async request => {
    if (request.auth.branchId) throw app.httpErrors.forbidden('Raw provider payloads require tenant-wide administrator access');
    const { id } = z.object({ id: uuid }).parse(request.params);
    const row = await db.deviceProviderSyncLog.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!row) throw app.httpErrors.notFound('Sync log not found');
    await audit(request, { action: 'connectedcare.sync_log.raw_read', resource: 'deviceProviderSyncLog', resourceId: id, metadata: { providerKey: row.providerKey } });
    return row; // includes raw payload for the "view raw sync log" action
  });

  // RPM evidence completeness and provider review workflow. This is never a
  // reimbursement, coverage, coding, or claim-submission determination.
  app.get('/rpm-readiness', async request => {
    const tenantId = request.auth.tenantId;
    const referenceTime = new Date();
    const referencePeriod = rpmPeriodBounds(referenceTime);
    const patientIds = await activeRpmEnrollmentPatientIds(tenantId, { branchId: request.auth.branchId });
    const names = await patientNames(tenantId, patientIds);
    const computedRows = await Promise.all(patientIds.map(async pid => {
      try {
        const { row, result, readingDays, evidence } = await computeAndStoreRpmReadiness(
          tenantId, pid, referenceTime, RPM_AGGREGATE_LOCK_TIMEOUT_MS,
        );
        return {
          patientId: pid, patientName: names.get(pid) ?? 'Unknown', status: result.status,
          missing: result.missing, requirements: result.requirements, readingDays,
          reviewMinutes: row.reviewMinutes, communicationFlag: row.communicationFlag,
          providerSignoffAt: row.providerSignoffAt, minReadingDays: RPM_MIN_READING_DAYS,
          evidenceVersion: evidence.version, evidenceHash: evidence.hash,
          qualifyingReadingCount: evidence.qualifyingReadingCount,
          excludedReadingCount: evidence.excludedReadingCount,
          referencePeriod: {
            key: referencePeriod.key, timeZone: referencePeriod.timeZone,
            start: referencePeriod.start, endExclusive: referencePeriod.end, asOf: referencePeriod.asOf,
          },
        };
      } catch (error) {
        if (isRpmAggregateQuarantineError(error)) return null;
        throw error;
      }
    }));
    const rows = computedRows.filter((row): row is NonNullable<typeof row> => row !== null);
    await audit(request, { action: 'connectedcare.rpm_readiness.read', resource: 'rpmEvidenceCompleteness', metadata: { patientCount: rows.length, source: 'server_recomputed', provenance: 'canonical_versioned_snapshot', ...rpmPeriodAuditMetadata(referencePeriod) } });
    return rows.sort((a, b) => (a.status === 'READY' ? 1 : 0) - (b.status === 'READY' ? 1 : 0));
  });

  // Record clinical review minutes / patient communication for the period.
  app.patch('/rpm-readiness/:patientId/review', { preHandler: clinicalRoles }, async request => {
    const { patientId } = z.object({ patientId: uuid }).parse(request.params);
    const input = z.object({
      reviewEventId: uuid,
      sourceRef: z.string().trim().min(8).max(120),
      provenance: z.enum(['EHR_TIMER', 'DEVICE_SESSION', 'MANUAL_ATTESTATION']),
      startedAt: z.coerce.date(),
      endedAt: z.coerce.date(),
      communicationFlag: z.boolean().default(false),
    }).parse(request.body ?? {});
    const tenantId = request.auth.tenantId;
    const referenceTime = new Date();
    const period = rpmPeriodBounds(referenceTime);
    const { patient } = await assertPatientEnrollmentAccess(request, patientId, true);
    const elapsedMs = input.endedAt.getTime() - input.startedAt.getTime();
    if (elapsedMs < 60_000 || elapsedMs > 4 * 60 * 60_000) throw app.httpErrors.badRequest('Review session must be between 1 and 240 minutes');
    if (input.startedAt < period.start || input.endedAt >= period.end || input.endedAt > new Date(referenceTime.getTime() + 60_000)) throw app.httpErrors.badRequest('Review session is outside the current UTC period');
    const reviewMinutes = Math.floor(elapsedMs / 60_000);
    const recorded = await db.$transaction(async tx => {
      await lockRpmEvidence(tx, tenantId, patientId, period.start, patient.branchId);
      const replay = await tx.auditEvent.findFirst({ where: { tenantId, action: 'connectedcare.rpm.review_evidence_recorded', resourceId: input.reviewEventId }, select: { id: true } });
      if (replay) return false;
      const prior = await tx.auditEvent.findMany({
        where: { tenantId, action: 'connectedcare.rpm.review_evidence_recorded', resource: 'rpmReviewSession', occurredAt: { gte: period.start }, metadata: { path: ['patientId'], equals: patientId } },
        select: { metadata: true },
      });
      for (const event of prior) {
        const metadata = event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata) ? event.metadata as Record<string, unknown> : null;
        if (metadata?.patientId !== patientId) continue;
        if (metadata.sourceRef === input.sourceRef) throw app.httpErrors.conflict('Review source reference has already been recorded');
        const priorStart = typeof metadata.startedAt === 'string' ? new Date(metadata.startedAt) : null;
        const priorEnd = typeof metadata.endedAt === 'string' ? new Date(metadata.endedAt) : null;
        if (priorStart && priorEnd && input.startedAt < priorEnd && input.endedAt > priorStart) throw app.httpErrors.conflict('Review session overlaps evidence already recorded for this patient');
      }
      await tx.auditEvent.create({ data: { tenantId, actorUserId: request.auth.userId, action: 'connectedcare.rpm.review_evidence_recorded', resource: 'rpmReviewSession', resourceId: input.reviewEventId, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], occurredAt: referenceTime, metadata: { patientId, sourceRef: input.sourceRef, source: 'authenticated_clinical_session', provenance: input.provenance, startedAt: input.startedAt.toISOString(), endedAt: input.endedAt.toISOString(), reviewMinutes, communicationFlag: input.communicationFlag, ...rpmPeriodAuditMetadata(period) } } });
      await invalidateRpmProviderSignoff(tx, {
        tenantId, patientId, period,
        reason: 'review_evidence_mutated', actorUserId: request.auth.userId,
        requestId: request.id, ipAddress: request.ip,
        userAgent: request.headers['user-agent'], mutationResourceId: input.reviewEventId,
      });
      return true;
    });
    const { result } = await computeAndStoreRpmReadiness(tenantId, patientId, referenceTime);
    return { ...result, recorded, reviewEventId: input.reviewEventId, reviewMinutes: recorded ? reviewMinutes : 0 };
  });

  // Provider signoff. Never auto-submits a claim.
  app.post('/rpm-readiness/:patientId/signoff', { preHandler: providerRole }, async request => {
    const { patientId } = z.object({ patientId: uuid }).parse(request.params);
    const tenantId = request.auth.tenantId;
    const referenceTime = new Date();
    const period = rpmPeriodBounds(referenceTime);
    const { patient } = await assertPatientEnrollmentAccess(request, patientId, true);
    const clinician = await db.user.findFirst({
      where: { id: request.auth.userId, tenantId, active: true, role: 'PROVIDER', providerProfile: { is: { tenantId, branchId: patient.branchId } } },
      select: { id: true, providerProfile: { select: { id: true, branchId: true } } },
    });
    if (!clinician?.providerProfile) throw app.httpErrors.forbidden('An active provider profile in the patient branch is required for signoff');
    const providerProfileId = clinician.providerProfile.id;
    const expected = z.object({
      expectedEvidenceVersion: z.literal(RPM_EVIDENCE_VERSION),
      expectedEvidenceHash: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().parse(request.body ?? {});
    return db.$transaction(async tx => {
      await lockRpmEvidence(tx, tenantId, patientId, period.start, patient.branchId);
      const evidence = await buildRpmEvidenceSnapshot(tx, tenantId, patientId, period);
      if (expected.expectedEvidenceVersion !== evidence.version || expected.expectedEvidenceHash !== evidence.hash) {
        throw app.httpErrors.conflict('RPM evidence changed after provider review; refresh the evidence checklist and review again');
      }
      const withoutSignoff = computeRpmReadiness({
        consentGranted: evidence.consentGranted,
        enrollmentActive: evidence.enrollmentActive,
        readingDays: evidence.readingDays,
        reviewMinutes: evidence.reviewMinutes,
        communicationFlag: evidence.communicationFlag,
        providerSignoff: false,
      });
      if (withoutSignoff.status === 'MISSING_REQUIREMENTS') {
        throw app.httpErrors.conflict(`Provider signoff requires complete current evidence: ${withoutSignoff.missing.join('; ')}`);
      }
      const signoffAt = referenceTime;
      const result = computeRpmReadiness({
        consentGranted: evidence.consentGranted,
        enrollmentActive: evidence.enrollmentActive,
        readingDays: evidence.readingDays,
        reviewMinutes: evidence.reviewMinutes,
        communicationFlag: evidence.communicationFlag,
        providerSignoff: true,
      });
      await tx.rPMBillingReadiness.upsert({
        where: { tenantId_patientId_periodStart: { tenantId, patientId, periodStart: period.start } },
        create: {
          tenantId, patientId, periodStart: period.start, periodEnd: period.end,
          readingDays: evidence.readingDays, reviewMinutes: evidence.reviewMinutes,
          communicationFlag: evidence.communicationFlag,
          providerSignoffUserId: request.auth.userId, providerSignoffAt: signoffAt,
          providerSignoffEvidenceVersion: evidence.version,
          providerSignoffEvidenceHash: evidence.hash,
          status: result.status, missingRequirements: result.missing,
        },
        update: {
          readingDays: evidence.readingDays, reviewMinutes: evidence.reviewMinutes,
          communicationFlag: evidence.communicationFlag, periodEnd: period.end,
          providerSignoffUserId: request.auth.userId, providerSignoffAt: signoffAt,
          providerSignoffEvidenceVersion: evidence.version,
          providerSignoffEvidenceHash: evidence.hash,
          status: result.status, missingRequirements: result.missing,
        },
      });
      await tx.auditEvent.create({
        data: {
          tenantId,
          actorUserId: request.auth.userId,
          action: 'connectedcare.rpm.signoff',
          resource: 'rpmEvidenceCompleteness',
          resourceId: patientId,
          requestId: request.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          metadata: {
            providerProfileId, signedAt: signoffAt.toISOString(),
            evidenceModel: 'canonical_versioned_snapshot',
            evidenceVersion: evidence.version, evidenceHash: evidence.hash,
            source: 'authenticated_provider_review',
            provenance: 'canonical_evidence_hash_acknowledgement',
            ...rpmPeriodAuditMetadata(period),
          },
          occurredAt: signoffAt,
        },
      });
      return result;
    });
  });
};

// ── Public webhook receiver (signature-verified, no JWT) ────────────────────
export const connectedCareWebhookRoutes: FastifyPluginAsync = async app => {
  app.post('/:tenantId/providers/:key/webhook', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (request, reply) => {
    const referenceTime = new Date();
    const { tenantId: tenantSelector, key } = z.object({ tenantId: uuid, key: deviceKey }).parse(request.params);
    const verifier = await resolveDeviceWebhookVerifier(tenantSelector, key);
    const rawBody = typeof request.rawBody === 'string'
      ? request.rawBody
      : Buffer.isBuffer(request.rawBody)
        ? request.rawBody.toString('utf8')
        : JSON.stringify(request.body ?? {});
    const signature = (request.headers['x-cc-signature'] as string | undefined) ?? null;
    let secret: string | null = null;
    if (verifier?.encryptedConfig) {
      try {
        const cfg = JSON.parse(decryptSecret(verifier.encryptedConfig) ?? '{}') as { webhookSecret?: string };
        secret = cfg.webhookSecret ?? null;
      } catch { secret = null; }
    }
    const signatureValid = verifyWebhookSignature(secret, rawBody, signature);

    // The selector only locates a candidate verifier. Tenant authority is
    // established exclusively after the exact raw-body HMAC succeeds.
    if (!verifier || signatureValid !== true) {
      request.log.warn({ ip: request.ip, providerKey: key }, 'connected-care webhook signature verification failed');
      return reply.code(401).send({ error: 'Invalid signature' });
    }

    const tenantId = verifier.tenantId;
    enterTenantContext({
      tenantId,
      actorId: `webhook:device:${verifier.resourceId}`,
      actorRole: 'WEBHOOK',
      source: 'webhook',
      requestId: request.id,
    });

    const normalized = normalizeWebhook(key, request.body);
    const { normalizedItems, receivedCount } = normalized;
    type NormalizedReading = (typeof normalizedItems)[number]['reading'];
    type ItemFailure = { itemIndex: number; code: string };
    type PreparedReading = {
      reading: NormalizedReading;
      patientId: string;
      branchId: string;
      payloadFingerprint: string;
      ingestIdentityKey: string;
      identityAliases: string[];
      evidencePeriod: ReturnType<typeof rpmPeriodBounds>;
      severity: Severity;
      reason: string;
      assignedToUserId: string | null;
    };

    const terminalReceipt = async (input: {
      status: 'rejected' | 'error';
      httpStatus: number;
      errorCode: string;
      validCount: number;
      invalidCount: number;
      failures?: ItemFailure[];
    }) => {
      await db.deviceProviderSyncLog.create({
        data: {
          tenantId,
          providerKind: 'device',
          providerKey: key,
          direction: 'inbound',
          event: 'webhook',
          status: input.status,
          httpStatus: input.httpStatus,
          signatureValid: true,
          readingsIngested: 0,
          alertsCreated: 0,
          message: input.status === 'rejected'
            ? 'Webhook batch rejected atomically because one or more readings failed validation'
            : 'Webhook batch failed atomically; no readings, alerts, or clinical audits were committed',
          payload: {
            requestId: request.id,
            receivedCount,
            validCount: input.validCount,
            invalidCount: input.invalidCount,
            errorCode: input.errorCode,
            failures: input.failures ?? [],
            reconciliationRequired: input.status === 'error',
          },
        },
      });
    };

    // Reject on the adapter's original-item accounting before any patient,
    // rules, readings, alerts, or clinical evidence queries can partially act.
    if (receivedCount === 0 || normalized.failures.length > 0) {
      await terminalReceipt({
        status: 'rejected', httpStatus: 200,
        errorCode: receivedCount === 0 ? 'empty_reading_batch' : 'reading_normalization_failed',
        validCount: normalizedItems.length,
        invalidCount: normalized.failures.length,
        failures: normalized.failures,
      });
      return reply.send({
        received: receivedCount,
        valid: normalizedItems.length,
        ingested: 0,
        alertsCreated: 0,
        duplicates: 0,
        invalid: normalized.failures.length,
        rejected: true,
        errorCode: receivedCount === 0 ? 'empty_reading_batch' : 'reading_normalization_failed',
        failures: normalized.failures,
        signatureValid,
      });
    }

    const prepared: PreparedReading[] = [];
    const validationFailures: ItemFailure[] = [];
    try {
      for (const { itemIndex, reading } of normalizedItems) {
        if (!isPlausibleNormalizedReading(reading)) {
          validationFailures.push({ itemIndex, code: 'implausible_reading' });
          continue;
        }
        let patientId = reading.patientId ?? null;
        let branchId: string | null = null;
        if (patientId) {
          const [patient, enrollment] = await Promise.all([
            db.patient.findFirst({ where: { id: patientId, tenantId, deletedAt: null }, select: { id: true, branchId: true } }),
            db.patientDeviceEnrollment.findFirst({
              where: { tenantId, patientId, providerKey: key, status: 'active' },
              select: { patientId: true, branchId: true },
            }),
          ]);
          if (!patient || !enrollment?.branchId || enrollment.branchId !== patient.branchId) {
            validationFailures.push({ itemIndex, code: 'patient_authority_invalid' });
            continue;
          }
          patientId = enrollment.patientId;
          branchId = enrollment.branchId;
        } else if (reading.patientExternalRef) {
          const enrollments = await db.patientDeviceEnrollment.findMany({
            where: { tenantId, providerKey: key, externalRef: reading.patientExternalRef, status: 'active' },
            select: { patientId: true, branchId: true },
            take: 3,
          });
          const candidateIds = [...new Set(enrollments.map(enrollment => enrollment.patientId))];
          const patients = candidateIds.length
            ? await db.patient.findMany({ where: { tenantId, id: { in: candidateIds }, deletedAt: null }, select: { id: true, branchId: true } })
            : [];
          const activeBranchByPatient = new Map(patients.map(patient => [patient.id, patient.branchId]));
          const eligible = enrollments.filter(enrollment => enrollment.branchId !== null && activeBranchByPatient.get(enrollment.patientId) === enrollment.branchId);
          if (eligible.length === 1) {
            patientId = eligible[0]!.patientId;
            branchId = eligible[0]!.branchId;
          }
        }
        if (!patientId || !branchId) {
          validationFailures.push({ itemIndex, code: 'patient_authority_invalid' });
          continue;
        }

        const payloadFingerprint = readingDedupeKey({
          providerKey: key,
          externalId: reading.externalId,
          patientId,
          patientExternalRef: reading.patientExternalRef,
          readingType: reading.readingType,
          capturedAt: reading.capturedAt,
          value: reading.value,
          numericValue: reading.numericValue ?? null,
          valueSecondary: reading.valueSecondary ?? null,
          unit: reading.unit ?? null,
          source: 'webhook',
          branchId,
        });
        const ingestIdentityKey = readingIngestIdentityKey({ providerKey: key, externalId: reading.externalId, payloadFingerprint });
        const legacyIdentityKey = reading.externalId ? null : legacyReadingDedupeKey({
          providerKey: key,
          patientId,
          patientExternalRef: reading.patientExternalRef,
          readingType: reading.readingType,
          capturedAt: reading.capturedAt,
          value: reading.value,
          numericValue: reading.numericValue ?? null,
          valueSecondary: reading.valueSecondary ?? null,
        });
        const rule = await resolveRule(tenantId, { readingType: reading.readingType, patientId, branchId });
        const weight = reading.readingType === 'weight'
          ? await weightBaselines(tenantId, patientId, reading.capturedAt)
          : null;
        const { severity, reason } = evaluateSeverity(reading.readingType, reading.numericValue ?? null, rule, {
          valueSecondary: reading.valueSecondary ?? null,
          ecgClassification: reading.readingType === 'ecg' ? reading.value : null,
          unit: reading.unit ?? null,
          weight,
        });
        prepared.push({
          reading, patientId, branchId, payloadFingerprint, ingestIdentityKey,
          identityAliases: [...new Set([ingestIdentityKey, ...(legacyIdentityKey ? [legacyIdentityKey] : [])])].sort(),
          evidencePeriod: rpmPeriodBounds(reading.capturedAt),
          severity, reason, assignedToUserId: rule?.assignedToUserId ?? null,
        });
      }
    } catch (error) {
      const statusCode = typeof (error as { statusCode?: unknown })?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
      await terminalReceipt({
        status: 'error',
        httpStatus: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
        errorCode: 'webhook_preparation_failed',
        validCount: normalizedItems.length - validationFailures.length,
        invalidCount: validationFailures.length,
        failures: validationFailures,
      });
      throw error;
    }

    // A mixed-validity delivery is rejected as one unit; no clinically valid
    // prefix can be committed while later items are silently discarded.
    if (validationFailures.length > 0) {
      await terminalReceipt({
        status: 'rejected', httpStatus: 200, errorCode: 'reading_validation_failed',
        validCount: prepared.length, invalidCount: validationFailures.length, failures: validationFailures,
      });
      return reply.send({
        received: receivedCount, valid: prepared.length,
        ingested: 0, alertsCreated: 0, duplicates: 0,
        invalid: validationFailures.length, rejected: true, signatureValid,
        errorCode: 'reading_validation_failed', failures: validationFailures,
      });
    }

    try {
      const outcome = await db.$transaction(async tx => {
        // Canonical batch lock order: every patient/period evidence lock first,
        // then every current/legacy identity alias, both globally sorted.
        const evidenceLocks = [...new Map(prepared.map(item => [
          `${item.patientId}:${item.evidencePeriod.start.toISOString()}`,
          item,
        ])).values()].sort((left, right) => (
          `${left.patientId}:${left.evidencePeriod.start.toISOString()}`
            .localeCompare(`${right.patientId}:${right.evidencePeriod.start.toISOString()}`)
        ));
        for (const item of evidenceLocks) {
          await lockRpmEvidence(tx, tenantId, item.patientId, item.evidencePeriod.start, item.branchId);
        }
        const identityLocks = [...new Set(prepared.flatMap(item => item.identityAliases))].sort();
        for (const identityKey of identityLocks) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reading-ingest:${tenantId}:${identityKey}`})::bigint)`;
        }

        let ingested = 0;
        let alertsCreated = 0;
        let duplicates = 0;
        for (const item of prepared) {
          const enrollment = await tx.patientDeviceEnrollment.findFirst({
            where: {
              tenantId,
              patientId: item.patientId,
              branchId: item.branchId,
              providerKey: key,
              status: 'active',
              ...(item.reading.patientExternalRef ? { externalRef: item.reading.patientExternalRef } : {}),
            },
            select: { id: true },
          });
          if (!enrollment) throw app.httpErrors.conflict('Reading enrollment authority changed; retry after refreshing the provider mapping');

          const candidates = await tx.deviceReading.findMany({
            where: {
              tenantId,
              OR: [
                { ingestIdentityKey: { in: item.identityAliases } },
                { dedupeKey: { in: item.identityAliases } },
              ],
            },
            take: 2,
            select: {
              id: true, patientId: true, deviceId: true, branchId: true, readingType: true,
              value: true, numericValue: true, valueSecondary: true, unit: true,
              capturedAt: true, source: true, payloadFingerprint: true,
            },
          });
          if (candidates.length > 1) throw app.httpErrors.conflict('Reading event identity was already used for a different payload');
          const duplicate = candidates[0];
          if (duplicate) {
            const equivalent = duplicate.patientId === item.patientId
              && duplicate.deviceId === null
              && duplicate.branchId === item.branchId
              && duplicate.readingType === item.reading.readingType
              && duplicate.value === item.reading.value
              && duplicate.numericValue === (item.reading.numericValue ?? null)
              && duplicate.valueSecondary === (item.reading.valueSecondary ?? null)
              && duplicate.unit === (item.reading.unit ?? null)
              && duplicate.capturedAt.getTime() === item.reading.capturedAt.getTime()
              && duplicate.source === 'webhook'
              && (!duplicate.payloadFingerprint || duplicate.payloadFingerprint === item.payloadFingerprint);
            if (!equivalent) throw app.httpErrors.conflict('Reading event identity was already used for a different payload');
            duplicates++;
            continue;
          }

          const reading = await tx.deviceReading.create({
            data: {
              tenantId, patientId: item.patientId, branchId: item.branchId,
              readingType: item.reading.readingType, value: item.reading.value,
              numericValue: item.reading.numericValue ?? null,
              valueSecondary: item.reading.valueSecondary ?? null,
              unit: item.reading.unit ?? null, capturedAt: item.reading.capturedAt,
              source: 'webhook', validationStatus: 'valid',
              dedupeKey: item.payloadFingerprint,
              ingestIdentityKey: item.ingestIdentityKey,
              payloadFingerprint: item.payloadFingerprint,
              rawPayload: item.reading as unknown as object,
            },
            select: { id: true },
          });
          let alertId: string | null = null;
          if (item.severity !== 'normal') {
            const recipient = item.assignedToUserId
              ? await tx.user.findFirst({ where: { id: item.assignedToUserId, tenantId, active: true }, select: { id: true, displayName: true, role: true } })
              : await tx.user.findFirst({ where: { tenantId, active: true, role: { in: ['PROVIDER', 'MANAGER', 'ADMIN', 'OWNER'] }, OR: [{ branchId: item.branchId }, { role: { in: ['ADMIN', 'OWNER'] } }] }, orderBy: { createdAt: 'asc' }, select: { id: true, displayName: true, role: true } });
            const alert = await tx.readingAlert.create({ data: { tenantId, patientId: item.patientId, branchId: item.branchId, readingId: reading.id, severity: item.severity, alertType: 'abnormal_reading', status: 'open', generatedReason: item.reason, assignedToUserId: recipient?.id ?? null }, select: { id: true } });
            alertId = alert.id;
            alertsCreated++;
            await tx.notificationEvent.create({ data: { tenantId, alertId, patientId: item.patientId, recipientType: recipient?.role.toLowerCase() ?? 'unassigned_staff', recipientUserId: recipient?.id ?? null, recipientLabel: recipient?.displayName ?? 'unassigned clinical safety queue', channel: 'in_app', status: 'queued', attempts: 0, consentChecked: true, consentResult: 'not_required' } });
          }
          await invalidateRpmProviderSignoff(tx, {
            tenantId, patientId: item.patientId, period: item.evidencePeriod,
            reason: 'device_reading_evidence_mutated', actorUserId: null,
            requestId: request.id, userAgent: 'connected-care-webhook',
            mutationResourceId: reading.id,
          });
          await tx.auditEvent.create({ data: { tenantId, actorUserId: null, action: 'connected_care.reading.ingested', resource: 'deviceReading', resourceId: reading.id, requestId: request.id, userAgent: 'connected-care-webhook', occurredAt: referenceTime, metadata: { readingType: item.reading.readingType, severity: item.severity, alertId, source: 'webhook', provenance: 'hmac_verified_provider_transmission', providerKey: key, ...rpmPeriodAuditMetadata(item.evidencePeriod) } } });
          ingested++;
        }

        await tx.deviceProvider.update({ where: { id: verifier.resourceId }, data: { lastSyncAt: referenceTime } });
        await tx.deviceProviderSyncLog.create({
          data: {
            tenantId, providerKind: 'device', providerKey: key,
            direction: 'inbound', event: 'webhook', status: 'processed',
            httpStatus: 200, signatureValid: true,
            readingsIngested: ingested, alertsCreated,
            message: `Atomically processed ${ingested} reading(s), ${alertsCreated} alert(s)${duplicates ? `, ${duplicates} equivalent replay(s)` : ''}`,
            payload: (request.body ?? {}) as object,
          },
        });
        return { ingested, alertsCreated, duplicates };
      });
      return reply.send({ received: receivedCount, valid: prepared.length, ...outcome, invalid: 0, signatureValid });
    } catch (error) {
      const statusCode = typeof (error as { statusCode?: unknown })?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
      await terminalReceipt({
        status: 'error',
        httpStatus: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
        errorCode: statusCode === 409 ? 'reading_identity_or_authority_conflict' : 'webhook_batch_failed',
        validCount: prepared.length,
        invalidCount: 0,
      });
      throw error;
    }
  });
};
