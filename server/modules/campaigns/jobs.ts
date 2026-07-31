import { db } from '../../lib/db';
import { campaignIsWithinQuietHours, campaignTenantTimezoneTx, channelStatus, effectiveCampaignQuietHours, type CommChannel } from '../../lib/campaigns';
import { dispatchCampaign } from '../../lib/campaignDispatch';
import { claimCampaignExecution } from '../../lib/campaignLifecycle';
import { forEachActiveJobTenant } from '../../lib/jobTenantResolver';
import { runWithJobTenantContext, runWithTenantContext } from '../../lib/tenantContext';

// ===========================================================================
// Scheduled campaign dispatch. Processes ONLY approved SCHEDULED campaigns whose
// scheduledAt has passed, respects quiet hours, and never sends when the channel
// provider is unconfigured. Idempotent: dispatchCampaign won't resend already-sent
// recipients, and a dispatched campaign moves to ACTIVE so it isn't picked again.
// ===========================================================================

// quietHours: { start: "HH:MM", end: "HH:MM" }. Calculation always happens
// in the tenant's unambiguous active-branch timezone, never server local time.
// Invalid/missing timezone or malformed configured windows fail closed.
export function isWithinQuietHours(quietHours: unknown, now: Date, timezone?: string | null): boolean {
  return campaignIsWithinQuietHours(quietHours, now, timezone);
}

export async function campaignTenantTimezone(tenantId: string): Promise<string | null> {
  const now = new Date();
  return runWithTenantContext(tenantId, tx => campaignTenantTimezoneTx(tx, tenantId, now));
}

export async function reconcileCampaignProviderIntents(tenantId: string, now = new Date()): Promise<{ repaired: number; quarantined: number }> {
  let repaired = 0;
  let quarantined = 0;
  await runWithJobTenantContext(tenantId, async tx => {
    const staleClaims = await tx.campaignProviderIntent.findMany({ where: {
      tenantId, state: 'CLAIMED', claimedAt: { lte: new Date(now.getTime() - 5 * 60_000) },
    }, select: { id: true, campaignDeliveryId: true } });
    for (const intent of staleClaims) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`crm-provider-intent:${intent.id}`}, 0))`;
      const changed = await tx.campaignProviderIntent.updateMany({
        where: { id: intent.id, tenantId, state: 'CLAIMED' },
        data: { state: 'PENDING_PROVIDER', resultStatus: 'pending', failureReason: 'provider_submission_outcome_unknown_manual_review' },
      });
      if (changed.count !== 1) continue;
      if (intent.campaignDeliveryId) await tx.campaignDelivery.updateMany({
        where: { id: intent.campaignDeliveryId, tenantId, status: { in: ['pending', 'setup_required'] } },
        data: { status: 'pending', failureReason: 'provider_submission_outcome_unknown_manual_review' },
      });
      await tx.auditEvent.create({ data: {
        tenantId, action: 'campaign.provider_intent.manual_review_required',
        resource: 'campaignProviderIntent', resourceId: intent.id,
        metadata: { reason: 'provider_submission_outcome_unknown' },
      } });
      quarantined++;
    }

    const submitted = await tx.campaignProviderIntent.findMany({ where: {
      tenantId, state: 'SUBMITTED', campaignDeliveryId: { not: null }, providerMessageId: { not: null },
    }, include: { campaignDelivery: true } });
    for (const intent of submitted) {
      const delivery = intent.campaignDelivery;
      if (!delivery) continue;
      const intendedStatus = intent.resultStatus === 'sent' ? 'sent' : 'pending';
      const alreadyReconciled = delivery.providerMessageId === intent.providerMessageId
        && delivery.status === intendedStatus
        && (intendedStatus !== 'sent' || delivery.sentAt !== null);
      if (alreadyReconciled) continue;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`crm-provider-intent:${intent.id}`}, 0))`;
      const repairedAt = new Date();
      await tx.campaignDelivery.update({ where: { id: delivery.id }, data: {
        providerMessageId: intent.providerMessageId,
        status: intendedStatus,
        failureReason: null,
        sentAt: intendedStatus === 'sent' ? (delivery.sentAt ?? repairedAt) : delivery.sentAt,
      } });
      await tx.auditEvent.create({ data: {
        tenantId, action: 'campaign.delivery.repaired_from_provider_intent',
        resource: 'campaignDelivery', resourceId: delivery.id,
        metadata: { providerIntentId: intent.id, status: intendedStatus },
      } });
      repaired++;
    }
  }, 'worker:campaign-provider-reconciliation');
  return { repaired, quarantined };
}

export async function runScheduledCampaigns(now: Date = new Date(), only?: string): Promise<{ dispatched: number; skipped: number }> {
  let dispatched = 0, skipped = 0;
  await forEachActiveJobTenant(only, 'worker:campaign-scheduler', async tenantId => {
    await reconcileCampaignProviderIntents(tenantId, now);
    const due = await db.campaign.findMany({
      where: { tenantId, status: 'SCHEDULED', requiresApproval: true, approvedByUserId: { not: null }, campaignType: { not: null }, scheduledAt: { not: null, lte: now } },
      take: 200,
    });
    const recovering = await db.campaign.findMany({
      where: { tenantId, status: 'ACTIVE', campaignType: { not: null }, audienceType: { not: null } },
      take: 200,
    });
    const timezone = await campaignTenantTimezone(tenantId);
    for (const c of [...due, ...recovering]) {
      if (!c.audienceType) { skipped++; continue; }
      if (!timezone || isWithinQuietHours(effectiveCampaignQuietHours(c.quietHours), now, timezone)) { skipped++; continue; }
      const channel = (c.campaignChannel ?? 'sms') as CommChannel;
      // Do not send if the provider is missing — leave it SCHEDULED for later.
      if (channelStatus(channel).setupRequired) { skipped++; continue; }
      if (c.status === 'SCHEDULED') {
        const claim = await claimCampaignExecution(tenantId, c.id, ['SCHEDULED'], { action: 'campaign.scheduled_run_claimed' });
        if (!claim.ok) { skipped++; continue; }
      }
      let summary: Awaited<ReturnType<typeof dispatchCampaign>>;
      try {
        summary = await dispatchCampaign(tenantId, c.id, {});
      } catch (error) {
        await runWithTenantContext(tenantId, async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + c.id}, 0))`;
          await tx.auditEvent.create({ data: {
            tenantId, action: 'campaign.scheduled_run_interrupted', resource: 'campaign', resourceId: c.id,
            metadata: { reasonCode: error instanceof Error ? 'dispatch_interrupted' : 'dispatch_failed', recoverable: true },
          } });
        });
        skipped++;
        continue;
      }
      await db.auditEvent.create({ data: { tenantId, action: 'campaign.scheduled_run', resource: 'campaign', resourceId: c.id, metadata: { sent: summary.sent, suppressed: summary.suppressed, failed: summary.failed } } });
      dispatched++;
    }
  });
  return { dispatched, skipped };
}
