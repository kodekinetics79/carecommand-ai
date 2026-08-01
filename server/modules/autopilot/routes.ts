import type { FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { requirePermission } from '../../lib/permissions';
import { enqueueAutopilotExecution } from '../../workers/queues';
import {
  getAutopilotDispatchCapability,
  reconcileAutopilotDispatchFailure,
  recordAutopilotDispatchQueued,
} from './dispatch';
import {
  authorizeAutopilotReviewer,
  authorizeAutopilotStaffTask,
  inspectAutopilotAction,
  lockAutopilotAuthority,
  parseAutopilotStaffTaskAction,
} from './execution';

function payloadRecord(payload: Prisma.JsonValue): Record<string, Prisma.JsonValue> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, Prisma.JsonValue>
    : {};
}

function dispatchRecord(payload: Prisma.JsonValue): Record<string, Prisma.JsonValue> {
  const dispatch = payloadRecord(payload).dispatch;
  return dispatch && typeof dispatch === 'object' && !Array.isArray(dispatch)
    ? dispatch as Record<string, Prisma.JsonValue>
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
      : row.status === 'APPROVED' && persistedState === 'dispatch_failed' ? 'dispatch_failed'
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
      canRetry: row.status === 'APPROVED' && state !== 'queued' && capability.available,
    },
  };
}

async function dispatchApprovedAction(approval: { id: string; tenantId: string; payload: Prisma.JsonValue }) {
  const dispatch = payloadRecord(approval.payload).dispatch;
  const dispatchAttemptId = dispatch && typeof dispatch === 'object' && !Array.isArray(dispatch)
    ? (dispatch as Record<string, Prisma.JsonValue>).attemptId
    : undefined;
  const boundAttemptId = typeof dispatchAttemptId === 'string' ? dispatchAttemptId : undefined;
  try {
    const result = await enqueueAutopilotExecution({
      approvalId: approval.id, tenantId: approval.tenantId, dispatchAttemptId: boundAttemptId,
    });
    if (result.state === 'disabled') return result;
    if (result.state === 'generation_conflict') {
      // The durable attempt remains pending and retryable. Never claim the
      // retained old-generation job was queued for this attempt; its worker is
      // fenced and a later retry reuses this same pending attempt ID.
      return result;
    }
    try {
      // The APPROVED row is the durable outbox. This marker is evidence that
      // BullMQ accepted the fixed-ID job, but failure to persist it does not
      // undo approval or turn an otherwise successful request into an error.
      const marker = await recordAutopilotDispatchQueued({
        approvalId: approval.id,
        tenantId: approval.tenantId,
        jobId: result.jobId,
        dispatchAttemptId: result.dispatchAttemptId,
      });
      if (marker.outcome === 'stale') return { ...result, markerPersisted: false as const };
    } catch {
      return { ...result, markerPersisted: false as const };
    }
    return { ...result, markerPersisted: true as const };
  } catch {
    let failurePersisted = false;
    try {
      const reconciliation = await reconcileAutopilotDispatchFailure({
        approvalId: approval.id,
        tenantId: approval.tenantId,
        code: 'enqueue_failed',
        dispatchAttemptId: boundAttemptId,
      });
      failurePersisted = reconciliation.outcome === 'reconciled' || reconciliation.outcome === 'already_reconciled';
    } catch {
      // The response below still overrides a stale queued presentation. A
      // later authorized retry can reconcile once the database is available.
    }
    return {
      state: 'failed' as const,
      failureCode: 'enqueue_failed' as const,
      failurePersisted,
      reason: 'Background dispatch could not be confirmed. The approved action remains available for retry.',
    };
  }
}

export const autopilotRoutes: FastifyPluginAsync = async app => {
  const readAccess = requirePermission('autopilot:read');
  const approvalAccess = requirePermission('autopilot:approve');

  app.get('/playbooks', { preHandler: readAccess }, async request => {
    // Playbook config is tenant-wide executable governance data. Branch-bound
    // identities use the closed-schema approval projection below and never
    // receive arbitrary playbook configuration.
    if (request.auth.branchId) {
      throw app.httpErrors.forbidden('Autopilot playbook configuration requires tenant-wide access');
    }
    return db.autopilotPlaybook.findMany({
      where: { tenantId: request.auth.tenantId },
      orderBy: { name: 'asc' },
    });
  });

  app.get('/approvals', { preHandler: readAccess }, async request => {
    const query = z.object({
      status: z.enum(['PENDING', 'APPROVED', 'DISMISSED', 'EXECUTED', 'FAILED']).default('PENDING'),
    }).parse(request.query);
    const rows = await db.autopilotApproval.findMany({
      where: {
        tenantId: request.auth.tenantId,
        status: query.status,
        // An approval is branch-visible only when its closed-schema action is
        // explicitly bound to the reviewer's current branch. Tenant-wide,
        // malformed, unsupported, and other-branch payloads fail closed.
        ...(request.auth.branchId ? {
          payload: { path: ['task', 'branchId'], equals: request.auth.branchId },
        } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: { playbook: { select: { key: true, name: true } } },
    });
    if (!request.auth.branchId) {
      return rows.map(row => presentApproval({
        ...row,
        executionCapability: inspectAutopilotAction(row.playbook.key, row.payload),
      }));
    }
    return rows.flatMap(row => {
      if (row.playbook.key !== 'staff-task') return [];
      const action = parseAutopilotStaffTaskAction(row.payload);
      if (!action || action.task.branchId !== request.auth.branchId) return [];
      const presented = presentApproval({
        ...row,
        executionCapability: inspectAutopilotAction(row.playbook.key, row.payload),
      });
      return [{
        ...presented,
        // Return only the parsed action projection. Never return the raw JSON
        // or database-authored playbook presentation to a branch identity.
        payload: action,
        playbook: { key: 'staff-task', name: 'Staff task' },
      }];
    });
  });

  app.post('/approvals/:id/approve', { preHandler: approvalAccess }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const dispatchAttemptId = randomUUID();
    const approval = await db.$transaction(async transaction => {
      await lockAutopilotAuthority(transaction, request.auth.tenantId, id);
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
          payload: withDispatchState(existing.payload, 'pending_dispatch', { attemptId: dispatchAttemptId }),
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
        metadata: { dispatchState: 'pending_dispatch', dispatchAttemptId },
      } });
      return transaction.autopilotApproval.findUniqueOrThrow({ where: { id } });
    });
    const dispatchAttempt = await dispatchApprovedAction(approval);
    const refreshed = await db.autopilotApproval.findFirst({
      where: { id: approval.id, tenantId: request.auth.tenantId },
    }).catch(() => null) ?? approval;
    const presented = presentApproval(refreshed);
    return reply.code(dispatchAttempt.state === 'queued' && presented.dispatch.state !== 'dispatch_failed' ? 200 : 202).send({
      ...presented,
      dispatch: presented.status !== 'APPROVED' || presented.dispatch.state === 'dispatch_failed' ? presented.dispatch
        : dispatchAttempt.state === 'queued'
        ? { ...presented.dispatch, state: 'queued' as const }
        : dispatchAttempt.state === 'failed'
          ? { ...presented.dispatch, state: 'dispatch_failed' as const, canRetry: presented.dispatch.capability.available }
          : presented.dispatch,
      dispatchAttempt,
    });
  });

  app.post('/approvals/:id/dispatch', { preHandler: approvalAccess }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const requestedDispatchAttemptId = randomUUID();
    const approval = await db.$transaction(async transaction => {
      await lockAutopilotAuthority(transaction, request.auth.tenantId, id);
      const existing = await transaction.autopilotApproval.findFirst({
        where: { id, tenantId: request.auth.tenantId, status: 'APPROVED' },
        include: { playbook: { select: { key: true } } },
      });
      if (!existing) throw app.httpErrors.conflict('Only an approved, unexecuted action can be dispatched');
      const priorDispatch = dispatchRecord(existing.payload);
      if (priorDispatch.state === 'queued') {
        throw app.httpErrors.conflict('This approved action is already queued for execution');
      }
      // A missing queued marker can leave the durable row pending while the
      // fixed-ID Bull job is already waiting or active. Reuse that generation
      // so the existing job and all late failure events remain reconcilable.
      const persistedAttemptId = priorDispatch.state === 'pending_dispatch' && typeof priorDispatch.attemptId === 'string'
        ? priorDispatch.attemptId
        : null;
      const dispatchAttemptId = persistedAttemptId ?? requestedDispatchAttemptId;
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
        metadata: {
          priorDispatchState: payloadRecord(existing.payload).dispatch ?? null,
          dispatchAttemptId,
          reusedPendingDispatchAttempt: persistedAttemptId !== null,
        },
      } });
      const rebound = await transaction.autopilotApproval.updateMany({
        where: { id: existing.id, tenantId: request.auth.tenantId, status: 'APPROVED' },
        data: { payload: withDispatchState(existing.payload, 'pending_dispatch', { attemptId: dispatchAttemptId }) },
      });
      if (rebound.count === 0) throw app.httpErrors.conflict('Approval changed while dispatch was requested');
      return transaction.autopilotApproval.findFirstOrThrow({
        where: { id: existing.id, tenantId: request.auth.tenantId, status: 'APPROVED' },
        include: { playbook: { select: { key: true } } },
      });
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
    return reply.code(dispatchAttempt.state === 'queued' && presented.dispatch.state !== 'dispatch_failed' ? 200 : 202).send({
      ...presented,
      dispatch: presented.status !== 'APPROVED' || presented.dispatch.state === 'dispatch_failed' ? presented.dispatch
        : dispatchAttempt.state === 'queued'
        ? { ...presented.dispatch, state: 'queued' as const }
        : dispatchAttempt.state === 'failed'
          ? { ...presented.dispatch, state: 'dispatch_failed' as const, canRetry: presented.dispatch.capability.available }
          : presented.dispatch,
      dispatchAttempt,
    });
  });

  app.post('/approvals/:id/dismiss', { preHandler: approvalAccess }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return db.$transaction(async transaction => {
      await lockAutopilotAuthority(transaction, request.auth.tenantId, id);
      const existing = await transaction.autopilotApproval.findFirst({
        where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
        include: { playbook: { select: { key: true } } },
      });
      if (!existing) throw app.httpErrors.conflict('Approval is no longer pending');
      if (request.auth.branchId && existing.playbook.key !== 'staff-task') {
        throw app.httpErrors.forbidden('Branch-restricted reviewers cannot dismiss an unscoped or unsupported action.');
      }
      const action = parseAutopilotStaffTaskAction(existing.payload);
      if (action) {
        const authorization = await authorizeAutopilotStaffTask(transaction, {
          tenantId: request.auth.tenantId,
          reviewerId: request.auth.userId,
          action,
        });
        if (!authorization.ok) throw app.httpErrors.forbidden(authorization.reason);
      } else {
        if (request.auth.branchId) {
          throw app.httpErrors.forbidden('Branch-restricted reviewers cannot dismiss an unscoped or unsupported action.');
        }
        if (!await authorizeAutopilotReviewer(transaction, {
          tenantId: request.auth.tenantId,
          reviewerId: request.auth.userId,
        })) throw app.httpErrors.forbidden('The reviewer is no longer authorized to dismiss this action.');
      }
      const approval = await transaction.autopilotApproval.updateMany({
        where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
        data: { status: 'DISMISSED', reviewedById: request.auth.userId, reviewedAt: new Date() },
      });
      if (approval.count === 0) throw app.httpErrors.conflict('Approval is no longer pending');
      await transaction.auditEvent.create({ data: {
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        action: 'autopilot.approval.dismissed',
        resource: 'autopilotApproval',
        resourceId: id,
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
      } });
      return { id, status: 'DISMISSED' };
    });
  });
};
