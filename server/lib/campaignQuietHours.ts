import { db } from './db';
import { communicationQuietHoursDecision } from './scheduling';

// Campaign quiet hours are on by default and judged in the recipient's clinic
// timezone at the moment of sending. Campaign.quietHours {start,end} replaces
// the window. An invalid window or timezone holds the message.
export const DEFAULT_QUIET_HOURS = { start: '20:00', end: '08:00' };

export async function campaignQuietHoursGate(tenantId: string, campaign: { quietHours: unknown; branchId: string | null }) {
  const custom = (campaign.quietHours ?? {}) as { start?: unknown; end?: unknown };
  const { start, end } = typeof custom.start === 'string' && typeof custom.end === 'string'
    ? { start: custom.start, end: custom.end }
    : DEFAULT_QUIET_HOURS;
  const branches = await db.branch.findMany({ where: { tenantId }, select: { id: true, timezone: true } });
  const zoneOf = new Map(branches.map(branch => [branch.id, branch.timezone]));

  return async (recipient: { patientId: string | null; leadId: string | null }, now = new Date()): Promise<boolean> => {
    const patientId = recipient.patientId ?? (recipient.leadId
      ? (await db.lead.findFirst({ where: { id: recipient.leadId, tenantId }, select: { patientId: true } }))?.patientId
      : null);
    const patient = patientId
      ? await db.patient.findFirst({ where: { id: patientId, tenantId }, select: { branchId: true } })
      : null;
    const own = zoneOf.get(patient?.branchId ?? campaign.branchId ?? '');
    // A recipient with no clinic of their own is sent to only when every clinic
    // is outside quiet hours.
    const zones = own ? [own] : [...zoneOf.values()];
    return !zones.length || zones.some(zone => communicationQuietHoursDecision(now, start, end, zone).quiet);
  };
}
