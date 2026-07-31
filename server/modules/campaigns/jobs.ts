import { db } from '../../lib/db';
import { channelStatus, effectiveCampaignQuietHours, type CommChannel } from '../../lib/campaigns';
import { dispatchCampaign } from '../../lib/campaignDispatch';
import { claimCampaignExecution } from '../../lib/campaignLifecycle';
import { forEachActiveJobTenant } from '../../lib/jobTenantResolver';
import { runWithTenantContext } from '../../lib/tenantContext';

// ===========================================================================
// Scheduled campaign dispatch. Processes ONLY approved SCHEDULED campaigns whose
// scheduledAt has passed, respects quiet hours, and never sends when the channel
// provider is unconfigured. Idempotent: dispatchCampaign won't resend already-sent
// recipients, and a dispatched campaign moves to ACTIVE so it isn't picked again.
// ===========================================================================

const HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function localMinute(now: Date, timezone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find(part => part.type === 'hour')?.value);
    const minute = Number(parts.find(part => part.type === 'minute')?.value);
    return Number.isInteger(hour) && Number.isInteger(minute) ? hour * 60 + minute : null;
  } catch {
    return null;
  }
}

// quietHours: { start: "HH:MM", end: "HH:MM" }. Calculation always happens
// in the tenant's unambiguous active-branch timezone, never server local time.
// Invalid/missing timezone or malformed configured windows fail closed.
export function isWithinQuietHours(quietHours: unknown, now: Date, timezone?: string | null): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false;
  const q = quietHours as { start?: string; end?: string };
  if (!q.start || !q.end || !HH_MM.test(q.start) || !HH_MM.test(q.end) || q.start === q.end || !timezone) return true;
  const toMin = (s: string) => { const [h, m] = s.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0); };
  const cur = localMinute(now, timezone);
  if (cur === null) return true;
  const start = toMin(q.start); const end = toMin(q.end);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

export async function campaignTenantTimezone(tenantId: string): Promise<string | null> {
  const branches = await db.branch.findMany({ where: { tenantId, active: true }, select: { timezone: true } });
  const zones = [...new Set(branches.map(branch => branch.timezone).filter(Boolean))];
  if (zones.length !== 1 || localMinute(new Date(), zones[0]!) === null) return null;
  return zones[0]!;
}

export async function runScheduledCampaigns(now: Date = new Date(), only?: string): Promise<{ dispatched: number; skipped: number }> {
  let dispatched = 0, skipped = 0;
  await forEachActiveJobTenant(only, 'worker:campaign-scheduler', async tenantId => {
    const due = await db.campaign.findMany({
      where: { tenantId, status: 'SCHEDULED', requiresApproval: true, approvedByUserId: { not: null }, campaignType: { not: null }, scheduledAt: { not: null, lte: now } },
      take: 200,
    });
    const timezone = await campaignTenantTimezone(tenantId);
    for (const c of due) {
      if (!c.audienceType) { skipped++; continue; }
      if (!timezone || isWithinQuietHours(effectiveCampaignQuietHours(c.quietHours), now, timezone)) { skipped++; continue; }
      const channel = (c.campaignChannel ?? 'sms') as CommChannel;
      // Do not send if the provider is missing — leave it SCHEDULED for later.
      if (channelStatus(channel).setupRequired) { skipped++; continue; }
      const claim = await claimCampaignExecution(tenantId, c.id, ['SCHEDULED'], { action: 'campaign.scheduled_run_claimed' });
      if (!claim.ok) { skipped++; continue; }
      let summary: Awaited<ReturnType<typeof dispatchCampaign>>;
      try {
        summary = await dispatchCampaign(tenantId, c.id, {});
      } catch (error) {
        await runWithTenantContext(tenantId, async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + c.id}, 0))`;
          const changed = await tx.campaign.updateMany({ where: { tenantId, id: c.id, status: 'ACTIVE' }, data: { status: 'FAILED' } });
          if (changed.count !== 1) throw new Error('campaign_scheduler_failure_reconciliation_conflict');
          await tx.auditEvent.create({ data: {
            tenantId, action: 'campaign.scheduled_run_failed', resource: 'campaign', resourceId: c.id,
            metadata: { reason: error instanceof Error ? error.message.slice(0, 160) : 'dispatch_failed' },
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
