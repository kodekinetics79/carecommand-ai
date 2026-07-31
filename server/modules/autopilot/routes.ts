import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { requireRoles } from '../../plugins/roles';
import { enqueueAutopilotExecution } from '../../workers/queues';
import { getAutopilotDispatchCapability } from './dispatch';
import { authorizeAutopilotStaffTask, inspectAutopilotAction, parseAutopilotStaffTaskAction } from './execution';

function payloadRecord(payload: Prisma.JsonValue): Record<string, Prisma.JsonValue> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, Prisma.JsonValue>
    : {};
}

function withDispatchState(payload: Prisma.JsonValue, state: 'pending_dispatch' | 'queued', detail?: Record<string, Prisma.JsonValue>) {
  return {
    ...payloadRecord(payload),
    dispatch: { state, recordedAt: new Date().toISOString(), ...detail },
  } as Prisma.InputJsonValue;
}

function presentApproval<T extends { status: string; payload: Prisma.JsonValue }>(row: T) {
  const persistedDispatch = payloadRecord(row.payload).dispatch;
  const persistedState = persistedDispatch && typeof persistedDispatch === 'object' && !Array.isArray(persistedDispatch)
    ? (persistedDispatch as Record<string, Prisma.JsonValue>).state
    : null;
  const state = row.status === 'EXECUTED' ? 'executed'
    : row.status === 'FAILED' ? 'failed'
      : row.status === 'APPROVED' && persistedState === 'queued' ? 'queued'
        : row.status === 'APPROVED' ? 'pending_dispatch'
          : row.status === 'PENDING' ? 'not_approved'
            : 'not_applicable';
  const capability = getAutopilotDispatchCapability();
  return {
    ...row,
    dispatch: {
      state,
      capability,
      canRetry: row.status === 'APPROVED' && capability.available,
    },
  };
}

async function dispatchApprovedAction(approval: { id: string; tenantId: string; payload: Prisma.JsonValue }) {
  try {
    const result = await enqueueAutopilotExecution({ approvalId: approval.id, tenantId: approval.tenantId });
    if (result.state === 'disabled') return result;
    try {
      // The APPROVED row is the durable outbox. This marker is evidence that
      // BullMQ accepted the fixed-ID job, but failure to persist it does not
      // undo approval or turn an otherwise successful request into an error.
      await db.autopilotApproval.updateMany({
        where: { id: approval.id, tenantId: approval.tenantId, status: 'APPROVED' },
        data: { payload: withDispatchState(approval.payload, 'queued', { jobId: result.jobId }) },
      });
    } catch {
      return { ...result, markerPersisted: false as const };
    }
    return { ...result, markerPersisted: true as const };
  } catch {
    return {
      state: 'failed' as const,
      reason: 'Background dispatch could not be confirmed. The approved action remains available for retry.',
    };
  }
}

export const autopilotRoutes: FastifyPluginAsync = async app => {
  app.get('/playbooks', async request => {
    return db.autopilotPlaybook.findMany({
      where: { tenantId: request.auth.tenantId },
      orderBy: { name: 'asc' },
    });
  });

  app.get('/approvals', async request => {
    const query = z.object({
      status: z.enum(['PENDING', 'APPROVED', 'DISMISSED', 'EXECUTED', 'FAILED']).default('PENDING'),
    }).parse(request.query);
    const rows = await db.autopilotApproval.findMany({
      where: { tenantId: request.auth.tenantId, status: query.status },
      orderBy: { createdAt: 'desc' },
      include: { playbook: { select: { key: true, name: true } } },
    });
    return rows.map(row => presentApproval({
      ...row,
      executionCapability: inspectAutopilotAction(row.playbook.key, row.payload),
    }));
  });

  app.post('/approvals/:id/approve', { preHandler: requireRoles('OWNER', 'ADMIN', 'MANAGER') }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const approval = await db.$transaction(async transaction => {
      const existing = await transaction.autopilotApproval.findFirst({
        where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
        include: { playbook: { select: { key: true } } },
      });
      if (!existing) throw app.httpErrors.conflict('Approval is no longer pending');
      const capability = inspectAutopilotAction(existing.playbook.key, existing.payload);
      if (!capability.executable) throw app.httpErrors.badRequest(capability.reason ?? 'This action requires manual handling');
      const action = parseAutopilotStaffTaskAction(existing.payload);
      if (!action) throw app.httpErrors.badRequest('The staff-task action payload is invalid and cannot be executed.');
      const authorization = await authorizeAutopilotStaffTask(transaction, {
        tenantId: request.auth.tenantId,
        reviewerId: request.auth.userId,
        action,
      });
      if (!authorization.ok) {
        if (authorization.code.startsWith('reviewer_')) throw app.httpErrors.forbidden(authorization.reason);
        throw app.httpErrors.badRequest(authorization.reason);
      }

      const reviewedAt = new Date();
      const updated = await transaction.autopilotApproval.updateMany({
        where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
        data: {
          status: 'APPROVED', reviewedById: request.auth.userId, reviewedAt,
          payload: withDispatchState(existing.payload, 'pending_dispatch'),
        },
      });
      if (updated.count === 0) throw app.httpErrors.conflict('Approval is no longer pending');
      // Approval and its mandatory audit receipt commit together before any
      // external queue call, so dispatch can never precede approval evidence.
      await transaction.auditEvent.create({ data: {
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        action: 'autopilot.approval.approved',
        resource: 'autopilotApproval',
        resourceId: id,
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
        metadata: { dispatchState: 'pending_dispatch' },
      } });
      return transaction.autopilotApproval.findUniqueOrThrow({ where: { id } });
    });
    const dispatchAttempt = await dispatchApprovedAction(approval);
    const refreshed = await db.autopilotApproval.findFirst({
      where: { id: approval.id, tenantId: request.auth.tenantId },
    }).catch(() => null) ?? approval;
    const presented = presentApproval(refreshed);
    return reply.code(dispatchAttempt.state === 'queued' ? 200 : 202).send({
      ...presented,
      dispatch: dispatchAttempt.state === 'queued'
        ? { ...presented.dispatch, state: 'queued' as const }
        : presented.dispatch,
      dispatchAttempt,
    });
  });

  app.post('/approvals/:id/dispatch', { preHandler: requireRoles('OWNER', 'ADMIN', 'MANAGER') }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const approval = await db.$transaction(async transaction => {
      const existing = await transaction.autopilotApproval.findFirst({
        where: { id, tenantId: request.auth.tenantId, status: 'APPROVED' },
        include: { playbook: { select: { key: true } } },
      });
      if (!existing) throw app.httpErrors.conflict('Only an approved, unexecuted action can be dispatched');
      const capability = inspectAutopilotAction(existing.playbook.key, existing.payload);
      const action = parseAutopilotStaffTaskAction(existing.payload);
      if (!capability.executable || !action) throw app.httpErrors.badRequest(capability.reason ?? 'This action cannot be dispatched');
      const actorAuthorization = await authorizeAutopilotStaffTask(transaction, {
        tenantId: request.auth.tenantId, reviewerId: request.auth.userId, action,
      });
      if (!actorAuthorization.ok) {
        if (actorAuthorization.code.startsWith('reviewer_')) throw app.httpErrors.forbidden(actorAuthorization.reason);
        throw app.httpErrors.conflict(actorAuthorization.reason);
      }
      const originalAuthorization = existing.reviewedById === request.auth.userId
        ? actorAuthorization
        : await authorizeAutopilotStaffTask(transaction, {
            tenantId: request.auth.tenantId, reviewerId: existing.reviewedById, action,
          });
      if (!originalAuthorization.ok) throw app.httpErrors.conflict(`The approved action is no longer dispatchable: ${originalAuthorization.reason}`);
      await transaction.auditEvent.create({ data: {
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        action: 'autopilot.approval.redispatchRequested',
        resource: 'autopilotApproval',
        resourceId: existing.id,
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
        metadata: { priorDispatchState: payloadRecord(existing.payload).dispatch ?? null },
      } });
      return existing;
    });
    const dispatchAttempt = await dispatchApprovedAction(approval);
    const refreshed = await db.autopilotApproval.findFirst({
      where: { id: approval.id, tenantId: request.auth.tenantId },
      include: { playbook: { select: { key: true, name: true } } },
    }).catch(() => null) ?? approval;
    const presented = presentApproval({
      ...refreshed,
      executionCapability: inspectAutopilotAction(refreshed.playbook.key, refreshed.payload),
    });
    return reply.code(dispatchAttempt.state === 'queued' ? 200 : 202).send({
      ...presented,
      dispatch: dispatchAttempt.state === 'queued'
        ? { ...presented.dispatch, state: 'queued' as const }
        : presented.dispatch,
      dispatchAttempt,
    });
  });

  app.post('/approvals/:id/dismiss', { preHandler: requireRoles('OWNER', 'ADMIN', 'MANAGER') }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const approval = await db.autopilotApproval.updateMany({
      where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
      data: { status: 'DISMISSED', reviewedById: request.auth.userId, reviewedAt: new Date() },
    });
    if (approval.count === 0) throw app.httpErrors.conflict('Approval is no longer pending');
    await audit(request, { action: 'autopilot.approval.dismissed', resource: 'autopilotApproval', resourceId: id });
    return { id, status: 'DISMISSED' };
  });
};
