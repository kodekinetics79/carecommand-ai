import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Worker } from 'bullmq';
import { Worker as BullWorker } from 'bullmq';
import { fixtureDb as db } from './helpers/fixtureDb';
import { createAutopilotWorker } from '../workers/autopilot.worker';
import { autopilotQueue, enqueueAutopilotExecution, redisConnection } from '../workers/queues';

// Proves the background worker actually CONSUMES an enqueued job end-to-end
// (real Redis + Postgres, no queue mock): an allowlisted APPROVED action creates
// its domain side effect and only then becomes EXECUTED with audit evidence.

let worker: Worker;
const tenantIds: string[] = [];

beforeAll(() => {
  worker = createAutopilotWorker();
});

afterAll(async () => {
  await worker.close();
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
    const approval = await db.autopilotApproval.create({
      data: {
        tenantId, playbookId: playbook.id, title: 'Review recall', reason: 'overdue', confidence: 90, status: 'APPROVED',
        reviewedById: reviewer.id, reviewedAt: new Date(),
        payload: { actionType: 'CREATE_STAFF_TASK', task: { title: 'Review overdue recall', priority: 'HIGH' } },
      },
    });

    await enqueueAutopilotExecution({ approvalId: approval.id, tenantId });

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

  it('explicitly retries a retained terminal failed BullMQ job with the stable approval job ID', async () => {
    await worker.close();
    const approvalId = randomUUID();
    const tenantId = randomUUID();
    const jobId = `autopilot-approval-${approvalId}`;
    const failedJob = await autopilotQueue.add(
      'execute-approved-action',
      { approvalId, tenantId },
      { jobId, attempts: 1, removeOnFail: false },
    );
    const failingWorker = new BullWorker(
      'autopilot-execution',
      async () => { throw new Error('injected terminal queue failure'); },
      { connection: redisConnection },
    );
    try {
      await waitFor(async () => (await failedJob.getState()) === 'failed' ? failedJob : null);
    } finally {
      await failingWorker.close();
    }

    const result = await enqueueAutopilotExecution({ approvalId, tenantId });
    expect(result).toMatchObject({ state: 'queued', jobId, retriedFrom: 'failed' });
    const recovered = await autopilotQueue.getJob(jobId);
    expect(await recovered?.getState()).toBe('waiting');
    await recovered?.remove();
    worker = createAutopilotWorker();
  }, 20_000);
});
