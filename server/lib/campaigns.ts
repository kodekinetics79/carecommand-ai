import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { db } from './db';
import { env } from '../config/env';
import { runWithTenantContext } from './tenantContext';
import type { Prisma, ReceptionistOptOutChannel } from '../generated/prisma/client';
import { canonicalDncDestination } from './receptionist/dncFence';

// ===========================================================================
// CRM Campaign / Reactivation engine helpers. Deterministic, tenant-scoped
// audience generation; consent + suppression gating; rule-based message drafts;
// truthful provider status (never fakes delivery). No PHI in logs/payloads —
// destinations are masked. No clinical advice in any template.
// ===========================================================================

export const CAMPAIGN_TYPES = [
  'appointment_reminder', 'appointment_confirmation', 'no_show_recovery', 'unpaid_deposit_followup',
  'failed_payment_recovery', 'insurance_update_request', 'prior_auth_followup',
  'inactive_patient_reactivation', 'missed_call_recovery', 'appointment_request_followup',
  'review_request', 'custom',
] as const;
export type CampaignType = typeof CAMPAIGN_TYPES[number];

export const AUDIENCE_TYPES = [
  'inactive_patients', 'no_show_recovery', 'unpaid_deposit_followup', 'failed_payment_recovery',
  'insurance_update_request', 'appointment_request_followup', 'review_request',
] as const;
export type AudienceType = typeof AUDIENCE_TYPES[number];

// Audiences that are intentionally STAFF-facing (never patient-blaming outreach).
export const STAFF_FACING_AUDIENCES = new Set(['prior_auth_followup']);

export type CommChannel = 'sms' | 'email' | 'voice' | 'whatsapp';
export type CommunicationPurpose = 'marketing_campaign' | 'crm_manual' | 'care_operations' | 'portal_authentication' | 'reputation_review_request';
const INACTIVE_DAYS_DEFAULT = 180;
export const DEFAULT_MARKETING_QUIET_HOURS = Object.freeze({ start: '21:00', end: '08:00' });
const STRICT_HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function effectiveCampaignQuietHours(value: unknown): { start: string; end: string } {
  if (value && typeof value === 'object') {
    const candidate = value as { start?: unknown; end?: unknown };
    if (typeof candidate.start === 'string' && typeof candidate.end === 'string') {
      return { start: candidate.start, end: candidate.end };
    }
  }
  return { ...DEFAULT_MARKETING_QUIET_HOURS };
}

function campaignLocalMinute(now: Date, timezone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find(part => part.type === 'hour')?.value);
    const minute = Number(parts.find(part => part.type === 'minute')?.value);
    return Number.isInteger(hour) && Number.isInteger(minute) ? hour * 60 + minute : null;
  } catch { return null; }
}

export function campaignIsWithinQuietHours(quietHours: unknown, now: Date, timezone?: string | null): boolean {
  if (!quietHours || typeof quietHours !== 'object') return true;
  const q = quietHours as { start?: string; end?: string };
  if (!q.start || !q.end || !STRICT_HH_MM.test(q.start) || !STRICT_HH_MM.test(q.end) || q.start === q.end || !timezone) return true;
  const current = campaignLocalMinute(now, timezone);
  if (current === null) return true;
  const toMinute = (value: string) => { const [hour, minute] = value.split(':').map(Number); return hour! * 60 + minute!; };
  const start = toMinute(q.start);
  const end = toMinute(q.end);
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

export async function campaignTenantTimezoneTx(tx: Prisma.TransactionClient, tenantId: string, at: Date): Promise<string | null> {
  const branches = await tx.branch.findMany({ where: { tenantId, active: true }, select: { timezone: true } });
  const zones = [...new Set(branches.map(branch => branch.timezone).filter((zone): zone is string => Boolean(zone)))];
  return zones.length === 1 && campaignLocalMinute(at, zones[0]!) !== null ? zones[0]! : null;
}

export async function campaignIdentityTimezoneTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identity: { patientId?: string | null; leadId?: string | null },
  at: Date,
): Promise<string | null> {
  let branch: { timezone: string; active: boolean } | null | undefined;
  if (identity.patientId) {
    const patient = await tx.patient.findFirst({ where: { tenantId, id: identity.patientId }, select: { branch: { select: { timezone: true, active: true } } } });
    branch = patient?.branch;
  } else if (identity.leadId) {
    const lead = await tx.lead.findFirst({ where: { tenantId, id: identity.leadId }, select: { patient: { select: { branch: { select: { timezone: true, active: true } } } } } });
    branch = lead?.patient?.branch;
  }
  if (branch?.active && campaignLocalMinute(at, branch.timezone) !== null) return branch.timezone;
  return campaignTenantTimezoneTx(tx, tenantId, at);
}

export type CampaignApprovalContent = {
  campaignType: string | null;
  audienceType: string | null;
  campaignChannel: string | null;
  messageSubject: string | null;
  messageTemplate: string | null;
  scheduledAt: Date | null;
  quietHours: unknown;
  contentRevision: number;
};

// Fixed-field serialization makes the human approval cryptographically bound
// to the exact content/configuration that can cross the provider boundary.
export function campaignApprovalContentHash(campaign: CampaignApprovalContent): string {
  return createHash('sha256').update(JSON.stringify({
    campaignType: campaign.campaignType,
    audienceType: campaign.audienceType,
    campaignChannel: campaign.campaignChannel,
    messageSubject: campaign.messageSubject,
    messageTemplate: campaign.messageTemplate,
    scheduledAt: campaign.scheduledAt?.toISOString() ?? null,
    quietHours: effectiveCampaignQuietHours(campaign.quietHours),
    contentRevision: campaign.contentRevision,
  })).digest('hex');
}

// Autonomous marketing campaigns are intentionally narrower than the shared
// transactional communications abstraction. Email requires a governed
// preference-center + one-click unsubscribe contract; WhatsApp requires its
// own addressing/template/opt-out contract; voice requires governed Retell
// campaign integration. Until then, only native SMS is executable.
export function campaignChannelBlockReason(channel: CommChannel): string | null {
  if (channel === 'sms') return null;
  if (channel === 'email') return 'campaign_email_requires_unsubscribe_and_preference_center';
  if (channel === 'whatsapp') return 'campaign_whatsapp_requires_template_addressing_and_opt_out_contract';
  return 'campaign_voice_requires_governed_provider_integration';
}

const STOP_FOOTER = 'Reply STOP to opt out.';
export function normalizeMarketingSmsTemplate(template: string): string {
  let normalized = template.trim();
  if (!normalized.includes('{{clinicName}}')) normalized = `Message from {{clinicName}}. ${normalized}`;
  if (!/reply\s+stop\s+to\s+opt\s+out\.?\s*$/i.test(normalized)) normalized = `${normalized}\n${STOP_FOOTER}`;
  return normalized;
}

export function marketingSmsComplianceReason(message: string): string | null {
  if (!message.includes('{{clinicName}}') && !/\bmessage\s+from\s+[^.\n]{2,}/i.test(message)) return 'campaign_sms_sender_identity_required';
  if (!/reply\s+stop\s+to\s+opt\s+out\.?\s*$/i.test(message)) return 'campaign_sms_stop_instruction_required';
  return null;
}

export function maskDestination(value?: string | null): string | null {
  if (!value) return null;
  const v = value.trim();
  if (v.includes('@')) { const [u, d] = v.split('@'); return `${u.slice(0, 2)}***@${d ?? ''}`; }
  return v.length <= 4 ? '****' : `***${v.slice(-4)}`;
}

function channelField(channel: CommChannel): 'phone' | 'email' {
  return channel === 'email' ? 'email' : 'phone';
}

// --- Provider configuration status (truthful; never fakes a send) ----------
export interface ChannelStatus { channel: CommChannel; provider: string; configured: boolean; mock: boolean; setupRequired: boolean; missing: string[] }

function governedEmailHttpConfiguration(): { configured: boolean; mock: boolean; missing: string[] } {
  const missing: string[] = [];
  let url: URL | null = null;
  try { if (env.EMAIL_HTTP_API_URL) url = new URL(env.EMAIL_HTTP_API_URL); } catch { /* invalid is reported below */ }
  const host = url?.hostname.toLowerCase().replace(/\.$/, '') ?? '';
  const mock = env.NODE_ENV !== 'production'
    && Boolean(url && ['localhost', '127.0.0.1', '::1'].includes(host))
    && Boolean(env.EMAIL_HTTP_API_KEY?.startsWith('mock'));
  if (!url || (!mock && (url.protocol !== 'https:' || Boolean(url.username || url.password || url.hash)
      || isIP(host) !== 0 || !host.includes('.')
      || ['localhost', '.local', '.internal', '.test', '.example', '.invalid'].some(suffix => host === suffix.slice(1) || host.endsWith(suffix))))) {
    missing.push('EMAIL_HTTP_API_URL');
  }
  if (!env.EMAIL_HTTP_API_KEY?.trim() || env.EMAIL_HTTP_API_KEY.trim().length < 16) missing.push('EMAIL_HTTP_API_KEY');
  if (!env.EMAIL_FROM_ADDRESS || !isValidEmail(env.EMAIL_FROM_ADDRESS)) missing.push('EMAIL_FROM_ADDRESS');
  return { configured: missing.length === 0, mock, missing };
}

export function channelStatus(channel: CommChannel): ChannelStatus {
  if (channel === 'whatsapp') {
    return { channel, provider: 'unsupported', configured: false, mock: false, setupRequired: true, missing: [] };
  }
  if (channel === 'sms') {
    const missing = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'PUBLIC_API_URL']
      .filter(k => !String(env[k as keyof typeof env] ?? '').trim());
    if (env.TWILIO_FROM_NUMBER && !isValidE164(env.TWILIO_FROM_NUMBER.trim())) missing.push('TWILIO_FROM_NUMBER');
    const configured = missing.length === 0;
    return { channel, provider: 'twilio', configured, mock: (env.TWILIO_ACCOUNT_SID ?? '').startsWith('mock'), setupRequired: !configured, missing };
  }
  if (channel === 'email') {
    const status = governedEmailHttpConfiguration();
    return { channel, provider: 'email_http', configured: status.configured, mock: status.mock, setupRequired: !status.configured, missing: status.missing };
  }
  // voice reuses the Retell receptionist configuration.
  const missing = ['RETELL_API_KEY', 'RETELL_FROM_NUMBER'].filter(k => !String(env[k as keyof typeof env] ?? '').trim());
  if (env.RETELL_FROM_NUMBER && !isValidE164(env.RETELL_FROM_NUMBER.trim())) missing.push('RETELL_FROM_NUMBER');
  const configured = missing.length === 0;
  return { channel, provider: 'retell', configured, mock: (env.RETELL_API_KEY ?? '').startsWith('mock'), setupRequired: !configured, missing };
}

// Per-channel provider mode (truthful — never claims live without a real sender).
export type ProviderMode = 'unconfigured' | 'mock_dev' | 'configured_pending_provider' | 'live_supported';

export function providerModeFor(channel: CommChannel): ProviderMode {
  const s = channelStatus(channel);
  if (!s.configured) return 'unconfigured';
  if (s.mock && env.NODE_ENV !== 'production') return 'mock_dev';
  // SMS has a real Twilio sender wired; email is live only with the governed HTTP
  // email API; voice campaign sending is not wired (Retell is receptionist-only).
  if (channel === 'sms') return 'live_supported';
  if (channel === 'email') return 'live_supported';
  return 'configured_pending_provider';
}

// Structured communications readiness (no secret values; env key NAMES only).
export interface ProviderReadiness {
  smsConfigured: boolean;
  emailConfigured: boolean;
  voiceConfigured: boolean;
  providerMode: Record<CommChannel, ProviderMode>;
  campaignLaunchBlockedReason: Record<CommChannel, string | null>;
  missingEnvKeys: string[];
  supportedChannels: CommChannel[];
  unsupportedChannels: CommChannel[];
  schedulerEnforced: boolean;
  liveSendingSupported: boolean;
  inboundMessaging: {
    mode: 'native_twilio_and_internal_gateway';
    nativeTwilioEndpoint: string;
    internalGatewayEndpoint: string;
    directTwilioSupported: true;
    activationReady: boolean;
  };
}

export function providerReadiness(): ProviderReadiness {
  const channels: CommChannel[] = ['sms', 'email', 'voice', 'whatsapp'];
  const statuses = Object.fromEntries(channels.map(c => [c, channelStatus(c)])) as Record<CommChannel, ChannelStatus>;
  const modes = Object.fromEntries(channels.map(c => [c, providerModeFor(c)])) as Record<CommChannel, ProviderMode>;
  // Only SMS is a launchable marketing channel, so readiness must not suggest
  // that configuring SMTP/Retell alone would unlock the blocked contracts.
  const missingEnvKeys = [...statuses.sms.missing];
  // Campaign launch eligibility is deliberately narrower than shared
  // transactional delivery support. Only governed SMS can launch autonomously.
  const supportedChannels = channels.filter(c => !campaignChannelBlockReason(c) && (modes[c] === 'mock_dev' || modes[c] === 'live_supported'));
  return {
    smsConfigured: statuses.sms.configured,
    emailConfigured: statuses.email.configured,
    voiceConfigured: statuses.voice.configured,
    providerMode: modes,
    campaignLaunchBlockedReason: Object.fromEntries(channels.map(channel => [channel, campaignChannelBlockReason(channel)])) as Record<CommChannel, string | null>,
    missingEnvKeys,
    supportedChannels,
    unsupportedChannels: channels.filter(c => !supportedChannels.includes(c)),
    schedulerEnforced: true,   // approved SCHEDULED campaigns run via the campaign-scheduler worker
    liveSendingSupported: modes.sms === 'live_supported',
    inboundMessaging: {
      mode: 'native_twilio_and_internal_gateway',
      nativeTwilioEndpoint: '/v1/crm/webhooks/inbound/twilio',
      internalGatewayEndpoint: '/v1/crm/webhooks/inbound-gateway',
      directTwilioSupported: true,
      activationReady: Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.PUBLIC_API_URL && !env.TWILIO_ACCOUNT_SID.startsWith('mock')),
    },
  };
}

// Delivery status for one recipient given suppression, contact info, provider.
export type DeliveryStatus = 'sent' | 'skipped' | 'failed' | 'setup_required' | 'suppressed' | 'pending';

export function resolveDeliveryStatus(opts: { suppressed: boolean; hasContact: boolean; status: ChannelStatus }): DeliveryStatus {
  if (opts.suppressed) return 'suppressed';
  if (!opts.hasContact) return 'skipped';
  if (opts.status.setupRequired) return 'setup_required';
  // Mock provider (dev/test): a real, clearly-mock "send". Never in production.
  if (opts.status.mock && env.NODE_ENV !== 'production') return 'sent';
  // Real provider configured but no concrete sender wired yet — queue, never fake.
  return 'pending';
}

// --- Consent + suppression gating ------------------------------------------
// Legacy ConsentEvent (patient-level, purpose-based) maps safely to a channel
// only for SMS/EMAIL/WHATSAPP. Voice and cross-channel MARKETING are NOT mapped
// (ambiguous) and remain a carry-forward for the Patient Intake + Consent Engine.
const CONSENT_PURPOSE: Record<CommChannel, 'SMS' | 'EMAIL' | 'WHATSAPP' | null> = {
  sms: 'SMS', email: 'EMAIL', whatsapp: 'WHATSAPP', voice: null,
};

// --- Destination normalization + validation (E.164 / email) ----------------
// Shared by the send-time gate in commsProvider.sendMessage so every send path
// validates the destination before a provider call and matches opt-out rows
// (which may be stored in a different phone format) reliably.
export function normalizePhone(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return hasPlus ? `+${digits}` : digits;
}

// Best-effort E.164 coercion. Keeps an existing '+'; assumes NANP for a bare
// 10-digit number and a leading '1' for 11 digits. Never invents a country code
// for other lengths — isValidE164 then rejects anything still malformed.
export function toE164(raw: string | null | undefined, defaultCountry = '1'): string {
  const n = normalizePhone(raw);
  if (!n) return '';
  if (n.startsWith('+')) return n;
  if (n.length === 10) return `+${defaultCountry}${n}`;
  if (n.length === 11 && n.startsWith('1')) return `+${n}`;
  return `+${n}`;
}

export function isValidE164(phone: string): boolean {
  return /^\+[1-9]\d{7,14}$/.test(phone);
}

export function isValidEmail(email: string): boolean {
  const value = (email ?? '').trim();
  if (value.length > 254 || /\s/.test(value)) return false;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at !== value.indexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase();
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) return false;
  if (domain.length > 253 || domain.endsWith('.') || !domain.includes('.')) return false;
  const labels = domain.split('.');
  return labels.every(label => label.length > 0 && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

export function canonicalCampaignDestination(destination: string, channel: CommChannel): string {
  return channel === 'email'
    ? destination.trim().toLowerCase()
    : toE164(destination);
}

export function campaignDestinationHash(destination: string, channel: CommChannel): string {
  return createHash('sha256').update(canonicalCampaignDestination(destination, channel)).digest('hex');
}

export function campaignMessageContentHash(
  purpose: CommunicationPurpose,
  subject: string,
  body: string,
): string {
  return createHash('sha256').update(`${purpose}\n${subject}\n${body}`).digest('hex');
}

export function campaignProviderIngressLookupKey(provider: string, providerAccountId: string, inboundDestination: string): string {
  const canonicalProvider = provider.trim().toLowerCase();
  const canonicalAccount = providerAccountId.trim();
  const canonicalDestination = inboundDestination.includes('@')
    ? inboundDestination.trim().toLowerCase()
    : toE164(inboundDestination);
  return createHash('sha256').update(`${canonicalProvider}\n${canonicalAccount}\n${canonicalDestination}`).digest('hex');
}

export function campaignDestinationFenceKey(tenantId: string, channel: CommChannel, destinationHash: string): string {
  // SMS and WhatsApp share a phone-addressable STOP fence.
  const fenceChannel = channel === 'whatsapp' ? 'sms' : channel;
  return `crm-destination:${tenantId}:${fenceChannel}:${destinationHash}`;
}

export async function setCampaignLockTimeout(tx: Prisma.TransactionClient): Promise<void> {
  // A contention bug must fail closed in bounded time instead of pinning an API
  // or worker transaction indefinitely. Deadlock detection still applies;
  // lock_timeout additionally bounds non-cyclic waits.
  await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '3s'");
}

// A comm channel maps to the ReceptionistOptOut channels that suppress it.
// ALL suppresses everything; SMS/WHATSAPP -> SMS; EMAIL -> EMAIL; VOICE -> VOICE.
const RECEPTIONIST_OPTOUT_CHANNELS: Record<CommChannel, ReceptionistOptOutChannel[]> = {
  sms: ['ALL', 'SMS'], whatsapp: ['ALL', 'SMS'], email: ['ALL', 'EMAIL'], voice: ['ALL', 'VOICE'],
};

// Cross-module suppression: honor an opt-out captured during an AI receptionist
// call (ReceptionistOptOut, written by the Retell webhook, channel ALL by
// default). Matched on the destination (phone/email), tenant-scoped. This is the
// bridge that makes a receptionist opt-out suppress SMS/CRM sends too.
export async function isDestinationOptedOut(tenantId: string, destination: string | null | undefined, channel: CommChannel): Promise<boolean> {
  const value = (destination ?? '').trim();
  if (!value) return false;
  const isEmail = value.includes('@');
  const channels = RECEPTIONIST_OPTOUT_CHANNELS[channel];
  const rows = await db.receptionistOptOut.findMany({
    where: { tenantId, revokedAt: null, channel: { in: channels }, ...(isEmail ? { contactEmail: { not: null } } : { contactPhone: { not: null } }) },
    select: { contactPhone: true, contactEmail: true },
  });
  if (isEmail) {
    const target = canonicalDncDestination(value);
    return rows.some(r => canonicalDncDestination(r.contactEmail ?? '') === target);
  }
  return rows.some(r => canonicalDncDestination(r.contactPhone ?? '') === canonicalDncDestination(value));
}

export async function isSuppressedInTransaction(
  tx: Prisma.TransactionClient,
  tenantId: string,
  target: { patientId?: string | null; leadId?: string | null; destination?: string | null },
  channel: CommChannel,
  purpose: CommunicationPurpose,
): Promise<boolean> {
  const [{ databaseNow }] = await tx.$queryRaw<Array<{ databaseNow: Date }>>`SELECT clock_timestamp() AS "databaseNow"`;
  const where = { tenantId, patientId: target.patientId ?? null, leadId: target.leadId ?? null };
  const destinationHash = target.destination ? campaignDestinationHash(target.destination, channel) : null;
  const destinationChannels = channel === 'sms' || channel === 'whatsapp' ? ['sms', 'whatsapp'] : [channel];
  const identityGatesApply = purpose !== 'portal_authentication';
  const optedOut = identityGatesApply
    ? await tx.communicationConsent.count({ where: { ...where, channel, status: 'opted_out', capturedAt: { lte: databaseNow } } })
    : 0;
  const suppressed = identityGatesApply
    ? await tx.campaignSuppression.count({ where: { ...where, channel, active: true } })
    : 0;
  const destinationSuppressed = destinationHash
    ? await tx.campaignDestinationSuppression.count({ where: { tenantId, destinationHash, channel: { in: destinationChannels }, active: true } })
    : 0;
  if (optedOut > 0 || suppressed > 0 || destinationSuppressed > 0) return true;

  const reviewRequestPurpose = purpose === 'reputation_review_request';
  const marketingLike = purpose === 'marketing_campaign' || purpose === 'crm_manual' || reviewRequestPurpose;
  if (marketingLike) {
    if (reviewRequestPurpose ? (!target.patientId || Boolean(target.leadId)) : (!target.patientId && !target.leadId)) return true;
    const evidence = await tx.campaignConsentEvidenceEvent.findFirst({
      where: {
        tenantId, patientId: target.patientId ?? null, leadId: target.leadId ?? null,
        channel, purpose: reviewRequestPurpose ? 'REPUTATION_REVIEW_REQUEST' : 'MARKETING', occurredAt: { lte: databaseNow },
      },
      orderBy: [{ occurredAt: 'desc' }, { granted: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
    });
    const evidenceComplete = evidence?.granted === true
      && Boolean(evidence.policyVersion && evidence.disclosureTextHash?.match(/^[0-9a-f]{64}$/)
        && evidence.evidenceReference && evidence.jurisdiction)
      && ((evidence.captureMethod === 'written' && evidence.source === 'patient_written')
        || (evidence.captureMethod === 'import_verified' && evidence.source === 'verified_import'))
      && (!evidence.expiresAt || evidence.expiresAt > databaseNow);
    if (!evidence || !evidenceComplete) return true;

    // A legacy revocation captured after the retained written/import evidence
    // still wins. Legacy grants never authorize marketing because they lack the
    // disclosure/evidence contract required for proof of consent.
    if (target.patientId) {
      const purposeForChannel = CONSENT_PURPOSE[channel];
      const legacyPurposes = purposeForChannel ? [purposeForChannel, 'MARKETING' as const] : ['MARKETING' as const];
      const laterRevocation = await tx.consentEvent.count({ where: {
        tenantId, patientId: target.patientId, purpose: { in: legacyPurposes }, granted: false,
        occurredAt: { gte: evidence.occurredAt },
      } });
      if (laterRevocation > 0) return true;
    }
  }

  if (identityGatesApply && !marketingLike && target.patientId) {
    const purpose = CONSENT_PURPOSE[channel];
    const purposes = purpose ? [purpose, 'MARKETING' as const] : ['MARKETING' as const];
    const events = await tx.consentEvent.findMany({ where: { tenantId, patientId: target.patientId, purpose: { in: purposes } }, orderBy: { occurredAt: 'desc' } });
    const seen = new Set<string>();
    for (const event of events) {
      if (seen.has(event.purpose)) continue;
      seen.add(event.purpose);
      if (event.granted === false) return true;
    }
  }

  const destination = (target.destination ?? '').trim();
  if (!destination) return false;
  const isEmail = destination.includes('@');
  const rows = await tx.receptionistOptOut.findMany({
    where: {
      tenantId,
      revokedAt: null,
      channel: { in: RECEPTIONIST_OPTOUT_CHANNELS[channel] },
      ...(isEmail ? { contactEmail: { not: null } } : { contactPhone: { not: null } }),
    },
    select: { contactPhone: true, contactEmail: true },
  });
  const canonical = canonicalDncDestination(destination);
  return rows.some(row => canonicalDncDestination(isEmail ? row.contactEmail ?? '' : row.contactPhone ?? '') === canonical);
}

export async function isSuppressed(tenantId: string, target: { patientId?: string | null; leadId?: string | null; destination?: string | null }, channel: CommChannel, purpose: CommunicationPurpose): Promise<boolean> {
  // ConsentEvent is RLS-enrolled, so the consent reads run inside a tenant
  // transaction (GUC set on the same connection). Without it the legacy
  // ConsentEvent opt-out check would silently see zero rows under app_rls and
  // fail OPEN (a real opt-out would be missed). CommunicationConsent /
  // CampaignSuppression are not enrolled but are read here for a single context.
  return runWithTenantContext(tenantId, tx => isSuppressedInTransaction(tx, tenantId, target, channel, purpose));
}

// --- Audience candidates ---------------------------------------------------
export interface AudienceCandidate { patientId: string | null; leadId: string | null; name: string; email: string | null; phone: string | null; reason: string }

export async function buildAudience(tenantId: string, audienceType: AudienceType, opts: { inactiveDays?: number } = {}): Promise<AudienceCandidate[]> {
  const now = Date.now();
  // Audience sources read RLS-enrolled PHI tables (Patient, Appointment,
  // PaymentRequest, DepositRequirement, EligibilityVerification). Run inside a
  // tenant transaction so app.current_tenant_id is set on the SAME connection —
  // otherwise, under the enforced app_rls role, these reads fail-closed to ZERO
  // rows and every campaign would silently target nobody.
  return runWithTenantContext(tenantId, async tx => {
    switch (audienceType) {
      case 'inactive_patients': {
        const cutoff = new Date(now - (opts.inactiveDays ?? INACTIVE_DAYS_DEFAULT) * 86400000);
        const rows = await tx.patient.findMany({
          where: { tenantId, deletedAt: null, lifecycleStage: { not: 'LOST' }, OR: [{ lastVisitAt: { lt: cutoff } }, { lastVisitAt: null, createdAt: { lt: cutoff } }] },
          select: { id: true, firstName: true, lastName: true, email: true, phone: true }, take: 500,
        });
        return rows.map(p => ({ patientId: p.id, leadId: null, name: `${p.firstName} ${p.lastName}`, email: p.email, phone: p.phone, reason: 'No recent visit' }));
      }
      case 'no_show_recovery': {
        const appts = await tx.appointment.findMany({ where: { tenantId, status: 'NO_SHOW', deletedAt: null }, select: { patientId: true, patient: { select: { firstName: true, lastName: true, email: true, phone: true } } }, orderBy: { startsAt: 'desc' }, take: 500 });
        const seen = new Set<string>();
        const out: AudienceCandidate[] = [];
        for (const a of appts) { if (seen.has(a.patientId)) continue; seen.add(a.patientId); out.push({ patientId: a.patientId, leadId: null, name: `${a.patient.firstName} ${a.patient.lastName}`, email: a.patient.email, phone: a.patient.phone, reason: 'Missed appointment' }); }
        return out;
      }
      case 'unpaid_deposit_followup': {
        const reqs = await tx.depositRequirement.findMany({ where: { tenantId, status: { in: ['required', 'requested', 'link_sent'] }, patientId: { not: null } }, select: { patientId: true, patient: { select: { firstName: true, lastName: true, email: true, phone: true } } }, take: 500 });
        const seen = new Set<string>();
        const out: AudienceCandidate[] = [];
        for (const r of reqs) { if (!r.patientId || seen.has(r.patientId)) continue; seen.add(r.patientId); out.push({ patientId: r.patientId, leadId: null, name: r.patient ? `${r.patient.firstName} ${r.patient.lastName}` : 'Patient', email: r.patient?.email ?? null, phone: r.patient?.phone ?? null, reason: 'Unpaid deposit' }); }
        return out;
      }
      case 'failed_payment_recovery': {
        const prs = await tx.paymentRequest.findMany({ where: { tenantId, status: { in: ['failed', 'expired'] }, patientId: { not: null } }, select: { patientId: true, patient: { select: { firstName: true, lastName: true, email: true, phone: true } } }, orderBy: { createdAt: 'desc' }, take: 500 });
        const seen = new Set<string>();
        const out: AudienceCandidate[] = [];
        for (const r of prs) { if (!r.patientId || seen.has(r.patientId)) continue; seen.add(r.patientId); out.push({ patientId: r.patientId, leadId: null, name: r.patient ? `${r.patient.firstName} ${r.patient.lastName}` : 'Patient', email: r.patient?.email ?? null, phone: r.patient?.phone ?? null, reason: 'Failed/expired payment' }); }
        return out;
      }
      case 'insurance_update_request': {
        // Select the latest decision by the complete business-time rank. UUID
        // order must never manufacture a winner: if active and inactive rows
        // tie on checkedAt + createdAt + updatedAt, bool_and fails closed and
        // excludes that patient until the ambiguity is reviewed.
        const rows = await tx.$queryRaw<Array<{
          patientId: string; firstName: string; lastName: string; email: string | null; phone: string | null;
        }>>`
          WITH ranked AS (
            SELECT e."patientId", e."coverageActive",
                   dense_rank() OVER (
                     PARTITION BY e."patientId"
                     ORDER BY e."checkedAt" DESC, e."createdAt" DESC, e."updatedAt" DESC
                   ) AS recency_rank
            FROM "EligibilityVerification" e
            WHERE e."tenantId" = ${tenantId}::uuid
          ), safely_inactive AS (
            SELECT "patientId"
            FROM ranked
            WHERE recency_rank = 1
            GROUP BY "patientId"
            HAVING bool_and("coverageActive" = false)
          )
          SELECT p.id AS "patientId", p."firstName", p."lastName", p.email, p.phone
          FROM safely_inactive s
          JOIN "Patient" p ON p."tenantId" = ${tenantId}::uuid AND p.id = s."patientId"
          ORDER BY p.id ASC
          LIMIT 500
        `;
        return rows.map(row => ({
          patientId: row.patientId, leadId: null, name: `${row.firstName} ${row.lastName}`,
          email: row.email, phone: row.phone, reason: 'Insurance needs update',
        }));
      }
      case 'appointment_request_followup': {
        const reqs = await tx.appointmentRequest.findMany({ where: { tenantId, status: { in: ['PENDING_REVIEW', 'MISSING_INFO'] } }, select: { id: true, patientId: true, leadId: true, collectedName: true, collectedPhone: true, collectedEmail: true, patient: { select: { firstName: true, lastName: true, email: true, phone: true } } }, take: 500 });
        return reqs.map(r => ({ patientId: r.patientId, leadId: r.leadId, name: r.patient ? `${r.patient.firstName} ${r.patient.lastName}` : (r.collectedName ?? 'Lead'), email: r.patient?.email ?? r.collectedEmail, phone: r.patient?.phone ?? r.collectedPhone, reason: 'Pending appointment request' }));
      }
      case 'review_request': {
        const appts = await tx.appointment.findMany({ where: { tenantId, status: 'COMPLETED', deletedAt: null }, select: { patientId: true, patient: { select: { firstName: true, lastName: true, email: true, phone: true } } }, orderBy: { startsAt: 'desc' }, take: 500 });
        const seen = new Set<string>();
        const out: AudienceCandidate[] = [];
        for (const a of appts) { if (seen.has(a.patientId)) continue; seen.add(a.patientId); out.push({ patientId: a.patientId, leadId: null, name: `${a.patient.firstName} ${a.patient.lastName}`, email: a.patient.email, phone: a.patient.phone, reason: 'Completed visit' }); }
        return out;
      }
      default:
        return [];
    }
  });
}

// Preview: deterministic counts after consent/suppression + contact gating.
export interface AudiencePreview { audienceType: AudienceType; channel: CommChannel; total: number; eligible: number; suppressed: number; missingContact: number; sample: Array<{ name: string; reason: string; destinationMasked: string | null }> }

export async function previewAudience(tenantId: string, audienceType: AudienceType, channel: CommChannel): Promise<AudiencePreview> {
  const candidates = await buildAudience(tenantId, audienceType);
  let eligible = 0, suppressed = 0, missingContact = 0;
  const sample: AudiencePreview['sample'] = [];
  const field = channelField(channel);
  for (const c of candidates) {
    const contact = field === 'email' ? c.email : c.phone;
    if (!contact) { missingContact++; continue; }
    if (await isSuppressed(tenantId, { patientId: c.patientId, leadId: c.leadId, destination: contact }, channel, 'marketing_campaign')) { suppressed++; continue; }
    eligible++;
    if (sample.length < 5) sample.push({ name: c.name, reason: c.reason, destinationMasked: maskDestination(contact) });
  }
  return { audienceType, channel, total: candidates.length, eligible, suppressed, missingContact, sample };
}

// --- Real open-slot detection (from existing appointment gaps) -------------
// Computes genuinely-open slots from existing bookings — NOT a fake count and
// NOT an automated booking engine. Uses a standard clinic window (09:00–17:00,
// 30-min slots) per branch over the next `days`, counting slots not overlapped
// by an active appointment. This is a recommendation input only.
const SLOT_MINUTES = 30;
const DAY_START_HOUR = 9;
const DAY_END_HOUR = 17;

export async function countOpenSlots(tenantId: string, days = 7): Promise<number> {
  const now = new Date();
  const horizon = new Date(now.getTime() + days * 86400000);
  const [branches, appts] = await Promise.all([
    db.branch.findMany({ where: { tenantId, active: true }, select: { id: true } }),
    db.appointment.findMany({ where: { tenantId, deletedAt: null, startsAt: { gte: now, lt: horizon }, status: { notIn: ['CANCELED', 'NO_SHOW', 'COMPLETED'] } }, select: { branchId: true, startsAt: true, endsAt: true } }),
  ]);
  const busyByBranch = new Map<string, Array<{ start: number; end: number }>>();
  for (const a of appts) {
    const arr = busyByBranch.get(a.branchId) ?? [];
    arr.push({ start: a.startsAt.getTime(), end: a.endsAt.getTime() });
    busyByBranch.set(a.branchId, arr);
  }
  let open = 0;
  for (const b of branches) {
    const busy = busyByBranch.get(b.id) ?? [];
    for (let d = 0; d < days; d++) {
      const day = new Date(now.getTime() + d * 86400000);
      for (let h = DAY_START_HOUR; h < DAY_END_HOUR; h++) {
        for (let m = 0; m < 60; m += SLOT_MINUTES) {
          const slotStart = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
          const slotEnd = slotStart + SLOT_MINUTES * 60000;
          if (slotStart < now.getTime()) continue;
          if (!busy.some(x => x.start < slotEnd && x.end > slotStart)) open++;
        }
      }
    }
  }
  return open;
}

// --- Rule-based message drafts (no LLM; no clinical advice) -----------------
export interface CampaignDraft { subject: string; body: string; channel: CommChannel; reason: string; draftSource: 'rule_based' | 'ai'; requiresApproval: true; warnings: string[]; sourceSummary: string }

const TEMPLATES: Record<string, { subject: string; body: string }> = {
  appointment_reminder: { subject: 'Appointment reminder', body: 'Hi {{firstName}}, this is a reminder of your upcoming appointment at {{clinicName}}. Reply or call us to confirm or reschedule.' },
  appointment_confirmation: { subject: 'Please confirm your appointment', body: 'Hi {{firstName}}, please confirm your upcoming appointment at {{clinicName}}. Reply or call us to confirm, or to reschedule if needed.' },
  no_show_recovery: { subject: 'We missed you', body: 'Hi {{firstName}}, we missed you at your recent appointment with {{clinicName}}. We’d love to help you rebook at a time that works for you.' },
  unpaid_deposit_followup: { subject: 'Complete your booking', body: 'Hi {{firstName}}, your appointment with {{clinicName}} has an outstanding deposit. You can complete payment using the secure link our team will share.' },
  failed_payment_recovery: { subject: 'Payment didn’t go through', body: 'Hi {{firstName}}, a recent payment for your visit with {{clinicName}} didn’t complete. Our team can share a fresh secure payment link whenever you’re ready.' },
  insurance_update_request: { subject: 'Update your insurance', body: 'Hi {{firstName}}, to keep your records current, please share your latest insurance information with {{clinicName}} before your next visit.' },
  inactive_patient_reactivation: { subject: 'We’d love to see you again', body: 'Hi {{firstName}}, it’s been a while since your last visit to {{clinicName}}. Reach out whenever you’d like to schedule a visit.' },
  missed_call_recovery: { subject: 'Sorry we missed your call', body: 'Hi {{firstName}}, we saw we missed your call to {{clinicName}}. Let us know how we can help or when you’d like to book.' },
  appointment_request_followup: { subject: 'Let’s finish booking', body: 'Hi {{firstName}}, thanks for your appointment request with {{clinicName}}. Our team will follow up to confirm the details.' },
  review_request: { subject: 'How was your visit?', body: 'Hi {{firstName}}, thank you for visiting {{clinicName}}. We’d appreciate your feedback when you have a moment.' },
  custom: { subject: 'A message from {{clinicName}}', body: 'Hi {{firstName}}, {{clinicName}} would like to get in touch.' },
};

export function generateDraft(campaignType: CampaignType, channel: CommChannel, audienceType: AudienceType): CampaignDraft {
  const tpl = TEMPLATES[campaignType] ?? TEMPLATES.custom;
  const warnings: string[] = [];
  if (STAFF_FACING_AUDIENCES.has(audienceType)) warnings.push('This audience is staff-facing; route to staff review rather than patient outreach.');
  warnings.push('Rule-based draft — review before approval. No clinical advice; do not add diagnosis or treatment instructions.');
  return {
    subject: tpl.subject, body: tpl.body, channel, reason: `${campaignType} via ${channel}`,
    draftSource: 'rule_based', requiresApproval: true, warnings,
    sourceSummary: `Generated from the ${campaignType} template for the ${audienceType} audience (rule-based, no PHI).`,
  };
}
