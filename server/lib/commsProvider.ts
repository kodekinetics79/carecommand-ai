import { env } from '../config/env';
import nodemailer from 'nodemailer';
import { providerConfig, providerConfigured } from './providerCredentials';
import { db } from './db';
import {
  channelStatus, hasAffirmativeNonVoiceOutreachAuthority, isSuppressed,
  toE164, isValidE164, isValidEmail, emailAdapter, type CommChannel,
} from './campaigns';
import { claimCampaignProviderSubmission, type CampaignSubmissionTicket } from './campaignIntegrity';

// ===========================================================================
// Real communications send abstraction. Dependency-free (raw HTTP, matching the
// Stripe/Stedi/Retell pattern). A message is marked "sent" ONLY when the
// provider call succeeds (or in an explicit dev mock). Never fakes delivery.
//   - sms: real Twilio Messages API (Basic auth).
//   - whatsapp: refused until templates and `whatsapp:` addressing exist.
//   - email: authenticated TLS SMTP or an HTTP email API (e.g. SendGrid).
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
  patientId?: string | null;
  leadId?: string | null;
  regulatedOutreach?: { purpose: string };
  /**
   * A durable, already-committed campaign submission claim (see
   * campaignIntegrity.claimCampaignProviderIntent). Its presence is what makes
   * a regulated live campaign send permissible at all, and it is claimed
   * exactly once immediately before provider I/O so a second attempt for the
   * same recipient is a no-op instead of a duplicate message.
   *
   * A caller with no fence (e.g. the per-lead CTA) simply omits it and stays
   * blocked on the live path, exactly as before.
   */
  campaignSubmission?: {
    campaignId: string;
    fenceKey: string;
    ticket: CampaignSubmissionTicket;
  };
}

type ConfirmationAuthorization = {
  tenantId: string;
  eventId: string;
  attemptNumber: number;
  source?: 'receptionist.appointment_confirmation' | 'appointment.reminder';
};

const AUTHORIZED_APPOINTMENT_NOTIFICATION_SOURCES = new Set([
  'receptionist.appointment_confirmation',
  'appointment.reminder',
]);

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); } finally { clearTimeout(timer); }
}

async function sendTwilio(toNumber: string, body: string): Promise<SendResult> {
  // Resolved through the credential vault first, environment second, so a key
  // rotated in the Control Tower is the key this message actually uses.
  const { values } = providerConfig('sms');
  const sid = values.accountSid ?? env.TWILIO_ACCOUNT_SID!;
  const auth = Buffer.from(`${sid}:${values.authToken ?? env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const form = new URLSearchParams({ To: toNumber, From: values.fromNumber ?? env.TWILIO_FROM_NUMBER!, Body: body });
  try {
    const res = await fetchWithTimeout(`${env.TWILIO_BASE_URL}/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
    });
    const payload = await res.json().catch(() => null) as { sid?: string; message?: string } | null;
    if (!res.ok || !payload?.sid) return { ok: false, status: 'failed', mode: 'live', failureReason: payload?.message ?? `twilio_error_${res.status}` };
    return { ok: true, status: 'sent', providerMessageId: payload.sid, mode: 'live' };
  } catch (error) {
    return { ok: false, status: 'failed', mode: 'live', failureReason: `transport_ambiguous:${error instanceof Error ? error.message : 'twilio_request_failed'}` };
  }
}

async function sendEmailHttp(to: string, subject: string, body: string, idempotencyKey?: string, timeoutMs = 8000): Promise<SendResult> {
  try {
    const { values } = providerConfig('email');
    const adapter = values.provider ?? env.EMAIL_HTTP_PROVIDER;
    const from = values.fromAddress ?? env.EMAIL_FROM_ADDRESS;
    const providerBody = adapter === 'sendgrid'
      ? { personalizations: [{ to: [{ email: to }] }], from: { email: from }, subject, content: [{ type: 'text/plain', value: body }] }
      : { to, from, subject, text: body };
    const res = await fetchWithTimeout(values.apiUrl ?? env.EMAIL_HTTP_API_URL!, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${values.apiKey ?? env.EMAIL_HTTP_API_KEY ?? ''}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(providerBody),
    }, timeoutMs);
    const payload = await res.json().catch(() => null) as { id?: string; messageId?: string; message?: string } | null;
    const id = adapter === 'sendgrid' ? res.headers.get('x-message-id') ?? 'sendgrid-accepted' : payload?.id ?? payload?.messageId;
    const accepted = adapter === 'sendgrid' ? res.status === 202 : res.ok && Boolean(id);
    if (!accepted || !id) return { ok: false, status: 'failed', mode: 'live', failureReason: payload?.message ?? `email_error_${res.status}` };
    return { ok: true, status: 'sent', providerMessageId: id, mode: 'live' };
  } catch (error) {
    return { ok: false, status: 'failed', mode: 'live', failureReason: `transport_ambiguous:${error instanceof Error ? error.message : 'email_request_failed'}` };
  }
}

export function smtpConnectionSettings(values: Record<string, string>, timeoutMs = 8_000) {
  const port = Number(values.smtpPort);
  if (!values.smtpHost || !Number.isInteger(port) || ![465, 587].includes(port)) {
    throw new Error('smtp_host_or_tls_port_invalid');
  }
  if (!values.username || !values.password) throw new Error('smtp_credentials_missing');
  return {
    host: values.smtpHost,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    auth: { user: values.username, pass: values.password },
    connectionTimeout: Math.min(4_000, timeoutMs),
    greetingTimeout: Math.min(4_000, timeoutMs),
    socketTimeout: timeoutMs,
  };
}

function smtpFailureReason(error: unknown): string {
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
  if (code === 'EAUTH') return 'smtp_auth_failed';
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS'].includes(code)) return 'smtp_connection_failed';
  return 'smtp_send_failed';
}

export async function verifySmtpConnection(values: Record<string, string>): Promise<void> {
  const transport = nodemailer.createTransport(smtpConnectionSettings(values));
  try { await transport.verify(); } finally { transport.close(); }
}

async function sendEmailSmtp(to: string, subject: string, body: string, idempotencyKey?: string, timeoutMs = 8_000): Promise<SendResult> {
  const { values } = providerConfig('email');
  let transport: ReturnType<typeof nodemailer.createTransport> | null = null;
  try {
    transport = nodemailer.createTransport(smtpConnectionSettings(values, timeoutMs));
    const info = await transport.sendMail({
      from: values.fromAddress,
      to,
      subject,
      text: body,
      headers: idempotencyKey ? { 'X-CareCommand-Idempotency-Key': idempotencyKey } : undefined,
    });
    if (!info.messageId) return { ok: false, status: 'failed', mode: 'live', failureReason: 'smtp_not_accepted' };
    return { ok: true, status: 'sent', providerMessageId: info.messageId, mode: 'live' };
  } catch (error) {
    return { ok: false, status: 'failed', mode: 'live', failureReason: smtpFailureReason(error) };
  } finally {
    transport?.close();
  }
}

async function sendEmail(to: string, subject: string, body: string, idempotencyKey?: string, timeoutMs = 8000): Promise<SendResult> {
  const { values } = providerConfig('email');
  return emailAdapter(values) === 'smtp'
    ? sendEmailSmtp(to, subject, body, idempotencyKey, timeoutMs)
    : sendEmailHttp(to, subject, body, idempotencyKey, timeoutMs);
}

/**
 * Send a transactional authentication email.
 *
 * Password recovery is not marketing and must not be blocked by outreach
 * consent or campaign suppression. Keeping this narrow function beside the
 * provider adapter makes that bypass explicit while still enforcing the same
 * configured-provider and destination validation used by all email delivery.
 */
export async function sendAuthenticationEmail(to: string, subject: string, body: string, idempotencyKey: string): Promise<SendResult> {
  if (!providerConfigured('email')) {
    return { ok: false, status: 'setup_required', mode: 'setup_required', failureReason: 'email_provider_not_configured' };
  }
  if (!isValidEmail(to)) {
    return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
  }
  // Keep the public recovery endpoint's response window bounded so provider
  // latency cannot become a practical account-existence oracle.
  return sendEmail(to.trim().toLowerCase(), subject, body, idempotencyKey, 2500);
}

// Send one message. `idempotencyKey` makes the dev-mock id deterministic so a
// retry produces the same providerMessageId. `context` (required) carries the
// tenant + recipient identity used by the consent/suppression gate below.
export async function sendMessage(channel: CommChannel, destination: string, subject: string, body: string, idempotencyKey: string, context: SendContext): Promise<SendResult> {
  const status = channelStatus(channel);
  if (status.setupRequired && channel !== 'whatsapp') return { ok: false, status: 'setup_required', mode: 'setup_required' };

  // ---- Shared suppression gate (runs for EVERY path, incl. the dev mock) ----
  // Honors CommunicationConsent / CampaignSuppression / ConsentEvent (patient or
  // lead identity) AND ReceptionistOptOut (destination, channel ALL) — the last
  // one is what makes an opt-out captured during an AI receptionist call suppress
  // SMS campaigns, CRM sends, and appointment-confirmation texts alike. Tenant-
  // scoped. When suppressed we return WITHOUT contacting any provider or minting
  // a (mock or live) providerMessageId.
  if (await isSuppressed(context.tenantId, { patientId: context.patientId ?? null, leadId: context.leadId ?? null, destination }, channel)) {
    return { ok: false, status: 'suppressed', mode: 'suppressed', failureReason: 'suppressed_or_opted_out' };
  }

  if (channel === 'whatsapp') return { ok: false, status: 'failed', mode: 'setup_required', failureReason: 'whatsapp_not_available' };

  // Dev/test mock delivery stays available for synthetic pilots. A real
  // non-voice campaign boundary is stricter: it requires exact versioned
  // authority AND a durable submission claim that linearizes the consent /
  // opt-out decision with the provider hand-off. A caller that arrives without
  // that fence still fails closed here, so no unfenced path can go live.
  const syntheticMock = status.mock && env.NODE_ENV !== 'production';
  if (context.regulatedOutreach && !syntheticMock && (channel === 'sms' || channel === 'email')) {
    const authorized = await hasAffirmativeNonVoiceOutreachAuthority(
      context.tenantId,
      { patientId: context.patientId, leadId: context.leadId },
      channel,
      context.regulatedOutreach.purpose,
    );
    if (!authorized) {
      return { ok: false, status: 'failed', mode: 'live', failureReason: 'affirmative_outreach_authority_required' };
    }
    // No fence, or a fence that was not claimed under a live tenant activation
    // → nothing is submitted. This is the same refusal the boundary has always
    // returned; it is now a real test of durable evidence rather than a literal.
    if (!context.campaignSubmission
      || context.campaignSubmission.ticket.submissionMode !== 'live'
      || !context.campaignSubmission.ticket.dispatchActivationId) {
      return { ok: false, status: 'failed', mode: 'live', failureReason: 'live_outreach_atomic_boundary_not_activated' };
    }
  }

  // Claim the submission exactly once, AFTER the suppression gate above and
  // BEFORE any provider request. The database transaction is short and never
  // spans the provider call.
  if (context.campaignSubmission) {
    const claim = await claimCampaignProviderSubmission({
      tenantId: context.tenantId,
      campaignId: context.campaignSubmission.campaignId,
      channel,
      destination,
      idempotencyKey,
      ticket: context.campaignSubmission.ticket,
      fenceKey: context.campaignSubmission.fenceKey,
    });
    if (!claim.claimed) {
      // An opt-out observed inside the claim transaction is a suppression, not
      // a failure: nothing was submitted and nothing should be retried.
      if (claim.reason === 'suppressed_at_submission') {
        return { ok: false, status: 'suppressed', mode: 'suppressed', failureReason: 'suppressed_or_opted_out' };
      }
      return {
        ok: false,
        status: 'failed',
        mode: syntheticMock ? 'mock_dev' : 'live',
        failureReason: `campaign_submission_not_claimed:${claim.reason}`,
      };
    }
  }

  return sendToConfiguredProvider(channel, destination, subject, body, idempotencyKey, status);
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
  const authorizedSource = authorization.source ?? 'receptionist.appointment_confirmation';
  if (!AUTHORIZED_APPOINTMENT_NOTIFICATION_SOURCES.has(authorizedSource)) {
    return { ok: false, status: 'failed', mode: 'configured_pending_provider', failureReason: 'appointment_notification_source_not_allowed' };
  }
  // Reminder activation is deliberately mock-only in this tranche. Even a
  // forged durable event cannot reach real provider I/O in production.
  if (authorizedSource === 'appointment.reminder') {
    const sms = channelStatus('sms');
    if (env.NODE_ENV === 'production' || channel !== 'sms' || !sms.mock || sms.provider !== 'twilio') {
      return { ok: false, status: 'setup_required', mode: 'setup_required', failureReason: 'appointment_reminder_real_egress_not_activated' };
    }
  }
  // Claim submission exactly once under the same event advisory lock used by
  // the outbox state machine. The provider request stays outside the database
  // transaction, but no concurrent worker can pass this boundary twice.
  const claimed = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-confirmation:${authorization.tenantId}:${authorization.eventId}`})::bigint)`;
    const intent = await tx.notificationDeliveryAttempt.findUnique({
      where: { tenantId_notificationEventId_attemptNumber_phase: {
        tenantId: authorization.tenantId,
        notificationEventId: authorization.eventId,
        attemptNumber: authorization.attemptNumber,
        phase: 'PROVIDER_INTENT',
      } },
      include: { notificationEvent: { include: {
        appointment: { select: { patient: { select: { phone: true, email: true } } } },
        appointmentCommunicationAction: { select: { id: true } },
        deliveryAttempts: {
          where: { attemptNumber: authorization.attemptNumber, phase: { in: ['SUBMISSION_CLAIM', 'RESULT', 'RECEIPT'] } },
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
      || event?.source !== authorizedSource
      || (authorizedSource === 'appointment.reminder' && !event.appointmentCommunicationAction)
      || event.status !== 'retrying' || event.attempts !== authorization.attemptNumber
      || event.deliveryAttempts.length !== 0
      || event.channel !== channel || event.idempotencyKey !== idempotencyKey || !destinationMatches) {
      return false;
    }
    await tx.notificationDeliveryAttempt.create({ data: {
      tenantId: authorization.tenantId,
      notificationEventId: authorization.eventId,
      attemptNumber: authorization.attemptNumber,
      phase: 'SUBMISSION_CLAIM',
      status: 'submission_claimed',
      completedAt: new Date(),
    } });
    return true;
  });
  if (!claimed) {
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

  if (channel === 'sms') {
    // E.164 destination gate — never dial the provider with a malformed number.
    const to = toE164(destination);
    if (!isValidE164(to)) return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
    return sendTwilio(to, body);
  }
  if (channel === 'email') {
    if (!isValidEmail(destination)) return { ok: false, status: 'failed', mode: 'live', failureReason: 'invalid_destination' };
    return sendEmail(destination.trim(), subject, body, idempotencyKey);
  }
  // voice campaign sending is not wired (Retell is used for receptionist calls).
  return { ok: false, status: 'pending', mode: 'configured_pending_provider' };
}
