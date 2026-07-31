import type { Campaign, CampaignStatus } from '../generated/prisma/client';
import { campaignApprovalContentHash, campaignChannelBlockReason, setCampaignLockTimeout, type CommChannel } from './campaigns';
import { runWithTenantContext } from './tenantContext';

type ExecutionClaimAudit = {
  action: string;
  actorUserId?: string | null;
  requestId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type CampaignExecutionClaim =
  | { ok: true; campaign: Campaign }
  | { ok: false; reason: 'not_found' | 'invalid_state' | 'approval_stale' | 'channel_unsupported'; campaign?: Campaign; detail?: string };

export function campaignApprovalIsCurrent(campaign: Campaign): boolean {
  return Boolean(
    campaign.approvedByUserId
    && campaign.approvedAt
    && campaign.approvedRevision === campaign.contentRevision
    && campaign.approvedContentHash === campaignApprovalContentHash(campaign),
  );
}

// One transactional compare-and-transition is shared by manual launch and the
// scheduler. It prevents two launchers from both owning campaign execution.
export function claimCampaignExecution(
  tenantId: string,
  campaignId: string,
  allowedStates: CampaignStatus[],
  audit?: ExecutionClaimAudit,
): Promise<CampaignExecutionClaim> {
  return runWithTenantContext(tenantId, async tx => {
    await setCampaignLockTimeout(tx);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + campaignId}, 0))`;
    const campaign = await tx.campaign.findFirst({ where: { id: campaignId, tenantId } });
    if (!campaign) return { ok: false, reason: 'not_found' } as const;
    if (!allowedStates.includes(campaign.status)) return { ok: false, reason: 'invalid_state', campaign } as const;
    if (!campaignApprovalIsCurrent(campaign)) return { ok: false, reason: 'approval_stale', campaign } as const;
    const detail = campaignChannelBlockReason((campaign.campaignChannel ?? 'sms') as CommChannel);
    if (detail) return { ok: false, reason: 'channel_unsupported', campaign, detail } as const;
    const claimed = await tx.campaign.update({
      where: { id: campaign.id },
      data: { status: 'ACTIVE', startsAt: campaign.startsAt ?? new Date() },
    });
    if (audit) {
      await tx.auditEvent.create({ data: {
        tenantId,
        actorUserId: audit.actorUserId ?? null,
        action: audit.action,
        resource: 'campaign',
        resourceId: campaignId,
        requestId: audit.requestId ?? null,
        ipAddress: audit.ipAddress ?? null,
        userAgent: audit.userAgent ?? null,
        metadata: { fromStatus: campaign.status, toStatus: 'ACTIVE', contentRevision: campaign.contentRevision },
      } });
    }
    return { ok: true, campaign: claimed } as const;
  });
}
