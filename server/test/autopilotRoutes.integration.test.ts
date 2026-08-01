import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const queueMocks = vi.hoisted(() => ({
  enqueue: vi.fn(async (data: { dispatchAttemptId?: string }) => ({
    state: 'queued' as const, jobId: 'autopilot-test-job', dispatchAttemptId: data.dispatchAttemptId,
  })),
  available: true,
}));
vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: queueMocks.enqueue,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));
vi.mock('../modules/autopilot/dispatch', async () => {
  const actual = await vi.importActual<typeof import('../modules/autopilot/dispatch')>('../modules/autopilot/dispatch');
  return {
    ...actual,
    getAutopilotDispatchCapability: () => queueMocks.available
      ? { available: true, mode: 'background_queue', reason: null }
      : { available: false, mode: 'manual_retry_required', reason: 'Background execution is disabled for this deployment.' },
  };
});

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { reconcileAutopilotDispatchFailure } = await import('../modules/autopilot/dispatch');

let app: FastifyInstance;
const tenantIds: string[] = [];
const cleanupFaults: Array<() => Promise<void>> = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: `apr-${tenantId.slice(0, 6)}`, slug: `apr-${tenantId.slice(0, 8)}` } });
  const branch = await db.branch.create({ data: { tenantId, name: 'Main', location: '1 Main St', active: true } });
  const otherBranch = await db.branch.create({ data: { tenantId, name: 'Other', location: '2 Main St', active: true } });
  const admin = await db.user.create({ data: {
    tenantId, role: 'ADMIN', active: true, email: `admin-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Admin',
  } });
  const branchAdmin = await db.user.create({ data: {
    tenantId, branchId: branch.id, role: 'ADMIN', active: true,
    email: `branch-admin-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Branch admin',
  } });
  const manager = await db.user.create({ data: {
    tenantId, branchId: branch.id, role: 'MANAGER', active: true,
    email: `manager-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Manager',
  } });
  const otherBranchAssignee = await db.user.create({ data: {
    tenantId, branchId: otherBranch.id, role: 'FRONT_DESK', active: true,
    email: `assignee-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Other staff',
  } });
  const staffTask = await db.autopilotPlaybook.create({ data: {
    tenantId, key: 'staff-task', name: 'Staff task', description: 'Create reviewed task', config: {}, status: 'LIVE',
  } });
  const unsupported = await db.autopilotPlaybook.create({ data: {
    tenantId, key: 'recall', name: 'Recall', description: 'No handler', config: {}, status: 'LIVE',
  } });
  const executableApproval = await db.autopilotApproval.create({ data: {
    tenantId, playbookId: staffTask.id, title: 'Create task', reason: 'Reviewed', confidence: 90,
    payload: { actionType: 'CREATE_STAFF_TASK', task: { title: 'Call patient', priority: 'HIGH' } },
  } });
  const unsupportedApproval = await db.autopilotApproval.create({ data: {
    tenantId, playbookId: unsupported.id, title: 'Send recall', reason: 'No handler', confidence: 80,
    payload: {
      // Deliberately mimic the supported action schema. Authorization must
      // remain bound to the stored playbook key, never to payload shape alone.
      actionType: 'CREATE_STAFF_TASK',
      task: { title: 'Disguised recall', priority: 'HIGH', branchId: branch.id },
    },
  } });
  const headers = { authorization: `Bearer ${app.jwt.sign({ userId: admin.id, tenantId, role: 'ADMIN', type: 'access' })}` };
  const branchAdminHeaders = { authorization: `Bearer ${app.jwt.sign({ userId: branchAdmin.id, tenantId, role: 'ADMIN', type: 'access' })}` };
  const managerHeaders = { authorization: `Bearer ${app.jwt.sign({ userId: manager.id, tenantId, role: 'MANAGER', type: 'access' })}` };
  return {
    tenantId, executableApproval, unsupportedApproval, headers, branchAdminHeaders, managerHeaders,
    staffTaskId: staffTask.id, branchId: branch.id, otherBranchId: otherBranch.id, otherBranchAssigneeId: otherBranchAssignee.id,
  };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
beforeEach(() => {
  queueMocks.available = true;
  queueMocks.enqueue.mockReset();
  queueMocks.enqueue.mockImplementation(async data => ({
    state: 'queued', jobId: 'autopilot-test-job', dispatchAttemptId: data.dispatchAttemptId,
  }));
});
afterAll(async () => {
  for (const remove of cleanupFaults.splice(0)) await remove().catch(() => {});
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});

describe('Autopilot approval API execution truthfulness', () => {
  it('reports capability and refuses unsupported actions without approving or enqueueing', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const listed = await app.inject({ method: 'GET', url: '/v1/autopilot/approvals?status=PENDING', headers: t.headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: t.executableApproval.id, executionCapability: expect.objectContaining({ executable: true, actionType: 'CREATE_STAFF_TASK' }) }),
      expect.objectContaining({ id: t.unsupportedApproval.id, executionCapability: expect.objectContaining({ executable: false, mode: 'manual_review_only' }) }),
    ]));

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.unsupportedApproval.id}/approve`, headers: t.headers,
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json().message).toMatch(/manual handling|invalid/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.unsupportedApproval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });

  it('hides and refuses dismissal of an unsupported playbook that mimics a branch staff-task action', async () => {
    const t = await fixture();
    const listed = await app.inject({
      method: 'GET', url: '/v1/autopilot/approvals?status=PENDING', headers: t.managerHeaders,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: t.unsupportedApproval.id }),
    ]));

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.unsupportedApproval.id}/dismiss`, headers: t.managerHeaders,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toMatch(/unsupported action/i);
    expect(await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.unsupportedApproval.id } }))
      .toMatchObject({ status: 'PENDING', reviewedById: null, reviewedAt: null });
    expect(await db.auditEvent.count({
      where: { tenantId: t.tenantId, action: 'autopilot.approval.dismissed', resourceId: t.unsupportedApproval.id },
    })).toBe(0);
  });

  it('preserves tenant-wide unsupported dismissal and own-branch staff-task dismissal', async () => {
    const t = await fixture();
    const ownBranchApproval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Own branch task',
      reason: 'Dismissal control test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Own branch task', priority: 'NORMAL', branchId: t.branchId },
      },
    } });

    const tenantWide = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.unsupportedApproval.id}/dismiss`, headers: t.headers,
    });
    expect(tenantWide.statusCode).toBe(200);
    expect(tenantWide.json()).toEqual({ id: t.unsupportedApproval.id, status: 'DISMISSED' });

    const ownBranch = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${ownBranchApproval.id}/dismiss`, headers: t.managerHeaders,
    });
    expect(ownBranch.statusCode).toBe(200);
    expect(ownBranch.json()).toEqual({ id: ownBranchApproval.id, status: 'DISMISSED' });
    expect(await db.autopilotApproval.findMany({
      where: { id: { in: [t.unsupportedApproval.id, ownBranchApproval.id] } },
      select: { id: true, status: true },
    })).toEqual(expect.arrayContaining([
      { id: t.unsupportedApproval.id, status: 'DISMISSED' },
      { id: ownBranchApproval.id, status: 'DISMISSED' },
    ]));
  });

  it('approves and enqueues only the allowlisted action without claiming it executed', async () => {
    const t = await fixture();
    const approved = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({
      id: t.executableApproval.id,
      status: 'APPROVED',
      dispatch: { state: 'queued', capability: { available: true }, canRetry: false },
      dispatchAttempt: { state: 'queued', jobId: 'autopilot-test-job' },
    });
    expect(queueMocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      approvalId: t.executableApproval.id, tenantId: t.tenantId, dispatchAttemptId: expect.any(String),
    }));
    expect(await db.staffTask.count({ where: { tenantId: t.tenantId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'autopilot.approval.executed' } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'autopilot.approval.approved', resourceId: t.executableApproval.id } })).toBe(1);
  });

  it('reconciles enqueue failure to durable retry-required state', async () => {
    queueMocks.enqueue.mockRejectedValueOnce(new Error('injected redis outage'));
    const t = await fixture();
    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'APPROVED',
      dispatch: { state: 'dispatch_failed', canRetry: true },
      dispatchAttempt: { state: 'failed', failureCode: 'enqueue_failed', failurePersisted: true },
    });
    const stored = await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } });
    expect(stored.status).toBe('APPROVED');
    expect(stored.payload).toMatchObject({ dispatch: { state: 'dispatch_failed', failureCode: 'enqueue_failed' } });
    expect(await db.auditEvent.count({ where: {
      tenantId: t.tenantId, action: 'autopilot.approval.approved', resourceId: t.executableApproval.id,
    } })).toBe(1);
    expect(await db.auditEvent.count({ where: {
      tenantId: t.tenantId, action: 'autopilot.approval.dispatchFailed', resourceId: t.executableApproval.id,
    } })).toBe(1);
  });

  it('does not turn successful enqueue into an ambiguous API error when the queued marker cannot persist', async () => {
    const t = await fixture();
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_autopilot_dispatch_marker_${suffix}`;
    const triggerName = `${functionName}_trg`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${t.tenantId}'::uuid AND NEW.payload #>> '{dispatch,state}' = 'queued' THEN
          RAISE EXCEPTION 'injected queued marker failure';
        END IF;
        RETURN NEW;
      END $fn$
    `);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE UPDATE ON public."AutopilotApproval" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
    const removeFault = async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AutopilotApproval"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
    };
    cleanupFaults.push(removeFault);

    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'APPROVED', dispatch: { state: 'queued' },
      dispatchAttempt: { state: 'queued', markerPersisted: false },
    });
    const stored = await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } });
    expect(stored).toMatchObject({ status: 'APPROVED', payload: { dispatch: { state: 'pending_dispatch' } } });
    expect(await db.auditEvent.count({ where: {
      tenantId: t.tenantId, action: 'autopilot.approval.approved', resourceId: t.executableApproval.id,
    } })).toBe(1);
    const pendingAttemptId = response.json().dispatchAttempt.dispatchAttemptId;
    expect(pendingAttemptId).toEqual(expect.any(String));
    await removeFault(); cleanupFaults.pop();

    const recovered = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/dispatch`, headers: t.headers,
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({ status: 'APPROVED', dispatch: { state: 'queued', canRetry: false } });
    expect(queueMocks.enqueue).toHaveBeenNthCalledWith(2, expect.objectContaining({ dispatchAttemptId: pendingAttemptId }));
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } })).payload)
      .toMatchObject({ dispatch: { state: 'queued', attemptId: pendingAttemptId } });
  });

  it('does not overwrite terminal failure when it races ahead of the queued marker', async () => {
    const t = await fixture();
    queueMocks.enqueue.mockImplementationOnce(async data => {
      await reconcileAutopilotDispatchFailure({
        approvalId: t.executableApproval.id,
        tenantId: t.tenantId,
        code: 'worker_terminal_failure',
        jobId: 'autopilot-raced-job',
        dispatchAttemptId: data.dispatchAttemptId,
        attempts: 1,
      });
      return { state: 'queued', jobId: 'autopilot-raced-job', dispatchAttemptId: data.dispatchAttemptId };
    });

    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'APPROVED', dispatch: { state: 'dispatch_failed', canRetry: true },
      dispatchAttempt: { state: 'queued', markerPersisted: false },
    });
    const stored = await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } });
    expect(stored.payload).toMatchObject({
      dispatch: { state: 'dispatch_failed', failureCode: 'worker_terminal_failure' },
    });
  });

  it('never reports Queued when background dispatch is disabled', async () => {
    queueMocks.available = false;
    queueMocks.enqueue.mockResolvedValueOnce({
      state: 'disabled', reason: 'Background execution is disabled for this deployment.',
    } as never);
    const t = await fixture();
    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'APPROVED',
      dispatch: {
        state: 'pending_dispatch', canRetry: false,
        capability: { available: false, mode: 'manual_retry_required' },
      },
      dispatchAttempt: { state: 'disabled' },
    });
    expect(JSON.stringify(response.json())).not.toContain('"state":"queued"');
  });

  it('rolls approval back and never dispatches when its mandatory audit receipt fails', async () => {
    const t = await fixture();
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_autopilot_approval_audit_${suffix}`;
    const triggerName = `${functionName}_trg`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${t.tenantId}'::uuid AND NEW.action = 'autopilot.approval.approved' THEN
          RAISE EXCEPTION 'injected approval audit failure';
        END IF;
        RETURN NEW;
      END $fn$
    `);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
    const removeFault = async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
    };
    cleanupFaults.push(removeFault);

    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(response.statusCode).toBe(500);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
    expect(await db.auditEvent.count({ where: {
      tenantId: t.tenantId, action: 'autopilot.approval.approved', resourceId: t.executableApproval.id,
    } })).toBe(0);
    await removeFault(); cleanupFaults.pop();
  });

  it('retries a terminal dispatch once and rejects a duplicate while the fixed-ID job is queued', async () => {
    queueMocks.enqueue.mockRejectedValueOnce(new Error('initial outage'));
    const t = await fixture();
    const approved = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(approved.statusCode).toBe(202);
    queueMocks.enqueue.mockReset();
    queueMocks.enqueue.mockImplementation(async data => ({
      state: 'queued', jobId: `autopilot-approval-${t.executableApproval.id}`, dispatchAttemptId: data.dispatchAttemptId,
    }));

    const first = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/dispatch`, headers: t.headers,
    });
    const replay = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/dispatch`, headers: t.headers,
    });
    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(409);
    expect(replay.json().message).toMatch(/already queued/i);
    expect(first.json()).toMatchObject({ status: 'APPROVED', dispatch: { state: 'queued' } });
    expect(queueMocks.enqueue).toHaveBeenCalledTimes(1);
    expect(queueMocks.enqueue).toHaveBeenNthCalledWith(1, expect.objectContaining({
      approvalId: t.executableApproval.id, tenantId: t.tenantId, dispatchAttemptId: expect.any(String),
    }));
    expect(await db.auditEvent.count({ where: {
      tenantId: t.tenantId, action: 'autopilot.approval.redispatchRequested', resourceId: t.executableApproval.id,
    } })).toBe(1);
  });

  it('reports a retained old-generation job as pending conflict, never queued', async () => {
    queueMocks.enqueue.mockRejectedValueOnce(new Error('initial outage'));
    const t = await fixture();
    const approved = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(approved.json()).toMatchObject({ dispatch: { state: 'dispatch_failed' } });

    queueMocks.enqueue.mockImplementationOnce(async data => ({
      state: 'generation_conflict',
      jobId: `autopilot-approval-${t.executableApproval.id}`,
      existingState: 'waiting',
      requestedDispatchAttemptId: data.dispatchAttemptId,
      retainedDispatchAttemptId: 'old-retained-attempt',
      reason: 'A retained job from an older dispatch generation must finish before retry.',
    }) as never);
    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/dispatch`, headers: t.headers,
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'APPROVED',
      dispatch: { state: 'pending_dispatch', canRetry: true },
      dispatchAttempt: {
        state: 'generation_conflict', existingState: 'waiting',
        retainedDispatchAttemptId: 'old-retained-attempt',
      },
    });
    expect(JSON.stringify(response.json())).not.toContain('"state":"queued"');
    const stored = await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } });
    expect(stored).toMatchObject({ status: 'APPROVED', payload: { dispatch: {
        state: 'pending_dispatch', attemptId: expect.any(String),
      } } });
    expect(response.json().dispatchAttempt.requestedDispatchAttemptId)
      .toBe((stored.payload as { dispatch: { attemptId: string } }).dispatch.attemptId);
  });

  it('reconciles a direct terminal re-dispatch enqueue failure', async () => {
    queueMocks.enqueue.mockRejectedValueOnce(new Error('initial redis outage'));
    const t = await fixture();
    const approved = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(approved.json()).toMatchObject({ dispatch: { state: 'dispatch_failed' } });
    queueMocks.enqueue.mockRejectedValueOnce(new Error('redis unavailable during retry'));

    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/dispatch`, headers: t.headers,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'APPROVED',
      dispatch: { state: 'dispatch_failed', canRetry: true },
      dispatchAttempt: { state: 'failed', failurePersisted: true },
    });
    const stored = await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } });
    expect(stored.payload).toMatchObject({ dispatch: { state: 'dispatch_failed', failureCode: 'enqueue_failed' } });
  });

  it('refuses re-dispatch after execution and preserves executed audit evidence', async () => {
    const t = await fixture();
    await db.autopilotApproval.update({
      where: { id: t.executableApproval.id },
      data: { status: 'EXECUTED', reviewedAt: new Date(), payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Call patient', priority: 'HIGH' },
        execution: { state: 'executed', resource: 'staffTask', resourceId: randomUUID() },
      } },
    });
    const evidence = await db.auditEvent.create({ data: {
      tenantId: t.tenantId, action: 'autopilot.approval.executed', resource: 'autopilotApproval',
      resourceId: t.executableApproval.id, metadata: { preserved: true },
    } });

    const response = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/dispatch`, headers: t.headers,
    });
    expect(response.statusCode).toBe(409);
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
    expect(await db.auditEvent.findUnique({ where: { id: evidence.id } })).not.toBeNull();
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.executableApproval.id } })).status).toBe('EXECUTED');
  });

  it.each([
    ['tenant-wide', false],
    ['another branch', true],
  ])('prevents a branch-bound manager from approving a %s task', async (_label, useOtherBranch) => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Out of scope task',
      reason: 'Adversarial test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Out of scope task', priority: 'NORMAL', ...(useOtherBranch ? { branchId: t.otherBranchId } : {}) },
      },
    } });

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${approval.id}/approve`, headers: t.managerHeaders,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toMatch(/assigned branch/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });

  it('applies the same branch identity constraint to a branch-bound admin', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Out of scope admin task',
      reason: 'Adversarial test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Out of scope admin task', priority: 'NORMAL', branchId: t.otherBranchId },
      },
    } });

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${approval.id}/approve`, headers: t.branchAdminHeaders,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toMatch(/assigned branch/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a branch task assigned to a user without direct or clinic access', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Invalid assignment',
      reason: 'Adversarial test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: {
          title: 'Invalid assignment', priority: 'HIGH', branchId: t.branchId, assignedToId: t.otherBranchAssigneeId,
        },
      },
    } });

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${approval.id}/approve`, headers: t.headers,
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json().message).toMatch(/does not have access/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });
});
