import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import { runWithJobTenantContext, type TenantTxClient } from '../../lib/tenantContext';
import { resolvePermissionsWithClient } from '../../lib/permissions';

const AUTOPILOT_IDEMPOTENCY_SCOPE = 'autopilot.approved-action';

const staffTaskActionSchema = z.object({
  actionType: z.literal('CREATE_STAFF_TASK'),
  task: z.object({
    title: z.string().trim().min(2).max(240),
    priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'CRITICAL']),
    branchId: z.string().uuid().optional(),
    assignedToId: z.string().uuid().optional(),
    dueAt: z.string().datetime({ offset: true }).optional(),
  }).strict(),
}).strict();

const dispatchStateSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('pending_dispatch'),
    attemptId: z.string().uuid().optional(),
    recordedAt: z.string().datetime({ offset: true }),
  }).strict(),
  z.object({
    state: z.literal('queued'),
    attemptId: z.string().uuid().nullable().optional(),
    jobId: z.string().max(180).optional(),
    recordedAt: z.string().datetime({ offset: true }),
  }).strict(),
  z.object({
    state: z.literal('dispatch_failed'),
    attemptId: z.string().uuid().nullable().optional(),
    failureCode: z.enum([
      'enqueue_failed',
      'worker_terminal_failure',
      'queue_job_missing',
      'queue_generation_mismatch',
      'worker_completed_without_execution',
    ]),
    recordedAt: z.string().datetime({ offset: true }),
    jobId: z.string().max(180).nullable().optional(),
    attempts: z.number().int().min(0).max(100).optional(),
  }).strict(),
]);

const executionStateSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('failed'),
    code: z.string().min(1).max(120),
    reason: z.string().min(1).max(500),
    actionType: z.string().max(120).nullable(),
    recordedAt: z.string().datetime({ offset: true }),
  }).strict(),
  z.object({
    state: z.literal('executed'),
    actionType: z.literal('CREATE_STAFF_TASK'),
    resource: z.literal('staffTask'),
    resourceId: z.string().uuid(),
    recordedAt: z.string().datetime({ offset: true }),
    recoveredFromIdempotency: z.literal(true).optional(),
  }).strict(),
]);

// Persisted action metadata is also closed. This prevents an allowlisted action
// from becoming a carrier for arbitrary JSON while still accepting the exact
// dispatch/execution evidence written by this module.
const persistedStaffTaskPayloadSchema = staffTaskActionSchema.extend({
  dispatch: dispatchStateSchema.optional(),
  execution: executionStateSchema.optional(),
}).strict();

export type StaffTaskAction = z.infer<typeof staffTaskActionSchema>;

/** Global lock order for every approval decision and worker execution.
 * User role/active mutations take tenant.admin.guard; clinic membership
 * mutations take clinic-access. Taking both before the approval lock makes the
 * authorization facts immutable through the protected transition. */
export async function lockAutopilotAuthority(
  tx: TenantTxClient,
  tenantId: string,
  approvalId: string,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`tenant.admin.guard:${tenantId}`}, 0))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`clinic-access:${tenantId}`}, 0))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`autopilot:${approvalId}`}, 0))`;
}

export function parseAutopilotStaffTaskAction(payload: unknown): StaffTaskAction | null {
  const parsed = persistedStaffTaskPayloadSchema.safeParse(payload);
  return parsed.success
    ? { actionType: parsed.data.actionType, task: parsed.data.task }
    : null;
}

type AutopilotAuthorizationFailure = {
  ok: false;
  code:
    | 'reviewer_not_authorized'
    | 'reviewer_branch_scope_denied'
    | 'branch_not_available'
    | 'assignee_not_available'
    | 'assignee_branch_access_denied';
  reason: string;
};

/**
 * Validate the mutable authorization facts used by the staff-task handler.
 * This intentionally runs both when a human approves and again inside the
 * worker transaction: users, branches, and clinic access can change while a
 * queued job is waiting.
 */
export async function authorizeAutopilotStaffTask(
  tx: TenantTxClient,
  input: { tenantId: string; reviewerId: string | null; action: StaffTaskAction },
): Promise<{ ok: true } | AutopilotAuthorizationFailure> {
  if (!input.reviewerId) {
    return { ok: false, code: 'reviewer_not_authorized', reason: 'The approval has no authorized reviewer.' };
  }
  const reviewer = await tx.user.findFirst({
    where: { id: input.reviewerId, tenantId: input.tenantId, active: true },
    select: { role: true, branchId: true },
  });
  const permissions = reviewer
    ? await resolvePermissionsWithClient(tx, input.tenantId, reviewer.role)
    : new Set<string>();
  if (!reviewer || !permissions.has('autopilot:approve')) {
    return { ok: false, code: 'reviewer_not_authorized', reason: 'The reviewer is no longer authorized to approve this action.' };
  }

  const task = input.action.task;
  if (reviewer.branchId && task.branchId !== reviewer.branchId) {
    return {
      ok: false,
      code: 'reviewer_branch_scope_denied',
      reason: 'A branch-restricted reviewer can approve tasks only for their assigned branch.',
    };
  }
  if (task.branchId) {
    const branch = await tx.branch.findFirst({
      where: { id: task.branchId, tenantId: input.tenantId, active: true },
      select: { id: true },
    });
    if (!branch) {
      return { ok: false, code: 'branch_not_available', reason: 'The selected branch is unavailable for this tenant.' };
    }
  }
  if (task.assignedToId) {
    const assignee = await tx.user.findFirst({
      where: { id: task.assignedToId, tenantId: input.tenantId, active: true },
      select: {
        branchId: true,
        clinicAccesses: {
          where: { tenantId: input.tenantId, ...(task.branchId ? { branchId: task.branchId } : {}) },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!assignee) {
      return { ok: false, code: 'assignee_not_available', reason: 'The selected assignee is unavailable for this tenant.' };
    }
    if (task.branchId && assignee.branchId !== task.branchId && assignee.clinicAccesses.length === 0) {
      return {
        ok: false,
        code: 'assignee_branch_access_denied',
        reason: 'The selected assignee does not have access to the task branch.',
      };
    }
  }
  return { ok: true };
}

export async function authorizeAutopilotReviewer(
  tx: TenantTxClient,
  input: { tenantId: string; reviewerId: string | null },
) {
  if (!input.reviewerId) return false;
  const reviewer = await tx.user.findFirst({
    where: { id: input.reviewerId, tenantId: input.tenantId, active: true },
    select: { role: true },
  });
  if (!reviewer) return false;
  const permissions = await resolvePermissionsWithClient(tx, input.tenantId, reviewer.role);
  return permissions.has('autopilot:approve');
}

export type AutopilotExecutionCapability = {
  executable: boolean;
  actionType: 'CREATE_STAFF_TASK' | null;
  mode: 'allowlisted_internal_action' | 'manual_review_only';
  reason: string | null;
};

export function inspectAutopilotAction(playbookKey: string, payload: unknown): AutopilotExecutionCapability {
  // Both the playbook and payload are allowlisted. A payload cannot turn an
  // unrelated/custom playbook into an executable workflow.
  if (playbookKey !== 'staff-task') {
    return {
      executable: false, actionType: null, mode: 'manual_review_only',
      reason: 'This playbook has no production action handler and requires manual handling.',
    };
  }
  const parsed = parseAutopilotStaffTaskAction(payload);
  if (!parsed) {
    return {
      executable: false, actionType: null, mode: 'manual_review_only',
      reason: 'The staff-task action payload is invalid and cannot be executed.',
    };
  }
  return { executable: true, actionType: parsed.actionType, mode: 'allowlisted_internal_action', reason: null };
}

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

async function rejectExecution(
  tx: TenantTxClient,
  approval: { id: string; tenantId: string; reviewedById: string | null; payload: Prisma.JsonValue },
  input: { code: string; reason: string; actionType: string | null; jobId?: string },
) {
  const execution = {
    state: 'failed', code: input.code, reason: input.reason,
    actionType: input.actionType, recordedAt: new Date().toISOString(),
  };
  await tx.autopilotApproval.update({
    where: { id: approval.id },
    data: { status: 'FAILED', payload: { ...payloadRecord(approval.payload), execution } as Prisma.InputJsonValue },
  });
  await tx.auditEvent.create({
    data: {
      tenantId: approval.tenantId,
      actorUserId: approval.reviewedById,
      action: 'autopilot.approval.executionRejected',
      resource: 'autopilotApproval',
      resourceId: approval.id,
      metadata: { code: input.code, actionType: input.actionType, jobId: input.jobId ?? null },
    },
  });
  return { outcome: 'rejected' as const, code: input.code };
}

export async function executeAutopilotApproval(input: {
  approvalId: string;
  tenantId: string;
  jobId?: string;
  dispatchAttemptId?: string;
}) {
  return runWithJobTenantContext(input.tenantId, async tx => {
    // BullMQ job IDs are deterministic, but the database lock is the final
    // concurrency guard when duplicate/retried jobs reach separate workers.
    await lockAutopilotAuthority(tx, input.tenantId, input.approvalId);
    const approval = await tx.autopilotApproval.findFirst({
      where: { id: input.approvalId, tenantId: input.tenantId },
      include: { playbook: { select: { key: true } } },
    });
    if (!approval || approval.status !== 'APPROVED') return { outcome: 'noop' as const };

    // The fixed Bull job can outlive the dispatch generation that created it
    // (for example, an ambiguous Redis acknowledgement followed by a retry).
    // Fence the worker under the same lock as every domain write so a retained
    // old-generation job can never execute while the durable row says failed,
    // superseded, or pending for a different attempt.
    const dispatch = dispatchRecord(approval.payload);
    const expectedJobId = `autopilot-approval-${approval.id}`;
    if (
      input.jobId !== expectedJobId
      || typeof input.dispatchAttemptId !== 'string'
      || dispatch.attemptId !== input.dispatchAttemptId
      || (dispatch.state !== 'pending_dispatch' && dispatch.state !== 'queued')
    ) return { outcome: 'noop' as const };

    const capability = inspectAutopilotAction(approval.playbook.key, approval.payload);
    if (!capability.executable) {
      return rejectExecution(tx, approval, {
        code: 'unsupported_or_invalid_action',
        reason: capability.reason ?? 'No executable action handler is available.',
        actionType: capability.actionType,
        jobId: input.jobId,
      });
    }

    const parsed = parseAutopilotStaffTaskAction(approval.payload);
    if (!parsed) {
      return rejectExecution(tx, approval, {
        code: 'unsupported_or_invalid_action',
        reason: 'The staff-task action payload is invalid and cannot be executed.',
        actionType: null,
        jobId: input.jobId,
      });
    }
    const taskInput = parsed.task;
    const authorization = await authorizeAutopilotStaffTask(tx, {
      tenantId: input.tenantId,
      reviewerId: approval.reviewedById,
      action: parsed,
    });
    if (!authorization.ok) {
      return rejectExecution(tx, approval, {
        code: authorization.code, reason: authorization.reason,
        actionType: parsed.actionType, jobId: input.jobId,
      });
    }

    const idempotencyKey = `${input.tenantId}:${approval.id}`;
    const prior = await tx.idempotencyKey.findUnique({
      where: { scope_key: { scope: AUTOPILOT_IDEMPOTENCY_SCOPE, key: idempotencyKey } },
      select: { resultId: true },
    });
    if (prior?.resultId) {
      const task = await tx.staffTask.findFirst({ where: { id: prior.resultId, tenantId: input.tenantId }, select: { id: true } });
      const executedAudit = await tx.auditEvent.findFirst({
        where: { tenantId: input.tenantId, action: 'autopilot.approval.executed', resourceId: approval.id },
        select: { id: true },
      });
      if (!task || !executedAudit) return rejectExecution(tx, approval, {
        code: 'idempotency_evidence_invalid', reason: 'Prior action evidence is incomplete and requires review.',
        actionType: parsed.actionType, jobId: input.jobId,
      });
      const execution = {
        state: 'executed', actionType: parsed.actionType, resource: 'staffTask', resourceId: task.id,
        recordedAt: new Date().toISOString(), recoveredFromIdempotency: true,
      };
      await tx.autopilotApproval.update({
        where: { id: approval.id },
        data: { status: 'EXECUTED', payload: { ...payloadRecord(approval.payload), execution } as Prisma.InputJsonValue },
      });
      return { outcome: 'executed' as const, resourceId: task.id, duplicate: true };
    }

    const task = await tx.staffTask.create({
      data: {
        tenantId: input.tenantId,
        branchId: taskInput.branchId,
        assignedToId: taskInput.assignedToId,
        title: taskInput.title,
        priority: taskInput.priority,
        dueAt: taskInput.dueAt ? new Date(taskInput.dueAt) : undefined,
        metadata: {
          workflow: 'autopilot_approved_action', approvalId: approval.id,
          playbookKey: approval.playbook.key, actionType: parsed.actionType,
        },
      },
      select: { id: true },
    });
    await tx.idempotencyKey.create({
      data: { tenantId: input.tenantId, scope: AUTOPILOT_IDEMPOTENCY_SCOPE, key: idempotencyKey, resultId: task.id },
    });
    const execution = {
      state: 'executed', actionType: parsed.actionType, resource: 'staffTask', resourceId: task.id,
      recordedAt: new Date().toISOString(),
    };
    await tx.autopilotApproval.update({
      where: { id: approval.id },
      data: { status: 'EXECUTED', payload: { ...payloadRecord(approval.payload), execution } as Prisma.InputJsonValue },
    });
    await tx.auditEvent.create({
      data: {
        tenantId: input.tenantId,
        actorUserId: approval.reviewedById,
        action: 'autopilot.approval.executed',
        resource: 'autopilotApproval',
        resourceId: approval.id,
        metadata: {
          jobId: input.jobId ?? null, actionType: parsed.actionType,
          domainResource: 'staffTask', domainResourceId: task.id, idempotencyKey,
        },
      },
    });
    return { outcome: 'executed' as const, resourceId: task.id, duplicate: false };
  }, 'worker:autopilot');
}
