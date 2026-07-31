import { createHash } from 'node:crypto';
import { env } from '../config/env';
import { db } from './db';
import {
  campaignDestinationFenceKey,
  campaignDestinationHash,
  campaignChannelBlockReason,
  channelStatus,
  isSuppressedInTransaction,
  toE164,
  isValidE164,
  isValidEmail,
  marketingSmsComplianceReason,
  type CommChannel, type CommunicationPurpose,
} from './campaigns';
import { runWithTenantContext } from './tenantContext';
import { campaignApprovalIsCurrent } from './campaignLifecycle';

// ===========================================================================
// Real communications send abstraction. Dependency-free (raw HTTP, matching the
// Stripe/Stedi/Retell pattern). A message is marked "sent" ONLY when the
// provider call succeeds (or in an explicit dev mock). Never fakes delivery.
//   - sms / whatsapp: real Twilio Messages API (Basic auth).
//   - email: optional HTTP email API (e.g. SendGrid); else pending (no SMTP dep).
//   - voice: pending (reuses Retell config for status; campaign voice not wired).
//
// Every send passes through ONE consent/suppression + destination gate before a
// provider is ever contacted (see sendMessage). This is the single choke point
// that makes suppression (campaign, CRM, and AI-receptionist opt-outs) apply to
// every outbound path, and rejects a malformed destination before we dial it.
// ===========================================================================

export type SendMode = 'mock_dev' | 'live' | 'configured_pending_provider' | 'setup_required' | 'suppressed';
export interface SendResult { ok: boolean; status: 'sent' | 'pending' | 'failed' | 'setup_required' | 'suppressed'; providerMessageId?: string; mode: SendMode; failureReason?: string }

// Who a message is for, so the send-time gate can resolve suppression. tenantId
// is required — a send with no tenant can never be safely consent-checked, and
// making it required forces every call site to be explicit (fail-closed).
export interface SendContext {
  tenantId: string;
  purpose: CommunicationPurpose;
  patientId?: string | null;
  leadId?: string | null;
  campaignDeliveryId?: string | null;
}

type ConfirmationAuthorization = {
  tenantId: string;
  eventId: string;
  attemptNumber: number;
};

let beforeMarketingCampaignLockHook: (() => Promise<void>) | null = null;
export function setMarketingIntentBoundaryTestHookForTests(hook: (() => Promise<void>) | null): void {
  beforeMarketingCampaignLockHook = hook;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); } finally { clearTimeout(timer); }
}

async function sendTwilio(toNumber: string, body: string): Promise<SendResult> {
  const sid = env.TWILIO_ACCOUNT_SID!;
  const auth = Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const form = new URLSearchParams({ To: toNumber, From: env.TWILIO_FROM_NUMBER!, Body: body });
  try {
    const res = await fetchWithTimeout(`${env.TWILIO_BASE_URL}/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
    });
    const payload = await res.json().catch(() => null) as { sid?: string; message?: string } | null;
    if (!res.ok || !payload?.sid) return { ok: false, status: 'failed', mode: 'live', failureReason: payload?.message ?? `twilio_error_${res.status}` };
    return { ok: true, status: 'sent', providerMessageId: payload.sid, mode: 'live' };
  } catch (error) {
    return { ok: false, status: 'failed', mode: 'live', failureReason: error instanceof Error ? error.message : 'twilio_request_failed' };
  }
}

async function sendEmailHttp(to: string, subject: string, body: string): Promise<SendResult> {
  // Generic HTTP email API path (only used when EMAIL_HTTP_API_URL is configured).
  try {
    const res = await fetchWithTimeout(env.EMAIL_HTTP_API_URL!, {
      method: 'POST', headers: { Authorization: `Bearer ${env.EMAIL_HTTP_API_KEY ?? ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, from: env.EMAIL_FROM_ADDRESS, subject, text: body }),
    });
    const payload = await res.json().catch(() => null) as { id?: string; messageId?: string; message?: string } | null;
    const id = payload?.id ?? payload?.messageId;
    if (!res.ok || !id) return { ok: false, status: 'failed', mode: 'live', failureReason: payload?.message ?? `email_error_${res.status}` };
    return { ok: true, status: 'sent', providerMessageId: id, mode: 'live' };
  } catch (error) {
    return { ok: false, status: 'failed', mode: 'live', failureReason: error instanceof Error ? error.message : 'email_request_failed' };
  }
}

// Send one message. `idempotencyKey` makes the dev-mock id deterministic so a
// retry produces the same providerMessageId. `context` (required) carries the
// tenant + recipient identity used by the consent/suppression gate below.
export async function sendMessage(channel: CommChannel, destination: string, subject: string, body: string, idempotencyKey: string, context: SendContext): Promise<SendResult> {
  if (!context.purpose) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'communication_purpose_required' };
  if (context.purpose === 'marketing_campaign' || context.purpose === 'crm_manual') {
    const channelBlock = campaignChannelBlockReason(channel);
    if (channelBlock) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: channelBlock };
    const complianceBlock = marketingSmsComplianceReason(body);
    if (complianceBlock) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: complianceBlock };
  }
  const status = channelStatus(channel);
  if (status.setupRequired) return { ok: false, status: 'setup_required', mode: 'setup_required' };

  const destinationHash = campaignDestinationHash(destination, channel);
  const contentHash = createHash('sha256').update(`${context.purpose}\n${subject}\n${body}`).digest('hex');
  const fenceKey = campaignDestinationFenceKey(context.tenantId, channel, destinationHash);
  const claim = await runWithTenantContext(context.tenantId, async tx => {
    let campaignId: string | null = null;
    if (context.purpose === 'marketing_campaign') {
      if (!context.campaignDeliveryId) return { ownsSubmission: false, intent: null, idempotencyConflict: false, authorityInvalid: true } as const;
      const initialDelivery = await tx.campaignDelivery.findFirst({
        where: { id: context.campaignDeliveryId, tenantId: context.tenantId }, select: { campaignId: true },
      });
      if (!initialDelivery) return { ownsSubmission: false, intent: null, idempotencyConflict: false, authorityInvalid: true } as const;
      campaignId = initialDelivery.campaignId;
      if (beforeMarketingCampaignLockHook) await beforeMarketingCampaignLockHook();
      // Global order for campaign sends: campaign authority, then destination
      // STOP fence. Pause/cancel takes only the first; inbound STOP takes only
      // the second, so there is no lock inversion.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + campaignId}, 0))`;
    }
    // STOP and send-intent transactions take the same lock. STOP-before-intent
    // therefore returns suppressed with zero provider calls; intent-before-STOP
    // owns exactly one provider submission attempt.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${fenceKey}, 0))`;
    const existing = await tx.campaignProviderIntent.findUnique({
      where: { tenantId_idempotencyKey: { tenantId: context.tenantId, idempotencyKey } },
    });
    if (existing) {
      const bindingMatches = existing.channel === channel
        && existing.destinationHash === destinationHash
        && existing.purpose === context.purpose
        && existing.contentHash === contentHash
        && existing.campaignDeliveryId === (context.campaignDeliveryId ?? null);
      if (!bindingMatches || ['SUBMITTED', 'FAILED', 'SUPPRESSED', 'PENDING_PROVIDER'].includes(existing.state)) {
        return { ownsSubmission: false, intent: existing, idempotencyConflict: !bindingMatches, authorityInvalid: false } as const;
      }
    }

    if (campaignId) {
      const delivery = await tx.campaignDelivery.findFirst({
        where: { id: context.campaignDeliveryId!, tenantId: context.tenantId, campaignId },
        include: { campaign: true },
      });
      if (!delivery || delivery.campaign.status !== 'ACTIVE' || !campaignApprovalIsCurrent(delivery.campaign)) {
        return { ownsSubmission: false, intent: existing, idempotencyConflict: false, authorityInvalid: true } as const;
      }
    }
    if (existing) {
      return { ownsSubmission: false, intent: existing, idempotencyConflict: false, authorityInvalid: false } as const;
    }

    const suppressed = await isSuppressedInTransaction(
      tx,
      context.tenantId,
      { patientId: context.patientId ?? null, leadId: context.leadId ?? null, destination },
      channel,
      context.purpose,
    );
    const intent = await tx.campaignProviderIntent.create({ data: {
      tenantId: context.tenantId,
      campaignDeliveryId: context.campaignDeliveryId ?? null,
      channel,
      destinationHash,
      purpose: context.purpose,
      contentHash,
      idempotencyKey,
      provider: status.provider,
      state: suppressed ? 'SUPPRESSED' : 'CLAIMED',
      resultStatus: suppressed ? 'suppressed' : null,
      failureReason: suppressed ? 'suppressed_or_opted_out' : null,
      completedAt: suppressed ? new Date() : null,
    } });
    return { ownsSubmission: !suppressed, intent, idempotencyConflict: false, authorityInvalid: false } as const;
  });

  if (!claim.ownsSubmission) {
    if (claim.authorityInvalid || !claim.intent) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'campaign_execution_authority_invalid' };
    if (claim.idempotencyConflict) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'idempotency_conflict' };
    const intent = claim.intent;
    if (intent.state === 'SUPPRESSED') return { ok: false, status: 'suppressed', mode: 'suppressed', failureReason: intent.failureReason ?? 'suppressed_or_opted_out' };
    if (intent.state === 'SUBMITTED') {
      const resultStatus = intent.resultStatus === 'pending' ? 'pending' : 'sent';
      return {
        ok: resultStatus === 'sent', status: resultStatus,
        mode: intent.providerMessageId?.startsWith('mock_') ? 'mock_dev' : resultStatus === 'sent' ? 'live' : 'configured_pending_provider',
        providerMessageId: intent.providerMessageId ?? undefined,
      };
    }
    if (intent.state === 'FAILED') return { ok: false, status: 'failed', mode: 'live', failureReason: intent.failureReason ?? 'provider_submission_failed' };
    if (intent.state === 'PENDING_PROVIDER') return { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: intent.failureReason ?? undefined };
    // A committed CLAIMED intent may be in flight or may have crashed at an
    // ambiguous boundary. Never issue a second provider call automatically.
    return { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: 'provider_submission_in_progress_or_ambiguous' };
  }

  // The provider call is deliberately outside the transaction/lock.
  const result = await sendToConfiguredProvider(channel, destination, subject, body, idempotencyKey, status);
  const intentState = result.status === 'sent' ? 'SUBMITTED'
    : result.status === 'pending' ? 'PENDING_PROVIDER'
      : result.status === 'suppressed' ? 'SUPPRESSED' : 'FAILED';
  await runWithTenantContext(context.tenantId, tx => tx.campaignProviderIntent.update({
    where: { id: claim.intent.id },
    data: {
      state: intentState,
      resultStatus: result.status,
      providerMessageId: result.providerMessageId ?? null,
      failureReason: result.failureReason?.slice(0, 500) ?? null,
      submittedAt: result.mode === 'live' || result.mode === 'mock_dev' ? new Date() : null,
      completedAt: result.status === 'pending' ? null : new Date(),
    },
  }));
  return result;
}

/**
 * The only suppression-free send path. It is limited to a currently leased
 * appointment-confirmation attempt with an exact committed PROVIDER_INTENT and
 * the destination owned by that event's patient. Suppression was linearized by
 * the database transaction that appended that intent; a later opt-out applies
 * to future attempts and must not rewrite this already-authorized boundary.
 */
export async function sendAuthorizedAppointmentConfirmation(
  channel: 'sms' | 'email',
  destination: string,
  subject: string,
  body: string,
  idempotencyKey: string,
  authorization: ConfirmationAuthorization,
): Promise<SendResult> {
  const intent = await db.notificationDeliveryAttempt.findUnique({
    where: { tenantId_notificationEventId_attemptNumber_phase: {
      tenantId: authorization.tenantId,
      notificationEventId: authorization.eventId,
      attemptNumber: authorization.attemptNumber,
      phase: 'PROVIDER_INTENT',
    } },
    include: { notificationEvent: { include: {
      appointment: { select: { patient: { select: { phone: true, email: true } } } },
      deliveryAttempts: {
        where: { attemptNumber: authorization.attemptNumber, phase: { in: ['RESULT', 'RECEIPT'] } },
        select: { id: true },
      },
    } } },
  });
  const event = intent?.notificationEvent;
  const expectedDestination = channel === 'sms' ? event?.appointment?.patient.phone : event?.appointment?.patient.email;
  const destinationMatches = channel === 'sms'
    ? toE164(expectedDestination ?? '') === toE164(destination)
    : (expectedDestination ?? '').trim().toLowerCase() === destination.trim().toLowerCase();
  if (!intent || intent.status !== 'provider_intent_committed' || !intent.completedAt
    || event?.source !== 'receptionist.appointment_confirmation'
    || event.status !== 'retrying' || event.attempts !== authorization.attemptNumber
    || event?.deliveryAttempts.length !== 0
    || event.channel !== channel || event.idempotencyKey !== idempotencyKey || !destinationMatches) {
    return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'durable_authorization_invalid' };
  }
  const status = channelStatus(channel);
  if (status.setupRequired) return { ok: false, status: 'setup_required', mode: 'setup_required' };
  return sendToConfiguredProvider(channel, destination, subject, body, idempotencyKey, status);
}

async function sendToConfiguredProvider(
  channel: CommChannel,
  destination: string,
  subject: string,
  body: string,
  idempotencyKey: string,
  status: ReturnType<typeof channelStatus>,
): Promise<SendResult> {

  // Explicit dev mock (credentials starting with "mock", non-production only).
  if (status.mock && env.NODE_ENV !== 'production') {
    return { ok: true, status: 'sent', providerMessageId: `mock_${idempotencyKey.slice(0, 40)}`, mode: 'mock_dev' };
  }

  if (channel === 'sms' || channel === 'whatsapp') {
    // E.164 destination gate — never dial the provider with a malformed number.
    const to = toE164(destination);
    if (!isValidE164(to)) return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
    return sendTwilio(to, body);
  }
  if (channel === 'email') {
    if (!env.EMAIL_HTTP_API_URL) return { ok: false, status: 'pending', mode: 'configured_pending_provider' };
    if (!isValidEmail(destination)) return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
    return sendEmailHttp(destination.trim(), subject, body);
  }
  // voice campaign sending is not wired (Retell is used for receptionist calls).
  return { ok: false, status: 'pending', mode: 'configured_pending_provider' };
}
