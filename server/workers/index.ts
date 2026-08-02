// Service identity, then tracing — both before bullmq/ioredis/pg are imported —
// so worker spans carry service.name=carecommand-worker and link to the request
// that enqueued the job.
import './otelDefaults';
import { shutdownTracing } from '../lib/tracing';
import type { Worker } from 'bullmq';
import { env } from '../config/env';
import { db } from '../lib/db';
import { assertRlsRuntimeRole } from '../lib/rlsGuard';
import { captureException, registerSentry } from '../lib/observability';
import { processPendingPaymentAuthorityIntents } from '../lib/paymentAuthority';
import { sampleQueueDepths } from '../lib/metrics';
import { startWorkerMetricsServer } from './metricsServer';
import {
  autopilotQueue,
  campaignQueue,
  complianceQueue,
  monitoringQueue,
  registerCampaignSchedules,
  registerComplianceSchedules,
  registerMonitoringSchedules,
} from './queues';
import { createAutopilotWorker } from './autopilot.worker';
import { reconcileStrandedAutopilotDispatches } from './autopilotRecovery';
import { createCampaignWorker } from './campaign.worker';
import { createComplianceWorker } from './compliance.worker';
import { createMonitoringWorker } from './monitoring.worker';
import { disconnectReviewDeliveryDatabases } from '../lib/reviewDeliveryDb';

// ===========================================================================
// Unified background-worker runtime.
//
// One always-on process that drains EVERY queue (autopilot execution, campaign
// scheduler, compliance maintenance) and registers the repeatable schedules.
// Serverless can't host long-running BullMQ consumers, so this runs on a small
// always-on host (Render/Fly/Railway) alongside the serverless API. Previously
// `worker:start` booted autopilot + compliance but NOT campaign, leaving the
// campaign-scheduler queue with nothing to consume; this composes all three.
// ===========================================================================

export interface WorkerRuntime {
  workers: Worker[];
  shutdown: () => Promise<void>;
}

const AUTOPILOT_RECOVERY_INTERVAL_MS = 60_000;
const PAYMENT_AUTHORITY_RECOVERY_INTERVAL_MS = 60_000;
let activeAutopilotRecoveryPass: Promise<void> | null = null;
let activePaymentAuthorityRecoveryPass: Promise<void> | null = null;

function runAutopilotRecoveryPass(): Promise<void> {
  if (activeAutopilotRecoveryPass) return activeAutopilotRecoveryPass;
  activeAutopilotRecoveryPass = (async () => {
    try {
      const summary = await reconcileStrandedAutopilotDispatches();
      if (summary.reconciled > 0 || summary.errors > 0) {
        console.info({ summary }, 'autopilot dispatch recovery pass completed');
      }
    } catch (error) {
      captureException(error instanceof Error ? error : new Error(String(error)), {
        route: 'worker:autopilot-dispatch-recovery-pass',
      });
    } finally {
      activeAutopilotRecoveryPass = null;
    }
  })();
  return activeAutopilotRecoveryPass;
}

function runPaymentAuthorityRecoveryPass(): Promise<void> {
  if (activePaymentAuthorityRecoveryPass) return activePaymentAuthorityRecoveryPass;
  activePaymentAuthorityRecoveryPass = (async () => {
    try {
      const summary = await processPendingPaymentAuthorityIntents();
      if (summary.claimed > 0 || summary.tenantErrors > 0) {
        console.info({ summary }, 'payment authority recovery pass completed');
      }
    } catch (error) {
      captureException(error instanceof Error ? error : new Error(String(error)), {
        route: 'worker:payment-authority-recovery-pass',
      });
    } finally {
      activePaymentAuthorityRecoveryPass = null;
    }
  })();
  return activePaymentAuthorityRecoveryPass;
}

/** Start all consumers and register schedules. Throws if queues are disabled. */
export async function startWorkers(): Promise<WorkerRuntime> {
  if (!env.QUEUES_ENABLED) {
    throw new Error('startWorkers: QUEUES_ENABLED=false — the worker process needs Redis. Enable queues or do not run the worker.');
  }

  // Durable error capture for background failures (no-op without SENTRY_DSN).
  await registerSentry();
  // Match the API boot contract: production always fails closed if the runtime
  // DB role can bypass RLS, and non-production can opt in via the env flag.
  await assertRlsRuntimeRole();

  const workers = [createAutopilotWorker(), createComplianceWorker(), createCampaignWorker(), createMonitoringWorker()];

  // Idempotent on every boot — upsertJobScheduler dedupes by scheduler id, so
  // restarts never create duplicate schedules.
  await registerComplianceSchedules();
  await registerCampaignSchedules();
  await registerMonitoringSchedules();

  // Repair retained terminal or missing fixed-ID jobs on every boot and keep
  // retrying after correlated database/audit outages recover.
  await runAutopilotRecoveryPass();
  const autopilotRecoveryTimer = setInterval(() => { void runAutopilotRecoveryPass(); }, AUTOPILOT_RECOVERY_INTERVAL_MS);
  autopilotRecoveryTimer.unref?.();
  await runPaymentAuthorityRecoveryPass();
  const paymentAuthorityRecoveryTimer = setInterval(() => { void runPaymentAuthorityRecoveryPass(); }, PAYMENT_AUTHORITY_RECOVERY_INTERVAL_MS);
  paymentAuthorityRecoveryTimer.unref?.();

  // Publish queue backlog to the metrics registry so alerts can fire on a
  // growing/stuck queue. The worker is the source of truth for depth; sampling
  // every 15s is negligible Redis load.
  const queues = [autopilotQueue, campaignQueue, complianceQueue, monitoringQueue];
  await sampleQueueDepths(queues);
  const depthTimer = setInterval(() => { void sampleQueueDepths(queues); }, 15_000);
  depthTimer.unref?.();

  // Job metrics (jobs_total, job_duration_seconds) only exist in THIS process;
  // serve them so Prometheus can scrape the worker directly.
  const metricsServer = startWorkerMetricsServer();

  const shutdown = async () => {
    clearInterval(autopilotRecoveryTimer);
    clearInterval(paymentAuthorityRecoveryTimer);
    clearInterval(depthTimer);
    await Promise.allSettled(workers.map(worker => worker.close()));
    await Promise.allSettled([autopilotQueue.close(), complianceQueue.close(), campaignQueue.close(), monitoringQueue.close()]);
    if (metricsServer) await new Promise(resolve => metricsServer.close(() => resolve(null)));
    await db.$disconnect();
    await disconnectReviewDeliveryDatabases();
    // Last, so spans emitted while draining still flush to the exporter.
    await shutdownTracing();
  };

  return { workers, shutdown };
}

// CLI bootstrap (tsx server/workers/index.ts). Importing the module (e.g. tests)
// does not auto-start; only direct execution does.
const isDirectRun = process.argv[1] ? import.meta.url === `file://${process.argv[1]}` : false;
if (isDirectRun) {
  startWorkers()
    .then(({ workers, shutdown }) => {
      console.info(`[workers] runtime started — draining ${workers.length} queues (autopilot, compliance, campaign, monitoring-safety)`);
      let closing = false;
      const onSignal = async (signal: string) => {
        if (closing) return;
        closing = true;
        console.info(`[workers] ${signal} received — shutting down`);
        await shutdown();
        process.exit(0);
      };
      process.on('SIGINT', () => void onSignal('SIGINT'));
      process.on('SIGTERM', () => void onSignal('SIGTERM'));
    })
    .catch(error => {
      console.error('[workers] failed to start', error);
      process.exit(1);
    });
}
