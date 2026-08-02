import { randomUUID } from 'node:crypto';
import { env } from '../config/env';
import { runWithTenantContext } from './tenantContext';
import { isFeatureEnabled } from './entitlements';
import type { Prisma } from '../generated/prisma/client';
import type { AppointmentStatus } from '../generated/prisma/enums';
import { revokeAppointmentPaymentAuthorityTx } from './paymentAuthority';
import { appointmentCanHoldPaymentAuthority, lockAppointmentPaymentState } from './appointmentPaymentAuthorityFence';

// ===========================================================================
// Appointment Checkout — deposit evaluation, linkage, and payment-status
// derivation. Reuses the existing DepositRule / DepositRequirement / Payment*
// models. No card data; no fake payments. DepositRule is RLS-forced, so reads
// go through runWithTenantContext.
// ===========================================================================

export const PAYMENTS_FEATURE = 'payments_deposits';
const HIGH_NO_SHOW_RISK = 50; // noShowRisk is an integer 0–100

export function toAmount(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') { const n = Number(value); return Number.isFinite(n) ? n : 0; }
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber: () => number }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return 0;
}

// --- Provider configuration status (truthful; never fakes success) ---------
export interface PaymentProviderStatus {
  provider: string;
  mode: string;
  configured: boolean;
  webhookVerified: boolean;
  operationallyReady: boolean;
  mock: boolean;
  setupRequired: boolean;
}

export function paymentProviderStatus(): PaymentProviderStatus {
  const provider = env.PAYMENT_PROVIDER;
  if (provider === 'mock') {
    return { provider, mode: 'mock', configured: true, webhookVerified: true, operationallyReady: true, mock: true, setupRequired: false };
  }
  if (provider === 'stripe') {
    const apiConfigured = Boolean(env.STRIPE_SECRET_KEY);
    const webhookVerified = Boolean(env.STRIPE_WEBHOOK_SECRET);
    const operationallyReady = apiConfigured && webhookVerified;
    const mode = !apiConfigured ? 'unconfigured' : env.STRIPE_SECRET_KEY!.startsWith('sk_test_') || env.NODE_ENV !== 'production' ? 'sandbox' : 'live';
    return { provider, mode, configured: apiConfigured, webhookVerified, operationallyReady, mock: false, setupRequired: !operationallyReady };
  }
  // square / authorize_net / clover / paypal: not implemented → setup required.
  return { provider, mode: 'unconfigured', configured: false, webhookVerified: false, operationallyReady: false, mock: false, setupRequired: true };
}

// --- Deposit rule matching --------------------------------------------------
type RuleRow = {
  id: string; branchId: string | null; name: string; amountType: string; amountValue: Prisma.Decimal | number;
  depositRequired: boolean; dueTiming: string; cancellationWindowHours: number;
  appliesToNewPatients: boolean; appliesToHighNoShowRisk: boolean; appliesToPremiumServices: boolean;
  appliesToSameDayAppointments: boolean; appliesToExemptPatients: boolean; sortOrder: number;
};

interface ApptCtx { branchId: string; startsAt: Date; value: number; noShowRisk: number; lifecycleStage: string | null }

function ruleApplies(rule: RuleRow, ctx: ApptCtx): boolean {
  const isNew = ctx.lifecycleStage === 'NEW';
  const isSameDay = new Date(ctx.startsAt).toDateString() === new Date().toDateString();
  const isHighRisk = ctx.noShowRisk >= HIGH_NO_SHOW_RISK;
  const anyFlag = rule.appliesToNewPatients || rule.appliesToHighNoShowRisk || rule.appliesToPremiumServices || rule.appliesToSameDayAppointments;
  if (!anyFlag) return true; // general rule applies to all appointments
  if (rule.appliesToNewPatients && isNew) return true;
  if (rule.appliesToSameDayAppointments && isSameDay) return true;
  if (rule.appliesToHighNoShowRisk && isHighRisk) return true;
  // appliesToPremiumServices is not auto-detectable without a service catalog; a
  // premium-only rule is not applied automatically (truthful, no guessing).
  return false;
}

export function computeRequiredAmount(rule: RuleRow, appointmentValue: number): number {
  const amt = toAmount(rule.amountValue);
  if (rule.amountType === 'percentage') return Math.round(appointmentValue * (amt / 100) * 100) / 100;
  if (rule.amountType === 'none') return 0;
  return amt; // fixed / fixed_amount
}

function depositDueAt(rule: RuleRow, startsAt: Date): Date | null {
  if (rule.dueTiming === 'manual') return null;
  if (rule.dueTiming === 'before_visit') {
    const due = new Date(startsAt.getTime() - rule.cancellationWindowHours * 3600 * 1000);
    return due.getTime() > Date.now() ? due : new Date();
  }
  return new Date(); // at_booking
}

export interface DepositEvalResult {
  applied: boolean; created: boolean; requirementId?: string; ruleId?: string;
  requiredAmount?: number; dueAt?: string | null; reason: string;
  cancelled?: boolean;
  updated?: boolean;
  manualReviewRequired?: boolean;
}

/**
 * Synchronize a deposit inside the caller's appointment transaction. This is
 * the canonical booking/reschedule primitive: appointment state, requirement,
 * stale checkout invalidation, workflow evidence, and audit commit together.
 */
export async function synchronizeDepositForAppointmentTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
  opts: { actorUserId?: string | null } = {},
): Promise<DepositEvalResult> {
  if (!(await isFeatureEnabled(tenantId, PAYMENTS_FEATURE, tx))) {
    return { applied: false, created: false, reason: 'feature_not_enabled' };
  }
  const lockedAppointment = await lockAppointmentPaymentState(tx, tenantId, appointmentId);
  if (!appointmentCanHoldPaymentAuthority(lockedAppointment)) {
    if (lockedAppointment) {
      await revokeAppointmentPaymentAuthorityTx(tx, { tenantId, appointmentId, actorUserId: opts.actorUserId, reason: 'deposit_policy_changed' });
      await tx.depositRequirement.updateMany({
        where: { tenantId, appointmentId, status: { notIn: ['collected', 'waived', 'refunded', 'cancelled'] } },
        data: { status: 'cancelled', paymentRequestId: null },
      });
    }
    return { applied: false, created: false, reason: lockedAppointment ? 'appointment_not_collectible' : 'appointment_not_found' };
  }
  const appointment = await tx.appointment.findFirst({
    where: { id: appointmentId, tenantId, deletedAt: null },
    include: { patient: { select: { id: true, lifecycleStage: true } } },
  });
  if (!appointment) return { applied: false, created: false, reason: 'appointment_not_found' };

  const existing = await tx.depositRequirement.findFirst({
    where: { tenantId, appointmentId, status: { notIn: ['cancelled', 'waived', 'refunded'] } },
    select: {
      id: true, depositRuleId: true, requiredAmount: true, collectedAmount: true,
      dueAt: true, status: true, paymentRequestId: true,
      paymentRequest: { select: { status: true } },
    },
  });

  const succeededPayment = await tx.paymentTransaction.findFirst({
    where: { tenantId, appointmentId, status: 'succeeded' },
    select: { id: true },
  });
  const linkedRequestSettled = existing?.paymentRequest?.status === 'collected' || existing?.paymentRequest?.status === 'paid';
  if (succeededPayment || linkedRequestSettled || (existing && (existing.status === 'collected' || toAmount(existing.collectedAmount) > 0))) {
    return {
      applied: Boolean(existing),
      created: false,
      requirementId: existing?.id,
      ruleId: existing?.depositRuleId ?? undefined,
      requiredAmount: existing ? toAmount(existing.requiredAmount) : undefined,
      dueAt: existing?.dueAt?.toISOString() ?? null,
      reason: 'collected_deposit_requires_manual_review',
      manualReviewRequired: true,
    };
  }

  // A requirement without a rule is a deliberate staff/manual requirement,
  // not a stale projection of the automated rule catalog. Preserve that
  // authority across evaluation and rescheduling; only rule-derived rows may
  // be recomputed or cancelled when the matching rule changes.
  if (existing && !existing.depositRuleId) {
    return {
      applied: true,
      created: false,
      requirementId: existing.id,
      requiredAmount: toAmount(existing.requiredAmount),
      dueAt: existing.dueAt?.toISOString() ?? null,
      reason: 'manual_requirement_preserved',
    };
  }

  // DepositRule is RLS-forced — read under tenant context.
  const rules = await tx.depositRule.findMany({
    where: { tenantId, active: true, OR: [{ branchId: appointment.branchId }, { branchId: null }] },
    orderBy: { sortOrder: 'asc' },
  }) as unknown as RuleRow[];
  // Branch-specific rules take priority over tenant-default (null branch).
  rules.sort((a, b) => (a.branchId === appointment.branchId ? 0 : 1) - (b.branchId === appointment.branchId ? 0 : 1) || a.sortOrder - b.sortOrder);

  const ctx: ApptCtx = { branchId: appointment.branchId, startsAt: appointment.startsAt, value: toAmount(appointment.value), noShowRisk: appointment.noShowRisk, lifecycleStage: appointment.patient?.lifecycleStage ?? null };
  const rule = rules.find(r => ruleApplies(r, ctx));
  if (!rule || !rule.depositRequired || rule.amountType === 'none') {
    if (!existing) return { applied: false, created: false, reason: 'no_matching_rule' };
    await revokeAppointmentPaymentAuthorityTx(tx, { tenantId, appointmentId, actorUserId: opts.actorUserId, reason: 'deposit_policy_changed' });
    await tx.depositRequirement.update({ where: { id: existing.id }, data: { status: 'cancelled', paymentRequestId: null } });
    await tx.auditEvent.create({ data: {
      tenantId, actorUserId: opts.actorUserId ?? undefined,
      action: 'deposit.cancelled', resource: 'depositRequirement', resourceId: existing.id,
      metadata: { appointmentId, reason: 'policy_no_longer_applies' },
    } });
    return { applied: false, created: false, requirementId: existing.id, reason: 'policy_no_longer_applies', cancelled: true };
  }
  const requiredAmount = computeRequiredAmount(rule, ctx.value);
  if (requiredAmount <= 0) {
    if (!existing) return { applied: false, created: false, reason: 'zero_amount' };
    await revokeAppointmentPaymentAuthorityTx(tx, { tenantId, appointmentId, actorUserId: opts.actorUserId, reason: 'deposit_policy_changed' });
    await tx.depositRequirement.update({ where: { id: existing.id }, data: { status: 'cancelled', paymentRequestId: null } });
    await tx.auditEvent.create({ data: { tenantId, actorUserId: opts.actorUserId ?? undefined, action: 'deposit.cancelled', resource: 'depositRequirement', resourceId: existing.id, metadata: { appointmentId, reason: 'policy_zero_amount' } } });
    return { applied: false, created: false, requirementId: existing.id, reason: 'policy_zero_amount', cancelled: true };
  }

  const dueAt = depositDueAt(rule, appointment.startsAt);
  if (existing) {
    const changed = existing.depositRuleId !== rule.id
      || toAmount(existing.requiredAmount) !== requiredAmount
      || (existing.dueAt?.getTime() ?? null) !== (dueAt?.getTime() ?? null);
    if (!changed) {
      return { applied: true, created: false, requirementId: existing.id, ruleId: rule.id, requiredAmount, dueAt: dueAt?.toISOString() ?? null, reason: 'already_linked' };
    }
    await revokeAppointmentPaymentAuthorityTx(tx, { tenantId, appointmentId, actorUserId: opts.actorUserId, reason: 'appointment_rescheduled' });
    await tx.depositRequirement.update({ where: { id: existing.id }, data: {
      depositRuleId: rule.id, status: 'required', requiredAmount, dueAt, paymentRequestId: null,
      reason: rule.name, mode: paymentProviderStatus().mode,
    } });
    await tx.auditEvent.create({ data: {
      tenantId, actorUserId: opts.actorUserId ?? undefined,
      action: 'deposit.requirement_updated', resource: 'depositRequirement', resourceId: existing.id,
      metadata: { appointmentId, ruleId: rule.id, requiredAmount, priorPaymentRequestInvalidated: Boolean(existing.paymentRequestId) },
    } });
    return { applied: true, created: false, updated: true, requirementId: existing.id, ruleId: rule.id, requiredAmount, dueAt: dueAt?.toISOString() ?? null, reason: 'policy_recomputed' };
  }

  const requirement = await tx.depositRequirement.create({
    data: {
      tenantId, branchId: appointment.branchId, patientId: appointment.patientId, appointmentId,
      depositRuleId: rule.id, status: 'required', requiredAmount, collectedAmount: 0,
      reason: rule.name, mode: paymentProviderStatus().mode, dueAt,
    },
  });
  await tx.auditEvent.create({ data: { tenantId, actorUserId: opts.actorUserId ?? undefined, action: 'deposit.required', resource: 'depositRequirement', resourceId: requirement.id, metadata: { appointmentId, ruleId: rule.id, requiredAmount } } });
  await tx.businessEvent.create({ data: { tenantId, eventType: 'deposit.required', entityType: 'depositRequirement', entityId: requirement.id, sourceModule: 'deposits', payload: { appointmentId, requiredAmount } } });
  return { applied: true, created: true, requirementId: requirement.id, ruleId: rule.id, requiredAmount, dueAt: dueAt?.toISOString() ?? null, reason: 'created' };
}

// Determine whether an appointment needs a deposit and synchronize it in one
// transaction. Callers that mutate an appointment should call the Tx primitive
// above before committing their own transaction.
export async function evaluateDepositForAppointment(
  tenantId: string,
  appointmentId: string,
  opts: { actorUserId?: string | null } = {},
): Promise<DepositEvalResult> {
  return runWithTenantContext(tenantId, tx => synchronizeDepositForAppointmentTx(tx, tenantId, appointmentId, opts));
}

// On cancellation: void an unpaid requirement. Never fakes a refund — a paid
// deposit is left intact and flagged for manual review.
export interface AppointmentFinancialCancellationOptions {
  actorUserId?: string | null;
  expectedAppointmentStatuses: AppointmentStatus[];
  patientId?: string;
  auditAction: string;
  reason?: string | null;
  requestId?: string;
  userAgent?: string;
  source: 'staff' | 'patient_portal' | 'verified_live_call';
  sourceModule: 'appointments' | 'portal' | 'receptionist';
  finalize?: (tx: Prisma.TransactionClient) => Promise<void>;
}

// Canonical cancellation boundary used by staff, portal and AI Receptionist.
// Appointment state, local checkout revocation, deposit/payment fencing,
// reconciliation cancellation, operator cases and mandatory audit evidence are
// committed together. External provider expiration/refund remains explicitly
// pending until a verified provider webhook confirms it.
export async function cancelAppointmentWithFinancialFence(
  tenantId: string,
  appointmentId: string,
  options: AppointmentFinancialCancellationOptions,
): Promise<{ updated: number; needsManualRefund: boolean; needsProviderReconciliation: boolean }> {
  return runWithTenantContext(tenantId, async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'appointment.cancel:' + tenantId + ':' + appointmentId}, 0))`;
    const changed = await tx.appointment.updateMany({
      where: {
        id: appointmentId,
        tenantId,
        ...(options.patientId ? { patientId: options.patientId } : {}),
        status: { in: options.expectedAppointmentStatuses },
        deletedAt: null,
      },
      data: { status: 'CANCELED' },
    });
    if (changed.count !== 1) throw new Error('appointment_changed_concurrently');

    const requirements = await tx.depositRequirement.findMany({
      where: { tenantId, appointmentId, status: { notIn: ['cancelled', 'waived'] } },
      select: { id: true, status: true, collectedAmount: true, paymentRequestId: true },
    });
    const requests = await tx.paymentRequest.findMany({
      where: { tenantId, appointmentId, status: { notIn: ['cancelled', 'refunded', 'failed', 'expired'] } },
    });
    let updated = 0;
    let needsManualRefund = false;
    let needsProviderReconciliation = false;

    for (const req of requirements) {
      if (toAmount(req.collectedAmount) > 0 || ['collected', 'partially_collected'].includes(req.status)) {
        needsManualRefund = true;
        await tx.depositRequirement.update({ where: { id: req.id }, data: { status: 'refund_required' } });
      } else {
        await tx.depositRequirement.update({ where: { id: req.id }, data: { status: 'cancelled' } });
        updated += 1;
      }
      await tx.auditEvent.create({ data: {
        tenantId,
        actorUserId: options.actorUserId ?? undefined,
        action: toAmount(req.collectedAmount) > 0 ? 'deposit.refund.required' : 'deposit.cancelled',
        resource: 'depositRequirement',
        resourceId: req.id,
        requestId: options.requestId,
        userAgent: options.userAgent,
        metadata: { appointmentId, source: options.source, paymentRequestId: req.paymentRequestId },
      } });
    }

    for (const payment of requests) {
      if (['collected', 'partially_collected', 'partially_refunded', 'reconciliation_required_paid'].includes(payment.status)) {
        needsManualRefund = true;
        const totals = await tx.paymentTransaction.groupBy({
          by: ['status'],
          where: { tenantId, paymentRequestId: payment.id, status: { in: ['succeeded', 'paid', 'refunded'] } },
          _sum: { amount: true },
        });
        const gross = totals.filter(row => ['succeeded', 'paid'].includes(row.status)).reduce((sum, row) => sum + toAmount(row._sum.amount), 0);
        const refunded = totals.filter(row => row.status === 'refunded').reduce((sum, row) => sum + toAmount(row._sum.amount), 0);
        const refundable = Math.max(0, Math.round((gross - refunded) * 100) / 100);
        const next = await tx.paymentRequest.update({
          where: { id: payment.id },
          data: { status: 'cancelled_refund_required', paymentUrl: null, publicToken: null, linkExpiresAt: new Date(), ledgerVersion: { increment: 1 } },
        });
        if (refundable > 0) {
          const existingRefund = await tx.paymentOperationCase.findFirst({
            where: { tenantId, paymentRequestId: payment.id, kind: 'refund', status: { in: ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'] } },
          });
          if (!existingRefund) await tx.paymentOperationCase.create({ data: {
            tenantId,
            branchId: payment.branchId,
            paymentRequestId: payment.id,
            kind: 'refund',
            status: 'requested',
            amount: refundable,
            currency: payment.currency,
            reason: 'Appointment cancelled after collection; operator refund review required.',
            evidence: { appointmentId, source: options.source },
            requestedByUserId: options.actorUserId ?? undefined,
            paymentLedgerVersion: next.ledgerVersion,
            providerTargetAmount: toAmount(payment.providerRefundedAmount) + refundable,
          } });
        }
      } else {
        const externalProvider = payment.mode === 'sandbox' || payment.mode === 'live';
        if (externalProvider && (payment.providerReference || payment.paymentUrl || ['provider_pending', 'provider_outcome_unknown', 'reconciliation_required'].includes(payment.status))) {
        needsProviderReconciliation = true;
        const next = await tx.paymentRequest.update({
          where: { id: payment.id },
          data: { status: 'cancelled_reconciliation_required', paymentUrl: null, publicToken: null, linkExpiresAt: new Date(), ledgerVersion: { increment: 1 } },
        });
        const existingOperation = await tx.paymentOperationCase.findFirst({ where: {
          tenantId, paymentRequestId: payment.id, kind: 'provider_session_cancellation', status: { in: ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
        } });
        if (!existingOperation) await tx.paymentOperationCase.create({ data: {
          tenantId,
          branchId: payment.branchId,
          paymentRequestId: payment.id,
          kind: 'provider_session_cancellation',
          status: 'requested',
          amount: 0,
          currency: payment.currency,
          reason: 'Appointment cancelled; external checkout session expiration is not yet provider-confirmed.',
          evidence: { appointmentId, providerReference: payment.providerReference, source: options.source },
          providerReference: payment.providerReference,
          fanoutStatus: 'not_required',
          requestedByUserId: options.actorUserId ?? undefined,
          paymentLedgerVersion: next.ledgerVersion,
          providerTargetAmount: 0,
        } });
        await tx.revenueProtectionAlert.create({ data: {
            tenantId,
            branchId: payment.branchId,
            patientId: payment.patientId ?? undefined,
            appointmentId,
            sourceType: 'cancelled_appointment_payment_link',
            severity: 'high',
            title: 'Cancelled appointment has a provider payment session to reconcile',
            description: 'Local checkout access was revoked, but the external processor session may still require expiration or reconciliation.',
            estimatedValue: payment.amount,
            status: 'open',
            recommendedAction: 'Review and expire the processor session; reconcile any post-cancellation settlement.',
            actionLink: `appointment/${appointmentId}`,
          },
        });
        } else {
          await tx.paymentRequest.update({ where: { id: payment.id }, data: { status: 'cancelled', paymentUrl: null, publicToken: null, linkExpiresAt: new Date(), ledgerVersion: { increment: 1 } } });
        }
      }
      await tx.paymentReconciliationCase.updateMany({
        where: { tenantId, paymentRequestId: payment.id, status: 'pending_review' },
        data: { status: 'cancelled', reviewNote: 'Appointment cancellation fenced the payment request.' },
      });
      await tx.auditEvent.create({ data: {
        tenantId,
        actorUserId: options.actorUserId ?? undefined,
        action: 'payment.cancelled.fenced',
        resource: 'paymentRequest',
        resourceId: payment.id,
        requestId: options.requestId,
        userAgent: options.userAgent,
        metadata: { appointmentId, source: options.source },
      } });
    }
    await tx.auditEvent.create({ data: {
      tenantId,
      actorUserId: options.actorUserId ?? undefined,
      action: options.auditAction,
      resource: 'appointment',
      resourceId: appointmentId,
      requestId: options.requestId,
      userAgent: options.userAgent,
      metadata: { reason: options.reason ?? null, source: options.source, needsManualRefund, needsProviderReconciliation },
    } });
    await tx.businessEvent.create({ data: {
      tenantId,
      eventType: 'appointment.cancelled',
      entityType: 'appointment',
      entityId: appointmentId,
      sourceModule: options.sourceModule,
      payload: { needsManualRefund, needsProviderReconciliation },
    } });
    await options.finalize?.(tx);
    return { updated, needsManualRefund, needsProviderReconciliation };
  });
}

export async function handleAppointmentCancellationDeposit(
  tenantId: string,
  appointmentId: string,
  actorUserId?: string | null,
  expectedAppointmentStatus?: AppointmentStatus,
  audit?: { requestId?: string; userAgent?: string; reason?: string | null },
): Promise<{ updated: number; needsManualRefund: boolean; needsProviderReconciliation: boolean }> {
  if (!expectedAppointmentStatus) throw new Error('expected_appointment_status_required');
  return cancelAppointmentWithFinancialFence(tenantId, appointmentId, {
    actorUserId,
    expectedAppointmentStatuses: [expectedAppointmentStatus],
    auditAction: 'appointment.cancelled',
    reason: audit?.reason,
    requestId: audit?.requestId,
    userAgent: audit?.userAgent,
    source: 'staff',
    sourceModule: 'appointments',
  });
}

export async function handleAppointmentCancellationDepositTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
  actorUserId?: string | null,
  requestId?: string,
): Promise<{ updated: number; needsManualRefund: boolean; revokedPaymentAuthorities: number }> {
  await lockAppointmentPaymentState(tx, tenantId, appointmentId);
  const requirements = await tx.depositRequirement.findMany({ where: { tenantId, appointmentId, status: { notIn: ['cancelled', 'waived', 'refunded'] } }, select: { id: true, status: true, collectedAmount: true } });
  const succeededPayment = await tx.paymentTransaction.findFirst({ where: { tenantId, appointmentId, status: 'succeeded' }, select: { id: true } });
  const settledPaymentRequest = await tx.paymentRequest.findFirst({ where: { tenantId, appointmentId, status: { in: ['collected', 'paid'] } }, select: { id: true } });
  let updated = 0;
  let needsManualRefund = Boolean(succeededPayment || settledPaymentRequest);
  for (const req of requirements) {
    if (req.status === 'collected' || toAmount(req.collectedAmount) > 0) { needsManualRefund = true; continue; }
    await tx.depositRequirement.update({ where: { id: req.id }, data: { status: 'cancelled' } });
    await tx.auditEvent.create({ data: { tenantId, actorUserId: actorUserId ?? undefined, action: 'deposit.cancelled', resource: 'depositRequirement', resourceId: req.id, requestId, metadata: { appointmentId } } });
    updated += 1;
  }
  const authority = await revokeAppointmentPaymentAuthorityTx(tx, { tenantId, appointmentId, actorUserId, requestId, reason: 'appointment_cancelled' });
  return { updated, needsManualRefund, revokedPaymentAuthorities: authority.revoked };
}

// --- Appointment payment status derivation ---------------------------------
export type AppointmentPaymentStatus =
  | 'not_required' | 'required_unpaid' | 'link_created' | 'paid' | 'partially_paid' | 'reconciliation_required' | 'failed' | 'expired' | 'waived' | 'refunded';

interface StatusInputs {
  requirement?: { status: string } | null;
  paymentRequest?: { status: string; paymentUrl: string | null; linkExpiresAt: Date | null } | null;
  hasSucceededTxn?: boolean;
  hasRefundedTxn?: boolean;
}

export function deriveAppointmentPaymentStatus(i: StatusInputs): AppointmentPaymentStatus {
  if (i.hasRefundedTxn) return 'refunded';
  if (i.requirement?.status === 'waived') return 'waived';
  if (['reconciliation_required_paid', 'partially_refunded', 'manual_reconciliation_settlement_detected', 'manual_reconciliation_provider_refunded', 'manual_reconciliation_provider_partially_refunded'].includes(i.paymentRequest?.status ?? '')) return 'reconciliation_required';
  if (['partially_collected', 'manual_partial_reconciliation_required'].includes(i.paymentRequest?.status ?? '') || i.requirement?.status === 'partially_collected') return 'partially_paid';
  if (i.requirement?.status === 'collected' || i.hasSucceededTxn || i.paymentRequest?.status === 'collected') return 'paid';
  if (!i.requirement) return 'not_required';
  const pr = i.paymentRequest;
  if (pr) {
    if (pr.status === 'failed') return 'failed';
    if (pr.status === 'expired' || (pr.linkExpiresAt && pr.linkExpiresAt.getTime() < Date.now())) return 'expired';
    if (pr.paymentUrl) return 'link_created';
  }
  return 'required_unpaid';
}

// Actions allowed in the current state (drives UI + mobile clients).
export function allowedPaymentActions(status: AppointmentPaymentStatus): string[] {
  switch (status) {
    case 'not_required': return [];
    case 'required_unpaid': return ['generate_link', 'waive'];
    case 'link_created': return ['copy_link', 'resend_link', 'waive'];
    case 'failed': return ['generate_link', 'review_failed', 'waive'];
    case 'expired': return ['generate_link', 'waive'];
    case 'paid': return ['view_receipt'];
    case 'partially_paid': return ['review_balance'];
    case 'reconciliation_required': return ['review_reconciliation'];
    case 'waived': return [];
    case 'refunded': return ['view_receipt'];
    default: return [];
  }
}

export function newPublicToken(): string { return randomUUID(); }

// Batch payment/deposit summary for a page of appointments (avoids N+1).
export interface AppointmentPaymentSummary {
  required: boolean; status: AppointmentPaymentStatus; amount: number; currency: string;
  paymentUrl: string | null; paymentRequestId: string | null; depositRequirementId: string | null;
  followUpNeeded: boolean;
}

export async function getAppointmentPaymentSummaries(tenantId: string, appointmentIds: string[]): Promise<Map<string, AppointmentPaymentSummary>> {
  const map = new Map<string, AppointmentPaymentSummary>();
  if (appointmentIds.length === 0) return map;
  const [requirements, paymentRequests, succeededTxns] = await runWithTenantContext(tenantId, async tx => {
    // A Prisma interactive transaction pins one pg client. Keep these queries
    // sequential: concurrent client.query calls are deprecated in pg and would
    // make transaction behavior adapter-version-dependent.
    const requirements = await tx.depositRequirement.findMany({ where: { tenantId, appointmentId: { in: appointmentIds }, status: { not: 'cancelled' } }, orderBy: { createdAt: 'desc' } });
    const paymentRequests = await tx.paymentRequest.findMany({ where: { tenantId, appointmentId: { in: appointmentIds } }, orderBy: { createdAt: 'desc' } });
    const succeededTxns = await tx.paymentTransaction.findMany({ where: { tenantId, appointmentId: { in: appointmentIds }, status: 'succeeded' }, select: { appointmentId: true } });
    return [requirements, paymentRequests, succeededTxns] as const;
  });
  const reqByAppt = new Map<string, (typeof requirements)[number]>();
  for (const r of requirements) if (r.appointmentId && !reqByAppt.has(r.appointmentId)) reqByAppt.set(r.appointmentId, r);
  const prByAppt = new Map<string, (typeof paymentRequests)[number]>();
  for (const p of paymentRequests) if (p.appointmentId && !prByAppt.has(p.appointmentId)) prByAppt.set(p.appointmentId, p);
  const paidAppts = new Set(succeededTxns.map(t => t.appointmentId).filter((x): x is string => Boolean(x)));

  for (const appointmentId of appointmentIds) {
    const requirement = reqByAppt.get(appointmentId) ?? null;
    const paymentRequest = prByAppt.get(appointmentId) ?? null;
    const status = deriveAppointmentPaymentStatus({
      requirement: requirement ? { status: requirement.status } : null,
      paymentRequest: paymentRequest ? { status: paymentRequest.status, paymentUrl: paymentRequest.paymentUrl, linkExpiresAt: paymentRequest.linkExpiresAt } : null,
      hasSucceededTxn: paidAppts.has(appointmentId),
    });
    map.set(appointmentId, {
      required: Boolean(requirement) && status !== 'not_required',
      status,
      amount: requirement ? toAmount(requirement.requiredAmount) : paymentRequest ? toAmount(paymentRequest.amount) : 0,
      currency: paymentRequest?.currency ?? 'USD',
      paymentUrl: paymentRequest?.paymentUrl ?? null,
      paymentRequestId: paymentRequest?.id ?? null,
      depositRequirementId: requirement?.id ?? null,
      followUpNeeded: ['failed', 'expired', 'partially_paid', 'reconciliation_required'].includes(status),
    });
  }
  return map;
}
