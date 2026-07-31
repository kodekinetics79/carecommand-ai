import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Worker } from 'bullmq';
import { fixtureDb as db } from './helpers/fixtureDb';
import { reconcileAutopilotDispatchFailure, recordAutopilotDispatchQueued } from '../modules/autopilot/dispatch';
import { createAutopilotWorker } from '../workers/autopilot.worker';
import { reconcileQueuedAutopilotDispatch, reconcileStrandedAutopilotDispatches } from '../workers/autopilotRecovery';
import { autopilotQueue, enqueueAutopilotExecution } from '../workers/queues';

// Proves the background worker actually CONSUMES an enqueued job end-to-end
// (real Redis + Postgres, no queue mock): an allowlisted APPROVED action creates
// its domain side effect and only then becomes EXECUTED with audit evidence.

let worker: Worker;
const tenantIds: string[] = [];
const cleanupFaults: Array<() => Promise<void>> = [];

beforeAll(() => {
  worker = createAutopilotWorker();
});

afterAll(async () => {
  await worker.close();
  for (const remove of cleanupFaults.splice(0)) await remove().catch(() => {});
  for (const id of tenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await db.$disconnect();
});

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for worker to process the job');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

describe('worker runtime — queues are actually drained', () => {
  it('executes an allowlisted APPROVED action and creates its real staff task', async () => {
    const tenantId = randomUUID();
    await db.tenant.create({ data: { id: tenantId, name: `wk-${tenantId.slice(0, 6)}`, slug: `wk-${tenantId.slice(0, 8)}` } });
    tenantIds.push(tenantId);
    const reviewer = await db.user.create({ data: {
      tenantId, email: `reviewer-${tenantId.slice(0, 8)}@worker.test`, displayName: 'Reviewer', role: 'ADMIN', active: true,
    } });
    const playbook = await db.autopilotPlaybook.create({ data: { tenantId, key: 'staff-task', name: 'Staff task', description: 'demo', config: {} } });
    const dispatchAttemptId = randomUUID();
    const approval = await db.autopilotApproval.create({
      data: {
        tenantId, playbookId: playbook.id, title: 'Review recall', reason: 'overdue', confidence: 90, status: 'APPROVED',
        reviewedById: reviewer.id, reviewedAt: new Date(),
        payload: {
          actionType: 'CREATE_STAFF_TASK',
          task: { title: 'Review overdue recall', priority: 'HIGH' },
          dispatch: { state: 'pending_dispatch', attemptId: dispatchAttemptId, recordedAt: new Date().toISOString() },
        },
      },
    });

    await enqueueAutopilotExecution({ approvalId: approval.id, tenantId, dispatchAttemptId });

    const executed = await waitFor(async () => {
      const row = await db.autopilotApproval.findUnique({ where: { id: approval.id }, select: { status: true } });
      return row?.status === 'EXECUTED' ? row : null;
    });
    expect(executed.status).toBe('EXECUTED');

    const task = await db.staffTask.findFirst({ where: { tenantId, metadata: { path: ['approvalId'], equals: approval.id } } });
    expect(task).toMatchObject({ title: 'Review overdue recall', priority: 'HIGH', status: 'OPEN' });

    const audit = await db.auditEvent.findFirst({
      where: { tenantId, action: 'autopilot.approval.executed', resourceId: approval.id },
    });
    expect(audit).not.toBeNull();
    expect(audit?.metadata).toMatchObject({ domainResource: 'staffTask', domainResourceId: task?.id });
  }, 20_000);

  it('never executes a retained stable-ID job from an older dispatch generation', async () => {
    await worker.close();
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await db.tenant.create({ data: {
      id: tenantId, name: `wg-${tenantId.slice(0, 6)}`, slug: `wg-${tenantId.slice(0, 8)}`,
    } });
    const reviewer = await db.user.create({ data: {
      tenantId, email: `reviewer-${tenantId.slice(0, 8)}@generation.test`, displayName: 'Reviewer', role: 'ADMIN', active: true,
    } });
    const playbook = await db.autopilotPlaybook.create({ data: {
      tenantId, key: 'staff-task', name: 'Staff task', description: 'generation fence test', config: {},
    } });
    const currentAttemptId = randomUUID();
    const staleAttemptId = randomUUID();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId, playbookId: playbook.id, title: 'Fence stale job', reason: 'test', confidence: 99,
      status: 'APPROVED', reviewedById: reviewer.id, reviewedAt: new Date(),
      payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Must not run stale job', priority: 'CRITICAL' },
        dispatch: { state: 'queued', attemptId: currentAttemptId, recordedAt: new Date().toISOString() },
      },
    } });
    const jobId = `autopilot-approval-${approval.id}`;
    const staleJob = await autopilotQueue.add(
      'execute-approved-action',
      { approvalId: approval.id, tenantId, dispatchAttemptId: staleAttemptId },
      { jobId, attempts: 1, removeOnComplete: false },
    );

    expect(await reconcileQueuedAutopilotDispatch({
      approvalId: approval.id,
      tenantId,
      dispatchAttemptId: currentAttemptId,
    })).toMatchObject({ outcome: 'reconciled' });
    const beforeStaleDelivery = await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } });
    expect(beforeStaleDelivery).toMatchObject({ status: 'APPROVED', payload: { dispatch: {
      state: 'dispatch_failed',
      attemptId: currentAttemptId,
      failureCode: 'queue_generation_mismatch',
      jobId,
    } } });
    expect(await db.auditEvent.count({ where: { tenantId, resourceId: approval.id } })).toBe(1);

    // Retry immediately while the old-generation stable-ID job is retained.
    // The newer durable generation must remain pending instead of borrowing a
    // queued claim from the stale job.
    const retryAttemptId = randomUUID();
    await db.autopilotApproval.update({
      where: { id: approval.id },
      data: { payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Must not run stale job', priority: 'CRITICAL' },
        dispatch: { state: 'pending_dispatch', attemptId: retryAttemptId, recordedAt: new Date().toISOString() },
      } },
    });
    expect(await enqueueAutopilotExecution({
      approvalId: approval.id, tenantId, dispatchAttemptId: retryAttemptId,
    })).toMatchObject({
      state: 'generation_conflict', jobId, existingState: 'waiting',
      requestedDispatchAttemptId: retryAttemptId, retainedDispatchAttemptId: staleAttemptId,
    });
    const pendingRetry = await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } });
    expect(pendingRetry).toMatchObject({ status: 'APPROVED', payload: { dispatch: {
      state: 'pending_dispatch', attemptId: retryAttemptId,
    } } });

    worker = createAutopilotWorker();
    await waitFor(async () => (await staleJob.getState()) === 'completed' ? staleJob : null);

    expect(await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } }))
      .toEqual(pendingRetry);
    expect(await db.staffTask.count({ where: { tenantId } })).toBe(0);
    expect(await db.idempotencyKey.findUnique({ where: {
      scope_key: { scope: 'autopilot.approved-action', key: `${tenantId}:${approval.id}` },
    } })).toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId, resourceId: approval.id } })).toBe(1);
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.executed', resourceId: approval.id,
    } })).toBe(0);
    await staleJob.remove();

    // After the fenced stale job is terminal and removed, reuse the exact same
    // pending generation and execute it once with complete evidence.
    expect(await enqueueAutopilotExecution({
      approvalId: approval.id, tenantId, dispatchAttemptId: retryAttemptId,
    })).toMatchObject({ state: 'queued', jobId, dispatchAttemptId: retryAttemptId });
    expect(await recordAutopilotDispatchQueued({
      approvalId: approval.id, tenantId, jobId, dispatchAttemptId: retryAttemptId,
    })).toMatchObject({ outcome: 'recorded' });
    await waitFor(async () => {
      const row = await db.autopilotApproval.findUnique({ where: { id: approval.id }, select: { status: true } });
      return row?.status === 'EXECUTED' ? row : null;
    });
    expect(await db.staffTask.count({ where: { tenantId } })).toBe(1);
    expect(await db.idempotencyKey.count({ where: {
      scope: 'autopilot.approved-action', key: `${tenantId}:${approval.id}`,
    } })).toBe(1);
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.executed', resourceId: approval.id,
    } })).toBe(1);
    await (await autopilotQueue.getJob(jobId))?.remove();
  }, 20_000);

  it('reconciles a terminal worker failure, retries it, and protects later execution evidence', async () => {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: `wf-${tenantId.slice(0, 6)}`, slug: `wf-${tenantId.slice(0, 8)}` } });
    const reviewer = await db.user.create({ data: {
      tenantId, email: `reviewer-${tenantId.slice(0, 8)}@failure.test`, displayName: 'Reviewer', role: 'ADMIN', active: true,
    } });
    const playbook = await db.autopilotPlaybook.create({ data: {
      tenantId, key: 'staff-task', name: 'Staff task', description: 'failure test', config: {},
    } });
    const approval = await db.autopilotApproval.create({ data: {
      tenantId, playbookId: playbook.id, title: 'Terminal failure task', reason: 'test', confidence: 90,
      status: 'APPROVED', reviewedById: reviewer.id, reviewedAt: new Date(),
      payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Retry terminal failure', priority: 'HIGH' },
        dispatch: { state: 'queued', recordedAt: new Date().toISOString() },
      },
    } });
    const approvalId = approval.id;
    const jobId = `autopilot-approval-${approval.id}`;
    const failedAttemptId = randomUUID();
    await db.autopilotApproval.update({
      where: { id: approval.id },
      data: { payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Retry terminal failure', priority: 'HIGH' },
        dispatch: { state: 'queued', attemptId: failedAttemptId, recordedAt: new Date().toISOString() },
      } },
    });
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_worker_terminal_${suffix}`;
    const triggerName = `${functionName}_trg`;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${tenantId}'::uuid AND NEW.action = 'autopilot.approval.executed' THEN
          RAISE EXCEPTION 'injected terminal execution failure';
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

    const failedJob = await autopilotQueue.add(
      'execute-approved-action',
      { approvalId, tenantId, dispatchAttemptId: failedAttemptId },
      { jobId, attempts: 1, removeOnFail: false },
    );
    await waitFor(async () => (await failedJob.getState()) === 'failed' ? failedJob : null);
    const reconciled = await waitFor(async () => {
      const row = await db.autopilotApproval.findUnique({ where: { id: approval.id } });
      const payload = row?.payload as { dispatch?: { state?: string } } | null;
      return payload?.dispatch?.state === 'dispatch_failed' ? row : null;
    });
    expect(reconciled.status).toBe('APPROVED');
    expect(reconciled.payload).toMatchObject({
      dispatch: {
        state: 'dispatch_failed', attemptId: failedAttemptId,
        failureCode: 'worker_terminal_failure', jobId, attempts: 1,
      },
    });
    expect(await db.staffTask.count({ where: { tenantId } })).toBe(0);
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.dispatchFailed', resourceId: approval.id,
    } })).toBe(1);
    await removeFault(); cleanupFaults.pop();

    // Pause consumption so a delayed failure callback from the old generation
    // can be raced deterministically against a newer queued generation.
    await worker.close();
    const retryAttemptId = randomUUID();
    await db.autopilotApproval.update({
      where: { id: approval.id },
      data: { payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Retry terminal failure', priority: 'HIGH' },
        dispatch: { state: 'pending_dispatch', attemptId: retryAttemptId, recordedAt: new Date().toISOString() },
      } },
    });
    const result = await enqueueAutopilotExecution({ approvalId, tenantId, dispatchAttemptId: retryAttemptId });
    expect(result).toMatchObject({
      state: 'queued', jobId, dispatchAttemptId: retryAttemptId, retriedFrom: 'failed',
    });
    expect(await recordAutopilotDispatchQueued({
      approvalId, tenantId, jobId, dispatchAttemptId: retryAttemptId,
    })).toMatchObject({ outcome: 'recorded' });
    expect(await reconcileAutopilotDispatchFailure({
      approvalId, tenantId, code: 'worker_terminal_failure', jobId,
      dispatchAttemptId: failedAttemptId, attempts: 1,
    })).toMatchObject({ outcome: 'stale' });
    const stillQueued = await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } });
    expect(stillQueued).toMatchObject({ status: 'APPROVED', payload: {
      dispatch: { state: 'queued', attemptId: retryAttemptId },
    } });

    worker = createAutopilotWorker();
    await waitFor(async () => {
      const row = await db.autopilotApproval.findUnique({ where: { id: approval.id }, select: { status: true } });
      return row?.status === 'EXECUTED' ? row : null;
    });
    expect(await db.staffTask.count({ where: { tenantId } })).toBe(1);
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.executed', resourceId: approval.id,
    } })).toBe(1);

    // A late terminal event must never regress committed execution evidence.
    expect(await reconcileAutopilotDispatchFailure({
      approvalId, tenantId, code: 'worker_terminal_failure', jobId,
      dispatchAttemptId: retryAttemptId, attempts: 1,
    })).toMatchObject({ outcome: 'noop' });
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('EXECUTED');
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.dispatchFailed', resourceId: approval.id,
    } })).toBe(1);
    const recovered = await autopilotQueue.getJob(jobId);
    await waitFor(async () => (await recovered?.getState()) === 'completed' ? recovered ?? null : null);
    await recovered?.remove();
  }, 20_000);

  it('recovers a retained terminal job after both immediate reconciliation attempts fail', async () => {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await db.tenant.create({ data: {
      id: tenantId, name: `wr-${tenantId.slice(0, 6)}`, slug: `wr-${tenantId.slice(0, 8)}`,
    } });
    const reviewer = await db.user.create({ data: {
      tenantId, email: `reviewer-${tenantId.slice(0, 8)}@recovery.test`, displayName: 'Reviewer', role: 'ADMIN', active: true,
    } });
    const playbook = await db.autopilotPlaybook.create({ data: {
      tenantId, key: 'staff-task', name: 'Staff task', description: 'recovery test', config: {},
    } });
    const dispatchAttemptId = randomUUID();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId, playbookId: playbook.id, title: 'Recover failed worker', reason: 'test', confidence: 90,
      status: 'APPROVED', reviewedById: reviewer.id, reviewedAt: new Date(),
      payload: {
        actionType: 'CREATE_STAFF_TASK', task: { title: 'Recover failed worker', priority: 'HIGH' },
        dispatch: { state: 'queued', attemptId: dispatchAttemptId, recordedAt: new Date().toISOString() },
      },
    } });
    const jobId = `autopilot-approval-${approval.id}`;
    const suffix = randomUUID().replaceAll('-', '');
    const functionName = `test_worker_recovery_${suffix}`;
    const triggerName = `${functionName}_trg`;
    const sequenceName = `${functionName}_seq`;
    await db.$executeRawUnsafe(`CREATE SEQUENCE public."${sequenceName}"`);
    await db.$executeRawUnsafe(`GRANT USAGE, SELECT, UPDATE ON SEQUENCE public."${sequenceName}" TO app_rls`);
    await db.$executeRawUnsafe(`
      CREATE FUNCTION public."${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."tenantId" = '${tenantId}'::uuid
          AND NEW.action IN ('autopilot.approval.executed', 'autopilot.approval.dispatchFailed') THEN
          PERFORM nextval('public."${sequenceName}"');
          RAISE EXCEPTION 'injected correlated audit outage';
        END IF;
        RETURN NEW;
      END $fn$
    `);
    await db.$executeRawUnsafe(`CREATE TRIGGER "${triggerName}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`);
    const removeFault = async () => {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON public."AuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
      await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS public."${sequenceName}"`);
    };
    cleanupFaults.push(removeFault);

    const failedJob = await autopilotQueue.add(
      'execute-approved-action',
      { approvalId: approval.id, tenantId, dispatchAttemptId },
      { jobId, attempts: 1, removeOnFail: false },
    );
    await waitFor(async () => (await failedJob.getState()) === 'failed' ? failedJob : null);
    await waitFor(async () => {
      const rows = await db.$queryRawUnsafe<Array<{ lastValue: bigint }>>(
        `SELECT last_value AS "lastValue" FROM public."${sequenceName}"`,
      );
      return (rows[0]?.lastValue ?? 0n) >= 3n ? rows[0] ?? null : null;
    });
    const stranded = await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } });
    expect(stranded).toMatchObject({ status: 'APPROVED', payload: {
      dispatch: { state: 'queued', attemptId: dispatchAttemptId },
    } });
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.dispatchFailed', resourceId: approval.id,
    } })).toBe(0);

    await removeFault(); cleanupFaults.pop();
    const recovery = await reconcileStrandedAutopilotDispatches({ tenantIds: [tenantId] });
    expect(recovery).toMatchObject({ scanned: 1, reconciled: 1, errors: 0 });
    const reconciled = await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } });
    expect(reconciled).toMatchObject({ status: 'APPROVED', payload: { dispatch: {
      state: 'dispatch_failed', attemptId: dispatchAttemptId,
      failureCode: 'worker_terminal_failure', jobId, attempts: 1,
    } } });
    expect(await db.auditEvent.count({ where: {
      tenantId, action: 'autopilot.approval.dispatchFailed', resourceId: approval.id,
    } })).toBe(1);
    await failedJob.remove();
  }, 20_000);
});
