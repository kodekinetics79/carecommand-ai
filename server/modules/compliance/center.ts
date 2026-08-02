import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { db } from '../../lib/db';
import { booleanString } from '../../lib/booleanString';
import { env } from '../../config/env';
import { requireRoles } from '../../plugins/roles';
import { requireFeature } from '../../lib/entitlements';
import type { Prisma } from '../../generated/prisma/client';

const PASSWORD_MIN_LENGTH = env.PASSWORD_MIN_LENGTH;
const LOCKOUT_THRESHOLD = env.AUTH_LOCKOUT_THRESHOLD;
const LOCKOUT_DURATION_MINUTES = env.AUTH_LOCKOUT_DURATION_MINUTES;

// ===========================================================================
// Compliance Readiness Center — backend APIs (Phase C-1B).
// RBAC: OWNER/ADMIN/COMPLIANCE_OFFICER write; AUDITOR read-only; all other
// roles 403. Tenant scoping is enforced in app code and by forced database RLS.
// No certification language; truthful
// placeholders for unintegrated systems (MFA, backups, scanners, deployments).
// ===========================================================================

const complianceRead = requireRoles('OWNER', 'ADMIN', 'COMPLIANCE_OFFICER', 'AUDITOR');
const complianceWrite = requireRoles('OWNER', 'ADMIN', 'COMPLIANCE_OFFICER');

const uuid = z.string().uuid();
const idParam = z.object({ id: uuid });

const CONTROL_STATUSES = ['IMPLEMENTED', 'IN_PROGRESS', 'NOT_IMPLEMENTED', 'NOT_APPLICABLE'] as const;
const REVIEW_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
const RISK_STATUSES = ['OPEN', 'MITIGATING', 'ACCEPTED', 'CLOSED'] as const;
const VENDOR_BAA_STATUSES = ['unknown', 'not_required', 'pending', 'signed'] as const;
const VENDOR_RISK_TIERS = ['low', 'medium', 'high'] as const;
const VENDOR_STATUSES = ['active', 'under_review', 'restricted', 'inactive'] as const;
const INCIDENT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
const INCIDENT_STATUSES = ['open', 'investigating', 'contained', 'resolved'] as const;
const ACCESS_REVIEW_STATUSES = ['pending', 'in_progress', 'completed', 'canceled'] as const;
const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
const TASK_STATUSES = ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELED'] as const;
const EXCEPTION_STATUSES = ['active', 'revoked', 'expired'] as const;
const POLICY_STATUSES = ['draft', 'in_review', 'approved', 'retired'] as const;
const RETENTION_STATUSES = ['active', 'inactive'] as const;

const STATUS_WEIGHT: Record<string, number> = { IMPLEMENTED: 1, IN_PROGRESS: 0.5, NOT_IMPLEMENTED: 0 };

// Validate that any referenced user id belongs to the caller's tenant.
type ComplianceTx = Prisma.TransactionClient;

async function assertTenantUser(app: FastifyInstance, tx: ComplianceTx, tenantId: string, userId?: string | null) {
  if (!userId) return;
  const user = await tx.user.findFirst({ where: { id: userId, tenantId, active: true }, select: { id: true } });
  if (!user) throw app.httpErrors.badRequest('Referenced user is not in this tenant');
}

async function assertTenantControls(app: FastifyInstance, tx: ComplianceTx, tenantId: string, controlIds: string[]) {
  if (!controlIds.length) return;
  const found = await tx.complianceControl.findMany({ where: { tenantId, id: { in: controlIds } }, select: { id: true } });
  if (found.length !== new Set(controlIds).size) throw app.httpErrors.badRequest('One or more controls are not in this tenant');
}

function auditData(request: FastifyRequest, action: string, resource: string, resourceId?: string, metadata?: Prisma.InputJsonObject) {
  return {
    tenantId: tenant(request),
    actorUserId: request.auth.userId,
    action,
    resource,
    resourceId,
    requestId: request.id,
    ipAddress: request.ip,
    userAgent: request.headers['user-agent'],
    metadata,
  };
}

async function writeAudit(
  tx: ComplianceTx,
  request: FastifyRequest,
  action: string,
  resource: string,
  resourceId?: string,
  metadata?: Prisma.InputJsonObject,
) {
  await tx.auditEvent.create({ data: auditData(request, action, resource, resourceId, metadata) });
}

function canonicalEvidenceSnapshot(
  evidence: {
    tenantId: string; id: string; title: string; description: string | null; ownerUserId: string | null;
    reviewStatus: string; sourceType: string; externalUrl: string | null; contentHash: string | null;
    auditorNotes: string | null; expiresAt: Date | null; reviewedAt: Date | null; deletedAt: Date | null;
  },
  controlIds: string[],
) {
  return JSON.stringify({
    tenantId: evidence.tenantId,
    evidenceId: evidence.id,
    title: evidence.title,
    description: evidence.description,
    ownerUserId: evidence.ownerUserId,
    reviewStatus: evidence.reviewStatus,
    sourceType: evidence.sourceType,
    externalUrl: evidence.externalUrl,
    artifactContentHash: evidence.contentHash,
    auditorNotes: evidence.auditorNotes,
    expiresAt: evidence.expiresAt?.toISOString() ?? null,
    reviewedAt: evidence.reviewedAt?.toISOString() ?? null,
    deletedAt: evidence.deletedAt?.toISOString() ?? null,
    controlIds: [...new Set(controlIds)].sort(),
  });
}

function evidenceSnapshotHash(evidence: Parameters<typeof canonicalEvidenceSnapshot>[0], controlIds: string[]) {
  return createHash('sha256').update(canonicalEvidenceSnapshot(evidence, controlIds)).digest('hex');
}

async function lockEvidence(tx: ComplianceTx, evidenceId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`compliance-evidence:${evidenceId}`}, 0))`;
}

// Append an immutable, tamper-evident version row: rowHash chains off the
// previous rowHash and the database blocks update/delete of version evidence.
async function appendEvidenceVersion(
  tx: Prisma.TransactionClient,
  tenantId: string,
  evidenceId: string,
  changeType: string,
  snapshotHash: string,
  actorUserId: string,
  metadata?: Prisma.InputJsonObject,
) {
  const last = await tx.complianceEvidenceVersion.findFirst({ where: { evidenceId }, orderBy: { version: 'desc' } });
  const version = (last?.version ?? 0) + 1;
  const prevHash = last?.rowHash ?? null;
  const rowHash = createHash('sha256')
    .update(`${tenantId}|${evidenceId}|${version}|${changeType}|${snapshotHash}|${prevHash ?? ''}|${actorUserId}`)
    .digest('hex');
  await tx.complianceEvidenceVersion.create({
    data: { tenantId, evidenceId, version, changeType, contentHash: snapshotHash, prevHash, rowHash, actorUserId, metadata },
  });
}

const expectedUpdatedAt = z.coerce.date();
const httpUrl = z.string().trim().max(500).url().refine(value => {
  const protocol = new URL(value).protocol;
  return protocol === 'https:' || protocol === 'http:';
}, 'Only HTTP(S) evidence links are allowed');
const sha256 = z.string().trim().regex(/^[a-f0-9]{64}$/i, 'Content hash must be a 64-character SHA-256 hex digest');

function assertExpectedVersion(app: FastifyInstance, actual: Date, expected: Date) {
  if (actual.getTime() !== expected.getTime()) {
    throw app.httpErrors.conflict('This record changed after it was loaded. Refresh and retry.');
  }
}

function tenant(request: FastifyRequest) {
  return request.auth.tenantId;
}

export const complianceCenterRoutes: FastifyPluginAsync = async app => {
  // Feature gate: the Compliance Readiness Center requires the
  // compliance_readiness entitlement (in addition to the per-route RBAC below).
  app.addHook('preHandler', requireFeature('compliance_readiness'));

  // ===== Dashboard =========================================================
  app.get('/dashboard', { preHandler: complianceRead }, async request => {
    const tenantId = tenant(request);
    const horizon = new Date();
    horizon.setDate(horizon.getDate() + 30);

    const [frameworks, controls, risks, incidents, latestBackup, recentAudit, controlEvidenceLinks, expiringEvidence, activeUsers, mfaUsers, secPolicy] = await Promise.all([
      db.complianceFramework.findMany({ where: { tenantId } }),
      db.complianceControl.findMany({ where: { tenantId }, select: { id: true, frameworkId: true, status: true } }),
      db.complianceRisk.findMany({ where: { tenantId }, select: { status: true } }),
      db.securityIncident.findMany({ where: { tenantId }, select: { status: true } }),
      db.backupVerification.findFirst({ where: { tenantId }, orderBy: { runAt: 'desc' } }),
      db.auditEvent.findMany({ where: { tenantId }, orderBy: { occurredAt: 'desc' }, take: 10, include: { actorUser: { select: { displayName: true } } } }),
      db.complianceControlEvidence.findMany({
        where: { tenantId, evidence: { deletedAt: null, reviewStatus: 'APPROVED', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } },
        select: { controlId: true },
      }),
      db.complianceEvidence.count({ where: { tenantId, deletedAt: null, expiresAt: { not: null, gte: new Date(), lte: horizon } } }),
      db.user.count({ where: { tenantId, active: true } }),
      db.user.count({ where: { tenantId, active: true, mfaEnabled: true } }),
      db.tenantSecurityPolicy.findUnique({ where: { tenantId } }),
    ]);

    const approvedEvidenceControls = new Set(controlEvidenceLinks.map(link => link.controlId));
    const scoreFor = (frameworkId?: string) => {
      const subset = frameworkId ? controls.filter(c => c.frameworkId === frameworkId) : controls;
      const eligible = subset.filter(c => c.status !== 'NOT_APPLICABLE');
      if (!eligible.length) return 0;
      const total = eligible.reduce((sum, c) => {
        if (c.status === 'IMPLEMENTED' && !approvedEvidenceControls.has(c.id)) return sum;
        return sum + (STATUS_WEIGHT[c.status] ?? 0);
      }, 0);
      return Math.round((total / eligible.length) * 100);
    };
    const byKey = (key: string) => {
      const fw = frameworks.find(f => f.key === key);
      return fw ? scoreFor(fw.id) : 0;
    };

    const frameworkScores = frameworks.map(f => ({ key: f.key, name: f.name, score: scoreFor(f.id) }));
    const weightTotal = frameworks.reduce((sum, f) => sum + f.weight, 0) || 1;
    const overall = Math.round(frameworks.reduce((sum, f) => sum + scoreFor(f.id) * f.weight, 0) / weightTotal);

    const missingEvidence = controls.filter(c => c.status !== 'NOT_APPLICABLE' && !approvedEvidenceControls.has(c.id)).length;

    return {
      overallReadinessScore: overall,
      scoreBasis: 'recorded_status_plus_current_approved_evidence',
      frameworks: frameworkScores,
      soc2ReadinessPct: byKey('soc2_readiness'),
      hipaaAlignmentPct: byKey('hipaa_alignment'),
      internalBaselinePct: byKey('internal_baseline'),
      openRisks: risks.filter(r => r.status === 'OPEN' || r.status === 'MITIGATING').length,
      notImplementedControls: controls.filter(c => c.status === 'NOT_IMPLEMENTED').length,
      missingEvidenceCount: missingEvidence,
      expiringEvidenceCount: expiringEvidence,
      recentAuditEvents: recentAudit.map(e => ({
        id: e.id, action: e.action, resource: e.resource, resourceId: e.resourceId,
        actor: e.actorUser?.displayName ?? 'System', occurredAt: e.occurredAt.toISOString(),
      })),
      securityIncidents: {
        total: incidents.length,
        open: incidents.filter(i => i.status === 'open').length,
        resolved: incidents.filter(i => i.status === 'resolved').length,
      },
      backupStatus: latestBackup
        ? { integrated: latestBackup.status === 'verified', status: latestBackup.status, lastRunAt: latestBackup.runAt.toISOString() }
        : { integrated: false, status: 'unverified', lastRunAt: null },
      mfaStatus: {
        integrated: true,
        enforced: secPolicy?.requireMfa ?? false,
        adoptionPct: activeUsers > 0 ? Math.round((mfaUsers / activeUsers) * 100) : 0,
        enrolledUsers: mfaUsers,
        totalUsers: activeUsers,
        note: secPolicy?.requireMfa ? 'TOTP MFA is enforced by tenant policy.' : 'TOTP MFA is available but not enforced by policy.',
      },
    };
  });

  // ===== Controls ==========================================================
  app.get('/controls', { preHandler: complianceRead }, async request => {
    const query = z.object({ frameworkKey: z.string().optional(), status: z.enum(CONTROL_STATUSES).optional(), categoryKey: z.string().optional() }).parse(request.query);
    return db.complianceControl.findMany({
      where: {
        tenantId: tenant(request),
        ...(query.status ? { status: query.status } : {}),
        ...(query.categoryKey ? { categoryKey: query.categoryKey } : {}),
        ...(query.frameworkKey ? { framework: { key: query.frameworkKey } } : {}),
      },
      orderBy: [{ categoryKey: 'asc' }, { controlKey: 'asc' }],
      include: { framework: { select: { key: true, name: true } } },
    });
  });

  app.patch('/controls/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const body = z.object({
      expectedUpdatedAt,
      status: z.enum(CONTROL_STATUSES).optional(),
      ownerUserId: uuid.nullable().optional(),
      notes: z.string().max(2000).nullable().optional(),
      lastReviewedAt: z.coerce.date().nullable().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    const { expectedUpdatedAt: expected, ...data } = body;
    return db.$transaction(async tx => {
      const existing = await tx.complianceControl.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Control not found');
      assertExpectedVersion(app, existing.updatedAt, expected);
      await assertTenantUser(app, tx, tenantId, body.ownerUserId ?? undefined);
      if (body.status === 'IMPLEMENTED' && existing.status !== 'IMPLEMENTED') {
        const approvedEvidence = await tx.complianceControlEvidence.count({
          where: { tenantId, controlId: id, evidence: { deletedAt: null, reviewStatus: 'APPROVED', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } },
        });
        if (!approvedEvidence) throw app.httpErrors.conflict('Implemented status requires current approved evidence linked to this control.');
      }
      const changed = await tx.complianceControl.updateMany({ where: { id, tenantId, updatedAt: expected }, data });
      if (changed.count !== 1) throw app.httpErrors.conflict('This control changed after it was loaded. Refresh and retry.');
      const row = await tx.complianceControl.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.control.updated', 'complianceControl', id, { status: body.status ?? existing.status });
      return row;
    });
  });

  // ===== Evidence (metadata/link/hash only; soft delete; version chain) ====
  app.get('/evidence', { preHandler: complianceRead }, async request => {
    // booleanString, not z.coerce.boolean(): the latter coerces "false" → true.
    const query = z.object({ includeDeleted: booleanString(false), reviewStatus: z.enum(REVIEW_STATUSES).optional() }).parse(request.query);
    return db.complianceEvidence.findMany({
      where: {
        tenantId: tenant(request),
        ...(query.includeDeleted ? {} : { deletedAt: null }),
        ...(query.reviewStatus ? { reviewStatus: query.reviewStatus } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: { controlEvidence: { select: { controlId: true } }, _count: { select: { versions: true } } },
    });
  });

  const evidenceCreate = z.object({
    title: z.string().trim().min(2).max(200),
    description: z.string().max(2000).optional(),
    ownerUserId: uuid.optional(),
    reviewStatus: z.enum(REVIEW_STATUSES).default('PENDING'),
    sourceType: z.string().trim().max(40).default('manual'),
    externalUrl: httpUrl.optional(),
    contentHash: sha256.optional(),
    auditorNotes: z.string().max(2000).optional(),
    expiresAt: z.coerce.date().optional(),
    controlIds: z.array(uuid).default([]),
  });

  app.post('/evidence', { preHandler: complianceWrite }, async (request, reply) => {
    const input = evidenceCreate.parse(request.body);
    const tenantId = tenant(request);
    if (input.reviewStatus === 'APPROVED' && (!input.externalUrl || !input.contentHash || (input.expiresAt && input.expiresAt <= new Date()))) {
      throw app.httpErrors.conflict('Approved evidence requires a current HTTP(S) source and SHA-256 content hash.');
    }
    const row = await db.$transaction(async tx => {
      await assertTenantUser(app, tx, tenantId, input.ownerUserId);
      await assertTenantControls(app, tx, tenantId, input.controlIds);
      const evidence = await tx.complianceEvidence.create({
        data: {
          tenantId, title: input.title, description: input.description, ownerUserId: input.ownerUserId,
          reviewStatus: input.reviewStatus, sourceType: input.sourceType, externalUrl: input.externalUrl,
          contentHash: input.contentHash, auditorNotes: input.auditorNotes, expiresAt: input.expiresAt,
        },
      });
      for (const controlId of new Set(input.controlIds)) {
        await tx.complianceControlEvidence.create({ data: { tenantId, controlId, evidenceId: evidence.id } });
      }
      await appendEvidenceVersion(
        tx, tenantId, evidence.id, 'created', evidenceSnapshotHash(evidence, input.controlIds), request.auth.userId,
        { artifactContentHash: input.contentHash ?? null },
      );
      await writeAudit(tx, request, 'compliance.evidence.created', 'complianceEvidence', evidence.id);
      return evidence;
    });
    return reply.code(201).send(row);
  });

  app.patch('/evidence/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      title: z.string().trim().min(2).max(200).optional(),
      description: z.string().max(2000).nullable().optional(),
      ownerUserId: uuid.nullable().optional(),
      reviewStatus: z.enum(REVIEW_STATUSES).optional(),
      sourceType: z.string().trim().max(40).optional(),
      externalUrl: httpUrl.nullable().optional(),
      contentHash: sha256.nullable().optional(),
      auditorNotes: z.string().max(2000).nullable().optional(),
      expiresAt: z.coerce.date().nullable().optional(),
      controlIds: z.array(uuid).optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      await lockEvidence(tx, id);
      const existing = await tx.complianceEvidence.findFirst({ where: { id, tenantId, deletedAt: null } });
      if (!existing) throw app.httpErrors.notFound('Evidence not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      await assertTenantUser(app, tx, tenantId, input.ownerUserId ?? undefined);
      if (input.controlIds) await assertTenantControls(app, tx, tenantId, input.controlIds);

      const { controlIds, expectedUpdatedAt: expected, ...requestedData } = input;
      const contentChanged = [
        'title', 'description', 'ownerUserId', 'sourceType', 'externalUrl', 'contentHash', 'expiresAt',
      ].some(key => Object.prototype.hasOwnProperty.call(requestedData, key)) || controlIds !== undefined;
      if (contentChanged && input.reviewStatus === 'APPROVED') {
        throw app.httpErrors.conflict('Changed evidence must be saved as pending before it can be approved.');
      }
      const effectiveReviewStatus = contentChanged && existing.reviewStatus === 'APPROVED'
        ? 'PENDING'
        : (input.reviewStatus ?? existing.reviewStatus);
      const finalExternalUrl = input.externalUrl === undefined ? existing.externalUrl : input.externalUrl;
      const finalContentHash = input.contentHash === undefined ? existing.contentHash : input.contentHash;
      const finalExpiresAt = input.expiresAt === undefined ? existing.expiresAt : input.expiresAt;
      if (effectiveReviewStatus === 'APPROVED' && (!finalExternalUrl || !finalContentHash || (finalExpiresAt && finalExpiresAt <= new Date()))) {
        throw app.httpErrors.conflict('Approved evidence requires a current HTTP(S) source and SHA-256 content hash.');
      }
      const reviewed = effectiveReviewStatus !== existing.reviewStatus;
      const evidenceData = {
        ...requestedData,
        reviewStatus: effectiveReviewStatus,
        ...(reviewed ? { reviewedAt: effectiveReviewStatus === 'APPROVED' ? new Date() : null } : {}),
      };
      const changed = await tx.complianceEvidence.updateMany({
        where: { id, tenantId, deletedAt: null, updatedAt: expected },
        data: evidenceData,
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('This evidence changed after it was loaded. Refresh and retry.');
      if (controlIds) {
        await tx.complianceControlEvidence.deleteMany({ where: { tenantId, evidenceId: id } });
        for (const controlId of new Set(controlIds)) {
          await tx.complianceControlEvidence.create({ data: { tenantId, controlId, evidenceId: id } });
        }
      }
      const updated = await tx.complianceEvidence.findFirstOrThrow({ where: { id, tenantId } });
      const linkedControlIds = controlIds ?? (await tx.complianceControlEvidence.findMany({ where: { tenantId, evidenceId: id }, select: { controlId: true } })).map(link => link.controlId);
      const action = reviewed ? 'compliance.evidence.reviewed' : 'compliance.evidence.updated';
      await appendEvidenceVersion(
        tx, tenantId, id, reviewed ? 'reviewed' : 'updated', evidenceSnapshotHash(updated, linkedControlIds), request.auth.userId,
        { artifactContentHash: updated.contentHash ?? null, reviewStatus: updated.reviewStatus },
      );
      await writeAudit(tx, request, action, 'complianceEvidence', id, reviewed ? { reviewStatus: updated.reviewStatus } : undefined);
      return updated;
    });
  });

  app.delete('/evidence/:id', { preHandler: complianceWrite }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const tenantId = tenant(request);
    await db.$transaction(async tx => {
      await lockEvidence(tx, id);
      const existing = await tx.complianceEvidence.findFirst({ where: { id, tenantId, deletedAt: null } });
      if (!existing) throw app.httpErrors.notFound('Evidence not found');
      const deletedAt = new Date();
      await tx.complianceEvidence.updateMany({ where: { id, tenantId, deletedAt: null }, data: { deletedAt } });
      const deleted = { ...existing, deletedAt };
      const controlIds = (await tx.complianceControlEvidence.findMany({ where: { tenantId, evidenceId: id }, select: { controlId: true } })).map(link => link.controlId);
      await appendEvidenceVersion(
        tx, tenantId, id, 'deleted', evidenceSnapshotHash(deleted, controlIds), request.auth.userId,
        { artifactContentHash: existing.contentHash ?? null, softDelete: true },
      );
      await writeAudit(tx, request, 'compliance.evidence.deleted', 'complianceEvidence', id, { softDelete: true });
    });
    return reply.code(204).send();
  });

  app.get('/evidence/:id/versions', { preHandler: complianceRead }, async request => {
    const { id } = idParam.parse(request.params);
    const existing = await db.complianceEvidence.findFirst({ where: { id, tenantId: tenant(request) }, select: { id: true } });
    if (!existing) throw app.httpErrors.notFound('Evidence not found');
    return db.complianceEvidenceVersion.findMany({ where: { tenantId: tenant(request), evidenceId: id }, orderBy: { version: 'asc' } });
  });

  // ===== Risks =============================================================
  app.get('/risks', { preHandler: complianceRead }, async request => {
    const query = z.object({ status: z.enum(RISK_STATUSES).optional() }).parse(request.query);
    return db.complianceRisk.findMany({
      where: { tenantId: tenant(request), ...(query.status ? { status: query.status } : {}) },
      orderBy: [{ score: 'desc' }, { createdAt: 'desc' }],
    });
  });

  app.post('/risks', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      title: z.string().trim().min(2).max(200),
      description: z.string().max(2000).optional(),
      categoryKey: z.string().trim().min(2).max(60),
      likelihood: z.enum(RISK_LEVELS).default('medium'),
      impact: z.enum(RISK_LEVELS).default('medium'),
      score: z.number().int().min(0).max(100).default(0),
      status: z.enum(RISK_STATUSES).default('OPEN'),
      ownerUserId: uuid.optional(),
      mitigationPlan: z.string().max(2000).optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      await assertTenantUser(app, tx, tenantId, input.ownerUserId);
      const created = await tx.complianceRisk.create({ data: { tenantId, ...input } });
      await writeAudit(tx, request, 'compliance.risk.created', 'complianceRisk', created.id, { status: created.status });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/risks/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      title: z.string().trim().min(2).max(200).optional(),
      description: z.string().max(2000).nullable().optional(),
      categoryKey: z.string().trim().min(2).max(60).optional(),
      likelihood: z.enum(RISK_LEVELS).optional(),
      impact: z.enum(RISK_LEVELS).optional(),
      score: z.number().int().min(0).max(100).optional(),
      status: z.enum(RISK_STATUSES).optional(),
      ownerUserId: uuid.nullable().optional(),
      mitigationPlan: z.string().max(2000).nullable().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.complianceRisk.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Risk not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      await assertTenantUser(app, tx, tenantId, input.ownerUserId ?? undefined);
      const status = input.status ?? existing.status;
      const mitigationPlan = input.mitigationPlan === undefined ? existing.mitigationPlan : input.mitigationPlan;
      if ((status === 'ACCEPTED' || status === 'CLOSED') && !mitigationPlan?.trim()) {
        throw app.httpErrors.conflict('Accepted or closed risks require a documented mitigation or acceptance plan.');
      }
      const { expectedUpdatedAt: expected, ...data } = input;
      const changed = await tx.complianceRisk.updateMany({ where: { id, tenantId, updatedAt: expected }, data });
      if (changed.count !== 1) throw app.httpErrors.conflict('This risk changed after it was loaded. Refresh and retry.');
      const row = await tx.complianceRisk.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.risk.updated', 'complianceRisk', id, { status });
      return row;
    });
  });

  // ===== Remediation tasks and documented exceptions ======================
  app.get('/tasks', { preHandler: complianceRead }, async request => {
    const query = z.object({ status: z.enum(TASK_STATUSES).optional(), overdueOnly: booleanString(false) }).parse(request.query);
    return db.complianceTask.findMany({
      where: {
        tenantId: tenant(request),
        ...(query.status ? { status: query.status } : {}),
        ...(query.overdueOnly ? { dueAt: { lt: new Date() }, status: { in: ['OPEN', 'IN_PROGRESS'] } } : {}),
      },
      orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }],
    });
  });

  app.post('/tasks', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      title: z.string().trim().min(2).max(200),
      description: z.string().max(2000).optional(),
      controlId: uuid.optional(),
      riskId: uuid.optional(),
      assigneeUserId: uuid.optional(),
      dueAt: z.coerce.date().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      await assertTenantUser(app, tx, tenantId, input.assigneeUserId);
      if (input.controlId) await assertTenantControls(app, tx, tenantId, [input.controlId]);
      if (input.riskId && !(await tx.complianceRisk.findFirst({ where: { id: input.riskId, tenantId }, select: { id: true } }))) {
        throw app.httpErrors.badRequest('Referenced risk is not in this tenant');
      }
      const created = await tx.complianceTask.create({ data: { tenantId, ...input, status: 'OPEN' } });
      await writeAudit(tx, request, 'compliance.task.created', 'complianceTask', created.id, { status: created.status });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/tasks/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      title: z.string().trim().min(2).max(200).optional(),
      description: z.string().max(2000).nullable().optional(),
      controlId: uuid.nullable().optional(),
      riskId: uuid.nullable().optional(),
      assigneeUserId: uuid.nullable().optional(),
      dueAt: z.coerce.date().nullable().optional(),
      status: z.enum(TASK_STATUSES).optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.complianceTask.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Compliance task not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      if (['COMPLETED', 'CANCELED'].includes(existing.status) && input.status && input.status !== existing.status) {
        throw app.httpErrors.conflict('Completed or canceled tasks are terminal; create a follow-up task instead.');
      }
      await assertTenantUser(app, tx, tenantId, input.assigneeUserId ?? undefined);
      if (input.controlId) await assertTenantControls(app, tx, tenantId, [input.controlId]);
      if (input.riskId && !(await tx.complianceRisk.findFirst({ where: { id: input.riskId, tenantId }, select: { id: true } }))) {
        throw app.httpErrors.badRequest('Referenced risk is not in this tenant');
      }
      const { expectedUpdatedAt: expected, ...data } = input;
      const changed = await tx.complianceTask.updateMany({ where: { id, tenantId, updatedAt: expected }, data });
      if (changed.count !== 1) throw app.httpErrors.conflict('This task changed after it was loaded. Refresh and retry.');
      const row = await tx.complianceTask.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.task.updated', 'complianceTask', id, { status: row.status });
      return row;
    });
  });

  app.get('/exceptions', { preHandler: complianceRead }, async request => {
    const query = z.object({ status: z.enum(EXCEPTION_STATUSES).optional() }).parse(request.query);
    const rows = await db.complianceException.findMany({
      where: { tenantId: tenant(request), ...(query.status ? { status: query.status } : {}) },
      orderBy: [{ expiresAt: 'asc' }, { createdAt: 'desc' }],
    });
    const now = new Date();
    return rows.map(row => ({ ...row, effectiveStatus: row.status === 'active' && row.expiresAt && row.expiresAt <= now ? 'expired' : row.status }));
  });

  app.post('/exceptions', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      controlId: uuid.optional(),
      title: z.string().trim().min(2).max(200),
      reason: z.string().trim().min(10).max(4000),
      expiresAt: z.coerce.date(),
    }).parse(request.body);
    if (input.expiresAt <= new Date()) throw app.httpErrors.badRequest('Exception expiry must be in the future.');
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      if (input.controlId) await assertTenantControls(app, tx, tenantId, [input.controlId]);
      const created = await tx.complianceException.create({
        data: { tenantId, ...input, approvedByUserId: request.auth.userId, status: 'active' },
      });
      await writeAudit(tx, request, 'compliance.exception.created', 'complianceException', created.id, { status: created.status, expiresAt: created.expiresAt?.toISOString() ?? '' });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/exceptions/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      status: z.enum(['revoked'] as const),
      reason: z.string().trim().min(10).max(4000),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.complianceException.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Compliance exception not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      if (existing.status !== 'active') throw app.httpErrors.conflict('Only active exceptions can be revoked.');
      const changed = await tx.complianceException.updateMany({
        where: { id, tenantId, updatedAt: input.expectedUpdatedAt, status: 'active' },
        data: { status: 'revoked', reason: `${existing.reason}\n\nRevocation: ${input.reason}` },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('This exception changed after it was loaded. Refresh and retry.');
      const row = await tx.complianceException.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.exception.revoked', 'complianceException', id, { status: row.status });
      return row;
    });
  });

  // ===== Policies and retention policy record =============================
  app.get('/policies', { preHandler: complianceRead }, async request =>
    db.compliancePolicy.findMany({ where: { tenantId: tenant(request) }, orderBy: [{ name: 'asc' }, { createdAt: 'desc' }] }));

  app.post('/policies', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      name: z.string().trim().min(2).max(200),
      version: z.string().trim().min(1).max(40),
      externalUrl: httpUrl.optional(),
      content: z.string().max(100_000).optional(),
      reviewAt: z.coerce.date().optional(),
    }).refine(value => value.externalUrl || value.content?.trim(), { message: 'Provide policy content or an HTTP(S) source.' }).parse(request.body);
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      const duplicate = await tx.compliancePolicy.findFirst({ where: { tenantId, name: input.name, version: input.version } });
      if (duplicate) throw app.httpErrors.conflict('This policy name and version already exists.');
      const created = await tx.compliancePolicy.create({ data: { tenantId, ...input, status: 'draft' } });
      await writeAudit(tx, request, 'compliance.policy.created', 'compliancePolicy', created.id, { status: created.status, version: created.version });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/policies/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      status: z.enum(POLICY_STATUSES),
      effectiveAt: z.coerce.date().optional(),
      reviewAt: z.coerce.date().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.compliancePolicy.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Compliance policy not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      if (existing.status === 'retired') throw app.httpErrors.conflict('Retired policy versions are immutable.');
      if (existing.status === 'approved' && input.status !== 'retired') throw app.httpErrors.conflict('Approved policy content is immutable; create a new version or retire it.');
      if (input.status === 'approved' && !input.effectiveAt) throw app.httpErrors.conflict('Approved policies require an effective date.');
      const changed = await tx.compliancePolicy.updateMany({
        where: { id, tenantId, updatedAt: input.expectedUpdatedAt },
        data: {
          status: input.status,
          effectiveAt: input.effectiveAt,
          reviewAt: input.reviewAt,
          ...(input.status === 'approved' ? { approvedByUserId: request.auth.userId } : {}),
        },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('This policy changed after it was loaded. Refresh and retry.');
      const row = await tx.compliancePolicy.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.policy.updated', 'compliancePolicy', id, { status: row.status, version: row.version });
      return row;
    });
  });

  app.get('/retention-policies', { preHandler: complianceRead }, async request =>
    db.dataRetentionPolicy.findMany({ where: { tenantId: tenant(request) }, orderBy: { dataClass: 'asc' } }));

  app.patch('/retention-policies/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      retentionDays: z.number().int().min(1).max(36500),
      legalBasis: z.string().trim().min(10).max(2000),
      status: z.enum(RETENTION_STATUSES),
      approvalAttestation: z.literal(true),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.dataRetentionPolicy.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Retention policy not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      const changed = await tx.dataRetentionPolicy.updateMany({
        where: { id, tenantId, updatedAt: input.expectedUpdatedAt },
        data: {
          retentionDays: input.retentionDays,
          legalBasis: input.legalBasis,
          status: input.status,
          approvedByUserId: request.auth.userId,
          approvedAt: new Date(),
        },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('This retention policy changed after it was loaded. Refresh and retry.');
      const row = await tx.dataRetentionPolicy.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.retentionPolicy.approved', 'dataRetentionPolicy', id, {
        dataClass: row.dataClass, retentionDays: row.retentionDays, status: row.status,
      });
      return row;
    });
  });

  // ===== Audit logs (reuse AuditEvent) =====================================
  const auditLogQueryShape = {
    action: z.string().trim().max(160).optional(),
    resource: z.string().trim().max(160).optional(),
    actorUserId: uuid.optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  };
  const auditLogQuery = z.object(auditLogQueryShape).refine(query => !query.from || !query.to || query.from <= query.to, { message: 'from must not be after to' });

  const auditWhere = (request: FastifyRequest, query: z.infer<typeof auditLogQuery>) => ({
    tenantId: tenant(request),
    ...(query.action ? { action: query.action } : {}),
    ...(query.resource ? { resource: query.resource } : {}),
    ...(query.actorUserId ? { actorUserId: query.actorUserId } : {}),
    ...(query.from || query.to ? { occurredAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}) } } : {}),
  });

  const auditView = (entry: {
    id: string; action: string; resource: string; resourceId: string | null; ipAddress: string | null; occurredAt: Date;
    actorUser: { displayName: string; role: string } | null;
  }) => ({
    id: entry.id,
    action: entry.action,
    resource: entry.resource,
    resourceId: entry.resourceId,
    actor: entry.actorUser?.displayName ?? 'System',
    actorRole: entry.actorUser?.role ?? null,
    ipAddress: entry.ipAddress,
    occurredAt: entry.occurredAt.toISOString(),
  });

  app.get('/audit-logs/export.csv', { preHandler: complianceRead }, async (request, reply) => {
    const query = auditLogQuery.parse(request.query);
    const rows = await db.auditEvent.findMany({
      where: auditWhere(request, query),
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 5000,
      include: { actorUser: { select: { displayName: true, role: true } } },
    });
    const csvCell = (value: unknown) => {
      let text = value == null ? '' : String(value);
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const header = ['id', 'occurredAt', 'action', 'resource', 'resourceId', 'actor', 'actorRole', 'ipAddress'];
    const body = [header, ...rows.map(row => {
      const item = auditView(row);
      return header.map(key => item[key as keyof typeof item]);
    })].map(values => values.map(csvCell).join(',')).join('\r\n');
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', 'attachment; filename="carecommand-audit-export.csv"');
    reply.header('cache-control', 'no-store');
    reply.header('x-export-limit', '5000');
    return reply.send(body);
  });

  app.get('/audit-logs', { preHandler: complianceRead }, async request => {
    const query = z.object({
      ...auditLogQueryShape,
      limit: z.coerce.number().int().min(1).max(200).default(50),
      page: z.coerce.number().int().min(1).max(1000).default(1),
    }).parse(request.query);
    if (query.from && query.to && query.from > query.to) throw app.httpErrors.badRequest('from must not be after to');
    const rows = await db.auditEvent.findMany({
      where: auditWhere(request, query),
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.limit,
      take: query.limit + 1,
      include: { actorUser: { select: { displayName: true, email: true, role: true } } },
    });
    const hasMore = rows.length > query.limit;
    return { items: rows.slice(0, query.limit).map(auditView), page: query.page, pageSize: query.limit, hasMore };
  });

  // ===== Reports (real data where available; truthful placeholders else) ===
  app.get('/reports/mfa', { preHandler: complianceRead }, async request => {
    const tenantId = tenant(request);
    const [totalUsers, mfaEnabledUsers, policy] = await Promise.all([
      db.user.count({ where: { tenantId, active: true } }),
      db.user.count({ where: { tenantId, active: true, mfaEnabled: true } }),
      db.tenantSecurityPolicy.findUnique({ where: { tenantId } }),
    ]);
    return {
      integrated: true,
      status: 'integrated',
      method: 'TOTP',
      enforced: policy?.requireMfa ?? false,
      totalUsers,
      mfaEnabledUsers,
      adoptionPct: totalUsers > 0 ? Math.round((mfaEnabledUsers / totalUsers) * 100) : 0,
      note: policy?.requireMfa
        ? 'TOTP MFA is enforced by tenant policy; users without verified MFA must enroll at login.'
        : 'TOTP MFA is available; adoption reflects users with a verified authenticator.',
    };
  });

  app.get('/reports/password-policy', { preHandler: complianceRead }, async request => {
    const policy = await db.tenantSecurityPolicy.findUnique({ where: { tenantId: tenant(request) } });
    const lockoutEnabled = policy?.failedLoginLockout ?? false;
    const expiryDays = policy?.passwordExpiryDays ?? null;
    return {
      integrated: true,
      hashing: 'scrypt',
      minLength: PASSWORD_MIN_LENGTH,
      expiryDays,
      expiryEnforced: typeof expiryDays === 'number' && expiryDays > 0,
      lockoutEnabled,
      lockoutThreshold: lockoutEnabled ? LOCKOUT_THRESHOLD : null,
      lockoutDurationMinutes: lockoutEnabled ? LOCKOUT_DURATION_MINUTES : null,
      historyEnforced: false,
      note: 'Account lockout and password expiry are enforced when enabled in the tenant security policy. Password history is not enforced.',
    };
  });

  app.get('/reports/access-review', { preHandler: complianceRead }, async request => {
    const tenantId = tenant(request);
    const [reviews, users] = await Promise.all([
      db.accessReview.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 20 }),
      db.user.findMany({ where: { tenantId }, select: { id: true, displayName: true, email: true, role: true, active: true, lastLoginAt: true } }),
    ]);
    return {
      integrated: true,
      reviews,
      userCount: users.length,
      activeUsers: users.filter(u => u.active).length,
      users: users.map(u => ({ ...u, lastLoginAt: u.lastLoginAt?.toISOString() ?? null })),
    };
  });

  app.get('/reports/role-changes', { preHandler: complianceRead }, async request => {
    const rows = await db.auditEvent.findMany({
      where: { tenantId: tenant(request), action: 'admin.user.roleChanged' },
      orderBy: { occurredAt: 'desc' }, take: 100,
      include: { actorUser: { select: { displayName: true } } },
    });
    return { integrated: true, changes: rows.map(e => ({ id: e.id, resourceId: e.resourceId, actor: e.actorUser?.displayName ?? 'System', occurredAt: e.occurredAt.toISOString(), metadata: e.metadata ?? null })) };
  });

  app.get('/reports/login-activity', { preHandler: complianceRead }, async request => {
    const rows = await db.auditEvent.findMany({
      where: { tenantId: tenant(request), action: { in: ['auth.login.success', 'auth.login.failed', 'auth.logout', 'auth.session.revoked', 'controlPlane.session.revoked'] } },
      orderBy: { occurredAt: 'desc' }, take: 100,
      include: { actorUser: { select: { displayName: true, email: true } } },
    });
    return {
      integrated: true,
      events: rows.map(e => ({ id: e.id, status: e.action.endsWith('failed') ? 'failed' : 'success', action: e.action, actor: e.actorUser?.displayName ?? null, ipAddress: e.ipAddress, occurredAt: e.occurredAt.toISOString() })),
    };
  });

  app.get('/reports/backup-status', { preHandler: complianceRead }, async request => {
    const rows = await db.backupVerification.findMany({ where: { tenantId: tenant(request) }, orderBy: { runAt: 'desc' }, take: 30 });
    if (!rows.length) return { integrated: false, status: 'unverified', records: [], note: 'No automated backup verification integration yet.' };
    return { integrated: rows.some(r => r.status === 'verified'), status: rows[0].status, records: rows.map(r => ({ id: r.id, runAt: r.runAt.toISOString(), type: r.type, status: r.status, location: r.location })) };
  });

  app.get('/reports/deployment-history', { preHandler: complianceRead }, async () => {
    // No deployment-tracking integration; surface schema-migration history as a
    // truthful proxy, explicitly flagged as not a full deployment record.
    const migrations = await db.$queryRaw<Array<{ migration_name: string; finished_at: Date | null }>>`
      SELECT migration_name, finished_at FROM "_prisma_migrations" ORDER BY finished_at DESC NULLS LAST LIMIT 20`;
    return { integrated: false, status: 'not_integrated', note: 'Deployment tracking is not integrated; showing schema migration history only.', schemaMigrations: migrations.map(m => ({ name: m.migration_name, appliedAt: m.finished_at?.toISOString() ?? null })) };
  });

  app.get('/reports/security-scans', { preHandler: complianceRead }, async request => {
    const rows = await db.securityScanResult.findMany({ where: { tenantId: tenant(request) }, orderBy: { scanAt: 'desc' }, take: 20 });
    if (!rows.length) return { integrated: false, status: 'not_integrated', results: [], note: 'No security scanner integration yet.' };
    return { integrated: true, status: rows[0].status, results: rows };
  });

  app.get('/reports/incident-response', { preHandler: complianceRead }, async request => {
    const rows = await db.securityIncident.findMany({ where: { tenantId: tenant(request) }, orderBy: { detectedAt: 'desc' }, take: 50 });
    return {
      integrated: rows.length > 0,
      total: rows.length,
      open: rows.filter(r => r.status === 'open').length,
      resolved: rows.filter(r => r.status === 'resolved').length,
      incidents: rows.map(r => ({ id: r.id, title: r.title, severity: r.severity, status: r.status, detectedAt: r.detectedAt.toISOString(), resolvedAt: r.resolvedAt?.toISOString() ?? null })),
      note: rows.length ? undefined : 'No incidents recorded; no formal incident-response automation yet.',
    };
  });

  // ===== Security policy ===================================================
  app.get('/security-policy', { preHandler: complianceRead }, async request => {
    const tenantId = tenant(request);
    const existing = await db.tenantSecurityPolicy.findUnique({ where: { tenantId } });
    if (existing) return { ...existing, allowedIpRangesEnforced: false };
    return {
      id: null,
      tenantId,
      requireMfa: false,
      passwordExpiryDays: null,
      sessionTimeoutMinutes: 15,
      failedLoginLockout: false,
      allowedIpRanges: [],
      allowedIpRangesEnforced: false,
      dataRetentionDays: 2555,
      backupFrequency: 'daily',
      evidenceReviewFrequency: 'quarterly',
      sessionsRevokedAt: null,
      createdAt: null,
      updatedAt: null,
    };
  });

  app.put('/security-policy', { preHandler: complianceWrite }, async request => {
    const input = z.object({
      expectedUpdatedAt: expectedUpdatedAt.nullable(),
      requireMfa: z.boolean().optional(),
      passwordExpiryDays: z.number().int().min(0).max(3650).nullable().optional(),
      sessionTimeoutMinutes: z.number().int().min(1).max(1440).optional(),
      failedLoginLockout: z.boolean().optional(),
      // Stored for controller documentation only. Authentication does not yet
      // enforce tenant IP ranges, so the API/UI must expose that gap plainly.
      allowedIpRanges: z.array(z.string().trim().max(64)).max(50).optional(),
      dataRetentionDays: z.number().int().min(1).max(36500).optional(),
      backupFrequency: z.string().trim().max(40).optional(),
      evidenceReviewFrequency: z.string().trim().max(40).optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      // Serialize policy changes so two admins cannot both observe the old MFA
      // state and publish a policy without the matching session revocation.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`security-policy:${tenantId}`}, 0))`;
      const existing = await tx.tenantSecurityPolicy.findUnique({ where: { tenantId } });
      if (existing) {
        if (!input.expectedUpdatedAt) throw app.httpErrors.conflict('Refresh the current policy before saving changes.');
        assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      } else if (input.expectedUpdatedAt) {
        throw app.httpErrors.conflict('The policy was created after it was loaded. Refresh and retry.');
      }
      const enablingMfa = input.requireMfa === true && existing?.requireMfa !== true;
      const revokedAt = enablingMfa ? new Date() : existing?.sessionsRevokedAt;
      const { expectedUpdatedAt: _expected, ...policyData } = input;
      const updated = await tx.tenantSecurityPolicy.upsert({
        where: { tenantId },
        update: { ...policyData, ...(enablingMfa ? { sessionsRevokedAt: revokedAt } : {}) },
        create: { tenantId, ...policyData, ...(enablingMfa ? { sessionsRevokedAt: revokedAt } : {}) },
      });
      const invalidated = enablingMfa
        ? await tx.user.updateMany({
            where: { tenantId, refreshTokenHash: { not: null } },
            data: { refreshTokenHash: null, refreshTokenExpiresAt: null },
          })
        : { count: 0 };
      await tx.auditEvent.create({
        data: {
          tenantId,
          actorUserId: request.auth.userId,
          action: 'compliance.securityPolicy.updated',
          resource: 'tenantSecurityPolicy',
          resourceId: updated.id,
          requestId: request.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          metadata: {
            ...policyData,
            mfaPolicyEnabled: enablingMfa,
            sessionsInvalidated: invalidated.count,
            sessionsRevokedAt: enablingMfa ? revokedAt?.toISOString() : null,
          } as Prisma.InputJsonObject,
        },
      });
      return { ...updated, allowedIpRangesEnforced: false };
    });
    return row;
  });

  // ===== Vendors ===========================================================
  app.get('/vendors', { preHandler: complianceRead }, async request =>
    db.vendorRisk.findMany({ where: { tenantId: tenant(request) }, orderBy: { createdAt: 'desc' } }));

  app.post('/vendors', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      vendorName: z.string().trim().min(2).max(160),
      category: z.string().trim().max(80).optional(),
      dataAccessLevel: z.string().trim().max(80).optional(),
      baaStatus: z.enum(VENDOR_BAA_STATUSES).default('unknown'),
      riskTier: z.enum(VENDOR_RISK_TIERS).default('medium'),
      lastReviewedAt: z.coerce.date().optional(),
      nextReviewAt: z.coerce.date().optional(),
      status: z.enum(VENDOR_STATUSES).default('active'),
      notes: z.string().max(2000).optional(),
    }).parse(request.body);
    if (input.lastReviewedAt && input.nextReviewAt && input.nextReviewAt <= input.lastReviewedAt) {
      throw app.httpErrors.badRequest('Next review must be after the last review.');
    }
    const row = await db.$transaction(async tx => {
      const created = await tx.vendorRisk.create({ data: { tenantId: tenant(request), ...input } });
      await writeAudit(tx, request, 'compliance.vendor.created', 'vendorRisk', created.id, { status: created.status, baaStatus: created.baaStatus, riskTier: created.riskTier });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/vendors/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      vendorName: z.string().trim().min(2).max(160).optional(),
      category: z.string().trim().max(80).nullable().optional(),
      dataAccessLevel: z.string().trim().max(80).nullable().optional(),
      baaStatus: z.enum(VENDOR_BAA_STATUSES).optional(),
      riskTier: z.enum(VENDOR_RISK_TIERS).optional(),
      lastReviewedAt: z.coerce.date().nullable().optional(),
      nextReviewAt: z.coerce.date().nullable().optional(),
      status: z.enum(VENDOR_STATUSES).optional(),
      notes: z.string().max(2000).nullable().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.vendorRisk.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Vendor not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      const lastReviewedAt = input.lastReviewedAt === undefined ? existing.lastReviewedAt : input.lastReviewedAt;
      const nextReviewAt = input.nextReviewAt === undefined ? existing.nextReviewAt : input.nextReviewAt;
      if (lastReviewedAt && nextReviewAt && nextReviewAt <= lastReviewedAt) throw app.httpErrors.badRequest('Next review must be after the last review.');
      const { expectedUpdatedAt: expected, ...data } = input;
      const changed = await tx.vendorRisk.updateMany({ where: { id, tenantId, updatedAt: expected }, data });
      if (changed.count !== 1) throw app.httpErrors.conflict('This vendor changed after it was loaded. Refresh and retry.');
      const row = await tx.vendorRisk.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.vendor.updated', 'vendorRisk', id, { status: row.status, baaStatus: row.baaStatus, riskTier: row.riskTier });
      return row;
    });
  });

  // ===== Incidents =========================================================
  app.get('/incidents', { preHandler: complianceRead }, async request =>
    db.securityIncident.findMany({ where: { tenantId: tenant(request) }, orderBy: { detectedAt: 'desc' } }));

  app.post('/incidents', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      title: z.string().trim().min(2).max(200),
      severity: z.enum(INCIDENT_SEVERITIES).default('low'),
      detectedAt: z.coerce.date().optional(),
      summary: z.string().max(4000).optional(),
      affectedScope: z.string().max(500).optional(),
      reportedByUserId: uuid.optional(),
    }).parse(request.body);
    if (input.detectedAt && input.detectedAt > new Date(Date.now() + 5 * 60_000)) throw app.httpErrors.badRequest('Detected time cannot be in the future.');
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      await assertTenantUser(app, tx, tenantId, input.reportedByUserId);
      const created = await tx.securityIncident.create({ data: { tenantId, ...input, status: 'open' } });
      await writeAudit(tx, request, 'compliance.incident.created', 'securityIncident', created.id, { severity: created.severity, status: created.status });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/incidents/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      title: z.string().trim().min(2).max(200).optional(),
      severity: z.enum(INCIDENT_SEVERITIES).optional(),
      status: z.enum(INCIDENT_STATUSES).optional(),
      summary: z.string().max(4000).nullable().optional(),
      affectedScope: z.string().max(500).nullable().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.securityIncident.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Incident not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      if (existing.status === 'resolved' && input.status && input.status !== 'resolved') {
        throw app.httpErrors.conflict('Resolved incidents are terminal; create a follow-up incident instead of rewriting history.');
      }
      const status = input.status ?? existing.status;
      const { expectedUpdatedAt: expected, ...data } = input;
      const changed = await tx.securityIncident.updateMany({
        where: { id, tenantId, updatedAt: expected },
        data: { ...data, ...(status === 'resolved' && existing.status !== 'resolved' ? { resolvedAt: new Date() } : {}) },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('This incident changed after it was loaded. Refresh and retry.');
      const row = await tx.securityIncident.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.incident.updated', 'securityIncident', id, { severity: row.severity, status: row.status });
      return row;
    });
  });

  // ===== Access reviews ====================================================
  app.get('/access-reviews', { preHandler: complianceRead }, async request =>
    db.accessReview.findMany({ where: { tenantId: tenant(request) }, orderBy: { createdAt: 'desc' } }));

  app.post('/access-reviews', { preHandler: complianceWrite }, async (request, reply) => {
    const input = z.object({
      period: z.string().trim().min(2).max(40),
      reviewerUserId: uuid.optional(),
      startedAt: z.coerce.date().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    const row = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`compliance-access-review:${tenantId}:${input.period}`}, 0))`;
      await assertTenantUser(app, tx, tenantId, input.reviewerUserId);
      const duplicate = await tx.accessReview.findFirst({ where: { tenantId, period: input.period } });
      if (duplicate) throw app.httpErrors.conflict('An access review already exists for this period.');
      const created = await tx.accessReview.create({ data: { tenantId, ...input, status: 'pending' } });
      await writeAudit(tx, request, 'compliance.accessReview.created', 'accessReview', created.id, { period: created.period, status: created.status });
      return created;
    });
    return reply.code(201).send(row);
  });

  app.patch('/access-reviews/:id', { preHandler: complianceWrite }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      expectedUpdatedAt,
      period: z.string().trim().min(2).max(40).optional(),
      reviewerUserId: uuid.nullable().optional(),
      status: z.enum(ACCESS_REVIEW_STATUSES).optional(),
      findings: z.record(z.string(), z.unknown()).optional(),
      startedAt: z.coerce.date().nullable().optional(),
    }).parse(request.body);
    const tenantId = tenant(request);
    return db.$transaction(async tx => {
      const existing = await tx.accessReview.findFirst({ where: { id, tenantId } });
      if (!existing) throw app.httpErrors.notFound('Access review not found');
      assertExpectedVersion(app, existing.updatedAt, input.expectedUpdatedAt);
      if (existing.status === 'completed' && input.status && input.status !== 'completed') {
        throw app.httpErrors.conflict('Completed access reviews are immutable; start a new review period.');
      }
      await assertTenantUser(app, tx, tenantId, input.reviewerUserId ?? undefined);
      const status = input.status ?? existing.status;
      if (status === 'completed' && !input.findings && !existing.findings) {
        throw app.httpErrors.conflict('Completed access reviews require recorded findings or a no-findings attestation.');
      }
      const { findings, expectedUpdatedAt: expected, ...rest } = input;
      const changed = await tx.accessReview.updateMany({
        where: { id, tenantId, updatedAt: expected },
        data: {
          ...rest,
          ...(findings !== undefined ? { findings: findings as Prisma.InputJsonObject } : {}),
          ...(status === 'completed' && existing.status !== 'completed' ? { completedAt: new Date() } : {}),
        },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('This access review changed after it was loaded. Refresh and retry.');
      const row = await tx.accessReview.findFirstOrThrow({ where: { id, tenantId } });
      await writeAudit(tx, request, 'compliance.accessReview.updated', 'accessReview', id, { period: row.period, status: row.status });
      return row;
    });
  });
};
