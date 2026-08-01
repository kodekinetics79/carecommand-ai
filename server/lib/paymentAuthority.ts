import type { Prisma } from '../generated/prisma/client';
import { env } from '../config/env';
import { runWithJobTenantContext } from './tenantContext';

type RevocationInput = {
  tenantId: string;
  appointmentId: string;
  actorUserId?: string | null;
  requestId?: string;
  reason: 'appointment_cancelled' | 'appointment_rescheduled' | 'deposit_policy_changed';
};

function providerFor(row: { providerReference: string | null; paymentProviderConnection: { providerKey: string } | null; mode: string }): string {
  if (row.paymentProviderConnection?.providerKey) return row.paymentProviderConnection.providerKey;
  if (row.providerReference?.startsWith('plink_') || row.providerReference?.startsWith('cs_')) return 'stripe';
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
  const requests = await tx.paymentRequest.findMany({
    where: {
      tenantId: input.tenantId,
      appointmentId: input.appointmentId,
      status: { notIn: ['collected', 'paid', 'refunded'] },
    },
    include: { paymentProviderConnection: { select: { providerKey: true } } },
  });
  const intentIds: string[] = [];
  let revoked = 0;
  for (const payment of requests) {
    const changed = await tx.paymentRequest.updateMany({
      where: {
        id: payment.id,
        tenantId: input.tenantId,
        status: { notIn: ['collected', 'paid', 'refunded'] },
      },
      data: { status: 'cancelled', paymentUrl: null, publicToken: null, linkExpiresAt: new Date() },
    });
    if (changed.count !== 1) continue;
    revoked += 1;
    await tx.depositRequirement.updateMany({
      where: {
        tenantId: input.tenantId,
        paymentRequestId: payment.id,
        status: { notIn: ['collected', 'cancelled', 'waived', 'refunded'] },
      },
      data: { paymentRequestId: null, status: 'required' },
    });
    const provider = providerFor(payment);
    const localOnly = provider === 'mock' || !payment.providerReference;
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
        status: localOnly ? 'completed' : 'pending',
        completedAt: localOnly ? new Date() : null,
      },
      update: {},
      select: { id: true },
    });
    intentIds.push(intent.id);
    await tx.auditEvent.create({
      data: {
        tenantId: input.tenantId,
        actorUserId: input.actorUserId ?? undefined,
        action: 'payment.authority.revoked',
        resource: 'paymentRequest',
        resourceId: payment.id,
        requestId: input.requestId,
        metadata: { appointmentId: input.appointmentId, reason: input.reason, provider, providerDeactivationQueued: !localOnly },
      },
    });
  }
  return { revoked, intentIds };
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

/** Best-effort outbox drain after the local transaction commits. */
export async function processAppointmentPaymentAuthorityIntents(tenantId: string, appointmentId: string): Promise<void> {
  try {
    const intents = await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.findMany({
      where: { tenantId, appointmentId, operation: 'deactivate', status: { in: ['pending', 'failed'] }, attemptCount: { lt: 10 } },
      orderBy: { requestedAt: 'asc' },
    }), 'worker:payment-authority');
    for (const intent of intents) {
      const claimed = await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.updateMany({
        where: { id: intent.id, tenantId, status: { in: ['pending', 'failed'] }, attemptCount: intent.attemptCount },
        data: { status: 'processing', attemptCount: { increment: 1 }, lastAttemptAt: new Date(), lastErrorCode: null },
      }), 'worker:payment-authority');
      if (claimed.count !== 1) continue;
      try {
        if (!intent.providerReference || intent.provider === 'mock') {
          // Local authority was already revoked atomically.
        } else if (intent.provider === 'stripe') {
          await stripeDeactivate(intent.providerReference);
        } else {
          throw new Error('provider_deactivation_not_supported');
        }
        await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.update({
          where: { id: intent.id }, data: { status: 'completed', completedAt: new Date(), lastErrorCode: null },
        }), 'worker:payment-authority');
      } catch (error) {
        const code = error instanceof Error && ['stripe_not_configured', 'stripe_deactivation_failed', 'stripe_deactivation_unconfirmed', 'provider_deactivation_not_supported'].includes(error.message)
          ? error.message : 'provider_deactivation_unavailable';
        await runWithJobTenantContext(tenantId, tx => tx.paymentAuthorityIntent.update({
          where: { id: intent.id }, data: { status: 'failed', lastErrorCode: code },
        }), 'worker:payment-authority');
      }
    }
  } catch {
    // Local revocation and its retry intent already committed. A drain failure
    // must not turn a successful cancellation into a misleading 5xx response;
    // the pending/failed intent remains durable for reconciliation.
  }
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
