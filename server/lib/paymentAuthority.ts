import type { Prisma } from '../generated/prisma/client';
import { env } from '../config/env';
import { db } from './db';
import { resolveActiveJobTenantIds } from './jobTenantResolver';
import { captureException } from './observability';
import { runWithJobTenantContext } from './tenantContext';
import {
  acquireAppointmentPaymentAuthorityFence,
  appointmentCanHoldPaymentAuthority,
  lockAppointmentPaymentState,
} from './appointmentPaymentAuthorityFence';

const PROCESSING_LEASE_MS = 5 * 60_000;
const RETRY_DELAY_MS = 60_000;
export const PAYMENT_AUTHORITY_MAX_ATTEMPTS = 10;

export type AppointmentPaymentProviderOutcome = {
  currency: string;
  status: string;
  providerMode: string;
  providerReference?: string;
  paymentUrl?: string;
};

type RevocationInput = {
  tenantId: string;
  appointmentId: string;
  actorUserId?: string | null;
  requestId?: string;
  reason: 'appointment_cancelled' | 'appointment_rescheduled' | 'deposit_policy_changed';
};

function providerFor(row: { providerReference: string | null; paymentProviderConnection: { providerKey: string } | null; mode: string }): string {
  if (row.paymentProviderConnection?.providerKey) return row.paymentProviderConnection.providerKey;
  if (row.providerReference?.startsWith('plink_') || row.providerReference?.startsWith('cs_') || row.providerReference?.startsWith('pi_')) return 'stripe';
  return row.mode === 'mock' ? 'mock' : 'unknown';
}

/**
 * Revoke every unsettled local checkout capability and enqueue exactly one
 * durable provider operation in the caller's appointment transaction.
 */
export async function revokeAppointmentPaymentAuthorityTx(
  tx: Prisma.TransactionClient,
  input: RevocationInput,
): Promise<{ revoked: number; intentIds: string[] }> {
  await acquireAppointmentPaymentAuthorityFence(tx, input.tenantId, input.appointmentId);
  const requests = await tx.paymentRequest.findMany({
    where: {
      tenantId: input.tenantId,
      appointmentId: input.appointmentId,
      OR: [
        { paymentUrl: { not: null } },
        { publicToken: { not: null } },
        { paymentAuthorityIntents: { none: { operation: 'deactivate' } } },
      ],
    },
    include: { paymentProviderConnection: { select: { providerKey: true } } },
  });
  const intentIds: string[] = [];
  let revoked = 0;
  for (const payment of requests) {
    const settled = ['collected', 'paid', 'refunded'].includes(payment.status);
    const changed = await tx.paymentRequest.updateMany({
      where: {
        id: payment.id,
        tenantId: input.tenantId,
        OR: [
          { paymentUrl: { not: null } },
          { publicToken: { not: null } },
          { paymentAuthorityIntents: { none: { operation: 'deactivate' } } },
        ],
      },
      data: {
        // Preserve settled financial truth while removing the checkout
        // capability. A reusable provider link must still be deactivated after
        // cancellation even when one payment has already settled.
        status: settled ? payment.status : 'cancelled',
        paymentUrl: null,
        publicToken: null,
        linkExpiresAt: new Date(),
      },
    });
    if (changed.count !== 1) continue;
    revoked += 1;
    if (!settled) {
      await tx.depositRequirement.updateMany({
        where: {
          tenantId: input.tenantId,
          paymentRequestId: payment.id,
          status: { notIn: ['collected', 'cancelled', 'waived', 'refunded'] },
        },
        data: { paymentRequestId: null, status: 'required' },
      });
      await tx.depositRequirement.updateMany({
        where: { tenantId: input.tenantId, paymentRequestId: payment.id, status: 'cancelled' },
        data: { paymentRequestId: null },
      });
    }
    const provider = providerFor(payment);
    const missingExternalReference = provider !== 'mock' && Boolean(payment.paymentUrl) && !payment.providerReference;
    const localOnly = provider === 'mock' || (!payment.providerReference && !missingExternalReference);
    const authorityStatus = missingExternalReference ? 'quarantined' : localOnly ? 'completed' : 'pending';
    const intent = await tx.paymentAuthorityIntent.upsert({
      where: { paymentRequestId_operation: { paymentRequestId: payment.id, operation: 'deactivate' } },
      create: {
        tenantId: input.tenantId,
        branchId: payment.branchId,
        patientId: payment.patientId,
        appointmentId: payment.appointmentId,
        paymentRequestId: payment.id,
        operation: 'deactivate',
        provider,
        providerReference: payment.providerReference,
        status: authorityStatus,
        lastErrorCode: missingExternalReference ? 'provider_reference_missing' : null,
        completedAt: localOnly ? new Date() : null,
      },
      update: {},
      select: { id: true },
    });
    intentIds.push(intent.id);
    if (missingExternalReference) {
      await tx.staffTask.create({ data: {
        tenantId: input.tenantId,
        branchId: payment.branchId,
        title: 'Reconcile payment authority with a missing provider reference',
        priority: 'CRITICAL',
        status: 'OPEN',
        metadata: {
          source: 'payment_authority',
          paymentAuthorityIntentId: intent.id,
          paymentRequestId: payment.id,
          appointmentId: input.appointmentId,
          errorCode: 'provider_reference_missing',
        },
      } });
    }
    await tx.auditEvent.create({
      data: {
        tenantId: input.tenantId,
        actorUserId: input.actorUserId ?? undefined,
        action: 'payment.authority.revoked',
        resource: 'paymentRequest',
        resourceId: payment.id,
        requestId: input.requestId,
        metadata: {
          appointmentId: input.appointmentId,
          reason: input.reason,
          provider,
          providerDeactivationQueued: authorityStatus === 'pending',
          manualReconciliationRequired: missingExternalReference,
          priorStatus: payment.status,
          settledStatusPreserved: settled,
        },
      },
    });
  }
  return { revoked, intentIds };
}

/**
 * Persist an appointment-bound provider return behind the same appointment
 * fence used by cancellation and rescheduling. A provider may return after the
 * appointment was cancelled or deleted; in that case local authority is never
 * exposed and an exact durable provider-deactivation intent is retained.
 */
export async function persistAppointmentPaymentProviderOutcome(
  tenantId: string,
  appointmentId: string,
  paymentRequestId: string,
  outcome: AppointmentPaymentProviderOutcome,
  linkExpiresAt: Date,
  providerKey?: string,
): Promise<{ count: number; revocationQueued: boolean; appointmentIneligible: boolean }> {
  const result = await db.$transaction(async tx => {
    const appointment = await lockAppointmentPaymentState(tx, tenantId, appointmentId);
    if (!appointmentCanHoldPaymentAuthority(appointment)) {
      const request = await tx.paymentRequest.findFirst({
        where: {
          id: paymentRequestId,
          tenantId,
          ...(appointment ? { appointmentId } : { OR: [{ appointmentId }, { appointmentId: null }] }),
        },
        include: { paymentProviderConnection: { select: { providerKey: true } } },
      });
      if (!request) return { count: 0, revocationQueued: false, appointmentIneligible: true };
      const provider = providerKey
        ?? request.paymentProviderConnection?.providerKey
        ?? (outcome.providerReference?.startsWith('plink_') || outcome.providerReference?.startsWith('cs_') || outcome.providerReference?.startsWith('pi_') ? 'stripe' : 'unknown');
      const settled = ['collected', 'paid', 'refunded'].includes(request.status);
      await tx.paymentRequest.update({
        where: { id: request.id },
        data: {
          status: settled ? request.status : 'cancelled', paymentUrl: null, publicToken: null,
          providerReference: outcome.providerReference ?? request.providerReference,
          linkExpiresAt: new Date(), currency: outcome.currency, mode: outcome.providerMode,
        },
      });
      const providerReference = outcome.providerReference ?? request.providerReference;
      const revocationQueued = Boolean(providerReference);
      await tx.paymentAuthorityIntent.upsert({
        where: { paymentRequestId_operation: { paymentRequestId: request.id, operation: 'deactivate' } },
        create: {
          tenantId, branchId: request.branchId, patientId: request.patientId, appointmentId: request.appointmentId,
          paymentRequestId: request.id, operation: 'deactivate', provider,
          providerReference, status: revocationQueued ? 'pending' : 'quarantined',
          lastErrorCode: revocationQueued ? null : 'provider_reference_missing',
        },
        update: {
          provider, providerReference, status: revocationQueued ? 'pending' : 'quarantined',
          attemptCount: 0, lastAttemptAt: null, completedAt: null,
          lastErrorCode: revocationQueued ? null : 'provider_reference_missing',
        },
      });
      await tx.auditEvent.create({ data: {
        tenantId,
        action: 'payment.authority.provider_return_revoked',
        resource: 'paymentRequest',
        resourceId: request.id,
        metadata: {
          appointmentId,
          provider,
          providerReferencePresent: Boolean(providerReference),
          providerDeactivationQueued: revocationQueued,
          priorStatus: request.status,
          settledStatusPreserved: settled,
        },
      } });
      if (!revocationQueued) {
        const existingTask = await tx.staffTask.findFirst({
          where: {
            tenantId,
            status: { in: ['OPEN', 'IN_PROGRESS'] },
            metadata: { path: ['paymentRequestId'], equals: request.id },
          },
          select: { id: true },
        });
        if (!existingTask) {
          await tx.staffTask.create({ data: {
            tenantId, branchId: request.branchId,
            title: 'Reconcile payment link created after appointment cancellation',
            priority: 'CRITICAL', status: 'OPEN',
            metadata: { source: 'payment_authority', paymentRequestId: request.id, appointmentId, errorCode: 'provider_reference_missing' },
          } });
        }
      }
      return { count: 0, revocationQueued, appointmentIneligible: true };
    }
    const updated = await tx.paymentRequest.updateMany({
      where: { id: paymentRequestId, tenantId, appointmentId, status: 'provider_pending' },
      data: {
        status: outcome.paymentUrl
          ? (outcome.status === 'paid' ? 'reconciliation_required_paid' : 'reconciliation_required')
          : 'provider_outcome_unknown',
        currency: outcome.currency,
        mode: outcome.providerMode,
        paymentUrl: outcome.paymentUrl,
        providerReference: outcome.providerReference,
        linkExpiresAt,
      },
    });
    return { count: updated.count, revocationQueued: false, appointmentIneligible: false };
  });
  if (result.revocationQueued) await processPaymentRequestAuthorityIntents(tenantId, paymentRequestId);
  return result;
}

async function stripeDeactivate(reference: string): Promise<void> {
  if (!env.STRIPE_SECRET_KEY) throw new Error('stripe_not_configured');
  const path = reference.startsWith('plink_')
    ? `/v1/payment_links/${encodeURIComponent(reference)}`
    : `/v1/checkout/sessions/${encodeURIComponent(reference)}/expire`;
  const body = reference.startsWith('plink_') ? new URLSearchParams({ active: 'false' }) : undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const response = await fetch(`https://api.stripe.com${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null) as {
      active?: boolean;
      status?: string;
      error?: { code?: string };
    } | null;
    if (response.ok) {
      // A transport-level 2xx is not enough to claim that remote authority is
      // gone. Persist completion only after Stripe confirms the terminal state.
      if (reference.startsWith('plink_') && payload?.active !== false) throw new Error('stripe_deactivation_unconfirmed');
      if (!reference.startsWith('plink_') && payload?.status !== 'expired') throw new Error('stripe_deactivation_unconfirmed');
      return;
    }
    // Stripe reports this when a Checkout Session is already expired. That is
    // the desired terminal state, so a retry remains truthfully idempotent.
    if (payload?.error?.code === 'checkout_session_not_open') return;
    throw new Error('stripe_deactivation_failed');
  } finally {
    clearTimeout(timer);
  }
}

export type PaymentAuthorityDrainSummary = {
  inspected: number;
  claimed: number;
  completed: number;
  failed: number;
  recoveredLeases: number;
  tenantErrors: number;
};

function emptySummary(): PaymentAuthorityDrainSummary {
  return { inspected: 0, claimed: 0, completed: 0, failed: 0, recoveredLeases: 0, tenantErrors: 0 };
}

async function drainTenantPaymentAuthorityIntents(
  tenantId: string,
  input: { appointmentId?: string; paymentRequestId?: string; allowImmediateFailedRetry: boolean; now: Date },
): Promise<PaymentAuthorityDrainSummary> {
  const summary = emptySummary();
  const retryBefore = new Date(input.now.getTime() - RETRY_DELAY_MS);
  const leaseExpiredBefore = new Date(input.now.getTime() - PROCESSING_LEASE_MS);
  const intents = await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.findMany({
    where: {
      tenantId,
      ...(input.appointmentId ? { appointmentId: input.appointmentId } : {}),
      ...(input.paymentRequestId ? { paymentRequestId: input.paymentRequestId } : {}),
      operation: 'deactivate',
      OR: [
        { status: 'pending', attemptCount: { lt: PAYMENT_AUTHORITY_MAX_ATTEMPTS } },
        { status: 'failed', attemptCount: { lt: PAYMENT_AUTHORITY_MAX_ATTEMPTS }, ...(input.allowImmediateFailedRetry ? {} : { OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lte: retryBefore } }] }) },
        { status: 'processing', OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lte: leaseExpiredBefore } }] },
      ],
    },
    orderBy: { requestedAt: 'asc' },
  }), 'worker:payment-authority');
  summary.inspected = intents.length;

  for (const intent of intents) {
    const recoveredLease = intent.status === 'processing';
    if (recoveredLease && intent.attemptCount >= PAYMENT_AUTHORITY_MAX_ATTEMPTS) {
      const exhausted = await runWithJobTenantContext(tenantId, async tx => {
        const result = await tx.paymentAuthorityIntent.updateMany({
          where: { id: intent.id, tenantId, status: 'processing', attemptCount: intent.attemptCount },
          data: { status: 'failed', lastErrorCode: 'processing_lease_exhausted' },
        });
        if (result.count === 1) {
          await tx.auditEvent.create({ data: {
            tenantId,
            action: 'payment.authority.processing_lease_exhausted',
            resource: 'paymentAuthorityIntent',
            resourceId: intent.id,
            metadata: { paymentRequestId: intent.paymentRequestId, attemptCount: intent.attemptCount },
          } });
          await tx.staffTask.create({ data: {
            tenantId,
            branchId: intent.branchId,
            title: 'Reconcile exhausted payment authority deactivation',
            priority: 'CRITICAL',
            status: 'OPEN',
            metadata: {
              source: 'payment_authority',
              paymentAuthorityIntentId: intent.id,
              paymentRequestId: intent.paymentRequestId,
              appointmentId: intent.appointmentId,
              errorCode: 'processing_lease_exhausted',
              attemptCount: intent.attemptCount,
            },
          } });
        }
        return result;
      }, 'worker:payment-authority');
      if (exhausted.count === 1) summary.failed += 1;
      continue;
    }
    const claimed = await runWithJobTenantContext(tenantId, async tx => {
      const result = await tx.paymentAuthorityIntent.updateMany({
        where: { id: intent.id, tenantId, status: intent.status, attemptCount: intent.attemptCount },
        data: { status: 'processing', attemptCount: { increment: 1 }, lastAttemptAt: input.now, lastErrorCode: null },
      });
      if (result.count === 1 && recoveredLease) {
        await tx.auditEvent.create({ data: {
          tenantId,
          action: 'payment.authority.processing_lease_recovered',
          resource: 'paymentAuthorityIntent',
          resourceId: intent.id,
          metadata: { paymentRequestId: intent.paymentRequestId, previousAttemptCount: intent.attemptCount },
        } });
      }
      return result;
    }, 'worker:payment-authority');
    if (claimed.count !== 1) continue;
    summary.claimed += 1;
    if (recoveredLease) summary.recoveredLeases += 1;
    const claimedAttemptCount = intent.attemptCount + 1;
    try {
      if (!intent.providerReference || intent.provider === 'mock') {
        // Local authority was already revoked atomically.
      } else if (intent.provider === 'stripe') {
        await stripeDeactivate(intent.providerReference);
      } else {
        throw new Error('provider_deactivation_not_supported');
      }
      const completed = await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.updateMany({
        where: { id: intent.id, tenantId, status: 'processing', attemptCount: claimedAttemptCount },
        data: { status: 'completed', completedAt: new Date(), lastErrorCode: null },
      }), 'worker:payment-authority');
      if (completed.count === 1) summary.completed += 1;
    } catch (error) {
      const code = error instanceof Error && ['stripe_not_configured', 'stripe_deactivation_failed', 'stripe_deactivation_unconfirmed', 'provider_deactivation_not_supported'].includes(error.message)
        ? error.message : 'provider_deactivation_unavailable';
      const failed = await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.updateMany({
        where: { id: intent.id, tenantId, status: 'processing', attemptCount: claimedAttemptCount },
        data: { status: 'failed', lastErrorCode: code },
      }).then(async result => {
        if (result.count === 1 && claimedAttemptCount >= PAYMENT_AUTHORITY_MAX_ATTEMPTS) {
          await tx.auditEvent.create({ data: {
            tenantId,
            action: 'payment.authority.retry_exhausted',
            resource: 'paymentAuthorityIntent',
            resourceId: intent.id,
            metadata: { paymentRequestId: intent.paymentRequestId, attemptCount: claimedAttemptCount, errorCode: code },
          } });
          await tx.staffTask.create({ data: {
            tenantId,
            branchId: intent.branchId,
            title: 'Reconcile exhausted payment authority deactivation',
            priority: 'CRITICAL',
            status: 'OPEN',
            metadata: {
              source: 'payment_authority',
              paymentAuthorityIntentId: intent.id,
              paymentRequestId: intent.paymentRequestId,
              appointmentId: intent.appointmentId,
              errorCode: code,
              attemptCount: claimedAttemptCount,
            },
          } });
        }
        return result;
      }), 'worker:payment-authority');
      if (failed.count === 1) summary.failed += 1;
    }
  }
  return summary;
}

/** Best-effort immediate drain after the local appointment transaction commits. */
export async function processAppointmentPaymentAuthorityIntents(tenantId: string, appointmentId: string): Promise<PaymentAuthorityDrainSummary> {
  try {
    return await drainTenantPaymentAuthorityIntents(tenantId, { appointmentId, allowImmediateFailedRetry: true, now: new Date() });
  } catch (error) {
    // Local revocation and its retry intent already committed. A drain failure
    // must not turn a successful cancellation into a misleading 5xx response;
    // the pending/failed intent remains durable for reconciliation.
    captureException(error instanceof Error ? error : new Error(String(error)), {
      route: 'payment-authority:inline-drain', tenantId,
    });
    return { ...emptySummary(), tenantErrors: 1 };
  }
}

/** Immediate exact-request drain, including a provider return after a hard-deleted appointment. */
export async function processPaymentRequestAuthorityIntents(tenantId: string, paymentRequestId: string): Promise<PaymentAuthorityDrainSummary> {
  try {
    return await drainTenantPaymentAuthorityIntents(tenantId, { paymentRequestId, allowImmediateFailedRetry: true, now: new Date() });
  } catch (error) {
    captureException(error instanceof Error ? error : new Error(String(error)), {
      route: 'payment-authority:request-inline-drain', tenantId,
    });
    return { ...emptySummary(), tenantErrors: 1 };
  }
}

/**
 * Periodic durable reconciliation. It retries failed work after backoff and
 * reclaims processing rows whose worker lease expired after a crash.
 */
export async function processPendingPaymentAuthorityIntents(
  tenantIds?: string[],
): Promise<PaymentAuthorityDrainSummary> {
  const summary = emptySummary();
  const ids = tenantIds ?? await resolveActiveJobTenantIds();
  for (const tenantId of ids) {
    try {
      const tenantSummary = await drainTenantPaymentAuthorityIntents(tenantId, {
        allowImmediateFailedRetry: false,
        now: new Date(),
      });
      for (const key of ['inspected', 'claimed', 'completed', 'failed', 'recoveredLeases'] as const) {
        summary[key] += tenantSummary[key];
      }
    } catch (error) {
      summary.tenantErrors += 1;
      captureException(error instanceof Error ? error : new Error(String(error)), {
        route: 'payment-authority:scheduled-drain', tenantId,
      });
    }
  }
  return summary;
}

/** Used by the signed webhook to quarantine a settlement after local revoke. */
export async function recordLateSettlementReconciliationTx(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; paymentRequestId: string; branchId: string; patientId: string | null; appointmentId: string | null; providerReference: string | null },
) {
  return tx.paymentAuthorityIntent.upsert({
    where: { paymentRequestId_operation: { paymentRequestId: input.paymentRequestId, operation: 'reconcile_late_settlement' } },
    create: {
      ...input,
      operation: 'reconcile_late_settlement', provider: 'stripe', status: 'quarantined',
    },
    update: { status: 'quarantined', providerReference: input.providerReference },
  });
}
