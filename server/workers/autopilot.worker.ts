import { Worker } from 'bullmq';
import { captureException } from '../lib/observability';
import { reconcileAutopilotDispatchFailure } from '../modules/autopilot/dispatch';
import { executeAutopilotApproval } from '../modules/autopilot/execution';
import { observed } from './observedJob';
import { redisConnection, type AutopilotExecutionJob } from './queues';

// Consumer for the autopilot-execution queue: executes an APPROVED action and
// writes the audit trail. Exported as a factory so the unified worker runtime
// (server/workers/index.ts) can compose it with the other consumers; lifecycle
// (schedules, shutdown) is owned by that runtime, not this module.
export function createAutopilotWorker(): Worker<AutopilotExecutionJob> {
  const worker = new Worker<AutopilotExecutionJob>(
    'autopilot-execution',
    observed('autopilot-execution', async job => {
      try {
        await executeAutopilotApproval({
          approvalId: job.data.approvalId,
          tenantId: job.data.tenantId,
          jobId: job.id,
          dispatchAttemptId: job.data.dispatchAttemptId,
        });
      } catch (error) {
        const configuredAttempts = Math.max(1, Number(job.opts.attempts ?? 1));
        if (job.attemptsMade + 1 >= configuredAttempts) {
          await reconcileAutopilotDispatchFailure({
            approvalId: job.data.approvalId,
            tenantId: job.data.tenantId,
            code: 'worker_terminal_failure',
            jobId: job.id,
            dispatchAttemptId: job.data.dispatchAttemptId,
            attempts: job.attemptsMade + 1,
          });
        }
        throw error;
      }
    }),
    { connection: redisConnection, concurrency: 5 },
  );

  worker.on('completed', job => console.info({ jobId: job.id }, 'autopilot job completed'));
  worker.on('failed', (job, error) => {
    captureException(error, { route: 'worker:autopilot-execution', requestId: job?.id });
    if (!job) return;
    const failedAttemptId = job.data.dispatchAttemptId;
    void (async () => {
      // A retryable attempt is normally moved to delayed/waiting. Reconcile
      // only BullMQ's terminal failed state, never every transient attempt.
      if (await job.getState() !== 'failed') return;
      await reconcileAutopilotDispatchFailure({
        approvalId: job.data.approvalId,
        tenantId: job.data.tenantId,
        code: 'worker_terminal_failure',
        jobId: job.id,
        dispatchAttemptId: failedAttemptId,
        attempts: job.attemptsMade,
      });
    })().catch(reconciliationError => {
      captureException(reconciliationError, {
        route: 'worker:autopilot-dispatch-reconciliation', requestId: job.id,
      });
    });
  });

  return worker;
}
