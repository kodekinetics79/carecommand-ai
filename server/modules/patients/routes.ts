import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { cursorPage, paginationSchema } from '../../lib/pagination';
import { requirePermission } from '../../lib/permissions';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { runWithTenantContext } from '../../lib/tenantContext';
import { Prisma } from '../../generated/prisma/client';
import { maskedMemberIdentifier, redactMemberEquivalentReference } from '../../lib/insurancePrivacy';
import { eligibilityDecisionMetadata, isConfirmedActiveCoverage } from '../../lib/insuranceValidation';
import { findPatientIdentityCollision, lockPatientIdentities, type PatientIdentity } from '../../lib/patientIdentity';
import { acquirePatientLifecycleLock, patientMutationBusyPayload } from '../../lib/patientLifecycle';
import { invalidateRpmProviderSignoff, rpmPeriodBounds } from '../../lib/connectedCare/rpmEvidence';

// Patient mutations now gate on the action permission `patient:write` (default
// matrix: OWNER/ADMIN/MANAGER/FRONT_DESK — preserving prior role membership)
// rather than a hardcoded role list, so a tenant's custom role grants/revokes
// are actually enforced here. Read routes remain open to any authenticated user.
const canWritePatients = requirePermission('patient:write');
// PHI reads now ENFORCE `patient:read` (previously a cosmetic toggle) and are
// audited (HIPAA access accounting). Read RBAC is enforced server-side, never
// frontend-only.
const canReadPatients = requirePermission('patient:read');
// Full PHI export is least-privilege (owner/admin/compliance) and audited as an
// access disclosure — see the data-export route below.
const canExportPatients = requirePermission('patient:export');

function missingBenefitFields(value: unknown): Set<string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Set();
  const fields = (value as { missingBenefitFields?: unknown }).missingBenefitFields;
  return new Set(Array.isArray(fields) ? fields.filter((field): field is string => typeof field === 'string') : []);
}

function priorAuthRequirement(value: unknown): boolean | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const requirement = (value as { priorAuthRequired?: unknown }).priorAuthRequired;
  return requirement === true || requirement === false ? requirement : null;
}

const patientQuery = paginationSchema.extend({
  branchId: z.string().uuid().optional(),
  search: z.string().trim().max(120).optional(),
  lifecycleStage: z.enum(['NEW', 'ACTIVE', 'AT_RISK', 'INACTIVE', 'LOST', 'RETAINED']).optional(),
});

const patientInput = z.object({
  branchId: z.string().uuid(),
  externalRef: z.string().trim().min(1).max(120).optional(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  // Front-desk demographic capture / identity verification. Optional, date-only.
  dateOfBirth: z.coerce.date().refine(v => v <= new Date(), { message: 'dateOfBirth cannot be in the future' }).optional(),
  email: z.string().email().trim().optional(),
  phone: z.string().trim().max(40).optional(),
  lifecycleStage: z.enum(['NEW', 'ACTIVE', 'AT_RISK', 'INACTIVE', 'LOST', 'RETAINED']).default('NEW'),
  tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
});

// Edit is a partial correction: every field optional, but at least one required
// so an empty PATCH is a 400 rather than a silent no-op. branchId is intentionally
// not editable here (moving a patient across branches is a separate operation).
const patientUpdateInput = z.object({
  expectedUpdatedAt: z.coerce.date(),
  externalRef: z.string().trim().min(1).max(120).optional(),
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().min(1).max(80).optional(),
  dateOfBirth: z.coerce.date().refine(v => v <= new Date(), { message: 'dateOfBirth cannot be in the future' }).optional(),
  email: z.string().email().trim().optional(),
  phone: z.string().trim().max(40).optional(),
  lifecycleStage: z.enum(['NEW', 'ACTIVE', 'AT_RISK', 'INACTIVE', 'LOST', 'RETAINED']).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
}).refine(input => Object.keys(input).some(key => key !== 'expectedUpdatedAt'), {
  message: 'At least one field must be provided to update',
});

function identityConflict(app: Parameters<FastifyPluginAsync>[0]) {
  // Deliberately non-oracular: never disclose whether the collision is an
  // archived record, email, telephone, external reference, or demographic.
  return app.httpErrors.conflict('The patient record could not be saved because it conflicts with another record or changed concurrently. Refresh and review before retrying.');
}

export const patientRoutes: FastifyPluginAsync = async app => {
  app.get('/', { preHandler: canReadPatients }, async request => {
    const query = patientQuery.parse(request.query);
    const phoneSearch = query.search?.replace(/\D/g, '');
    const rows = await runWithTenantContext(request.auth.tenantId, async tx => {
      // Compatibility path for legacy formatted phones. It is strictly tenant
      // and branch scoped. Full canonical searches are exact; a 10-digit local
      // NANP search may match a stored value with a 1-3 digit country code. A future
      // schema-council migration should backfill/index a canonical phone column;
      // until then this avoids a cross-tenant or unbounded global scan.
      const legacyPhoneIds = phoneSearch && phoneSearch.length >= 7
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT p.id FROM "Patient" p
            WHERE p."tenantId" = ${request.auth.tenantId}::uuid
              AND p."deletedAt" IS NULL
              AND (${request.auth.branchId ?? query.branchId ?? null}::uuid IS NULL OR p."branchId" = ${request.auth.branchId ?? query.branchId ?? null}::uuid)
              AND (
                regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g') = ${phoneSearch}
                OR (
                  length(${phoneSearch}) = 10
                  AND length(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g')) BETWEEN 11 AND 13
                  AND right(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g'), length(${phoneSearch})) = ${phoneSearch}
                )
              )
            LIMIT ${query.limit + 1}
          `
        : [];
      return tx.patient.findMany({
      where: {
        tenantId: request.auth.tenantId,
        deletedAt: null,
        ...branchScope(request),
        branchId: request.auth.branchId ?? query.branchId,
        lifecycleStage: query.lifecycleStage,
        OR: query.search ? [
          { firstName: { contains: query.search, mode: 'insensitive' } },
          { lastName: { contains: query.search, mode: 'insensitive' } },
          { email: { contains: query.search, mode: 'insensitive' } },
          { phone: { contains: query.search, mode: 'insensitive' } },
          ...(legacyPhoneIds.length > 0 ? [{ id: { in: legacyPhoneIds.map(row => row.id) } }] : []),
          { externalRef: { contains: query.search, mode: 'insensitive' } },
        ] : undefined,
      },
      orderBy: { id: 'asc' },
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      take: query.limit + 1,
      include: { _count: { select: { appointments: { where: { deletedAt: null } } } } },
      });
    });
    const page = cursorPage(rows, query.limit);
    // HIPAA access accounting for a PHI list read (id-only, no PHI in the log).
    await audit(request, { action: 'patient.list', resource: 'patient', metadata: { count: page.data.length } });
    return page;
  });

  app.get('/summary', { preHandler: canReadPatients }, async request => {
    const branchId = request.auth.branchId ?? null;
    const summary = await runWithTenantContext(request.auth.tenantId, async tx => {
      const where = { tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) };
      const aggregate = await tx.patient.aggregate({
        where,
        _count: { _all: true },
        _avg: { lifetimeValue: true },
        _sum: { outstandingBalance: true },
      });
      const lifecycle = await tx.patient.groupBy({ by: ['lifecycleStage'], where, _count: { _all: true } });
      const branches = await tx.patient.groupBy({ by: ['branchId'], where, _count: { _all: true } });
      const highRiskCount = await tx.patient.count({ where: { ...where, churnRisk: { gte: 60 } } });
      const highLifetimeValueCount = await tx.patient.count({ where: { ...where, lifetimeValue: { gt: 4000 } } });
      const consentRows = await tx.$queryRaw<Array<{ purpose: string; granted_count: bigint }>>`
        WITH scoped_patients AS (
          SELECT p.id FROM "Patient" p
          WHERE p."tenantId" = ${request.auth.tenantId}::uuid
            AND p."deletedAt" IS NULL
            AND (${branchId}::uuid IS NULL OR p."branchId" = ${branchId}::uuid)
        ), latest AS (
          SELECT DISTINCT ON (c."patientId", c.purpose)
            c."patientId", c.purpose, c.granted
          FROM "ConsentEvent" c
          JOIN scoped_patients p ON p.id = c."patientId"
          WHERE c."tenantId" = ${request.auth.tenantId}::uuid
          ORDER BY c."patientId", c.purpose, c."occurredAt" DESC, c.id DESC
        )
        SELECT purpose::text, count(*) FILTER (WHERE granted)::bigint AS granted_count
        FROM latest GROUP BY purpose
      `;
      return { aggregate, lifecycle, branches, highRiskCount, highLifetimeValueCount, consentRows };
    });
    const total = summary.aggregate._count._all;
    const consentCounts = Object.fromEntries(summary.consentRows.map(row => [row.purpose, Number(row.granted_count)]));
    await audit(request, { action: 'patient.summary', resource: 'patient', metadata: { count: total, scope: branchId ? 'assigned_branch' : 'tenant' } });
    return {
      scope: branchId ? 'assigned_branch' : 'tenant',
      asOf: new Date().toISOString(),
      patientCount: total,
      activeRetainedCount: summary.lifecycle.filter(row => row.lifecycleStage === 'ACTIVE' || row.lifecycleStage === 'RETAINED').reduce((sum, row) => sum + row._count._all, 0),
      highRiskCount: summary.highRiskCount,
      highLifetimeValueCount: summary.highLifetimeValueCount,
      averageLifetimeValue: Number(summary.aggregate._avg.lifetimeValue ?? 0),
      outstandingBalance: Number(summary.aggregate._sum.outstandingBalance ?? 0),
      lifecycleCounts: Object.fromEntries(summary.lifecycle.map(row => [row.lifecycleStage, row._count._all])),
      branchCounts: Object.fromEntries(summary.branches.map(row => [row.branchId, row._count._all])),
      activeConsentCounts: consentCounts,
      marketingConsentRate: total > 0 ? Math.round(((consentCounts.MARKETING ?? 0) / total) * 100) : null,
    };
  });

  app.get('/:id', { preHandler: canReadPatients }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const patient = await runWithTenantContext(request.auth.tenantId, tx => tx.patient.findFirst({
      where: { id, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
      include: {
        appointments: { where: { deletedAt: null }, orderBy: { startsAt: 'desc' }, take: 20 },
        _count: { select: { appointments: { where: { deletedAt: null } } } },
        consentEvents: { orderBy: { occurredAt: 'desc' } },
        patientInsurancePolicies: {
          where: { tenantId: request.auth.tenantId, active: true },
          orderBy: { updatedAt: 'desc' },
          take: 1,
          include: { payer: { select: { name: true } } },
        },
        eligibilityVerifications: {
          where: { tenantId: request.auth.tenantId },
          orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }],
          take: 20,
          include: { payer: { select: { name: true } }, policy: { select: { memberId: true, groupNumber: true } }, appointment: { select: { service: true, startsAt: true } } },
        },
        priorAuthorizations: {
          where: { tenantId: request.auth.tenantId },
          orderBy: [{ dueAt: 'asc' }, { updatedAt: 'desc' }],
          take: 10,
          include: { payer: { select: { name: true } } },
        },
      },
    }));
    if (!patient) throw app.httpErrors.notFound('Patient not found');
    // Audit only an actual disclosure (a 404 above discloses nothing). Id-only.
    await audit(request, { action: 'patient.read', resource: 'patient', resourceId: patient.id });
    return {
      ...patient,
      patientInsurancePolicies: patient.patientInsurancePolicies.map(policy => ({
        ...policy,
        memberId: maskedMemberIdentifier(policy.memberId),
        payerReference: redactMemberEquivalentReference(policy.payerReference, policy.memberId),
      })),
      eligibilityVerifications: patient.eligibilityVerifications.map(verification => {
        const missing = missingBenefitFields(verification.normalizedResponse);
        const decision = eligibilityDecisionMetadata(verification);
        const coverageActive = decision.fresh
          && isConfirmedActiveCoverage(verification.coverageStatus, verification.coverageActive, verification.providerMode);
        return {
          ...verification,
          coverageStatus: decision.fresh ? verification.coverageStatus : 'expired',
          coverageActive,
          copay: missing.has('copay') || verification.copay == null ? null : verification.copay,
          deductibleRemaining: missing.has('deductibleRemaining') || verification.deductibleRemaining == null ? null : verification.deductibleRemaining,
          coinsurance: missing.has('coinsurance') || verification.coinsurance == null ? null : verification.coinsurance,
          payerReference: redactMemberEquivalentReference(verification.payerReference, verification.policy?.memberId),
          reviewedAt: decision.reviewedAt?.toISOString() ?? null,
          reviewedBy: decision.reviewedBy,
          source: decision.source,
          expiresAt: decision.expiresAt?.toISOString() ?? null,
          expired: !decision.fresh,
          priorAuthRequired: priorAuthRequirement(verification.normalizedResponse),
          recommendedAction: !decision.fresh
            ? 'Eligibility decision expired; re-verify coverage before relying on it.'
            : undefined,
          policy: verification.policy ? {
            ...verification.policy,
            memberId: maskedMemberIdentifier(verification.policy.memberId),
          } : null,
          // Raw and normalized payer payloads can contain subscriber identifiers;
          // the profile view receives only the minimum normalized projection.
          rawResponse: undefined,
          normalizedResponse: undefined,
        };
      }),
    };
  });

  app.post('/', { preHandler: canWritePatients }, async (request, reply) => {
    const parsed = patientInput.parse(request.body);
    const input = { ...parsed, phone: parsed.phone?.trim() || undefined };
    assertBranchAccess(request, input.branchId);
    try {
      const patient = await runWithTenantContext(request.auth.tenantId, async tx => {
        const branch = await tx.branch.findFirst({ where: { id: input.branchId, tenantId: request.auth.tenantId, active: true }, select: { id: true } });
        if (!branch) throw app.httpErrors.badRequest('Branch must be active and belong to this tenant');
        await lockPatientIdentities(tx, request.auth.tenantId, [input]);
        if (await findPatientIdentityCollision(tx, request.auth.tenantId, input)) throw identityConflict(app);
        const created = await tx.patient.create({ data: { tenantId: request.auth.tenantId, ...input } });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'patient.created', resource: 'patient', resourceId: created.id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        } });
        return created;
      });
      return reply.code(201).send(patient);
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw identityConflict(app);
      throw error;
    }
  });

  // ----- Correct a patient record (name / contact / demographics) -------------
  app.patch('/:id', { preHandler: canWritePatients }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { expectedUpdatedAt, ...parsed } = patientUpdateInput.parse(request.body);
    const input = { ...parsed, ...(parsed.phone !== undefined ? { phone: parsed.phone.trim() } : {}) };
    try {
      return await runWithTenantContext(request.auth.tenantId, async tx => {
        await acquirePatientLifecycleLock(tx, { tenantId: request.auth.tenantId, patientId: id });
        const rows = await tx.$queryRaw<Array<PatientIdentity & { id: string; branchId: string; updatedAt: Date; deletedAt: Date | null }>>`
          SELECT id, "branchId", "externalRef", "firstName", "lastName", "dateOfBirth", email, phone, "updatedAt", "deletedAt"
          FROM "Patient"
          WHERE id = ${id}::uuid AND "tenantId" = ${request.auth.tenantId}::uuid
          FOR UPDATE
        `;
        const patient = rows[0];
        if (!patient || patient.deletedAt || (request.auth.branchId && patient.branchId !== request.auth.branchId)) throw app.httpErrors.notFound('Patient not found');
        if (patient.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
          const alreadyApplied = Object.entries(input).every(([field, value]) => {
            const current = patient[field as keyof typeof patient];
            if (current instanceof Date && value instanceof Date) return current.getTime() === value.getTime();
            if (Array.isArray(current) && Array.isArray(value)) return JSON.stringify(current) === JSON.stringify(value);
            return current === value;
          });
          if (alreadyApplied) return tx.patient.findUniqueOrThrow({ where: { id: patient.id } });
          throw identityConflict(app);
        }
        const identity = { ...patient, ...input };
        // Lock both the current and proposed identities in deterministic order,
        // preventing concurrent swaps and duplicate email/telephone races.
        await lockPatientIdentities(tx, request.auth.tenantId, [patient, identity]);
        if (await findPatientIdentityCollision(tx, request.auth.tenantId, identity, patient.id)) throw identityConflict(app);
        const changed = await tx.patient.updateMany({ where: { id: patient.id, tenantId: request.auth.tenantId, deletedAt: null, updatedAt: expectedUpdatedAt }, data: input });
        if (changed.count !== 1) throw identityConflict(app);
        const updated = await tx.patient.findUniqueOrThrow({ where: { id: patient.id } });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'patient.updated', resource: 'patient', resourceId: patient.id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: { fields: Object.keys(input) },
        } });
        return updated;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw identityConflict(app);
      throw error;
    }
  });

  // ----- Soft-delete a patient (deletedAt convention; never hard-delete PHI) --
  app.delete('/:id', { preHandler: canWritePatients }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    try {
      await runWithTenantContext(request.auth.tenantId, async tx => {
        await acquirePatientLifecycleLock(tx, { tenantId: request.auth.tenantId, patientId: id });
        const rows = await tx.$queryRaw<Array<PatientIdentity & { id: string; branchId: string; deletedAt: Date | null }>>`
          SELECT id, "branchId", "externalRef", "firstName", "lastName", "dateOfBirth", email, phone, "deletedAt" FROM "Patient"
          WHERE id = ${id}::uuid AND "tenantId" = ${request.auth.tenantId}::uuid
          FOR UPDATE
        `;
        const patient = rows[0];
        if (!patient || patient.deletedAt || (request.auth.branchId && patient.branchId !== request.auth.branchId)) throw app.httpErrors.notFound('Patient not found');
        // Archival releases active-only identity indexes, so serialize it with
        // creates/corrections using the same PostgreSQL-derived identity key.
        await lockPatientIdentities(tx, request.auth.tenantId, [patient]);
        const now = new Date();
        // Prisma's PostgreSQL interactive transaction uses one connection;
        // issue statements sequentially instead of manufacturing parallelism.
        const futureAppointments = await tx.appointment.count({ where: { tenantId: request.auth.tenantId, patientId: id, deletedAt: null, startsAt: { gte: now }, status: { notIn: ['CANCELED', 'NO_SHOW', 'COMPLETED'] } } });
        const activeRequests = await tx.appointmentRequest.count({ where: { tenantId: request.auth.tenantId, patientId: id, status: { in: ['PENDING_REVIEW', 'MISSING_INFO'] }, OR: [{ requestedDateTime: null }, { requestedDateTime: { gte: now } }] } });
        if (futureAppointments > 0 || activeRequests > 0) throw app.httpErrors.conflict('Resolve future appointments and active appointment requests before archiving this patient.');
        const endedEnrollments = await tx.patientDeviceEnrollment.updateMany({
          where: { tenantId: request.auth.tenantId, patientId: id, status: { not: 'ended' } },
          data: { status: 'ended', endedAt: now },
        });
        const currentRpmPeriodStart = rpmPeriodBounds(now).start;
        const signedReadinessRows = await tx.rPMBillingReadiness.findMany({
          where: {
            tenantId: request.auth.tenantId,
            patientId: id,
            OR: [
              { periodStart: { gte: currentRpmPeriodStart } },
              { periodEnd: { gt: currentRpmPeriodStart } },
            ],
            providerSignoffAt: { not: null },
          },
          orderBy: [{ periodStart: 'asc' }, { id: 'asc' }],
          select: { id: true, periodStart: true, periodEnd: true },
        });
        let signedReadinessRowsInvalidated = 0;
        for (const signedRow of signedReadinessRows) {
          const startBounds = rpmPeriodBounds(signedRow.periodStart);
          const periodReference = startBounds.start.getTime() === signedRow.periodStart.getTime()
            ? signedRow.periodStart
            : new Date(signedRow.periodEnd.getTime() - 1);
          const bounds = rpmPeriodBounds(periodReference);
          const period = {
            ...bounds,
            // The archive event is the evidence cutoff for the current period.
            // A future row is dirty legacy state, so its canonical lower bound
            // is the only truthful in-period cutoff.
            asOf: new Date(Math.min(
              Math.max(now.getTime(), bounds.start.getTime()),
              bounds.end.getTime() - 1,
            )),
          };
          if (await invalidateRpmProviderSignoff(tx, {
            tenantId: request.auth.tenantId,
            patientId: id,
            period,
            reason: 'patient_archived',
            actorUserId: request.auth.userId,
            requestId: request.id,
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
            mutationResourceId: id,
            readinessId: signedRow.id,
            auditAction: 'rpm.provider_signoff_invalidated',
            auditSource: 'patient_archive',
            occurredAt: now,
          })) signedReadinessRowsInvalidated++;
        }
        const quarantinedReadiness = await tx.rPMBillingReadiness.updateMany({
          // Preserve closed historical provider attestations as retained audit
          // evidence; only current/future operational readiness is deactivated.
          where: {
            tenantId: request.auth.tenantId,
            patientId: id,
            OR: [
              { periodStart: { gte: currentRpmPeriodStart } },
              { periodEnd: { gt: currentRpmPeriodStart } },
            ],
          },
          data: {
            providerSignoffUserId: null,
            providerSignoffAt: null,
            providerSignoffEvidenceVersion: null,
            providerSignoffEvidenceHash: null,
            status: 'MISSING_REQUIREMENTS',
            missingRequirements: ['Patient archived'],
          },
        });
        await tx.patient.update({ where: { id }, data: { deletedAt: now } });
        await tx.patientPortalAccount.updateMany({ where: { tenantId: request.auth.tenantId, patientId: id }, data: { status: 'disabled' } });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'patient.deleted', resource: 'patient', resourceId: id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: {
            portalAccessDisabled: true,
            patientDeviceEnrollmentsEnded: endedEnrollments.count,
            rpmReadinessRowsQuarantined: quarantinedReadiness.count,
            rpmSignedReadinessRowsInvalidated: signedReadinessRowsInvalidated,
            archivedAt: now.toISOString(),
          },
        } });
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    return { deleted: true, id };
  });

  app.post('/:id/merge', { preHandler: canWritePatients }, async (_request, reply) => reply.code(501).send({
    error: 'patient_merge_unavailable', message: 'Patient merge and duplicate resolution are not available. No records were changed.',
  }));

  app.post('/:id/restore', { preHandler: canWritePatients }, async (_request, reply) => reply.code(501).send({
    error: 'patient_restore_unavailable', message: 'Archived patient restore is not available. No records were changed.',
  }));

  app.post('/:id/consents', { preHandler: canWritePatients }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const input = z.object({
      purpose: z.enum(['SMS', 'WHATSAPP', 'EMAIL', 'MARKETING']),
      granted: z.boolean(),
      source: z.string().trim().min(2).max(120),
      metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    }).parse(request.body);
    const patient = await runWithTenantContext(request.auth.tenantId, tx => tx.patient.findFirst({
      where: { id, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
    }));
    if (!patient) throw app.httpErrors.notFound('Patient not found');

    const consent = await runWithTenantContext(request.auth.tenantId, tx => tx.consentEvent.create({
      data: { tenantId: request.auth.tenantId, patientId: patient.id, ...input },
    }));
    await audit(request, { action: 'patient.consent.recorded', resource: 'patient', resourceId: patient.id, metadata: { purpose: input.purpose, granted: input.granted } });
    return reply.code(201).send(consent);
  });

  // ----- HIPAA right-of-access / data-subject export (read-only, audited) -----
  // Compiles a patient's record across PHI domains into a single export. Gated by
  // patient:export (owner/admin/compliance by default), tenant- + branch-scoped,
  // and logged as a disclosure (accounting-of-disclosures evidence). Returns 404
  // for another tenant's patient (no cross-tenant existence leak).
  app.get('/:id/data-export', { preHandler: canExportPatients }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const CAP = 1000; // bound each category to keep an export finite
    const patient = await runWithTenantContext(request.auth.tenantId, tx => tx.patient.findFirst({
      where: { id, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
      include: {
        appointments: { where: { deletedAt: null }, take: CAP },
        appointmentRequests: { take: CAP },
        consentEvents: { take: CAP },
        communicationConsents: { take: CAP },
        patientConsentRecords: { take: CAP },
        patientInsurancePolicies: { take: CAP },
        eligibilityVerifications: { take: CAP },
        priorAuthorizations: { take: CAP },
        patientResponsibilityEstimates: { take: CAP },
        paymentRequests: { take: CAP },
        paymentTransactions: { take: CAP },
        intakePackets: { include: { sections: true }, take: CAP },
      },
    }));
    if (!patient) throw app.httpErrors.notFound('Patient not found');

    const { appointments, appointmentRequests, consentEvents, communicationConsents, patientConsentRecords,
      patientInsurancePolicies, eligibilityVerifications, priorAuthorizations, patientResponsibilityEstimates,
      paymentRequests, paymentTransactions, intakePackets, ...demographics } = patient;

    const records = {
      appointments,
      appointmentRequests,
      consents: { events: consentEvents, communications: communicationConsents, records: patientConsentRecords },
      insurance: { policies: patientInsurancePolicies, eligibility: eligibilityVerifications, priorAuthorizations, responsibilityEstimates: patientResponsibilityEstimates },
      payments: { requests: paymentRequests, transactions: paymentTransactions },
      intake: intakePackets,
    };
    const counts = {
      appointments: appointments.length,
      appointmentRequests: appointmentRequests.length,
      consentEvents: consentEvents.length,
      communicationConsents: communicationConsents.length,
      patientConsentRecords: patientConsentRecords.length,
      insurancePolicies: patientInsurancePolicies.length,
      eligibilityVerifications: eligibilityVerifications.length,
      priorAuthorizations: priorAuthorizations.length,
      responsibilityEstimates: patientResponsibilityEstimates.length,
      paymentRequests: paymentRequests.length,
      paymentTransactions: paymentTransactions.length,
      intakePackets: intakePackets.length,
    };

    // Disclosure accounting: who exported which patient, when (no PHI in the log).
    await audit(request, { action: 'patient.data_exported', resource: 'patient', resourceId: id, metadata: { counts } });

    return {
      exportType: 'patient_data_access',
      standard: 'HIPAA right-of-access (45 CFR 164.524)',
      generatedAt: new Date().toISOString(),
      generatedByUserId: request.auth.userId,
      patient: demographics,
      records,
      counts,
    };
  });

  app.post('/:id/follow-up-task', { preHandler: canWritePatients }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const input = z.object({
      title: z.string().trim().min(2).max(240).optional(),
      priority: z.string().trim().min(2).max(40).default('high'),
      dueAt: z.coerce.date().optional(),
    }).parse(request.body ?? {});
    const patient = await runWithTenantContext(request.auth.tenantId, tx => tx.patient.findFirst({
      where: { id, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
    }));
    if (!patient) throw app.httpErrors.notFound('Patient not found');

    const task = await runWithTenantContext(request.auth.tenantId, tx => tx.staffTask.create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: patient.branchId,
        title: input.title ?? `Follow up with ${patient.firstName} ${patient.lastName}`,
        priority: input.priority,
        dueAt: input.dueAt ?? new Date(Date.now() + 1000 * 60 * 60 * 24),
      },
    }));
    await audit(request, { action: 'patient.followup.task_created', resource: 'patient', resourceId: patient.id, metadata: { taskId: task.id } });
    return reply.code(201).send(task);
  });
};
