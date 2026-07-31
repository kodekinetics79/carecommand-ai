import type { Prisma } from '../../generated/prisma/client';
import { stopPhoneCall } from '../retell';
import { runWithTrustedTenantContext } from '../tenantContext';

const STOP_SIGNAL = 'receptionist_outbound_stop_unconfirmed_after_acceptance';

export type OutboundEmergencyStopResult = {
  activeCalls: number;
  requested: number;
  confirmed: number;
  failed: number;
  unconfirmed: number;
  unboundIntentsQuarantined: number;
  preIntentReservationsCancelled: number;
  reconciliationRequired: number;
  signalRecorded: number;
  reviewRecorded: number;
  auditRecorded: boolean;
  businessEventRecorded: boolean;
};

type EmergencyStopInput = {
  tenantId: string;
  reason: string;
  actor: { id: string; role: string; requestId?: string };
  source: 'tenant' | 'platform';
  ipAddress?: string;
  userAgent?: string;
};

async function tenantTx<T>(input: EmergencyStopInput, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return runWithTrustedTenantContext({
    tenantId: input.tenantId,
    actorId: input.actor.id,
    actorRole: input.actor.role,
    source: input.source === 'tenant' ? 'request' : 'platform',
    requestId: input.actor.requestId,
  }, work);
}

/**
 * Fail-safe emergency stop used by privileged non-tenant control planes.
 *
 * Bound calls are first moved to a durable non-active quarantine while the
 * canonical dispatch lock is held. That prevents a concurrent stop request or
 * launch from issuing a duplicate provider mutation. Provider confirmation can
 * then strengthen ESCALATED to FAILED; uncertainty never reopens the call.
 */
export async function stopTenantOutboundEmergency(input: EmergencyStopInput): Promise<OutboundEmergencyStopResult> {
  const snapshot = await tenantTx(input, async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-outbound-dispatch:${input.tenantId}`}::text, 0))::text AS locked`;
    await tx.tenantAiUsage.upsert({
      where: { tenantId: input.tenantId },
      update: { killSwitch: true, killSwitchReason: input.reason },
      create: { tenantId: input.tenantId, killSwitch: true, killSwitchReason: input.reason },
    });
    const activeCalls = await tx.receptionistCallLog.findMany({
      where: {
        tenantId: input.tenantId, outcome: 'IN_PROGRESS', endedAt: null,
        providerReconciliationStatus: 'NONE',
      },
      select: {
        id: true, retellCallId: true, targetId: true, outboundCampaignId: true,
        outboundProviderIntent: { select: { id: true, preSubmissionCancellable: true } },
      },
    });
    const submissionRows = await tx.$queryRaw<Array<{ intent_id: string }>>`
      SELECT intent_id FROM app_receptionist_provider_submission_markers(NULL::uuid)
    `;
    const submittedIntentIds = new Set(submissionRows.map(row => row.intent_id));
    const stoppedAt = new Date();
    for (const call of activeCalls) {
      const providerSubmissionStarted = Boolean(call.outboundProviderIntent
        && submittedIntentIds.has(call.outboundProviderIntent.id));
      const safelyPreSubmission = Boolean(call.outboundProviderIntent?.preSubmissionCancellable
        && !providerSubmissionStarted);
      await tx.receptionistCallLog.updateMany({
        where: {
          id: call.id, tenantId: input.tenantId, outcome: 'IN_PROGRESS', endedAt: null,
          providerReconciliationStatus: 'NONE',
        },
        data: call.retellCallId ? {
          providerReconciliationStatus: 'REQUIRED',
          providerReconciliationRequiredAt: stoppedAt,
        } : call.outboundProviderIntent && !safelyPreSubmission ? {
          outcome: 'ESCALATED', endedAt: stoppedAt,
          providerReconciliationStatus: 'REQUIRED',
          providerReconciliationRequiredAt: stoppedAt,
        } : {
          // No durable provider intent means no provider request was authorized.
          // This is a definitive local reservation cancellation, not provider
          // uncertainty, and must never create a permanent admission fence.
          outcome: 'FAILED', endedAt: stoppedAt,
        },
      });
      if (!call.retellCallId && call.targetId && call.outboundCampaignId) {
        await tx.receptionistCallTarget.updateMany({
          where: { id: call.targetId, tenantId: input.tenantId, campaignId: call.outboundCampaignId, status: 'CALLING' },
          data: {
            status: call.outboundProviderIntent && !safelyPreSubmission ? 'FAILED' : 'PENDING',
            ...(!call.outboundProviderIntent || safelyPreSubmission ? { attempts: { decrement: 1 } } : {}),
            lastOutcome: call.outboundProviderIntent && !safelyPreSubmission ? 'RECONCILIATION_REQUIRED' : 'OUTBOUND_STOPPED',
            lastCallLogId: call.id,
          },
        });
      }
    }
    return {
      activeCalls: activeCalls.length,
      bound: activeCalls.filter((call): call is typeof call & { retellCallId: string } => Boolean(call.retellCallId)),
      unboundIntentsQuarantined: activeCalls.filter(call => !call.retellCallId && call.outboundProviderIntent
        && (!call.outboundProviderIntent.preSubmissionCancellable || submittedIntentIds.has(call.outboundProviderIntent.id))).length,
      preIntentReservationsCancelled: activeCalls.filter(call => !call.retellCallId && (!call.outboundProviderIntent
        || (call.outboundProviderIntent.preSubmissionCancellable && !submittedIntentIds.has(call.outboundProviderIntent.id)))).length,
    };
  });

  const providerResults = await Promise.all(snapshot.bound.map(async call => ({
    call,
    result: await stopPhoneCall(call.retellCallId),
  })));
  const confirmed = providerResults.filter(row => row.result.ok && row.result.applied);
  const failed = providerResults.filter(row => !row.result.ok);
  const unconfirmed = providerResults.filter(row => row.result.ok && !row.result.applied);
  const uncertain = [...failed, ...unconfirmed];

  if (confirmed.length > 0) {
    await tenantTx(input, async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-outbound-dispatch:${input.tenantId}`}::text, 0))::text AS locked`;
      for (const row of confirmed) {
        const reconciledAt = new Date();
        const current = await tx.receptionistCallLog.findFirst({
          where: {
            id: row.call.id, tenantId: input.tenantId,
            providerReconciliationStatus: 'REQUIRED',
          },
          select: { outcome: true, endedAt: true },
        });
        if (!current) continue;
        await tx.receptionistCallLog.updateMany({
          where: {
            id: row.call.id, tenantId: input.tenantId,
            providerReconciliationStatus: 'REQUIRED',
          },
          data: {
            outcome: current.outcome === 'IN_PROGRESS' ? 'FAILED' : current.outcome,
            endedAt: current.endedAt ?? reconciledAt,
            providerReconciliationStatus: 'RESOLVED',
            providerReconciledAt: reconciledAt,
            providerReconciliationEvidence: {
              source: 'provider_stop_confirmation', providerCallId: row.call.retellCallId,
              providerStatus: 'manual_stopped', observedAt: reconciledAt.toISOString(),
              ...(row.call.outboundProviderIntent ? { providerIntentId: row.call.outboundProviderIntent.id } : {}),
              initiatedBy: input.source,
            },
          },
        });
        if (row.call.targetId && row.call.outboundCampaignId) {
          await tx.receptionistCallTarget.updateMany({
            where: { id: row.call.targetId, tenantId: input.tenantId, campaignId: row.call.outboundCampaignId },
            data: { status: 'FAILED', lastOutcome: 'OUTBOUND_STOPPED' },
          });
        }
      }
    });
  }

  const reconciliationRows = uncertain.length > 0
    ? await tenantTx(input, async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-outbound-dispatch:${input.tenantId}`}::text, 0))::text AS locked`;
      const endedAt = new Date();
      const won: typeof uncertain = [];
      for (const row of uncertain) {
        const transition = await tx.receptionistCallLog.updateMany({
          where: {
            id: row.call.id, tenantId: input.tenantId, outcome: 'IN_PROGRESS', endedAt: null,
            providerReconciliationStatus: 'REQUIRED',
          },
          data: { outcome: 'ESCALATED', endedAt },
        });
        // A signed terminal webhook may have resolved the REQUIRED call while
        // provider stop I/O was in flight. Only the winner of this exact state
        // transition owns target quarantine and operator-review evidence.
        if (transition.count !== 1) continue;
        won.push(row);
        if (row.call.targetId && row.call.outboundCampaignId) {
          await tx.receptionistCallTarget.updateMany({
            where: { id: row.call.targetId, tenantId: input.tenantId, campaignId: row.call.outboundCampaignId },
            data: { status: 'FAILED', lastOutcome: 'RECONCILIATION_REQUIRED', lastCallLogId: row.call.id },
          });
        }
      }
      return won;
    })
    : [];

  let signalRecorded = 0;
  let reviewRecorded = 0;
  for (const row of reconciliationRows) {
    try {
      await tenantTx(input, tx => tx.operationalSignal.upsert({
        where: { tenantId_signalType_entityType_entityId: {
          tenantId: input.tenantId, signalType: STOP_SIGNAL,
          entityType: 'receptionistCallLog', entityId: row.call.id,
        } },
        update: {
          severity: 'critical', score: 100, status: 'open',
          reason: 'Provider cancellation could not be confirmed after the outbound kill switch was activated.',
        },
        create: {
          tenantId: input.tenantId, signalType: STOP_SIGNAL,
          entityType: 'receptionistCallLog', entityId: row.call.id,
          severity: 'critical', score: 100,
          reason: 'Provider cancellation could not be confirmed after the outbound kill switch was activated.',
        },
      }));
      signalRecorded += 1;
    } catch {
      // Primary ESCALATED/non-dialable state was committed before provider IO.
    }
    try {
      await tenantTx(input, tx => tx.staffTask.create({ data: {
        tenantId: input.tenantId,
        title: 'Urgent: reconcile outbound call after unconfirmed stop',
        priority: 'CRITICAL',
        metadata: {
          workflow: 'receptionist_outbound_stop_reconciliation',
          callLogId: row.call.id,
          providerCallId: row.call.retellCallId,
          providerStopApplied: false,
          providerStopError: row.result.ok ? 'provider_stop_unconfirmed' : row.result.error,
          source: input.source,
        },
      } }));
      reviewRecorded += 1;
    } catch {
      // Primary ESCALATED/non-dialable state was committed before provider IO.
    }
  }

  const metadata: Prisma.InputJsonObject = {
    source: input.source,
    reason: input.reason,
    activeCalls: snapshot.activeCalls,
    requested: snapshot.bound.length,
    confirmed: confirmed.length,
    failed: failed.length,
    unconfirmed: unconfirmed.length,
    unboundIntentsQuarantined: snapshot.unboundIntentsQuarantined,
    preIntentReservationsCancelled: snapshot.preIntentReservationsCancelled,
    reconciliationRequired: snapshot.unboundIntentsQuarantined + reconciliationRows.length,
    signalRecorded,
    reviewRecorded,
  };
  let auditRecorded = false;
  try {
    await tenantTx(input, tx => tx.auditEvent.create({ data: {
      tenantId: input.tenantId,
      actorUserId: input.actor.role === 'PLATFORM' ? undefined : input.actor.id,
      action: 'receptionist.outbound.emergencyStopped',
      resource: 'tenantAiUsage', resourceId: input.tenantId,
      requestId: input.actor.requestId,
      ipAddress: input.ipAddress, userAgent: input.userAgent,
      metadata,
    } }));
    auditRecorded = true;
  } catch {
    // Platform-plane audit remains mandatory at the caller.
  }
  let businessEventRecorded = false;
  try {
    await tenantTx(input, tx => tx.businessEvent.create({ data: {
      tenantId: input.tenantId,
      eventType: 'receptionist.outbound.emergency_stopped',
      entityType: 'TenantAiUsage', entityId: input.tenantId,
      sourceModule: 'receptionist', payload: metadata,
    } }));
    businessEventRecorded = true;
  } catch {
    // The safety state is authoritative even if analytics evidence is degraded.
  }

  return {
    activeCalls: snapshot.activeCalls,
    requested: snapshot.bound.length,
    confirmed: confirmed.length,
    failed: failed.length,
    unconfirmed: unconfirmed.length,
    unboundIntentsQuarantined: snapshot.unboundIntentsQuarantined,
    preIntentReservationsCancelled: snapshot.preIntentReservationsCancelled,
    reconciliationRequired: snapshot.unboundIntentsQuarantined + reconciliationRows.length,
    signalRecorded,
    reviewRecorded,
    auditRecorded,
    businessEventRecorded,
  };
}
