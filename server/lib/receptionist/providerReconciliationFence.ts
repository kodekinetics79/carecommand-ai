import type { Prisma } from '../../generated/prisma/client';

/**
 * Promote rolling-v1 provider-intent crash rows into the authoritative,
 * discoverable reconciliation state. New two-phase intents are excluded: an
 * unmarked new intent is provably pre-submission and may be cancelled locally.
 */
export async function promoteLegacyProviderIntentUncertainty(
  tx: Prisma.TransactionClient,
  tenantId: string,
  outboundCampaignId?: string,
): Promise<number> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-outbound-dispatch:${tenantId}`}::text, 0))::text AS locked`;
  const calls = await tx.receptionistCallLog.findMany({
    where: {
      tenantId,
      ...(outboundCampaignId ? { outboundCampaignId } : {}),
      outcome: 'IN_PROGRESS', endedAt: null, retellCallId: null,
      providerReconciliationStatus: 'NONE',
      outboundProviderIntent: { is: { boundaryVersion: 1, preSubmissionCancellable: false } },
    },
    select: { id: true, targetId: true, outboundCampaignId: true },
  });
  for (const call of calls) {
    const requiredAt = new Date();
    await tx.receptionistCallLog.updateMany({
      where: {
        id: call.id, tenantId, outcome: 'IN_PROGRESS', endedAt: null,
        retellCallId: null, providerReconciliationStatus: 'NONE',
      },
      data: {
        outcome: 'ESCALATED', endedAt: requiredAt,
        providerReconciliationStatus: 'REQUIRED', providerReconciliationRequiredAt: requiredAt,
      },
    });
    if (call.targetId && call.outboundCampaignId) await tx.receptionistCallTarget.updateMany({
      where: { id: call.targetId, tenantId, campaignId: call.outboundCampaignId, status: 'CALLING' },
      data: { status: 'FAILED', lastOutcome: 'RECONCILIATION_REQUIRED', lastCallLogId: call.id },
    });
  }
  return calls.length;
}
