import { createHmac } from 'node:crypto';
import { env } from '../config/env';
import { canonicalCampaignDestination } from './campaigns';
import { sendAuthorizedReviewRequestAttempt } from './commsProvider';
import { runWithReviewWorkerContext } from './reviewDeliveryDb';

const secret = () => env.JOB_ENVELOPE_SECRET ?? env.JWT_REFRESH_SECRET;
const digest = (domain: string, ...parts: string[]) => createHmac('sha256', secret())
  .update(`carecommand:${domain}:v1\0${parts.join('\0')}`).digest('hex');

export function reviewRequestDestinationDigest(tenantId: string, channel: 'sms' | 'email', destination: string): string {
  return digest('review-request-destination', tenantId, channel, canonicalCampaignDestination(destination, channel));
}

export function reviewRequestContentDigest(tenantId: string, subject: string, body: string): string {
  return digest('review-request-content', tenantId, subject, body);
}

export function reviewRequestQueueDigest(tenantId: string, requestId: string, callerKey: string): string {
  return digest('review-request-queue-idempotency', tenantId, requestId, callerKey);
}

export function reviewRequestCallbackPayloadDigest(payload: Buffer): string {
  return createHmac('sha256', secret()).update('carecommand:review-request-callback:v1\0').update(payload).digest('hex');
}

function attemptDigest(tenantId: string, intentId: string, attemptCount: number): string {
  return digest('review-request-provider-attempt', tenantId, intentId, String(attemptCount));
}

export const REVIEW_REQUEST_SUBJECT = 'How was your visit?';

type PendingIntent = {
  id: string;
  tenantId: string;
  patientId: string;
  channel: string;
  provider: string;
  destinationHash: string;
  contentHash: string;
  attemptCount: number;
  message: string;
  phone: string | null;
  email: string | null;
};

function safeFailureCode(reason?: string): string {
  if (reason === 'invalid_destination') return 'INVALID_DESTINATION';
  if (reason === 'provider_not_configured') return 'PROVIDER_NOT_CONFIGURED';
  return 'PROVIDER_REJECTED';
}

export async function processReviewRequestDeliveryIntent(tenantId: string, intentId: string): Promise<string> {
  const row = await runWithReviewWorkerContext(tenantId, async tx => {
    const rows = await tx.$queryRaw<PendingIntent[]>`
      SELECT i.id,i."tenantId",i."patientId",i.channel,i.provider,i."destinationHash",i."contentHash",i."attemptCount",
        r.message,p.phone,p.email
      FROM "ReviewRequestDeliveryIntent" i
      JOIN "ReviewRequest" r ON r."tenantId"=i."tenantId" AND r.id=i."reviewRequestId"
      JOIN "Patient" p ON p."tenantId"=i."tenantId" AND p.id=i."patientId"
      WHERE i."tenantId"=${tenantId}::uuid AND i.id=${intentId}::uuid AND p."deletedAt" IS NULL
      LIMIT 1`;
    const candidate = rows[0];
    if (!candidate) return null;
    if (candidate.channel !== 'sms') {
      await tx.$queryRaw`SELECT app_dead_letter_review_request_preflight(${tenantId}::uuid,${intentId}::uuid,'UNSUPPORTED_CHANNEL'::text)`;
      return null;
    }
    const channel = 'sms' as const;
    const destination = candidate.phone;
    if (!destination) return null;
    let canonical: string;
    let destinationHash: string;
    let contentHash: string;
    try {
      canonical = canonicalCampaignDestination(destination, channel);
      destinationHash = reviewRequestDestinationDigest(tenantId, channel, destination);
      contentHash = reviewRequestContentDigest(tenantId, REVIEW_REQUEST_SUBJECT, candidate.message);
    } catch {
      await tx.$queryRaw`SELECT app_dead_letter_review_request_preflight(${tenantId}::uuid,${intentId}::uuid,'INVALID_DESTINATION'::text)`;
      return null;
    }
    if (destinationHash !== candidate.destinationHash || contentHash !== candidate.contentHash) {
      await tx.$queryRaw`SELECT app_dead_letter_review_request_preflight(${tenantId}::uuid,${intentId}::uuid,'AUTHORIZATION_BINDING_INVALID'::text)`;
      return null;
    }
    // Bound direct PostgreSQL advisory/row-lock contention independently of
    // Prisma's client-side interactive transaction timer. A timeout rolls this
    // whole claim/attempt transaction back; a durably committed CLAIM remains
    // non-dispatchable and is reconciled to DLQ rather than resent.
    await tx.$executeRaw`SET LOCAL lock_timeout='2s'`;
    await tx.$executeRaw`SET LOCAL statement_timeout='8s'`;
    const claimed = await tx.$queryRaw<Array<{ id: string | null }>>`
      SELECT app_claim_review_request_delivery(${tenantId}::uuid,${intentId}::uuid,${canonical}::text,
        ${destinationHash}::text,${contentHash}::text) AS id`;
    if (!claimed[0]?.id) return null;
    const attemptKey = attemptDigest(tenantId, intentId, candidate.attemptCount + 1);
    const attempt = await tx.$queryRaw<Array<{ id: string | null }>>`
      SELECT app_claim_review_request_provider_attempt(${tenantId}::uuid,${intentId}::uuid,${attemptKey}::text) AS id`;
    if (!attempt[0]?.id) throw new Error('review_request_attempt_claim_failed');
    return { ...candidate, channel, destination, attemptKey, attemptId: attempt[0].id };
  });
  if (!row) return 'stale_or_suppressed';

  return runWithReviewWorkerContext(tenantId, async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout='2s'`;
    await tx.$executeRaw`SET LOCAL statement_timeout='10s'`;
    await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout='15s'`;
    const finalAuthorization = await tx.$queryRaw<Array<{ authorized: boolean }>>`
      SELECT app_authorize_review_request_provider_io(${tenantId}::uuid,${intentId}::uuid,${row.attemptId}::uuid,
        ${canonicalCampaignDestination(row.destination, 'sms')}::text,${row.destinationHash}::text,
        ${row.contentHash}::text) AS authorized`;
    if (!finalAuthorization[0]?.authorized) {
      const suppressed = await tx.$queryRaw<Array<{ state: string }>>`
        SELECT app_complete_review_request_attempt(${tenantId}::uuid,${intentId}::uuid,${row.attemptId}::uuid,
          'suppressed'::text,NULL::text,'SUPPRESSED'::text) AS state`;
      return suppressed[0]?.state ?? 'stale';
    }
    // This provider call runs while the final-authorization transaction holds
    // the same destination advisory fence used by every revocation writer.
    // The earlier CLAIMED commit remains durable if this transaction crashes,
    // so recovery dead-letters the ambiguous outcome instead of resending.
    const callbackPath = `/v1/crm/webhooks/delivery/twilio?tenantId=${encodeURIComponent(tenantId)}&reviewIntentId=${encodeURIComponent(intentId)}`;
    const result = await sendAuthorizedReviewRequestAttempt(
      'sms', row.destination, REVIEW_REQUEST_SUBJECT, row.message, row.attemptKey,
      { tenantId, intentId, attemptId: row.attemptId }, callbackPath, tx,
    );
    const submitted = Boolean(result.providerMessageId) && (result.status === 'sent' || result.status === 'pending');
    const ambiguous = result.status === 'pending' && !result.providerMessageId;
    const outcome = submitted ? 'submitted' : ambiguous ? 'ambiguous' : result.status === 'suppressed' ? 'suppressed' : 'definite_failure';
    const failureCode = submitted ? null : ambiguous ? 'AMBIGUOUS_PROVIDER_OUTCOME'
      : result.status === 'suppressed' ? 'SUPPRESSED' : safeFailureCode(result.failureReason);
    const completed = await tx.$queryRaw<Array<{ state: string }>>`
      SELECT app_complete_review_request_attempt(${tenantId}::uuid,${intentId}::uuid,${row.attemptId}::uuid,
        ${outcome}::text,${result.providerMessageId ?? null}::text,${failureCode}::text) AS state`;
    return completed[0]?.state ?? 'stale';
  });
}

export async function dispatchDueReviewRequests(tenantId: string, limit = 25): Promise<number> {
  await runWithReviewWorkerContext(tenantId, tx => tx.$queryRaw`
    SELECT app_reconcile_stale_review_request_claims(${tenantId}::uuid)
  `);
  const ids = await runWithReviewWorkerContext(tenantId, tx => tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "ReviewRequestDeliveryIntent"
    WHERE "tenantId"=${tenantId}::uuid AND state IN ('QUEUED','RETRY_PENDING') AND "nextAttemptAt"<=clock_timestamp()
    ORDER BY "nextAttemptAt",id LIMIT ${limit}`,
  );
  for (const row of ids) {
    try {
      await processReviewRequestDeliveryIntent(tenantId, row.id);
    } catch {
      // A crash or thrown provider boundary after CLAIM is outcome-ambiguous.
      // Do not resend here; the DB-clock stale-claim pass dead-letters it for
      // staff reconciliation while this loop continues with later intents.
    }
  }
  return ids.length;
}
