import { Worker } from 'bullmq';
import { captureException } from '../lib/observability';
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
      await executeAutopilotApproval({
        approvalId: job.data.approvalId,
        tenantId: job.data.tenantId,
        jobId: job.id,
      });
    }),
    { connection: redisConnection, concurrency: 5 },
  );

  worker.on('completed', job => console.info({ jobId: job.id }, 'autopilot job completed'));
  worker.on('failed', (job, error) => {
    captureException(error, { route: 'worker:autopilot-execution', requestId: job?.id });
  });

  return worker;
}
