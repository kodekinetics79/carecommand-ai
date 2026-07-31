import 'dotenv/config';
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixtureDb as db } from './helpers/fixtureDb';
import { executeAutopilotApproval, inspectAutopilotAction } from '../modules/autopilot/execution';

const tenantIds: string[] = [];
const cleanupFaults: Array<() => Promise<void>> = [];

async function makeTenant() {
  const id = randomUUID();
  tenantIds.push(id);
  await db.tenant.create({ data: { id, name: `ap-${id.slice(0, 6)}`, slug: `ap-${id.slice(0, 8)}` } });
  const branch = await db.branch.create({ data: { tenantId: id, name: 'Main', location: '1 Main St', active: true } });
  const reviewer = await db.user.create({ data: { tenantId: id, email: `reviewer-${id.slice(0, 8)}@ap.test`, displayName: 'Reviewer', role: 'ADMIN', active: true } });
  return { id, branchId: branch.id, reviewerId: reviewer.id };
}

async function makeApproval(input: {
  tenantId: string; reviewerId: string; playbookKey: string; payload: Record<string, unknown>;
}) {
  const playbook = await db.autopilotPlaybook.upsert({
    where: { tenantId_key: { tenantId: input.tenantId, key: input.playbookKey } },
    update: {},
    create: { tenantId: input.tenantId, key: input.playbookKey, name: input.playbookKey, description: 'test', config: {} },
  });
  const dispatchAttemptId = randomUUID();
  const approval = await db.autopilotApproval.create({ data: {
    tenantId: input.tenantId, playbookId: playbook.id, title: 'Proposed action', reason: 'test evidence',
    payload: {
      ...input.payload,
      dispatch: { state: 'queued', attemptId: dispatchAttemptId, recordedAt: new Date().toISOString() },
    } as never,
    confidence: 90, status: 'APPROVED', reviewedById: input.reviewerId, reviewedAt: new Date(),
  } });
  return { ...approval, dispatchAttemptId, jobId: `autopilot-approval-${approval.id}` };
}

function executionInput(
  approval: { id: string; dispatchAttemptId: string; jobId: string },
  tenantId: string,
) {
  return {
    approvalId: approval.id,
    tenantId,
    jobId: approval.jobId,
    dispatchAttemptId: approval.dispatchAttemptId,
  };
}

afterAll(async () => {
  for (const remove of cleanupFaults.splice(0)) await remove().catch(() => {});
  for (const id of tenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await db.$disconnect();
});

describe('Autopilot approved-action execution safety', () => {
  it('allowlists only a valid staff-task handler', () => {
    expect(inspectAutopilotAction('staff-task', {
      actionType: 'CREATE_STAFF_TASK', task: { title: 'Call patient', priority: 'HIGH' },
    })).toMatchObject({ executable: true, actionType: 'CREATE_STAFF_TASK' });
    expect(inspectAutopilotAction('recall', {
      actionType: 'CREATE_STAFF_TASK', task: { title: 'Call patient', priority: 'HIGH' },
    })).toMatchObject({ executable: false, mode: 'manual_review_only' });
    expect(inspectAutopilotAction('staff-task', { actionType: 'SEND_MESSAGE' })).toMatchObject({ executable: false });
  });

  it('fences missing, stale, failed, and non-deterministic dispatch generations before every write', async () => {
    const tenant = await makeTenant();
    const cases: Array<{
      label: string;
      inputAttempt?: string;
      wrongJobId?: string;
      storedState?: 'dispatch_failed' | 'missing';
    }> = [
      { label: 'missing attempt input', inputAttempt: undefined },
      { label: 'mismatched attempt', inputAttempt: randomUUID() },
      { label: 'non-deterministic job', wrongJobId: 'autopilot-approval-not-the-approved-row' },
      { label: 'failed generation', storedState: 'dispatch_failed' },
      { label: 'missing durable generation', storedState: 'missing' },
    ];

    for (const testCase of cases) {
      const approval = await makeApproval({
        tenantId: tenant.id,
        reviewerId: tenant.reviewerId,
        playbookKey: 'staff-task',
        payload: {
          actionType: 'CREATE_STAFF_TASK',
          task: { title: `Must not execute: ${testCase.label}`, priority: 'HIGH' },
        },
      });
      if (testCase.storedState) {
        await db.autopilotApproval.update({
          where: { id: approval.id },
          data: { payload: {
            actionType: 'CREATE_STAFF_TASK',
            task: { title: `Must not execute: ${testCase.label}`, priority: 'HIGH' },
            ...(testCase.storedState === 'missing' ? {} : {
              dispatch: {
                state: testCase.storedState,
                attemptId: approval.dispatchAttemptId,
                recordedAt: new Date().toISOString(),
              },
            }),
          } },
        });
      }
      const input = executionInput(approval, tenant.id);
      const result = await executeAutopilotApproval({
        ...input,
        ...(testCase.inputAttempt !== undefined || testCase.label === 'missing attempt input'
          ? { dispatchAttemptId: testCase.inputAttempt }
          : {}),
        ...(testCase.wrongJobId ? { jobId: testCase.wrongJobId } : {}),
      });
      expect(result, testCase.label).toMatchObject({ outcome: 'noop' });
      expect(await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } }), testCase.label)
        .toMatchObject({ status: 'APPROVED' });
      expect(await db.staffTask.count({ where: {
        tenantId: tenant.id,
        title: `Must not execute: ${testCase.label}`,
      } }), testCase.label).toBe(0);
      expect(await db.auditEvent.count({ where: { tenantId: tenant.id, resourceId: approval.id } }), testCase.label).toBe(0);
      expect(await db.idempotencyKey.findUnique({ where: {
        scope_key: { scope: 'autopilot.approved-action', key: `${tenant.id}:${approval.id}` },
      } }), testCase.label).toBeNull();
    }
  });

  it('atomically creates the domain task, execution status, audit, and durable idempotency evidence', async () => {
    const tenant = await makeTenant();
    const secondary = await db.branch.create({ data: { tenantId: tenant.id, name: 'Secondary', location: '2 Main St', active: true } });
    const assignee = await db.user.create({ data: {
      tenantId: tenant.id, branchId: secondary.id, email: `assignee-${tenant.id.slice(0, 8)}@ap.test`,
      displayName: 'Shared staff', role: 'FRONT_DESK', active: true,
    } });
    await db.userClinicAccess.create({ data: { tenantId: tenant.id, userId: assignee.id, branchId: tenant.branchId } });
    const approval = await makeApproval({
      tenantId: tenant.id, reviewerId: tenant.reviewerId, playbookKey: 'staff-task',
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Review high-risk follow-up', priority: 'HIGH', branchId: tenant.branchId, assignedToId: assignee.id },
      },
    });

    const [first, replay] = await Promise.all([
      executeAutopilotApproval(executionInput(approval, tenant.id)),
      executeAutopilotApproval(executionInput(approval, tenant.id)),
    ]);
    expect([first.outcome, replay.outcome].sort()).toEqual(['executed', 'noop']);
    const task = await db.staffTask.findFirstOrThrow({ where: { tenantId: tenant.id } });
    expect(task).toMatchObject({
      title: 'Review high-risk follow-up', priority: 'HIGH', branchId: tenant.branchId, assignedToId: assignee.id,
    });
    expect(await db.staffTask.count({ where: { tenantId: tenant.id } })).toBe(1);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('EXECUTED');
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, action: 'autopilot.approval.executed', resourceId: approval.id } })).toBe(1);
    expect(await db.idempotencyKey.findUnique({ where: {
      scope_key: { scope: 'autopilot.approved-action', key: `${tenant.id}:${approval.id}` },
    } })).toMatchObject({ resultId: task.id });
  });

  it('fails unsupported playbooks without a side effect or executed claim', async () => {
    const tenant = await makeTenant();
    const approval = await makeApproval({
      tenantId: tenant.id, reviewerId: tenant.reviewerId, playbookKey: 'recall',
      payload: { actionType: 'CREATE_STAFF_TASK', task: { title: 'Send recall', priority: 'HIGH' } },
    });
    const result = await executeAutopilotApproval(executionInput(approval, tenant.id));
    expect(result).toMatchObject({ outcome: 'rejected', code: 'unsupported_or_invalid_action' });
    expect(await db.staffTask.count({ where: { tenantId: tenant.id } })).toBe(0);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('FAILED');
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, action: 'autopilot.approval.executed', resourceId: approval.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, action: 'autopilot.approval.executionRejected', resourceId: approval.id } })).toBe(1);
  });

  it('rejects a cross-tenant branch before creating any task', async () => {
    const tenant = await makeTenant();
    const other = await makeTenant();
    const approval = await makeApproval({
      tenantId: tenant.id, reviewerId: tenant.reviewerId, playbookKey: 'staff-task',
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Foreign branch action', priority: 'CRITICAL', branchId: other.branchId },
      },
    });
    expect(await executeAutopilotApproval(executionInput(approval, tenant.id))).toMatchObject({
      outcome: 'rejected', code: 'branch_not_available',
    });
    expect(await db.staffTask.count({ where: { tenantId: tenant.id } })).toBe(0);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('FAILED');
  });

  it('rejects an assignee who has no direct or clinic access to the task branch', async () => {
    const tenant = await makeTenant();
    const otherBranch = await db.branch.create({ data: {
      tenantId: tenant.id, name: 'Other', location: '9 Other St', active: true,
    } });
    const assignee = await db.user.create({ data: {
      tenantId: tenant.id, branchId: otherBranch.id, email: `isolated-${tenant.id.slice(0, 8)}@ap.test`,
      displayName: 'Other branch staff', role: 'FRONT_DESK', active: true,
    } });
    const approval = await makeApproval({
      tenantId: tenant.id, reviewerId: tenant.reviewerId, playbookKey: 'staff-task',
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: {
          title: 'Wrong branch assignment', priority: 'HIGH', branchId: tenant.branchId, assignedToId: assignee.id,
        },
      },
    });

    expect(await executeAutopilotApproval(executionInput(approval, tenant.id))).toMatchObject({
      outcome: 'rejected', code: 'assignee_branch_access_denied',
    });
    expect(await db.staffTask.count({ where: { tenantId: tenant.id } })).toBe(0);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('FAILED');
  });

  it.each([
    ['tenant-wide manager task', 'MANAGER', undefined],
    ['another-branch manager task', 'MANAGER', 'other'],
    ['another-branch admin task', 'ADMIN', 'other'],
  ] as const)('rechecks a branch-bound reviewer and rejects a %s', async (_label, role, target) => {
    const tenant = await makeTenant();
    const otherBranch = await db.branch.create({ data: {
      tenantId: tenant.id, name: 'Other', location: '10 Other St', active: true,
    } });
    const reviewer = await db.user.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchId, email: `scoped-${tenant.id.slice(0, 8)}@ap.test`,
      displayName: 'Branch reviewer', role, active: true,
    } });
    const approval = await makeApproval({
      tenantId: tenant.id, reviewerId: reviewer.id, playbookKey: 'staff-task',
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: {
          title: 'Out of scope manager task', priority: 'NORMAL',
          ...(target === 'other' ? { branchId: otherBranch.id } : {}),
        },
      },
    });

    expect(await executeAutopilotApproval(executionInput(approval, tenant.id))).toMatchObject({
      outcome: 'rejected', code: 'reviewer_branch_scope_denied',
    });
    expect(await db.staffTask.count({ where: { tenantId: tenant.id } })).toBe(0);
  });

  it('rolls the task, idempotency marker, and status back if mandatory execution audit fails', async () => {
    const tenant = await makeTenant();
    const approval = await makeApproval({
      tenantId: tenant.id, reviewerId: tenant.reviewerId, playbookKey: 'staff-task',
      payload: { actionType: 'CREATE_STAFF_TASK', task: { title: 'Atomic audit test', priority: 'NORMAL' } },
    });
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_autopilot_audit_${suffix}`;
    const triggerName = `${functionName}_trg`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${tenant.id}'::uuid AND NEW.action = 'autopilot.approval.executed' THEN
          RAISE EXCEPTION 'injected autopilot audit failure';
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

    await expect(executeAutopilotApproval(executionInput(approval, tenant.id))).rejects.toThrow();
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('APPROVED');
    expect(await db.staffTask.count({ where: { tenantId: tenant.id } })).toBe(0);
    expect(await db.idempotencyKey.findUnique({ where: {
      scope_key: { scope: 'autopilot.approved-action', key: `${tenant.id}:${approval.id}` },
    } })).toBeNull();
    await removeFault(); cleanupFaults.pop();
    expect(await executeAutopilotApproval(executionInput(approval, tenant.id))).toMatchObject({ outcome: 'executed' });
  });
});
