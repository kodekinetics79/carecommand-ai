import type { Prisma } from '../../generated/prisma/client';

/**
 * Promote every durable provider-acceptance ambiguity into the authoritative,
 * discoverable reconciliation state. This includes rolling-v1 intents and v2
 * intents whose append-only submission marker proves provider I/O started.
 * Unmarked v2 intents remain provably pre-submission and may be cancelled.
 */
export async function promoteProviderIntentUncertainty(
  tx: Prisma.TransactionClient,
  tenantId: string,
  outboundCampaignId?: string,
): Promise<number> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-outbound-dispatch:${tenantId}`}::text, 0))::text AS locked`;
  const submissionRows = await tx.$queryRaw<Array<{ intent_id: string }>>`
    SELECT intent_id FROM app_receptionist_provider_submission_markers(NULL::uuid)
  `;
  const submittedIntentIds = new Set(submissionRows.map(row => row.intent_id));
  const calls = await tx.receptionistCallLog.findMany({
    where: {
      tenantId,
      ...(outboundCampaignId ? { outboundCampaignId } : {}),
      outcome: 'IN_PROGRESS', endedAt: null, retellCallId: null,
      providerReconciliationStatus: 'NONE',
      outboundProviderIntent: { isNot: null },
    },
    select: {
      id: true, targetId: true, outboundCampaignId: true,
      outboundProviderIntent: { select: { id: true, boundaryVersion: true, preSubmissionCancellable: true } },
    },
  });
  let promoted = 0;
  for (const call of calls) {
    const intent = call.outboundProviderIntent;
    if (!intent) continue;
    const rollingV1Ambiguity = intent.boundaryVersion === 1 && !intent.preSubmissionCancellable;
    const markedV2Ambiguity = intent.preSubmissionCancellable && submittedIntentIds.has(intent.id);
    const requiredAt = new Date();
    if (!rollingV1Ambiguity && !markedV2Ambiguity) {
      // A v2 intent without the append-only marker is definitive evidence that
      // provider I/O never began. Release a restart-stale reservation exactly
      // once instead of leaving it to consume capacity indefinitely.
      if (!intent.preSubmissionCancellable) continue;
      const cancelled = await tx.receptionistCallLog.updateMany({
        where: {
          id: call.id, tenantId, outcome: 'IN_PROGRESS', endedAt: null,
          retellCallId: null, providerReconciliationStatus: 'NONE',
        },
        data: { outcome: 'FAILED', endedAt: requiredAt },
      });
      if (cancelled.count === 1 && call.targetId && call.outboundCampaignId) {
        await tx.receptionistCallTarget.updateMany({
          where: { id: call.targetId, tenantId, campaignId: call.outboundCampaignId, status: 'CALLING' },
          data: {
            status: 'PENDING', attempts: { decrement: 1 },
            lastOutcome: 'OUTBOUND_STOPPED', lastCallLogId: call.id,
          },
        });
      }
      continue;
    }
    const transition = await tx.receptionistCallLog.updateMany({
      where: {
        id: call.id, tenantId, outcome: 'IN_PROGRESS', endedAt: null,
        retellCallId: null, providerReconciliationStatus: 'NONE',
      },
      data: {
        outcome: 'ESCALATED', endedAt: requiredAt,
        providerReconciliationStatus: 'REQUIRED', providerReconciliationRequiredAt: requiredAt,
      },
    });
    if (transition.count !== 1) continue;
    promoted += 1;
    if (call.targetId && call.outboundCampaignId) await tx.receptionistCallTarget.updateMany({
      where: { id: call.targetId, tenantId, campaignId: call.outboundCampaignId, status: 'CALLING' },
      data: { status: 'FAILED', lastOutcome: 'RECONCILIATION_REQUIRED', lastCallLogId: call.id },
    });
  }
  return promoted;
}

/** Backwards-compatible name for callers outside the receptionist module. */
export const promoteLegacyProviderIntentUncertainty = promoteProviderIntentUncertainty;
