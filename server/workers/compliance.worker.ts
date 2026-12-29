import { Worker } from 'bullmq';
import { captureException } from '../lib/observability';
import { observed } from './observedJob';
import {
  enqueueComplianceTenantJob,
  bullMqPrefix,
  redisConnection,
  type ComplianceJobName,
  type ScheduledQueueData,
} from './queues';
import { assertSchedulerTick, validateTenantJobEnvelope } from '../lib/jobEnvelope';
import { resolveActiveJobTenantIds } from '../lib/jobTenantResolver';
import { runInTenantContext, runWithJobTenantContext } from '../lib/tenantContext';
import { dispatchDueAppointmentNotifications } from '../lib/receptionist/confirmationOutbox';
import { reverifyExpiringAgents } from '../lib/receptionist/agentReverification';
import { purgeDueReceptionistArtifacts } from '../lib/receptionist/privacyLifecycle';
import {
  runReadinessRecalc,
  runEvidenceExpiry,
  runBackupPlaceholder,
  runAccessReviewReminder,
  runVendorReviewReminder,
} from '../modules/compliance/jobs';

// Consumer for the compliance-maintenance queue. Each repeatable job runs across
// all tenants (the job functions iterate tenants and scope every write by
// tenantId). Retries/backoff come from the queue's defaultJobOptions. Exported as
// a factory; schedule registration + shutdown are owned by the worker runtime.
const COMPLIANCE_SCHEDULERS: Record<ComplianceJobName, string> = {
  'readiness-recalc': 'compliance-readiness-recalc',
  'evidence-expiry': 'compliance-evidence-expiry',
  'backup-placeholder': 'compliance-backup-placeholder',
  'access-review-reminder': 'compliance-access-review',
  'vendor-review-reminder': 'compliance-vendor-review',
  'security-scan-placeholder': 'compliance-security-scan',
  'receptionist-confirmation-dispatch': 'receptionist-confirmation-dispatch',
  'receptionist-agent-reverify': 'receptionist-agent-reverify',
  'receptionist-artifact-retention-purge': 'receptionist-artifact-retention-purge',
};

function isComplianceJobName(name: string): name is ComplianceJobName {
  return Object.hasOwn(COMPLIANCE_SCHEDULERS, name);
}

export async function runTenantComplianceJob(operation: ComplianceJobName, tenantId: string): Promise<void> {
  switch (operation) {
    case 'readiness-recalc': await runReadinessRecalc(tenantId); break;
    case 'evidence-expiry': await runEvidenceExpiry(tenantId); break;
    case 'backup-placeholder': await runBackupPlaceholder(tenantId); break;
    case 'access-review-reminder': await runAccessReviewReminder(tenantId); break;
    case 'vendor-review-reminder': await runVendorReviewReminder(tenantId); break;
    case 'security-scan-placeholder':
      console.info('[compliance-job] security scanner not integrated; awaiting supplied scan data');
      break;
    case 'receptionist-confirmation-dispatch':
      await runWithJobTenantContext(
        tenantId,
        async () => { await dispatchDueAppointmentNotifications(tenantId); },
        'worker:receptionist-confirmation',
      );
      break;
    case 'receptionist-agent-reverify':
      // A3 — deliberately `runInTenantContext`, NOT `runWithJobTenantContext`.
      //
      // The latter opens one Prisma interactive transaction around the whole
      // job, and this job makes three or more HTTPS round trips to Retell per
      // agent, up to fifty agents a pass. Prisma's default interactive
      // transaction timeout is 5000 ms; a probe measured 6108 ms for a single
      // agent. So the transaction aborted with P2028, BullMQ retried it three
      // times into the same wall, and attestations lapsed after 24 hours —
      // which is a receptionist that stops answering, raised by the same dead
      // worker that was supposed to raise it.
      //
      // AsyncLocalStorage alone still fences the tenant: `db` opens a short
      // transaction per operation with the tenant GUCs applied (see lib/db.ts),
      // and `verifyAgentProvider` opens its own scoped transactions around a
      // probe that must run with nothing open.
      await runInTenantContext(
        { tenantId, actorId: 'worker:receptionist-agent-reverify', actorRole: 'WORKER', source: 'worker' },
        async () => { await reverifyExpiringAgents(tenantId); },
      );
      break;
    case 'receptionist-artifact-retention-purge':
      // Like agent re-verification, this may make a provider HTTPS request.
      // Keep the tenant fence without holding one database transaction open
      // around the network call; each database operation remains RLS-scoped.
      await runInTenantContext(
        { tenantId, actorId: 'worker:receptionist-artifact-retention-purge', actorRole: 'WORKER', source: 'worker' },
        async () => {
          // Expired artifacts are deleted unless a dry run is asked for; any other set
          // value counts as asking, so a typo never deletes. The dataRetentionDays cap
          // reaches further and is irreversible, so it needs its own opt-in.
          const mode = process.env.RECEPTIONIST_RETENTION_PURGE_MODE;
          const dryRun = Boolean(mode) && mode !== 'enforce';
          const applyDataRetentionCap = process.env.RECEPTIONIST_RETENTION_CAP_MODE === 'enforce';
          const result = await purgeDueReceptionistArtifacts({ dryRun, applyDataRetentionCap });
          if (result.wouldPurge) console.info({ tenantId, ...result }, '[compliance-job] receptionist retention purge');
        },
      );
      break;
  }
}

export function createComplianceWorker(): Worker<ScheduledQueueData, void, string> {
  const worker = new Worker<ScheduledQueueData, void, string>(
    'compliance-maintenance',
    observed('compliance-maintenance', async job => {
      if (isComplianceJobName(job.name)) {
        assertSchedulerTick(job, { name: job.name, schedulerId: COMPLIANCE_SCHEDULERS[job.name] });
        for (const tenantId of await resolveActiveJobTenantIds()) await enqueueComplianceTenantJob(job.name, tenantId);
        return;
      }
      const suffix = '-tenant';
      const operation = job.name.endsWith(suffix) ? job.name.slice(0, -suffix.length) : '';
      if (!isComplianceJobName(operation)) throw new Error(`Unknown compliance job: ${job.name}`);
      if (!job.id) throw new Error('Signed tenant job is missing its BullMQ job ID');
      const envelope = validateTenantJobEnvelope(job.data, {
        queue: 'compliance-maintenance', operation, jobId: job.id,
      });
      await runTenantComplianceJob(operation, envelope.tenantId);
    }),
    { connection: redisConnection, prefix: bullMqPrefix, concurrency: 3 },
  );

  worker.on('completed', job => console.info({ jobId: job.id, name: job.name }, 'compliance job completed'));
  worker.on('failed', (job, error) => {
    captureException(error, { route: `worker:compliance:${job?.name ?? 'unknown'}`, requestId: job?.id });
  });

  return worker;
}
