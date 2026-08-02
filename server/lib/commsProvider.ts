import { env } from '../config/env';
import { db } from './db';
import {
  campaignDestinationFenceKey,
  campaignDestinationHash,
  campaignIsWithinQuietHours,
  campaignMessageContentHash,
  campaignIdentityTimezoneTx,
  campaignChannelBlockReason,
  channelStatus,
  effectiveCampaignQuietHours,
  isSuppressedInTransaction,
  toE164,
  isValidE164,
  isValidEmail,
  marketingSmsComplianceReason,
  setCampaignLockTimeout,
  type CommChannel, type CommunicationPurpose,
} from './campaigns';
import { runWithTenantContext } from './tenantContext';
import { campaignApprovalIsCurrent } from './campaignLifecycle';
import { runWithReviewWorkerContext } from './reviewDeliveryDb';
import type { Prisma } from '../generated/prisma/client';

// ===========================================================================
// Real communications send abstraction. Dependency-free (raw HTTP, matching the
// Stripe/Stedi/Retell pattern). A message is marked "sent" ONLY when the
// provider call succeeds (or in an explicit dev mock). Never fakes delivery.
//   - sms: real Twilio Messages API (Basic auth).
//   - email: governed HTTP email API only (no unused SMTP readiness path).
//   - whatsapp: unsupported until a governed template/addressing/opt-out adapter exists.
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
  authorizationAudit?: {
    actorUserId: string;
    action: string;
    resource: string;
    resourceId: string;
    requestId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    metadata?: Record<string, string | number | boolean | null>;
  };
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

export type CampaignProviderBoundaryTestStage =
  | 'claim_committed'
  | 'before_provider'
  | 'provider_returned_before_intent_result'
  | 'intent_result_committed';
let campaignProviderBoundaryTestHook: ((stage: CampaignProviderBoundaryTestStage) => Promise<void>) | null = null;
export function setCampaignProviderBoundaryTestHookForTests(
  hook: ((stage: CampaignProviderBoundaryTestStage) => Promise<void>) | null,
): void {
  campaignProviderBoundaryTestHook = hook;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); } finally { clearTimeout(timer); }
}

async function sendTwilio(toNumber: string, body: string, statusCallbackPath = '/v1/crm/webhooks/delivery/twilio'): Promise<SendResult> {
  const sid = env.TWILIO_ACCOUNT_SID!.trim();
  const auth = Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN!.trim()}`).toString('base64');
  const callback = new URL(statusCallbackPath, env.PUBLIC_API_URL!.trim()).toString();
  const form = new URLSearchParams({
    To: toNumber, From: env.TWILIO_FROM_NUMBER!.trim(), Body: body,
    StatusCallback: callback,
  });
  try {
    const res = await fetchWithTimeout(`${env.TWILIO_BASE_URL}/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
    });
    const payload = await res.json().catch(() => null) as { sid?: string } | null;
    if (!res.ok) return { ok: false, status: 'failed', mode: 'live', failureReason: `twilio_http_${res.status}` };
    if (!payload?.sid) return { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: 'twilio_acceptance_response_ambiguous' };
    // Provider acceptance is not delivery. The signed callback owns the final
    // sent/failed transition and sentAt timestamp.
    return { ok: false, status: 'pending', providerMessageId: payload.sid, mode: 'live' };
  } catch {
    return { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: 'twilio_network_outcome_ambiguous_manual_reconcile' };
  }
}

async function sendEmailHttp(to: string, subject: string, body: string): Promise<SendResult> {
  // Generic HTTP email API path (only used when EMAIL_HTTP_API_URL is configured).
  try {
    const res = await fetchWithTimeout(env.EMAIL_HTTP_API_URL!, {
      method: 'POST', headers: { Authorization: `Bearer ${env.EMAIL_HTTP_API_KEY ?? ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, from: env.EMAIL_FROM_ADDRESS, subject, text: body }),
    });
    const payload = await res.json().catch(() => null) as { id?: string; messageId?: string } | null;
    const id = payload?.id ?? payload?.messageId;
    if (!res.ok) return { ok: false, status: 'failed', mode: 'live', failureReason: `email_http_${res.status}` };
    if (!id) return { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: 'email_acceptance_response_ambiguous' };
    return { ok: false, status: 'pending', providerMessageId: id, mode: 'live' };
  } catch {
    return { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: 'email_network_outcome_ambiguous_manual_reconcile' };
  }
}

// Send one message. `idempotencyKey` makes the dev-mock id deterministic so a
// retry produces the same providerMessageId. `context` (required) carries the
// tenant + recipient identity used by the consent/suppression gate below.
export async function sendMessage(channel: CommChannel, destination: string, subject: string, body: string, idempotencyKey: string, context: SendContext): Promise<SendResult> {
  if (!context.purpose) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'communication_purpose_required' };
  // Global capability boundary: WhatsApp is not governed for any purpose yet.
  // This return must precede readiness checks, tenant reads, intent creation,
  // and provider I/O so operations/portal callers cannot bypass CRM policy.
  if (channel === 'whatsapp') return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'campaign_whatsapp_requires_template_addressing_and_opt_out_contract' };
  if (context.purpose === 'marketing_campaign' || context.purpose === 'crm_manual') {
    const channelBlock = campaignChannelBlockReason(channel);
    if (channelBlock) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: channelBlock };
    const complianceBlock = marketingSmsComplianceReason(body);
    if (complianceBlock) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: complianceBlock };
  }
  if (context.purpose === 'reputation_review_request') {
    return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'review_request_requires_durable_worker_authorization' };
  }
  const status = channelStatus(channel);
  if (status.setupRequired) return { ok: false, status: 'setup_required', mode: 'setup_required' };

  const destinationHash = campaignDestinationHash(destination, channel);
  const contentHash = campaignMessageContentHash(context.purpose, subject, body);
  const fenceKey = campaignDestinationFenceKey(context.tenantId, channel, destinationHash);
  const claim = await runWithTenantContext(context.tenantId, async tx => {
    await setCampaignLockTimeout(tx);
    let campaignId: string | null = null;
    if (context.purpose === 'marketing_campaign') {
      if (!context.campaignDeliveryId) return { ownsSubmission: false, intent: null, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'campaign_delivery_binding_required' } as const;
      const initialDelivery = await tx.campaignDelivery.findFirst({
        where: { id: context.campaignDeliveryId, tenantId: context.tenantId }, select: { campaignId: true },
      });
      if (!initialDelivery) return { ownsSubmission: false, intent: null, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'campaign_delivery_binding_invalid' } as const;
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
        && existing.campaignDeliveryId === (context.campaignDeliveryId ?? null)
        && existing.patientId === (context.patientId ?? null)
        && existing.leadId === (context.leadId ?? null);
      if (!bindingMatches || ['SUBMITTED', 'FAILED', 'SUPPRESSED', 'PENDING_PROVIDER'].includes(existing.state)) {
        return { ownsSubmission: false, intent: existing, idempotencyConflict: !bindingMatches, authorityInvalid: false, authorityReason: null } as const;
      }
    }

    if (campaignId) {
      const delivery = await tx.campaignDelivery.findFirst({
        where: { id: context.campaignDeliveryId!, tenantId: context.tenantId, campaignId },
        include: { campaign: true },
      });
      if (delivery) {
        await tx.$queryRaw`SELECT id FROM "CampaignDelivery" WHERE id=${delivery.id}::uuid FOR UPDATE`;
      }
      const exactDeliveryBinding = delivery
        && delivery.channel === channel
        && delivery.destinationHash === destinationHash
        && delivery.contentHash === contentHash
        && delivery.patientId === (context.patientId ?? null)
        && delivery.leadId === (context.leadId ?? null)
        && delivery.idempotencyKey === idempotencyKey
        && delivery.provider === status.provider
        && ['pending', 'setup_required'].includes(delivery.status);
      if (!exactDeliveryBinding) {
        return { ownsSubmission: false, intent: existing, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'campaign_delivery_binding_invalid' } as const;
      }
      if (!delivery || delivery.campaign.status !== 'ACTIVE' || !campaignApprovalIsCurrent(delivery.campaign)) {
        return { ownsSubmission: false, intent: existing, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'campaign_execution_authority_invalid' } as const;
      }
      const [{ databaseNow }] = await tx.$queryRaw<Array<{ databaseNow: Date }>>`SELECT clock_timestamp() AS "databaseNow"`;
      const timezone = await campaignIdentityTimezoneTx(tx, context.tenantId, {
        patientId: context.patientId, leadId: context.leadId,
      }, databaseNow);
      if (!timezone || campaignIsWithinQuietHours(effectiveCampaignQuietHours(delivery.campaign.quietHours), databaseNow, timezone)) {
        return { ownsSubmission: false, intent: existing, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'campaign_quiet_hours_or_timezone_invalid' } as const;
      }
    }
    if (existing) {
      return { ownsSubmission: false, intent: existing, idempotencyConflict: false, authorityInvalid: false, authorityReason: null } as const;
    }

    if ((context.purpose === 'marketing_campaign' || context.purpose === 'crm_manual')
      && (Number(Boolean(context.patientId)) + Number(Boolean(context.leadId))) !== 1) {
      return { ownsSubmission: false, intent: null, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'communication_identity_binding_required' } as const;
    }
    if (context.purpose === 'crm_manual' && !context.authorizationAudit) {
      return { ownsSubmission: false, intent: null, idempotencyConflict: false, authorityInvalid: true, authorityReason: 'manual_authorization_evidence_required' } as const;
    }

    const suppressed = await isSuppressedInTransaction(
      tx,
      context.tenantId,
      { patientId: context.patientId ?? null, leadId: context.leadId ?? null, destination },
      channel,
      context.purpose,
    );
    let intent = await tx.campaignProviderIntent.create({ data: {
      tenantId: context.tenantId,
      campaignDeliveryId: context.campaignDeliveryId ?? null,
      patientId: context.patientId ?? null,
      leadId: context.leadId ?? null,
      channel,
      destinationHash,
      purpose: context.purpose,
      contentHash,
      idempotencyKey,
      provider: status.provider,
      state: 'CLAIMED',
    } });
    if (suppressed) {
      intent = await tx.campaignProviderIntent.update({ where: { id: intent.id }, data: {
        state: 'SUPPRESSED', resultStatus: 'suppressed',
        failureReason: 'suppressed_or_opted_out', completedAt: new Date(),
      } });
    }
    if (context.authorizationAudit) {
      await tx.auditEvent.create({ data: {
        tenantId: context.tenantId,
        actorUserId: context.authorizationAudit.actorUserId,
        action: context.authorizationAudit.action,
        resource: context.authorizationAudit.resource,
        resourceId: context.authorizationAudit.resourceId,
        requestId: context.authorizationAudit.requestId ?? null,
        ipAddress: context.authorizationAudit.ipAddress ?? null,
        userAgent: context.authorizationAudit.userAgent ?? null,
        metadata: context.authorizationAudit.metadata ?? {},
      } });
    }
    return { ownsSubmission: !suppressed, intent, idempotencyConflict: false, authorityInvalid: false, authorityReason: null } as const;
  });

  if (!claim.ownsSubmission) {
    if (claim.authorityInvalid || !claim.intent) {
      const reason = claim.authorityReason ?? 'campaign_execution_authority_invalid';
      return reason === 'campaign_quiet_hours_or_timezone_invalid'
        ? { ok: false, status: 'pending', mode: 'configured_pending_provider', failureReason: reason }
        : { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: reason };
    }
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
  await campaignProviderBoundaryTestHook?.('claim_committed');
  await campaignProviderBoundaryTestHook?.('before_provider');
  const result = await sendToConfiguredProvider(channel, destination, subject, body, idempotencyKey, status);
  await campaignProviderBoundaryTestHook?.('provider_returned_before_intent_result');
  const intentState = result.status === 'sent' || (result.status === 'pending' && result.providerMessageId) ? 'SUBMITTED'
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
  await campaignProviderBoundaryTestHook?.('intent_result_committed');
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
  statusCallbackPath?: string,
): Promise<SendResult> {

  // Explicit dev mock (credentials starting with "mock", non-production only).
  if (status.mock && env.NODE_ENV !== 'production') {
    return { ok: true, status: 'sent', providerMessageId: `mock_${idempotencyKey.slice(0, 40)}`, mode: 'mock_dev' };
  }

  if (channel === 'sms') {
    // E.164 destination gate — never dial the provider with a malformed number.
    const to = toE164(destination);
    if (!isValidE164(to)) return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
    return sendTwilio(to, body, statusCallbackPath);
  }
  if (channel === 'email') {
    if (!env.EMAIL_HTTP_API_URL) return { ok: false, status: 'pending', mode: 'configured_pending_provider' };
    if (!isValidEmail(destination)) return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
    return sendEmailHttp(destination.trim(), subject, body);
  }
  // voice campaign sending is not wired (Retell is used for receptionist calls).
  return { ok: false, status: 'pending', mode: 'configured_pending_provider' };
}

/**
 * Provider-only boundary for a database-authorized review-request attempt.
 * The caller must first commit the exact CampaignProviderIntent through
 * app_claim_review_request_provider_attempt; this function does not perform
 * consent or suppression itself and is intentionally not used by HTTP routes.
 */
export async function sendAuthorizedReviewRequestAttempt(
  channel: 'sms',
  destination: string,
  subject: string,
  body: string,
  attemptKey: string,
  authorization: { tenantId: string; intentId: string; attemptId: string },
  statusCallbackPath?: string,
  authorizationTx?: Prisma.TransactionClient,
): Promise<SendResult> {
  if ((channel as string) !== 'sms') {
    return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'review_request_sms_only' };
  }
  const validate = async (tx: Prisma.TransactionClient) => {
    const rows = await tx.$queryRaw<Array<{ channel: string; phone: string | null; email: string | null; message: string }>>`
      SELECT i.channel,p.phone,p.email,r.message
      FROM "CampaignProviderIntent" a
      JOIN "ReviewRequestDeliveryIntent" i ON i."tenantId"=a."tenantId" AND i.id=a."reviewRequestDeliveryIntentId"
      JOIN "ReviewRequest" r ON r."tenantId"=i."tenantId" AND r.id=i."reviewRequestId"
      JOIN "Patient" p ON p."tenantId"=i."tenantId" AND p.id=i."patientId"
      WHERE a."tenantId"=${authorization.tenantId}::uuid AND a.id=${authorization.attemptId}::uuid
        AND i.id=${authorization.intentId}::uuid AND a.state='CLAIMED' AND i.state='CLAIMED'
        AND a."idempotencyKey"=${attemptKey} LIMIT 1`;
    const exact = rows[0];
    if (!exact || exact.channel !== channel || exact.message !== body || subject !== 'How was your visit?') return false;
    const ownedDestination = channel === 'sms' ? exact.phone : exact.email;
    return exact.channel === 'sms' && toE164(ownedDestination ?? '') === toE164(destination);
  };
  const authorized = authorizationTx
    ? await validate(authorizationTx)
    : await runWithReviewWorkerContext(authorization.tenantId, validate);
  if (!authorized) return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'durable_authorization_invalid' };
  const status = channelStatus(channel);
  if (status.setupRequired) return { ok: false, status: 'setup_required', mode: 'setup_required' };
  return sendToConfiguredProvider(channel, destination, subject, body, attemptKey, status, statusCallbackPath);
}
