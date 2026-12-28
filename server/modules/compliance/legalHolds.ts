import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import { requirePermission } from '../../lib/permissions';
import { runWithTenantContext } from '../../lib/tenantContext';

// Legal holds on receptionist call artifacts. An ACTIVE hold stops the retention
// purge (lib/receptionist/privacyLifecycle.ts). Scope null holds both artifacts.

const canRead = requirePermission('compliance:read');
const canManage = requirePermission('compliance:manage');

const idParam = z.object({ id: z.string().uuid() });

// A branch-restricted account only reaches calls of patients in its own branch;
// a call with no known patient is out of its reach.
function branchCalls(request: FastifyRequest): Prisma.ReceptionistCallLogWhereInput {
  return request.auth.branchId ? { patient: { branchId: request.auth.branchId } } : {};
}

function auditHold(tx: Prisma.TransactionClient, request: FastifyRequest, action: string, holdId: string, callLogId: string) {
  // The free-text reason stays on the hold row, out of the audit log.
  return tx.auditEvent.create({
    data: {
      tenantId: request.auth.tenantId,
      actorUserId: request.auth.userId,
      action,
      resource: 'receptionistCallLegalHold',
      resourceId: holdId,
      requestId: request.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
      metadata: { callLogId },
    },
  });
}

export const legalHoldRoutes: FastifyPluginAsync = async app => {
  app.get('/legal-holds', { preHandler: canRead }, async request => {
    const query = z.object({
      status: z.enum(['ACTIVE', 'RELEASED']).optional(),
      callLogId: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }).parse(request.query);
    const tenantId = request.auth.tenantId;
    return runWithTenantContext(tenantId, tx => tx.receptionistCallLegalHold.findMany({
      where: { tenantId, status: query.status, callLogId: query.callLogId, callLog: branchCalls(request) },
      orderBy: { placedAt: 'desc' },
      take: query.limit,
    }));
  });

  app.post('/legal-holds', { preHandler: canManage }, async (request, reply) => {
    const input = z.object({
      callLogId: z.string().uuid(),
      scope: z.enum(['RECORDING', 'TRANSCRIPT']).nullable().default(null),
      reason: z.string().trim().min(5).max(2000),
      authority: z.string().trim().min(2).max(200),
    }).parse(request.body);
    const tenantId = request.auth.tenantId;
    const hold = await runWithTenantContext(tenantId, async tx => {
      const call = await tx.receptionistCallLog.findFirst({
        where: { id: input.callLogId, tenantId, ...branchCalls(request) },
        select: { id: true, retellCallId: true },
      });
      if (!call) throw app.httpErrors.notFound('Call not found');
      // Shared with the purge, so a hold cannot land in the middle of one.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-call-lifecycle:${tenantId}:${call.retellCallId ?? call.id}`})::bigint)`;
      const existing = await tx.receptionistCallLegalHold.findFirst({
        where: { tenantId, callLogId: call.id, status: 'ACTIVE', scope: input.scope },
        select: { id: true },
      });
      if (existing) throw app.httpErrors.conflict('An active legal hold already covers this');
      const created = await tx.receptionistCallLegalHold.create({
        data: { ...input, tenantId, placedByUserId: request.auth.userId },
      });
      await auditHold(tx, request, 'compliance.legalHold.placed', created.id, call.id);
      // A hold cannot recall a vendor deletion the purge has already requested.
      const vendorDeletionStarted = await tx.receptionistArtifactLifecycleEvent.count({
        where: { tenantId, callLogId: call.id, action: 'VENDOR_DELETE_REQUESTED' },
      }) > 0;
      return { ...created, vendorDeletionStarted };
    });
    return reply.code(201).send(hold);
  });

  app.post('/legal-holds/:id/release', { preHandler: canManage }, async request => {
    const { id } = idParam.parse(request.params);
    const { reason } = z.object({ reason: z.string().trim().min(5).max(2000) }).parse(request.body);
    const tenantId = request.auth.tenantId;
    return runWithTenantContext(tenantId, async tx => {
      const hold = await tx.receptionistCallLegalHold.findFirst({
        where: { id, tenantId, callLog: branchCalls(request) },
        select: { callLogId: true },
      });
      if (!hold) throw app.httpErrors.notFound('Legal hold not found');
      const released = await tx.receptionistCallLegalHold.updateMany({
        where: { id, tenantId, status: 'ACTIVE' },
        data: { status: 'RELEASED', releasedAt: new Date(), releasedByUserId: request.auth.userId, releaseReason: reason },
      });
      if (!released.count) throw app.httpErrors.conflict('Legal hold is already released');
      await auditHold(tx, request, 'compliance.legalHold.released', id, hold.callLogId);
      return tx.receptionistCallLegalHold.findUniqueOrThrow({ where: { id } });
    });
  });
};
