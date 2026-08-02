import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env';
import { db } from '../lib/db';
import { audit } from '../lib/audit';
import { assertBranchAccess } from '../lib/scope';
import { requirePermission } from '../lib/permissions';
import { requireFeature } from '../lib/entitlements';
import { enterTenantContext, runWithTenantContext } from '../lib/tenantContext';
import { resolveStripePaymentRequest, resolveStripeProviderReference } from '../lib/tenantIngressResolvers';
import { recordWorkflowEvent, emitBusinessEvent } from '../lib/intelligence';
import { eligibilityProviderStatus, runDenialPreventionForAppointment } from '../lib/insuranceIntelligence';
import { paymentProviderStatus } from '../lib/deposits';
import { Prisma } from '../generated/prisma/client';
import { ELIGIBILITY_DECISION_VALIDITY_DAYS, eligibilityDecisionMetadata, isConfirmedActiveCoverage, isSupportedEligibilityServiceType, isValidNpi } from '../lib/insuranceValidation';
import { maskedMemberIdentifier, redactMemberEquivalentReference } from '../lib/insurancePrivacy';
import { formatClinicInstant } from '../lib/scheduling';
import {
  persistAppointmentPaymentProviderOutcome,
  processAppointmentPaymentAuthorityIntents,
  recordLateSettlementReconciliationTx,
  revokeAppointmentPaymentAuthorityTx,
} from '../lib/paymentAuthority';
import {
  appointmentCanHoldPaymentAuthority,
  lockAppointmentPaymentState,
} from '../lib/appointmentPaymentAuthorityFence';
import { integrationCorrelationDigest, integrationRunLogWriter, serializeIntegrationRun } from '../lib/integrationRunLog';
import { evaluateProviderReadiness, providerRuntimeConfiguration, publicProviderReadiness } from '../lib/integrationReadiness';
export { isValidNpi } from '../lib/insuranceValidation';

// --- Idempotency -----------------------------------------------------------
// Claims a unique (scope,key). Returns claimed=false on redelivery, exposing
// the original resultId so callers can return the first result instead of
// creating a duplicate record.
export async function claimIdempotency(scope: string, key: string, tenantId?: string): Promise<{ claimed: boolean; resultId: string | null }> {
  try {
    await db.idempotencyKey.create({ data: { scope, key, tenantId } });
    return { claimed: true, resultId: null };
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') {
      const existing = await db.idempotencyKey.findUnique({ where: { scope_key: { scope, key } } });
      return { claimed: false, resultId: existing?.resultId ?? null };
    }
    throw error;
  }
}

async function recordIdempotencyResult(scope: string, key: string, resultId: string) {
  await db.idempotencyKey.updateMany({ where: { scope, key }, data: { resultId } });
}

async function lockStripeReconciliation(
  tx: Prisma.TransactionClient,
  eventId: string,
  paymentRequestId: string,
): Promise<{ eventComplete: boolean; paymentStatus: string | null }> {
  // Event serialization prevents simultaneous delivery of the same Stripe event
  // from treating an in-progress claim as a crashed attempt. Request serialization
  // also collapses related Stripe event types (for example Checkout Session and
  // PaymentIntent success events) onto one payment state-machine transition.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'stripe.webhook:' + eventId}, 0))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.request:' + paymentRequestId}, 0))`;
  const claim = await tx.idempotencyKey.findUnique({
    where: { scope_key: { scope: 'stripe.webhook', key: eventId } },
    select: { resultId: true },
  });
  const payment = await tx.paymentRequest.findUnique({ where: { id: paymentRequestId }, select: { status: true } });
  return { eventComplete: Boolean(claim?.resultId), paymentStatus: payment?.status ?? null };
}

// --- Stripe signature verification (no SDK; manual HMAC per Stripe spec) ----
const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

function verifyStripeSignature(rawBody: Buffer | undefined, signatureHeader: string | undefined, secret: string): boolean {
  if (!rawBody || !signatureHeader) return false;
  const parts = signatureHeader.split(',').reduce<Record<string, string[]>>((acc, part) => {
    const [name, value] = part.split('=');
    if (name && value) (acc[name.trim()] ??= []).push(value.trim());
    return acc;
  }, {});
  const timestamp = parts.t?.[0];
  const signatures = parts.v1 ?? [];
  if (!timestamp || signatures.length === 0) return false;
  // Reject replays outside the tolerance window.
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > STRIPE_SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
  const expectedBuffer = Buffer.from(expected);
  return signatures.some(signature => {
    const signatureBuffer = Buffer.from(signature);
    return expectedBuffer.length === signatureBuffer.length && timingSafeEqual(expectedBuffer, signatureBuffer);
  });
}

export type ProviderMode = 'mock' | 'sandbox' | 'live';
export class ProviderOperationError extends Error {
  constructor(public readonly provider: string, operation: string) {
    super(`${provider} ${operation} is unavailable`);
    this.name = 'ProviderOperationError';
  }
}
export class EligibilityFactsError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Live eligibility requires: ${missing.join(', ')}`);
    this.name = 'EligibilityFactsError';
  }
}
type EligibilityPayload = {
  [key: string]: unknown;
  benefitsInformation?: Record<string, unknown> | Record<string, unknown>[];
  coverageStatus?: unknown;
  eligibilityStatus?: unknown;
  status?: unknown;
  authorizationRequired?: unknown;
  warnings?: unknown[];
  errors?: unknown;
  rejectReason?: unknown;
  aaaReject?: unknown;
  id?: unknown;
};
type StripePayload = {
  [key: string]: unknown;
  id?: unknown;
  url?: unknown;
  active?: unknown;
  status?: unknown;
  payment_status?: unknown;
  amount_total?: unknown;
  amount_subtotal?: unknown;
  currency?: unknown;
  error?: unknown;
};

const uuid = z.string().uuid();
const moneyAmount = z.coerce.number().finite().positive().max(1_000_000)
  .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-7, 'Amount must have at most two decimal places');
const nonnegativeMoneyAmount = z.coerce.number().finite().min(0).max(1_000_000)
  .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-7, 'Amount must have at most two decimal places');
const listLimit = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  branchId: uuid.optional(),
  patientId: uuid.optional(),
  appointmentId: uuid.optional(),
});

const billingRead = requirePermission('billing:read');
const billingWrite = requirePermission('billing:write');
// Segregation of duties: marking money as COLLECTED (which mints a succeeded
// transaction / settles a deposit with no real money movement) is a controller
// action. FRONT_DESK may edit non-financial status but must NOT self-attest a
// collection — mirrors the deposit-waiver gate, which also excludes FRONT_DESK.
const COLLECT_PRIVILEGED_ROLES = ['OWNER', 'ADMIN', 'MANAGER', 'BILLING'] as const;
// Constrained, auditable status vocabularies (no unvalidated free-string status).
const PAYMENT_REQUEST_STATUSES = ['pending', 'link_sent', 'collected', 'failed', 'expired', 'cancelled', 'refunded'] as const;
const DEPOSIT_REQUIREMENT_STATUSES = ['required', 'requested', 'link_sent', 'collected', 'waived', 'cancelled', 'failed', 'expired', 'refunded'] as const;
const MANUAL_ELIGIBILITY_STATUSES = ['verified', 'inactive', 'needs_review'] as const;
// Payments & deposits routes additionally require the payments_deposits entitlement.
const paymentsFeature = requireFeature('payments_deposits');
// Insurance/eligibility routes require the insurance_eligibility entitlement.
const insuranceFeature = requireFeature('insurance_eligibility');

function isCancelledPaymentState(status: string): boolean {
  return status === 'cancelled' || status.startsWith('cancelled_');
}

function isManualReconciliationEligible(status: string): boolean {
  return !isCancelledPaymentState(status) && status !== 'refunded';
}

function isExternalProviderMode(mode: string): boolean {
  return mode === 'live' || mode === 'sandbox';
}

function isActionableStripeReference(kind: 'refund' | 'provider_session_cancellation', reference: string | null): boolean {
  if (!reference) return false;
  return kind === 'refund' ? /^(ch|pi)_/.test(reference) : reference.startsWith('cs_');
}

type StripeReferenceType = 'checkout_session' | 'payment_intent' | 'charge' | 'dispute' | 'refund';

function stripeReferenceType(reference: string): StripeReferenceType | null {
  if (reference.startsWith('cs_')) return 'checkout_session';
  if (reference.startsWith('pi_')) return 'payment_intent';
  if (reference.startsWith('ch_')) return 'charge';
  if (reference.startsWith('dp_')) return 'dispute';
  if (reference.startsWith('re_')) return 'refund';
  return null;
}

async function persistStripeReferenceAliases(
  tx: Prisma.TransactionClient,
  payment: { id: string; tenantId: string; providerReference: string | null },
  references: readonly string[],
  sourceEventId: string,
): Promise<void> {
  const typed = [...new Set([payment.providerReference, ...references])]
    .filter((reference): reference is string => typeof reference === 'string')
    .map(reference => ({ reference, referenceType: stripeReferenceType(reference) }))
    .filter((row): row is { reference: string; referenceType: StripeReferenceType } => row.referenceType !== null)
    .sort((left, right) => left.reference.localeCompare(right.reference));
  for (const alias of typed) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'stripe.reference:' + alias.reference}, 0))`;
    const existing = await tx.paymentProviderReference.findUnique({
      where: { provider_reference: { provider: 'stripe', reference: alias.reference } },
      select: { tenantId: true, paymentRequestId: true },
    });
    const persisted = existing ?? await tx.paymentProviderReference.create({
      data: {
        tenantId: payment.tenantId,
        paymentRequestId: payment.id,
        provider: 'stripe',
        reference: alias.reference,
        referenceType: alias.referenceType,
        sourceEventId,
      },
      select: { tenantId: true, paymentRequestId: true },
    });
    if (persisted.tenantId !== payment.tenantId || persisted.paymentRequestId !== payment.id) {
      throw new Error('STRIPE_PROVIDER_REFERENCE_ALIAS_CONFLICT');
    }
  }
}

function paymentAuditData(request: FastifyRequest, action: string, resource: string, resourceId: string, metadata?: Prisma.InputJsonObject): Prisma.AuditEventUncheckedCreateInput {
  return {
    tenantId: request.auth.tenantId,
    actorUserId: request.auth.userId,
    requestId: request.id,
    ipAddress: request.ip,
    userAgent: request.headers['user-agent'],
    action,
    resource,
    resourceId,
    metadata,
  };
}

type RevenueContext = {
  tenantId: string;
  branchId?: string;
};

type EligibilityCheckContext = RevenueContext & {
  serviceType?: string;
  dateOfService?: Date;
  patient?: {
    id: string;
    firstName: string;
    lastName: string;
    branchId: string;
    lifecycleStage: string;
    churnRisk: number;
    outstandingBalance: number;
    lifetimeValue: number;
    email?: string | null;
    phone?: string | null;
    dateOfBirth?: Date | null;
  };
  appointment?: {
    id: string;
    branchId: string;
    service: string;
    startsAt: Date;
    value: number;
    noShowRisk: number;
    providerRef?: string | null;
  };
  payer?: {
    id: string;
    name: string;
    tradingPartnerServiceId?: string | null;
    sourceProvider: string;
  };
  policy?: {
    id: string;
    planName: string;
    memberId: string;
    groupNumber?: string | null;
    subscriberName?: string | null;
  };
};

export type PaymentRequestContext = RevenueContext & {
  // Pre-reserved local request id. When present it is the only correlation id
  // sent to the processor and also drives provider idempotency.
  paymentRequestId?: string;
  amount: number;
  reason: string;
  patient?: {
    id: string;
    firstName: string;
    lastName: string;
    branchId: string;
    outstandingBalance: number;
    lifecycleStage: string;
    churnRisk: number;
  };
  appointment?: {
    id: string;
    branchId: string;
    service: string;
    startsAt: Date;
    value: number;
    noShowRisk: number;
  };
  eligibility?: {
    id: string;
    coverageStatus: string;
    planName: string;
    payerName: string;
    copay: number;
    deductibleRemaining: number;
    coinsurance: number;
    coverageActive: boolean;
    eligibilityMessage: string;
    payerReference?: string | null;
  };
  depositRule?: {
    id: string;
    name: string;
    ruleType: string;
    depositRequired: boolean;
    amountType: string;
    amountValue: number;
    refundable: boolean;
    cancellationWindowHours: number;
  };
  depositRequirement?: {
    id: string;
    status: string;
    requiredAmount: number;
    collectedAmount: number;
  };
};

type EligibilityOutcome = {
  coverageStatus: string;
  memberId: string;
  planName: string;
  payerName: string;
  copay: number | null;
  deductibleRemaining: number | null;
  coinsurance: number | null;
  coverageActive: boolean;
  eligibilityMessage: string;
  payerReference: string | null;
  checkedAt: string;
  providerMode: ProviderMode;
  providerName: string;
  needsPriorAuth: boolean;
  priorAuthRequired: boolean | null;
  benefitUncertainty: boolean;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  recommendedAction: string;
  revenueAtRisk: number | null;
  // Honesty flags: when the live payer 271 omits a benefit field we do NOT invent a
  // number. `missingBenefitFields` names the omitted fields and `benefitDataIncomplete`
  // marks the estimate as incomplete so no fabricated dollar figure is shown as real.
  benefitDataIncomplete: boolean;
  missingBenefitFields: string[];
  invalidBenefitFields: string[];
  rawResponse?: unknown;
  storeRawResponse: boolean;
};

export type PaymentOutcome = {
  amount: number;
  currency: string;
  status: string;
  provider: string;
  providerMode: ProviderMode;
  providerReference: string;
  paymentUrl?: string;
  message: string;
  rawResponse?: unknown;
  storeRawResponse: boolean;
};

function toNumber(value: unknown) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber: () => number }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return 0;
}

function toOptionalNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber: () => number }).toNumber === 'function') {
    const parsed = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function strictMinorUnits(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    if (candidate == null || candidate === '') continue;
    const parsed = typeof candidate === 'number'
      ? candidate
      : typeof candidate === 'string' && /^\d+$/.test(candidate) ? Number(candidate) : Number.NaN;
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    return null;
  }
  return null;
}

type BenefitNumberDomain = 'nonnegative_money' | 'coinsurance_decimal';

function isMissingBenefitValue(value: unknown): boolean {
  return value == null || (typeof value === 'string' && !value.trim());
}

function benefitNumberInDomain(value: unknown, domain: BenefitNumberDomain): number | null {
  const parsed = toOptionalNumber(value);
  if (parsed == null || parsed < 0) return null;
  if (domain === 'coinsurance_decimal' && parsed > 1) return null;
  return parsed;
}

function resolveBenefitNumber(
  primaryCandidates: unknown[],
  fallbackCandidates: unknown[],
  domain: BenefitNumberDomain,
): { value: number | null; invalid: boolean } {
  const primary = primaryCandidates.find(value => !isMissingBenefitValue(value));
  if (primary !== undefined) {
    const value = benefitNumberInDomain(primary, domain);
    return { value, invalid: value == null };
  }
  const suppliedFallbacks = fallbackCandidates.filter(value => !isMissingBenefitValue(value));
  if (!suppliedFallbacks.length) return { value: null, invalid: false };
  const normalized = suppliedFallbacks.map(value => benefitNumberInDomain(value, domain));
  if (normalized.some(value => value == null)) return { value: null, invalid: true };
  const distinct = [...new Set(normalized as number[])];
  return distinct.length === 1
    ? { value: distinct[0], invalid: false }
    : { value: null, invalid: true };
}

function asRecord(value: unknown) {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

// --- Money helpers ---------------------------------------------------------
// Preserve cents. `Math.round(amount)` (whole dollars) silently overbills — a
// $45.50 charge became $46 and a 15%-of-$150 = $22.50 deposit became $23. Money
// amounts are rounded to 2 decimals; Stripe minor units are the exact integer
// cents (`Math.round(amount * 100)`), never `roundedDollars * 100`.
export function roundMoney(amount: number): number {
  const value = Number.isFinite(amount) ? amount : 0;
  return Math.max(0, Math.round(value * 100) / 100);
}
export function toMinorUnits(amount: number): string {
  const value = Number.isFinite(amount) ? amount : 0;
  return String(Math.max(0, Math.round(value * 100)));
}

// Decrement a patient's outstanding balance by a collected amount, clamped at 0
// (the column has a non-negative CHECK constraint). Tenant-scoped. Returns a
// Runs on the caller's transaction client when atomic with a collection.
function decrementOutstandingBalance(tenantId: string, patientId: string, amount: number, client: Prisma.TransactionClient = db) {
  return client.$executeRaw`UPDATE "Patient" SET "outstandingBalance" = GREATEST(0, "outstandingBalance" - ${amount}::numeric) WHERE "id" = ${patientId}::uuid AND "tenantId" = ${tenantId}::uuid`;
}

async function fetchJsonWithTimeout(url: string, init: RequestInit, timeoutMs = 6000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const body = await response.json().catch(async () => ({ error: await response.text() }));
    return { response, body };
  } finally {
    clearTimeout(timeout);
  }
}

function branchFilter(request: FastifyRequest, branchId?: string) {
  if (request.auth.branchId) {
    if (branchId && branchId !== request.auth.branchId) {
      throw request.server.httpErrors.forbidden('Your account is restricted to another branch');
    }
    return { branchId: request.auth.branchId };
  }
  return branchId ? { branchId } : {};
}

function branchIdForWrite(request: FastifyRequest, branchId?: string) {
  if (request.auth.branchId) {
    if (branchId && branchId !== request.auth.branchId) {
      throw request.server.httpErrors.forbidden('Your account is restricted to another branch');
    }
    return request.auth.branchId;
  }
  return branchId;
}

function todayRange() {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

function numberFromDateDistance(base: number, modifier: number) {
  return Math.max(0, Math.round(base + modifier));
}

function inferPayerReference(input: { payerName: string; patientId?: string; appointmentId?: string }) {
  return `${input.payerName.replace(/\s+/g, '-').toUpperCase()}-${(input.patientId ?? input.appointmentId ?? randomUUID()).slice(0, 8)}`;
}

export type CoverageDisposition = 'active' | 'inactive' | 'uncertain';

const ACTIVE_COVERAGE_STATUSES = new Set(['active', 'active coverage', 'covered', 'eligible']);
const INACTIVE_COVERAGE_STATUSES = new Set(['inactive', 'inactive coverage', 'not covered', 'ineligible', 'terminated']);
const ACTIVE_BENEFIT_CODES = new Set(['1', '2', '3', '4', '5']);
const INACTIVE_BENEFIT_CODES = new Set(['6', '7', '8']);
const ACTIVE_FINANCIAL_BENEFIT_CODES = new Set(['A', 'B', 'C', 'G', 'H']);
const PLACEHOLDER_TOKEN = /^(?:TEST|DEMO|SAMPLE|UNKNOWN|PLACEHOLDER|FAKE|DUMMY|NA|NONE)(?:\d+|PATIENT|USER|MEMBER|PAYER|PROVIDER|PARTNER|ORG|ORGANIZATION|HEALTH|HEALTHPLAN|CLINIC|PRACTICE|BILLING)?$/;
const X12_RESERVED_DELIMITER = /[*:~^|]/;

function isPlaceholderFact(value: string | null | undefined): boolean {
  const compact = value?.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '') ?? '';
  return !compact || PLACEHOLDER_TOKEN.test(compact);
}

function isMeaninglessOrganization(value: string | null | undefined): boolean {
  const compact = value?.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '') ?? '';
  return isPlaceholderFact(value)
    || compact.length < 3
    || !/[A-Z]/.test(compact)
    || ['PROVIDER', 'ORGANIZATION', 'CLINIC', 'PRACTICE', 'HEALTHCARE', 'MEDICAL', 'PAYER', 'INSURANCE', 'HEALTHPLAN'].includes(compact);
}

function canonicalCoverageStatus(value: unknown): 'active' | 'inactive' | null {
  if (typeof value !== 'string') return null;
  const exact = value.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (ACTIVE_COVERAGE_STATUSES.has(exact)) return 'active';
  if (INACTIVE_COVERAGE_STATUSES.has(exact)) return 'inactive';
  return null;
}

function exactBooleanIndicator(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  if (typeof value !== 'string') return null;
  const exact = value.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (['true', 'yes', 'y', 'required'].includes(exact)) return true;
  if (['false', 'no', 'n', 'not required'].includes(exact)) return false;
  return null;
}

function containsAaaError(value: unknown, depth = 0): boolean {
  if (depth > 6 || value == null) return false;
  if (Array.isArray(value)) return value.some(item => containsAaaError(item, depth + 1));
  if (typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if ('aaaErrors' in row && (!Array.isArray(row.aaaErrors) || row.aaaErrors.length > 0)) return true;
  return Object.values(row).some(item => containsAaaError(item, depth + 1));
}

function parseStediDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) return null;
  const exact = value;
  const date = new Date(`${exact.slice(0, 4)}-${exact.slice(4, 6)}-${exact.slice(6, 8)}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (date.getUTCFullYear() !== Number(exact.slice(0, 4)) || date.getUTCMonth() + 1 !== Number(exact.slice(4, 6)) || date.getUTCDate() !== Number(exact.slice(6, 8))) return null;
  return date;
}

type StediDatePeriod = { start: number; end: number };

function parseStediDatePeriod(value: unknown): StediDatePeriod | null {
  if (typeof value !== 'string') return null;
  const exact = value;
  if (!/^\d{8}(?:-\d{8})?$/.test(exact)) return null;
  const [startValue, endValue = startValue] = exact.split('-', 2);
  const start = parseStediDate(startValue);
  const end = parseStediDate(endValue);
  if (!start || !end || start > end) return null;
  return { start: start.getTime(), end: end.getTime() };
}

function dateInformationResult(
  dates: Record<string, unknown>,
  keys: readonly string[],
  target: number,
): { present: boolean; validAndMatching: boolean } {
  let present = false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(dates, key)) continue;
    present = true;
    const period = parseStediDatePeriod(dates[key]);
    if (!period || target < period.start || target > period.end) {
      return { present: true, validAndMatching: false };
    }
  }
  return { present, validAndMatching: true };
}

function coverageDateInvalidOrConflict(payload: Record<string, unknown>, applicableBenefitRows: Record<string, unknown>[], serviceDate: Date): boolean {
  if (Number.isNaN(serviceDate.getTime())) return true;
  const target = Date.UTC(serviceDate.getUTCFullYear(), serviceDate.getUTCMonth(), serviceDate.getUTCDate());
  if ('planDateInformation' in payload && (!payload.planDateInformation || typeof payload.planDateInformation !== 'object' || Array.isArray(payload.planDateInformation))) return true;

  // Official 271 precedence: an applicable benefit's service/admission date
  // qualifies that benefit and overrides plan-level dates. Every supplied
  // qualifier must be a strict real YYYYMMDD single date or inclusive range.
  let benefitOverridePresent = false;
  for (const row of applicableBenefitRows) {
    if (!Object.prototype.hasOwnProperty.call(row, 'benefitsDateInformation')) continue;
    if (!row.benefitsDateInformation || typeof row.benefitsDateInformation !== 'object' || Array.isArray(row.benefitsDateInformation)) return true;
    const result = dateInformationResult(asRecord(row.benefitsDateInformation), ['service', 'admission'], target);
    benefitOverridePresent ||= result.present;
    if (!result.validAndMatching) return true;
  }
  if (benefitOverridePresent) return false;

  const planResult = dateInformationResult(
    asRecord(payload.planDateInformation),
    ['plan', 'eligibility', 'planBegin', 'admission', 'service'],
    target,
  );
  return !planResult.validAndMatching;
}

function rowAppliesToService(row: Record<string, unknown>, serviceTypeCode?: string): boolean {
  if (!serviceTypeCode) return true;
  return Array.isArray(row.serviceTypeCodes)
    && row.serviceTypeCodes.some(value => typeof value === 'string' && value.trim().toUpperCase() === serviceTypeCode);
}

/** Official Stedi 271 semantics: planStatus uses status/statusCode while
 * benefitsInformation uses code/name. All evidence is scoped to the requested
 * service type and date; rejects, malformed structures and conflicts fail closed.
 */
export function normalizeCoverageDisposition(
  response: unknown,
  options: { serviceTypeCode?: string; dateOfService?: Date } = {},
): CoverageDisposition {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return 'uncertain';
  const payload = asRecord(response) as EligibilityPayload;
  if ('benefitsInformation' in payload && (!Array.isArray(payload.benefitsInformation) || payload.benefitsInformation.some(row => !row || typeof row !== 'object' || Array.isArray(row)))) return 'uncertain';
  if ('planStatus' in payload && (!Array.isArray(payload.planStatus) || payload.planStatus.some(row => !row || typeof row !== 'object' || Array.isArray(row)))) return 'uncertain';
  const benefitRows = Array.isArray(payload.benefitsInformation) ? payload.benefitsInformation.map(asRecord) : [];
  const planStatusRows = Array.isArray(payload.planStatus) ? payload.planStatus.map(asRecord) : [];
  const serviceTypeCode = options.serviceTypeCode?.trim().toUpperCase();
  if (serviceTypeCode && [...benefitRows, ...planStatusRows].some(row => (
    'serviceTypeCodes' in row
    && (!Array.isArray(row.serviceTypeCodes) || row.serviceTypeCodes.some(value => typeof value !== 'string' || !value.trim()))
  ))) return 'uncertain';
  const applicableBenefitRows = benefitRows.filter(row => rowAppliesToService(row, serviceTypeCode));
  const statuses = new Set<'active' | 'inactive'>();

  for (const row of planStatusRows.filter(row => rowAppliesToService(row, serviceTypeCode))) {
    for (const candidate of [row.status, row.coverageStatus, row.eligibilityStatus]) {
      const normalized = canonicalCoverageStatus(candidate);
      if (normalized) statuses.add(normalized);
    }
    const code = typeof row.statusCode === 'string' ? row.statusCode.trim().toUpperCase() : '';
    if (ACTIVE_BENEFIT_CODES.has(code)) statuses.add('active');
    if (INACTIVE_BENEFIT_CODES.has(code)) statuses.add('inactive');
  }

  for (const row of applicableBenefitRows) {
    for (const candidate of [row.status, row.coverageStatus, row.eligibilityStatus, row.name]) {
      const normalized = canonicalCoverageStatus(candidate);
      if (normalized) statuses.add(normalized);
    }
    const code = typeof row.code === 'string' ? row.code.trim().toUpperCase() : '';
    if (ACTIVE_BENEFIT_CODES.has(code) || ACTIVE_FINANCIAL_BENEFIT_CODES.has(code)) statuses.add('active');
    if (INACTIVE_BENEFIT_CODES.has(code) || code === 'I') statuses.add('inactive');
  }

  const errorsMalformed = payload.errors != null && !Array.isArray(payload.errors);
  const hasReject = errorsMalformed
    || (Array.isArray(payload.errors) && payload.errors.length > 0)
    || containsAaaError(payload)
    || benefitRows.some(row => String(row.code ?? '').trim().toUpperCase() === 'V')
    || payload.rejectReason != null
    || payload.aaaReject != null
    || String(payload.status ?? '').trim().toUpperCase() === 'ERROR'
    || String(payload.transactionSetAcknowledgement ?? '').trim().toUpperCase() === 'R'
    || payload.implementationTransactionSetSyntaxError != null;
  if (hasReject || coverageDateInvalidOrConflict(payload, applicableBenefitRows, options.dateOfService ?? new Date()) || statuses.size !== 1) return 'uncertain';
  return statuses.has('active') ? 'active' : 'inactive';
}

function deriveCoverageMessage(outcome: Pick<EligibilityOutcome, 'coverageActive' | 'copay' | 'deductibleRemaining' | 'coinsurance' | 'needsPriorAuth' | 'benefitUncertainty'>) {
  if (!outcome.coverageActive) return 'Coverage inactive or not confirmed. Verify insurance before the visit.';
  if (outcome.needsPriorAuth) return 'Coverage is active but prior authorisation is recommended before treatment.';
  if (outcome.benefitUncertainty) return 'Benefits are active, but the response contains uncertainty and should be reviewed.';
  if (outcome.copay == null || outcome.deductibleRemaining == null || outcome.coinsurance == null) return 'Coverage is active, but financial benefits are unknown and must be reviewed before quoting or collecting.';
  if (outcome.deductibleRemaining > 1000) return 'Coverage is active, but the deductible is still high enough to review before the visit.';
  if (outcome.copay > 0) return 'Coverage is active and a patient responsibility amount is available for review.';
  return 'Coverage is active and no immediate insurance risk was detected.';
}

function buildEligibilityRiskLevel(outcome: Pick<EligibilityOutcome, 'coverageActive' | 'copay' | 'deductibleRemaining' | 'coinsurance' | 'needsPriorAuth' | 'benefitUncertainty'>): 'LOW' | 'MEDIUM' | 'HIGH' {
  if (!outcome.coverageActive) return 'HIGH';
  if (outcome.needsPriorAuth || outcome.benefitUncertainty || outcome.deductibleRemaining == null || outcome.copay == null || outcome.coinsurance == null || outcome.deductibleRemaining > 1000) return 'MEDIUM';
  return 'LOW';
}

function buildRecommendedAction(outcome: Pick<EligibilityOutcome, 'coverageActive' | 'copay' | 'deductibleRemaining' | 'coinsurance' | 'needsPriorAuth' | 'benefitUncertainty'>) {
  if (outcome.benefitUncertainty) return 'Review payer benefit and authorization uncertainty; do not quote, request a deposit, or collect an insurance amount.';
  if (!outcome.coverageActive) return 'Request updated insurance before appointment.';
  if (outcome.needsPriorAuth) return 'Submit prior authorization before visit.';
  if (outcome.copay == null || outcome.deductibleRemaining == null || outcome.coinsurance == null) return 'Review incomplete payer benefits; do not quote, request a deposit, or collect an insurance amount.';
  if (outcome.copay > 0) return `Review the $${Math.round(outcome.copay)} payer-reported copay before collection.`;
  if (outcome.deductibleRemaining > 0) return 'Review deductible exposure with the patient before arrival.';
  return 'Coverage is active and no immediate action is required.';
}

function deriveEligibilityRisk(outcome: Pick<EligibilityOutcome, 'coverageActive' | 'deductibleRemaining' | 'needsPriorAuth' | 'benefitUncertainty'>) {
  const alerts: string[] = [];
  if (!outcome.coverageActive) alerts.push('Inactive coverage');
  if (outcome.deductibleRemaining != null && outcome.deductibleRemaining > 1000) alerts.push('High deductible');
  if (outcome.needsPriorAuth) alerts.push('Prior authorisation required');
  if (outcome.benefitUncertainty) alerts.push('Benefit uncertainty');
  return alerts;
}

function missingBenefitFieldsFrom(value: unknown): Set<string> {
  const fields = asRecord(value).missingBenefitFields;
  return new Set(Array.isArray(fields) ? fields.filter((field): field is string => typeof field === 'string') : []);
}

function priorAuthRequirementFrom(value: unknown): boolean | null {
  const requirement = asRecord(value).priorAuthRequired;
  return requirement === true || requirement === false ? requirement : null;
}

async function resolveBranchIdAndEntities(request: FastifyRequest, context: RevenueContext, input: { branchId?: string; patientId?: string; appointmentId?: string }) {
  if (input.branchId) {
    assertBranchAccess(request, input.branchId);
  }
  const branchId = request.auth.branchId ?? input.branchId ?? context.branchId;
  let patient = null as null | {
    id: string;
    firstName: string;
    lastName: string;
    branchId: string;
    lifecycleStage: string;
    churnRisk: number;
    outstandingBalance: number;
    lifetimeValue: number;
    email?: string | null;
    phone?: string | null;
    dateOfBirth?: Date | null;
  };
  let appointment = null as null | {
    id: string;
    branchId: string;
    service: string;
    startsAt: Date;
    value: number;
    noShowRisk: number;
    providerRef?: string | null;
  };
  let appointmentPatientId: string | null = null;

  if (input.patientId) {
    const row = await db.patient.findFirst({
      where: { id: input.patientId, tenantId: context.tenantId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        branchId: true,
        lifecycleStage: true,
        churnRisk: true,
        outstandingBalance: true,
        lifetimeValue: true,
        email: true,
        phone: true,
        dateOfBirth: true,
      },
    });
    if (row) {
      assertBranchAccess(request, row.branchId);
      patient = {
        ...row,
        outstandingBalance: toNumber(row.outstandingBalance),
        lifetimeValue: toNumber(row.lifetimeValue),
      };
    }
  }

  if (input.appointmentId) {
    const row = await db.appointment.findFirst({
      where: { id: input.appointmentId, tenantId: context.tenantId },
      select: {
        id: true,
        branchId: true,
        patientId: true,
        service: true,
        startsAt: true,
        value: true,
        noShowRisk: true,
        providerRef: true,
      },
    });
    if (row) {
      const { patientId: rowPatientId, ...rest } = row;
      assertBranchAccess(request, row.branchId);
      appointmentPatientId = rowPatientId;
      appointment = {
        ...rest,
        value: toNumber(row.value),
      };
      // Safe derivation: when only an appointment is given, resolve its patient
      // server-side (tenant-scoped — no IDOR) so eligibility/intake never needs
      // the caller to pass a patientId redundantly.
      if (!patient && rowPatientId) {
        const p = await db.patient.findFirst({
          where: { id: rowPatientId, tenantId: context.tenantId },
          select: { id: true, firstName: true, lastName: true, branchId: true, lifecycleStage: true, churnRisk: true, outstandingBalance: true, lifetimeValue: true, email: true, phone: true, dateOfBirth: true },
        });
        if (p) patient = { ...p, outstandingBalance: toNumber(p.outstandingBalance), lifetimeValue: toNumber(p.lifetimeValue) };
      }
    }
  }

  if (patient && appointment && appointmentPatientId && patient.id !== appointmentPatientId) {
    throw request.server.httpErrors.badRequest('Patient and appointment do not belong together');
  }
  if (patient && appointment && patient.branchId !== appointment.branchId) {
    throw request.server.httpErrors.badRequest('Patient and appointment must belong to the same branch');
  }
  if (input.branchId && patient && input.branchId !== patient.branchId) {
    throw request.server.httpErrors.badRequest('Patient does not belong to the selected branch');
  }
  if (input.branchId && appointment && input.branchId !== appointment.branchId) {
    throw request.server.httpErrors.badRequest('Appointment does not belong to the selected branch');
  }

  const resolvedBranchId = branchId ?? appointment?.branchId ?? patient?.branchId;
  if (!resolvedBranchId) {
    return { branchId: context.branchId ?? request.auth.branchId ?? input.branchId ?? '', patient, appointment };
  }
  assertBranchAccess(request, resolvedBranchId);
  return { branchId: resolvedBranchId, patient, appointment };
}

async function resolveDepositRuleForBranch(request: FastifyRequest, depositRuleId: string | undefined, branchId: string) {
  if (!depositRuleId) return null;
  const rule = await runWithTenantContext(request.auth.tenantId, tx => tx.depositRule.findFirst({
    where: { id: depositRuleId, tenantId: request.auth.tenantId },
  }));
  if (!rule) throw request.server.httpErrors.notFound('Deposit rule not found');
  if (rule.branchId) {
    assertBranchAccess(request, rule.branchId);
    if (rule.branchId !== branchId) {
      throw request.server.httpErrors.badRequest('Deposit rule does not belong to the selected branch');
    }
  }
  return rule;
}

async function ensurePolicy(context: RevenueContext, entities: Awaited<ReturnType<typeof resolveBranchIdAndEntities>>, payerId?: string, policyId?: string) {
  if (!entities.patient) return null;
  const now = new Date();
  const existing = await db.patientInsurancePolicy.findFirst({
    where: {
      tenantId: context.tenantId, branchId: entities.branchId, patientId: entities.patient.id, active: true,
      effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      ...(policyId ? { id: policyId } : payerId ? { payerId } : { coverageOrder: 1 }),
    },
    orderBy: [{ coverageOrder: 'asc' }, { effectiveFrom: 'desc' }],
    include: { payer: { select: { id: true, name: true, tradingPartnerServiceId: true, sourceProvider: true } } },
  });

  if (existing) {
    return {
      id: existing.id,
      planName: existing.planName,
      memberId: existing.memberId,
      groupNumber: existing.groupNumber,
      subscriberName: existing.subscriberName,
      payer: existing.payer,
    };
  }

  return null;
}

function mapPayer(row: {
  id: string;
  name: string;
  tradingPartnerServiceId?: string | null;
  sourceProvider: string;
  active: boolean;
  sortOrder: number;
}) {
  return {
    id: row.id,
    name: row.name,
    tradingPartnerServiceId: row.tradingPartnerServiceId ?? null,
    sourceProvider: row.sourceProvider,
    active: row.active,
    sortOrder: row.sortOrder,
  };
}

class MockEligibilityProvider {
  providerKey = 'mock';
  displayName = 'Mock Eligibility';
  mode: ProviderMode = 'mock';

  async getPayerList(context: RevenueContext) {
    const rows = await db.insurancePayer.findMany({
      where: { tenantId: context.tenantId, active: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      take: 20,
    });
    return rows.map(mapPayer);
  }

  normalizeEligibilityResponse(_response: unknown, context: EligibilityCheckContext): EligibilityOutcome {
    const patient = context.patient;
    const appointment = context.appointment;
    const serviceName = context.serviceType ?? appointment?.service ?? '';
    const payerName = context.payer?.name ?? 'Mock Payer';
    const planName = context.policy?.planName ?? `${payerName} Standard`;
    const memberId = context.policy?.memberId ?? `TEST-${(patient?.id ?? appointment?.id ?? randomUUID()).slice(0, 8).toUpperCase()}`;
    const highRisk = (patient?.churnRisk ?? appointment?.noShowRisk ?? 0) > 65;
    const coverageActive = !(patient?.lifecycleStage === 'LOST' || patient?.lifecycleStage === 'INACTIVE') || (patient?.churnRisk ?? 0) < 75;
    const deductibleRemaining = numberFromDateDistance(
      appointment?.value ?? 150,
      (patient?.outstandingBalance ?? 0) * 0.65 + (highRisk ? 650 : 220),
    );
    const copay = numberFromDateDistance((appointment?.value ?? 180) * 0.12, highRisk ? 18 : 12);
    const coinsurance = highRisk ? 0.25 : 0.15;
    const needsPriorAuth = (appointment?.value ?? 0) >= 250 || /surgery|injection|procedure|botox|laser|consultation/i.test(serviceName);
    const benefitUncertainty = coverageActive && deductibleRemaining > 1400;
    const coverageStatus = coverageActive ? (benefitUncertainty ? 'uncertain' : 'active') : 'inactive';
    const confirmedCoverageActive = coverageStatus === 'active';
    const riskLevel = buildEligibilityRiskLevel({ coverageActive: confirmedCoverageActive, deductibleRemaining, needsPriorAuth, benefitUncertainty, copay, coinsurance });
    const recommendedAction = buildRecommendedAction({ coverageActive, copay, deductibleRemaining, coinsurance, needsPriorAuth, benefitUncertainty });
    const revenueAtRisk = coverageActive ? 0 : Math.max(185, Math.round((patient?.outstandingBalance ?? 0) * 0.4 + copay));

    return {
      coverageStatus,
      memberId,
      planName,
      payerName,
      copay,
      deductibleRemaining,
      coinsurance,
      coverageActive: confirmedCoverageActive,
      eligibilityMessage: deriveCoverageMessage({ coverageActive, copay, deductibleRemaining, coinsurance, needsPriorAuth, benefitUncertainty }),
      payerReference: inferPayerReference({ payerName, patientId: patient?.id, appointmentId: appointment?.id }),
      checkedAt: new Date().toISOString(),
      providerMode: this.mode,
      providerName: this.displayName,
      needsPriorAuth,
      priorAuthRequired: needsPriorAuth,
      benefitUncertainty,
      riskLevel,
      recommendedAction,
      revenueAtRisk,
      benefitDataIncomplete: false,
      missingBenefitFields: [],
      invalidBenefitFields: [],
      storeRawResponse: false,
    };
  }

  async runEligibilityCheck(_input: EligibilityCheckContext): Promise<EligibilityOutcome> {
    return this.normalizeEligibilityResponse({}, _input);
  }
}

export class StediEligibilityProvider extends MockEligibilityProvider {
  providerKey = 'stedi';
  displayName = 'Stedi Eligibility';
  mode: ProviderMode = env.STEDI_TEST_MODE ? 'sandbox' : 'live';

  async runEligibilityCheck(context: EligibilityCheckContext): Promise<EligibilityOutcome> {
    if (this.mode === 'sandbox') {
      const outcome = await super.runEligibilityCheck(context);
      return {
        ...outcome,
        providerMode: 'sandbox',
        providerName: 'Stedi Eligibility (synthetic sandbox)',
        eligibilityMessage: `${outcome.eligibilityMessage} Synthetic sandbox result; not a payer 271.`,
      };
    }
    if (!env.STEDI_API_KEY) {
      throw new ProviderOperationError(this.displayName, 'eligibility check');
    }

    try {
      const payer = context.payer;
      const patient = context.patient;
      const policy = context.policy;
      const serviceTypeCode = context.serviceType?.trim().toUpperCase() ?? '';
      const tradingPartnerServiceId = payer?.tradingPartnerServiceId?.trim() ?? '';
      const providerOrganizationName = env.STEDI_PROVIDER_ORGANIZATION_NAME?.trim() ?? '';
      const dateOfService = context.dateOfService ?? new Date();
      const missing = [
        !patient?.id ? 'patient' : null,
        isPlaceholderFact(patient?.firstName) || X12_RESERVED_DELIMITER.test(patient?.firstName ?? '') ? 'patient.firstName' : null,
        isPlaceholderFact(patient?.lastName) || X12_RESERVED_DELIMITER.test(patient?.lastName ?? '') ? 'patient.lastName' : null,
        !patient?.dateOfBirth || Number.isNaN(patient.dateOfBirth.getTime()) || patient.dateOfBirth > new Date() || patient.dateOfBirth.getUTCFullYear() < 1900 ? 'patient.dateOfBirth' : null,
        isPlaceholderFact(policy?.memberId)
          || X12_RESERVED_DELIMITER.test(policy?.memberId ?? '')
          || !/^[A-Za-z0-9][A-Za-z0-9 ._/-]{1,79}$/.test(policy?.memberId ?? '') ? 'policy.memberId' : null,
        isMeaninglessOrganization(payer?.name) || X12_RESERVED_DELIMITER.test(payer?.name ?? '') ? 'payer.name' : null,
        payer?.sourceProvider !== 'stedi' ? 'payer.sourceProvider' : null,
        !tradingPartnerServiceId
          || isPlaceholderFact(tradingPartnerServiceId)
          || X12_RESERVED_DELIMITER.test(tradingPartnerServiceId)
          || !/^[A-Za-z0-9][A-Za-z0-9 ._/-]{1,119}$/.test(tradingPartnerServiceId) ? 'payer.tradingPartnerServiceId' : null,
        isMeaninglessOrganization(providerOrganizationName) || X12_RESERVED_DELIMITER.test(providerOrganizationName) ? 'provider.organizationName' : null,
        !isValidNpi(env.STEDI_PROVIDER_NPI) ? 'provider.npi' : null,
        !isSupportedEligibilityServiceType(serviceTypeCode) ? 'encounter.serviceTypeCode' : null,
        Number.isNaN(dateOfService.getTime()) ? 'encounter.dateOfService' : null,
      ].filter((value): value is string => Boolean(value));
      if (missing.length > 0) throw new EligibilityFactsError(missing);

      const subscriber = {
        firstName: patient!.firstName.trim(),
        lastName: patient!.lastName.trim(),
        dateOfBirth: patient!.dateOfBirth!.toISOString().slice(0, 10).replace(/-/g, ''),
        memberId: policy!.memberId.trim(),
      };
      const requestBody = {
        controlNumber: randomUUID().replace(/-/g, '').slice(0, 12),
        tradingPartnerServiceId,
        provider: {
          organizationName: providerOrganizationName,
          npi: env.STEDI_PROVIDER_NPI!,
        },
        subscriber,
        encounter: {
          serviceTypeCodes: [serviceTypeCode],
          dateOfService: dateOfService.toISOString().slice(0, 10).replace(/-/g, ''),
        },
        externalPatientId: patient!.id,
      };
      const { response, body: payload } = await fetchJsonWithTimeout(`${env.STEDI_BASE_URL}/2024-04-01/change/medicalnetwork/eligibility/v3`, {
        method: 'POST',
        headers: {
          Authorization: env.STEDI_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      });
      if (!response.ok) {
        throw new Error(`Stedi eligibility request failed with status ${response.status}`);
      }

      return this.normalizeEligibilityResponse(payload, context);
    } catch (error) {
      if (error instanceof EligibilityFactsError) throw error;
      throw new ProviderOperationError(this.displayName, 'eligibility check');
    }
  }

  normalizeEligibilityResponse(response: unknown, context: EligibilityCheckContext): EligibilityOutcome {
    const payload = asRecord(response) as EligibilityPayload;
    const benefitRows = Array.isArray(payload.benefitsInformation) ? payload.benefitsInformation.map(asRecord) : [];
    const serviceTypeCode = context.serviceType?.trim().toUpperCase();
    const applicableBenefits = benefitRows.filter(row => rowAppliesToService(row, serviceTypeCode));
    const benefits = applicableBenefits[0] ?? {};
    const patientResponsibility = asRecord(benefits.patientResponsibility);
    const deductible = asRecord(benefits.deductible);
    const officeVisit = asRecord(benefits.officeVisit);
    const benefitsSummary = asRecord(benefits.benefits);
    const coverageDisposition = normalizeCoverageDisposition(response, {
      serviceTypeCode,
      dateOfService: context.dateOfService,
    });
    const planName = String(benefits.planCoverage ?? benefits.planName ?? benefits.planDescription ?? context.policy?.planName ?? 'Unknown plan');
    const payerName = String(benefits.payerName ?? benefits.payer ?? context.payer?.name ?? 'Unknown payer');
    const memberId = String(benefits.memberId ?? context.policy?.memberId ?? '');
    // Honesty (P0): do NOT invent coverage numbers. A real 271 that omits copay /
    // deductible / coinsurance is reported as UNKNOWN — never backfilled with a
    // fabricated dollar figure (previously 25 / 850 / 0.2) presented as real coverage.
    const copayResult = resolveBenefitNumber(
      [
        benefits.copay,
        benefits.copayAmount,
        patientResponsibility.copay,
        asRecord(benefits.financialResponsibility).copayAmount,
        officeVisit.copay,
      ],
      applicableBenefits.filter(row => String(row.code ?? '').toUpperCase() === 'B').map(row => row.benefitAmount),
      'nonnegative_money',
    );
    const deductibleResult = resolveBenefitNumber(
      [
        benefits.deductibleRemaining,
        deductible.remaining,
        deductible.remainingAmount,
        benefitsSummary.deductibleRemaining,
      ],
      applicableBenefits
        .filter(row => String(row.code ?? '').toUpperCase() === 'C' && String(row.timeQualifier ?? row.timeQualifierCode ?? '').toLowerCase().match(/remaining|29/))
        .map(row => row.benefitAmount),
      'nonnegative_money',
    );
    const coinsuranceResult = resolveBenefitNumber(
      [benefits.coinsurance, benefits.coInsurance, patientResponsibility.coinsurance],
      applicableBenefits.filter(row => String(row.code ?? '').toUpperCase() === 'A').map(row => row.benefitPercent),
      'coinsurance_decimal',
    );
    const missingBenefitFields: string[] = [];
    const invalidBenefitFields: string[] = [];
    if (copayResult.value == null) missingBenefitFields.push('copay');
    if (deductibleResult.value == null) missingBenefitFields.push('deductibleRemaining');
    if (coinsuranceResult.value == null) missingBenefitFields.push('coinsurance');
    if (copayResult.invalid) invalidBenefitFields.push('copay');
    if (deductibleResult.invalid) invalidBenefitFields.push('deductibleRemaining');
    if (coinsuranceResult.invalid) invalidBenefitFields.push('coinsurance');
    const copay = copayResult.value;
    const deductibleRemaining = deductibleResult.value;
    const coinsurance = coinsuranceResult.value;
    const rawPriorAuthIndicators = [
      benefits.authorizationRequired,
      benefits.priorAuthorizationRequired,
      benefits.authOrCertIndicator,
      payload.authorizationRequired,
      ...applicableBenefits.map(row => row.authOrCertIndicator),
    ];
    const priorAuthUnableToDetermine = rawPriorAuthIndicators.some(value => (
      typeof value === 'string'
      && ['u', 'unable to determine'].includes(value.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '))
    ));
    const priorAuthIndicators = rawPriorAuthIndicators.map(exactBooleanIndicator).filter((value): value is boolean => value != null);
    const priorAuthIndicator = priorAuthIndicators.includes(true) ? true : priorAuthIndicators.includes(false) ? false : null;
    const priorAuthRequired = priorAuthUnableToDetermine ? null : priorAuthIndicator ?? false;
    const needsPriorAuth = priorAuthRequired === true;
    const benefitDataIncomplete = missingBenefitFields.length > 0;
    const invalidBenefitData = invalidBenefitFields.length > 0;
    const coverageStatus = invalidBenefitData || (coverageDisposition === 'active' && Boolean(payload.warnings?.length)) ? 'uncertain' : coverageDisposition;
    const coverageActive = coverageStatus === 'active';
    const benefitUncertainty = coverageStatus === 'uncertain' || benefitDataIncomplete || priorAuthUnableToDetermine;
    const rawPayerReference = benefits.payerReference ?? payload.id;
    const payerReference = typeof rawPayerReference === 'string' && rawPayerReference.trim() ? rawPayerReference.trim() : null;
    const riskLevel = buildEligibilityRiskLevel({ coverageActive, copay, deductibleRemaining, coinsurance, needsPriorAuth, benefitUncertainty });
    const recommendedAction = buildRecommendedAction({ coverageActive, copay, deductibleRemaining, coinsurance, needsPriorAuth, benefitUncertainty });
    const revenueAtRisk = benefitUncertainty || copay == null
      ? null
      : coverageActive ? 0 : Math.max(185, Math.round((context.patient?.outstandingBalance ?? 0) * 0.4 + copay));
    const eligibilityMessage = invalidBenefitData
      ? `Payer response contained invalid ${invalidBenefitFields.join(', ')} values. Treat financial benefits as unknown and review the 271 response before quoting or collecting.`
      : coverageStatus === 'uncertain'
      ? 'Payer coverage status was missing, malformed, rejected, or conflicting. Treat as not verified and review the 271 response.'
      : priorAuthUnableToDetermine
      ? 'Payer could not determine whether authorization or certification is required. Human review is required before treatment or financial action.'
      : benefitDataIncomplete
      ? `Payer response did not include ${missingBenefitFields.join(', ')}; benefit estimate is incomplete and must be verified manually before quoting the patient.`
      : deriveCoverageMessage({ coverageActive, copay, deductibleRemaining, coinsurance, needsPriorAuth, benefitUncertainty });

    return {
      coverageStatus,
      memberId,
      planName,
      payerName,
      copay,
      deductibleRemaining,
      coinsurance,
      coverageActive,
      eligibilityMessage,
      payerReference,
      checkedAt: new Date().toISOString(),
      providerMode: this.mode,
      providerName: this.displayName,
      needsPriorAuth,
      priorAuthRequired,
      benefitUncertainty,
      riskLevel,
      recommendedAction,
      revenueAtRisk,
      benefitDataIncomplete,
      missingBenefitFields,
      invalidBenefitFields,
      rawResponse: payload as Prisma.InputJsonValue,
      storeRawResponse: true,
    };
  }
}

class UnavailableEligibilityProvider extends MockEligibilityProvider {
  constructor(public providerKey: string, public displayName: string) {
    super();
  }

  override async runEligibilityCheck(): Promise<EligibilityOutcome> {
    throw new ProviderOperationError(this.displayName, 'eligibility check');
  }
}

class MockPaymentProvider {
  providerKey = 'mock';
  displayName = 'Mock Payments';
  mode: ProviderMode = 'mock';

  async createPaymentRequest(input: PaymentRequestContext): Promise<PaymentOutcome> {
    const amount = roundMoney(input.amount);
    const providerReference = `mock_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    return {
      amount,
      currency: 'USD',
      status: 'pending',
      provider: this.displayName,
      providerMode: this.mode,
      providerReference,
      paymentUrl: `http://localhost:12000/revenue-protection?payment=${providerReference}`,
      message: 'Mock payment request created for demo and local testing.',
      rawResponse: { providerReference, paymentUrl: `http://localhost:12000/revenue-protection?payment=${providerReference}` },
      storeRawResponse: false,
    };
  }

  async createPaymentLink(input: PaymentRequestContext): Promise<PaymentOutcome> {
    const request = await this.createPaymentRequest(input);
    return {
      ...request,
      message: 'Mock payment link generated for local testing.',
    };
  }

  async getPaymentStatus(reference: string) {
    return {
      amount: 0,
      currency: 'USD',
      status: reference ? 'pending' : 'unknown',
      provider: this.displayName,
      providerMode: this.mode,
      providerReference: reference,
      message: 'Mock payment status lookup.',
      storeRawResponse: false,
    };
  }

  normalizePaymentResponse(response: unknown, input: PaymentRequestContext): PaymentOutcome {
    const payload = asRecord(response);
    return {
      amount: roundMoney(input.amount),
      currency: 'USD',
      status: 'pending',
      provider: this.displayName,
      providerMode: this.mode,
      providerReference: String(payload.providerReference ?? `mock_${randomUUID().slice(0, 8)}`),
      paymentUrl: String(payload.paymentUrl ?? ''),
      message: 'Mock payment response.',
      rawResponse: response,
      storeRawResponse: false,
    };
  }
}

export class StripePaymentProvider extends MockPaymentProvider {
  providerKey = 'stripe';
  displayName = 'Stripe Payments';
  mode: ProviderMode = env.STRIPE_SECRET_KEY?.startsWith('sk_test_') || env.NODE_ENV !== 'production' ? 'sandbox' : 'live';

  private async stripeForm(path: string, fields: Record<string, string>, idempotencyKey?: string): Promise<StripePayload | null> {
    if (!env.STRIPE_SECRET_KEY) return null;
    const body = new URLSearchParams(fields);
    const { response, body: payload } = await fetchJsonWithTimeout(`https://api.stripe.com${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body,
    });
    if (!response.ok) throw new Error(payload && payload.error ? JSON.stringify(payload.error) : 'Stripe request failed');
    return payload;
  }

  async createPaymentRequest(input: PaymentRequestContext): Promise<PaymentOutcome> {
    if (!env.STRIPE_SECRET_KEY) throw new ProviderOperationError(this.displayName, 'checkout session creation');
    if (input.appointment && !input.paymentRequestId) {
      throw new ProviderOperationError(this.displayName, 'appointment checkout without a reserved local payment request');
    }

    try {
      const amount = roundMoney(input.amount);
      const correlationId = input.paymentRequestId ?? randomUUID();
      const payload = await this.stripeForm('/v1/checkout/sessions', {
        mode: 'payment',
        success_url: env.STRIPE_SUCCESS_URL,
        cancel_url: env.STRIPE_CANCEL_URL,
        client_reference_id: correlationId,
        'line_items[0][price_data][currency]': 'usd',
        'line_items[0][price_data][product_data][name]': 'Clinic payment request',
        'line_items[0][price_data][product_data][description]': 'Payment requested by your clinic',
        'line_items[0][price_data][unit_amount]': toMinorUnits(amount),
        'line_items[0][quantity]': '1',
        'metadata[carecommand_payment_request_id]': correlationId,
        'payment_intent_data[metadata][carecommand_payment_request_id]': correlationId,
      }, `carecommand-payment-request:${correlationId}`);
      if (!payload) throw new ProviderOperationError(this.displayName, 'checkout session creation');
      return {
        amount,
        currency: 'USD',
        status: payload.payment_status === 'paid' ? 'paid' : 'pending',
        provider: this.displayName,
        providerMode: this.mode,
        providerReference: String(payload.id),
        paymentUrl: String(payload.url ?? ''),
        message: 'Stripe checkout session created.',
        rawResponse: payload,
        storeRawResponse: true,
      };
    } catch {
      throw new ProviderOperationError(this.displayName, 'checkout session creation');
    }
  }

  async createPaymentLink(input: PaymentRequestContext): Promise<PaymentOutcome> {
    // Stripe Payment Links are reusable catalog objects and cannot safely
    // represent one patient's one-time obligation. Issue a one-time Checkout
    // Session instead, correlated to the pre-reserved local request.
    return this.createPaymentRequest(input);
  }

  async getPaymentStatus(reference: string) {
    if (!env.STRIPE_SECRET_KEY) throw new ProviderOperationError(this.displayName, 'status lookup');
    try {
      const path = reference.startsWith('plink_') ? `/v1/payment_links/${reference}` : `/v1/checkout/sessions/${reference}`;
      const { response, body: payload } = await fetchJsonWithTimeout(`https://api.stripe.com${path}`, {
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
      });
      if (!response.ok || !payload) throw new ProviderOperationError(this.displayName, 'status lookup');
      const status = String(payload.payment_status ?? payload.active ?? 'pending');
      return {
        amount: toNumber(payload.amount_total ?? payload.amount_subtotal ?? 0) / 100,
        currency: String(payload.currency ?? 'USD').toUpperCase(),
        status,
        provider: this.displayName,
        providerMode: this.mode,
        providerReference: reference,
        paymentUrl: String(payload.url ?? ''),
        message: 'Stripe payment status retrieved.',
        rawResponse: payload as Prisma.InputJsonValue,
        storeRawResponse: true,
      };
    } catch {
      throw new ProviderOperationError(this.displayName, 'status lookup');
    }
  }

  async initiateRefund(reference: string, amount: number, operationId: string): Promise<{ providerReference: string; status: string }> {
    if (!env.STRIPE_SECRET_KEY || !/^(ch|pi)_/.test(reference)) throw new ProviderOperationError(this.displayName, 'refund initiation');
    try {
      const payload = await this.stripeForm('/v1/refunds', {
        ...(reference.startsWith('ch_') ? { charge: reference } : { payment_intent: reference }),
        amount: toMinorUnits(amount),
        'metadata[carecommand_operation_id]': operationId,
      }, `carecommand-refund:${operationId}`);
      if (!payload || typeof payload.id !== 'string') throw new ProviderOperationError(this.displayName, 'refund initiation');
      return { providerReference: payload.id, status: String(payload.status ?? 'pending') };
    } catch {
      throw new ProviderOperationError(this.displayName, 'refund initiation');
    }
  }

  async expireCheckoutSession(reference: string, operationId: string): Promise<{ providerReference: string; status: string }> {
    if (!env.STRIPE_SECRET_KEY || !reference.startsWith('cs_')) throw new ProviderOperationError(this.displayName, 'checkout expiration');
    try {
      const payload = await this.stripeForm(`/v1/checkout/sessions/${encodeURIComponent(reference)}/expire`, {}, `carecommand-expire:${operationId}`);
      if (!payload || typeof payload.id !== 'string' || payload.status !== 'expired') throw new ProviderOperationError(this.displayName, 'checkout expiration');
      return { providerReference: payload.id, status: 'expired' };
    } catch {
      throw new ProviderOperationError(this.displayName, 'checkout expiration');
    }
  }
}

class UnavailablePaymentProvider extends MockPaymentProvider {
  constructor(public providerKey: string, public displayName: string) {
    super();
  }

  override async createPaymentRequest(): Promise<PaymentOutcome> {
    throw new ProviderOperationError(this.displayName, 'payment request creation');
  }

  override async createPaymentLink(): Promise<PaymentOutcome> {
    throw new ProviderOperationError(this.displayName, 'payment link creation');
  }

  override async getPaymentStatus(): Promise<never> {
    throw new ProviderOperationError(this.displayName, 'status lookup');
  }
}

export function createInsuranceProvider() {
  switch (env.INSURANCE_PROVIDER) {
    case 'stedi':
      return env.STEDI_TEST_MODE || env.STEDI_API_KEY
        ? new StediEligibilityProvider()
        : new UnavailableEligibilityProvider('stedi', 'Stedi Eligibility');
    case 'availity':
      return new UnavailableEligibilityProvider('availity', 'Availity Eligibility');
    case 'pverify':
      return new UnavailableEligibilityProvider('pverify', 'pVerify Eligibility');
    case 'optum':
      return new UnavailableEligibilityProvider('optum', 'Optum Eligibility');
    case 'mock':
    default:
      return new MockEligibilityProvider();
  }
}

export function createPaymentProvider() {
  switch (env.PAYMENT_PROVIDER) {
    case 'stripe':
      return env.STRIPE_SECRET_KEY ? new StripePaymentProvider() : new UnavailablePaymentProvider('stripe', 'Stripe Payments');
    case 'square':
      return new UnavailablePaymentProvider('square', 'Square Payments');
    case 'authorize_net':
      return new UnavailablePaymentProvider('authorize_net', 'Authorize.Net Payments');
    case 'clover':
      return new UnavailablePaymentProvider('clover', 'Clover Payments');
    case 'paypal':
      return new UnavailablePaymentProvider('paypal', 'PayPal Payments');
    case 'mock':
    default:
      return new MockPaymentProvider();
  }
}

async function selectDefaultPayer(context: RevenueContext) {
  return db.insurancePayer.findFirst({
    where: { tenantId: context.tenantId, active: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
}

async function createEligibilityAlert(context: RevenueContext, branchId: string, patientId: string | null, appointmentId: string | null, outcome: EligibilityOutcome, verificationId: string) {
  const riskThemes = deriveEligibilityRisk(outcome);
  if (!riskThemes.length) return null;
  const [primaryTheme, ...rest] = riskThemes;
  // RLS (B-3): RevenueProtectionAlert is tenant-isolated; create under context.
  return runWithTenantContext(context.tenantId, tx => tx.revenueProtectionAlert.create({
    data: {
      tenantId: context.tenantId,
      branchId,
      patientId: patientId ?? undefined,
      appointmentId: appointmentId ?? undefined,
      sourceType: 'eligibility',
      severity: !outcome.coverageActive
        ? 'high'
        : outcome.benefitUncertainty || outcome.needsPriorAuth || (outcome.deductibleRemaining != null && outcome.deductibleRemaining > 1400)
        ? 'medium'
        : 'low',
      title: `Eligibility risk: ${primaryTheme}`,
      description: outcome.eligibilityMessage,
      evidence: {
        verificationId,
        coverageStatus: outcome.coverageStatus,
        payerName: outcome.payerName,
        planName: outcome.planName,
        copay: outcome.copay,
        deductibleRemaining: outcome.deductibleRemaining,
        coinsurance: outcome.coinsurance,
        benefitDataIncomplete: outcome.benefitDataIncomplete,
        missingBenefitFields: outcome.missingBenefitFields,
        invalidBenefitFields: outcome.invalidBenefitFields,
        priorAuthRequired: outcome.priorAuthRequired,
        monetaryEstimateKnown: outcome.revenueAtRisk != null,
        alerts: rest,
      },
      estimatedValue: outcome.revenueAtRisk,
      status: 'open',
      recommendedAction: outcome.benefitDataIncomplete || outcome.benefitUncertainty
        ? 'Review uncertain payer benefits or authorization; do not quote, request a deposit, or collect an insurance amount.'
        : outcome.needsPriorAuth
        ? 'Review prior authorisation before the appointment.'
        : 'Collect deposit or route to front desk follow-up.',
      actionLink: '/revenue-protection',
    },
  }));
}

async function buildResponsibilityEstimate(context: RevenueContext, branchId: string, patientId: string, appointmentId: string | null, verificationId: string, outcome: EligibilityOutcome) {
  // Eligibility is not an adjudicated claim. A deductible balance does not say
  // how much deductible applies to this service, coinsurance needs an allowed
  // amount, and prior AR is a separate obligation. Never blend those facts into
  // a patient quote. The only safely actionable estimate here is an explicit
  // payer-reported copay when no deductible/coinsurance calculation is needed.
  if (!outcome.coverageActive || outcome.copay == null || outcome.deductibleRemaining !== 0 || outcome.coinsurance !== 0) return null;
  const responsibility = roundMoney(outcome.copay);

  return db.patientResponsibilityEstimate.create({
    data: {
      tenantId: context.tenantId,
      branchId,
      patientId,
      appointmentId: appointmentId ?? undefined,
      eligibilityVerificationId: verificationId,
      estimatedInsurancePortion: 0,
      estimatedPatientResponsibility: responsibility,
      recommendedCollectAmount: responsibility,
      reason: 'Payer-reported copay only; excludes deductible, coinsurance, prior balances, provider charges, and claim adjudication. Not a final bill.',
    },
  });
}

function mapVerification(row: {
  id: string;
  branchId: string;
  patientId: string;
  appointmentId?: string | null;
  payerId?: string | null;
  policyId?: string | null;
  providerMode: string;
  coverageStatus: string;
  planName: string;
  payerName: string;
  copay: unknown;
  deductibleRemaining: unknown;
  coinsurance: unknown;
  coverageActive: boolean;
  eligibilityMessage: string;
  payerReference?: string | null;
  normalizedResponse?: unknown;
  checkedAt: Date;
  reviewedAt?: Date | null;
  reviewedByUserId?: string | null;
  decisionSource?: string | null;
  expiresAt?: Date | null;
  patient: { firstName: string; lastName: string };
  branch: { name: string };
  payer?: { name: string } | null;
  policy?: { memberId: string; planName: string; groupNumber?: string | null } | null;
}) {
  const decision = eligibilityDecisionMetadata(row);
  const confirmedActive = decision.fresh && isConfirmedActiveCoverage(row.coverageStatus, row.coverageActive, row.providerMode);
  const missingBenefitFields = missingBenefitFieldsFrom(row.normalizedResponse);
  const copay = missingBenefitFields.has('copay') || row.copay == null ? null : toNumber(row.copay);
  const deductibleRemaining = missingBenefitFields.has('deductibleRemaining') || row.deductibleRemaining == null ? null : toNumber(row.deductibleRemaining);
  const coinsurance = missingBenefitFields.has('coinsurance') || row.coinsurance == null ? null : toNumber(row.coinsurance);
  const moneyKnown = copay != null && deductibleRemaining != null && coinsurance != null;
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patientId,
    patientName: `${row.patient.firstName} ${row.patient.lastName}`,
    appointmentId: row.appointmentId ?? null,
    payerId: row.payerId ?? null,
    policyId: row.policyId ?? null,
    memberId: maskedMemberIdentifier(row.policy?.memberId),
    providerMode: row.providerMode,
    coverageStatus: decision.fresh ? row.coverageStatus : 'expired',
    planName: row.planName,
    payerName: row.payerName,
    copay,
    deductibleRemaining,
    coinsurance,
    coverageActive: confirmedActive,
    eligibilityMessage: row.eligibilityMessage,
    payerReference: redactMemberEquivalentReference(row.payerReference, row.policy?.memberId),
    checkedAt: row.checkedAt.toISOString(),
    reviewedAt: decision.reviewedAt?.toISOString() ?? null,
    reviewedBy: decision.reviewedBy,
    source: decision.source,
    expiresAt: decision.expiresAt?.toISOString() ?? null,
    expired: !decision.fresh,
    priorAuthRequired: priorAuthRequirementFrom(row.normalizedResponse),
    recommendedAction: !decision.fresh
      ? 'Eligibility decision expired; re-verify coverage before the appointment.'
      : !moneyKnown
      ? 'Review incomplete payer benefits; do not quote, request a deposit, or collect an insurance amount.'
      : row.coverageStatus.toLowerCase() === 'active'
      ? (copay > 0 ? `Review the $${Math.round(copay)} payer-reported copay before collection.` : 'Coverage is active and no immediate action is required.')
      : 'Request updated insurance before appointment.',
    riskLevel: confirmedActive ? (deductibleRemaining == null || copay == null || coinsurance == null || deductibleRemaining > 1000 ? 'MEDIUM' : 'LOW') : 'HIGH',
    revenueAtRisk: moneyKnown ? (confirmedActive ? 0 : Math.max(185, Math.round(deductibleRemaining * 0.18 + copay))) : null,
  };
}

function mapAppointmentQueueRow(row: {
  id: string;
  branchId: string;
  service: string;
  startsAt: Date;
  status: string;
  patient: {
    id: string;
    firstName: string;
    lastName: string;
    patientInsurancePolicies: Array<{
      id: string;
      payerId?: string | null;
      memberId: string;
      groupNumber?: string | null;
      payer?: { name: string } | null;
      verificationStatus: string;
      verifiedAt?: Date | null;
      active: boolean;
    }>;
    eligibilityVerifications: Array<{
      id: string;
      coverageStatus: string;
      coverageActive: boolean;
      copay: unknown;
      deductibleRemaining: unknown;
      coinsurance: unknown;
      eligibilityMessage: string;
      payerReference?: string | null;
      checkedAt: Date;
      providerMode: string;
      normalizedResponse?: unknown;
      payer?: { name: string } | null;
      policy?: { memberId: string; groupNumber?: string | null } | null;
    }>;
    priorAuthorizations: Array<{
      id: string;
      status: string;
      serviceName: string;
      notes?: string | null;
      dueAt?: Date | null;
    }>;
  };
  branch: { name: string; timezone: string };
}) {
  const latestPolicy = row.patient.patientInsurancePolicies[0] ?? null;
  const latestVerification = row.patient.eligibilityVerifications[0] ?? null;
  const latestPriorAuth = row.patient.priorAuthorizations[0] ?? null;
  const decision = latestVerification ? eligibilityDecisionMetadata(latestVerification) : null;
  const confirmedActive = latestVerification && decision?.fresh
    ? isConfirmedActiveCoverage(latestVerification.coverageStatus, latestVerification.coverageActive, latestVerification.providerMode)
    : false;
  const missingBenefitFields = missingBenefitFieldsFrom(latestVerification?.normalizedResponse);
  const benefitMoneyIncomplete = Boolean(latestVerification && (
    missingBenefitFields.size > 0
    || latestVerification.copay == null
    || latestVerification.deductibleRemaining == null
    || latestVerification.coinsurance == null
  ));
  const payerPriorAuthRequirement = priorAuthRequirementFrom(latestVerification?.normalizedResponse);
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patient.id,
    patientName: `${row.patient.firstName} ${row.patient.lastName}`,
    appointmentTime: row.startsAt.toISOString(),
    appointmentTimeLocal: formatClinicInstant(row.startsAt, row.branch.timezone),
    branchTimezone: row.branch.timezone,
    serviceType: row.service,
    payerName: latestPolicy?.payer?.name ?? latestVerification?.payer?.name ?? '—',
    memberId: latestPolicy?.memberId
      ? maskedMemberIdentifier(latestPolicy.memberId) ?? '—'
      : maskedMemberIdentifier(latestVerification?.policy?.memberId) ?? '—',
    groupNumber: latestPolicy?.groupNumber ?? latestVerification?.policy?.groupNumber ?? null,
    eligibilityStatus: latestVerification
      ? (confirmedActive ? 'Active' : decision?.fresh && latestVerification.coverageStatus.toLowerCase() === 'inactive' ? 'Inactive' : decision?.fresh ? 'Needs Review' : 'Expired')
      : 'Not Verified',
    copay: latestVerification ? (missingBenefitFields.has('copay') || latestVerification.copay == null ? null : toNumber(latestVerification.copay)) : null,
    deductibleRemaining: latestVerification ? (missingBenefitFields.has('deductibleRemaining') || latestVerification.deductibleRemaining == null ? null : toNumber(latestVerification.deductibleRemaining)) : null,
    priorAuthStatus: payerPriorAuthRequirement === true
      ? 'Required'
      : payerPriorAuthRequirement === null && latestVerification
      ? 'Needs Review'
      : (latestPriorAuth?.status ?? 'Not Required'),
    verificationId: latestVerification?.id ?? null,
    priorAuthId: latestPriorAuth?.id ?? null,
    coverageActive: confirmedActive,
    coverageStatus: latestVerification
      ? decision?.fresh ? latestVerification.coverageStatus : 'expired'
      : 'not_verified',
    checkedAt: latestVerification?.checkedAt.toISOString() ?? latestPolicy?.verifiedAt?.toISOString() ?? null,
    reviewedAt: decision?.reviewedAt?.toISOString() ?? null,
    reviewedBy: decision?.reviewedBy ?? null,
    source: decision?.source ?? null,
    expiresAt: decision?.expiresAt?.toISOString() ?? null,
    providerMode: latestVerification?.providerMode ?? 'mock',
    payerReference: redactMemberEquivalentReference(latestVerification?.payerReference, latestPolicy?.memberId, latestVerification?.policy?.memberId),
    recommendedAction: decision && !decision.fresh
      ? 'Eligibility decision expired; re-verify coverage before the appointment.'
      : benefitMoneyIncomplete
      ? 'Review incomplete payer benefits; do not quote, request a deposit, or collect an insurance amount.'
      : latestVerification?.eligibilityMessage ?? 'Verify insurance before the appointment.',
    riskLevel: confirmedActive ? (benefitMoneyIncomplete ? 'MEDIUM' : 'LOW') : 'HIGH',
  };
}

function mapPriorAuth(row: {
  id: string;
  branchId: string;
  patientId?: string | null;
  appointmentId?: string | null;
  payerId?: string | null;
  serviceName: string;
  authNumber?: string | null;
  status: string;
  dueAt?: Date | null;
  notes?: string | null;
  lastUpdatedAt?: Date | null;
  patient?: { firstName: string; lastName: string } | null;
  branch: { name: string };
  payer?: { name: string } | null;
}) {
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patientId ?? null,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : '—',
    appointmentId: row.appointmentId ?? null,
    payerId: row.payerId ?? null,
    payerName: row.payer?.name ?? '—',
    serviceName: row.serviceName,
    authNumber: row.authNumber ?? null,
    status: row.status,
    dueAt: row.dueAt?.toISOString() ?? null,
    notes: row.notes ?? null,
    lastUpdatedAt: row.lastUpdatedAt?.toISOString() ?? null,
  };
}

function mapPaymentRequest(row: {
  id: string;
  branchId: string;
  patientId?: string | null;
  appointmentId?: string | null;
  amount: unknown;
  currency: string;
  status: string;
  reason: string;
  mode: string;
  paymentUrl?: string | null;
  providerReference?: string | null;
  dueAt?: Date | null;
  patient?: { firstName: string; lastName: string } | null;
  branch: { name: string };
  appointment?: { service: string } | null;
}) {
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patientId ?? null,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : '—',
    appointmentId: row.appointmentId ?? null,
    appointmentService: row.appointment?.service ?? null,
    amount: toNumber(row.amount),
    currency: row.currency,
    status: row.status,
    reason: row.reason,
    mode: row.mode,
    paymentUrl: row.paymentUrl ?? null,
    providerReference: row.providerReference ?? null,
    dueAt: row.dueAt?.toISOString() ?? null,
  };
}

type AppointmentPaymentReservation = {
  kind: 'claimed' | 'existing' | 'pending' | 'unknown';
  paymentRequestId: string;
  appointmentId: string;
};

async function reserveAppointmentRevenuePayment(input: {
  tenantId: string;
  branchId: string;
  patientId: string | null;
  appointmentId: string;
  amount: number;
  reason: string;
  mode: string;
  dueAt: Date;
}): Promise<AppointmentPaymentReservation | null> {
  return db.$transaction(async tx => {
    const appointment = await lockAppointmentPaymentState(tx, input.tenantId, input.appointmentId);
    if (!appointmentCanHoldPaymentAuthority(appointment)) return null;
    if (appointment.branchId !== input.branchId || appointment.patientId !== input.patientId) {
      throw new Error('appointment_payment_scope_changed');
    }

    // Every appointment payment entry point shares the appointment advisory
    // fence. An already-active local request owns the sole provider authority;
    // callers must reuse its completed link or fail closed while its provider
    // outcome is pending/unknown. This prevents repeated and cross-route calls
    // from minting multiple external Checkout Sessions.
    const current = await tx.paymentRequest.findFirst({
      where: {
        tenantId: input.tenantId,
        appointmentId: appointment.id,
        status: { notIn: ['failed', 'expired', 'cancelled'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (current) {
      if (current.status === 'provider_pending') {
        if (Date.now() - current.createdAt.getTime() >= 2 * 60 * 1000) {
          await tx.paymentRequest.update({ where: { id: current.id }, data: { status: 'provider_outcome_unknown' } });
          return { kind: 'unknown', paymentRequestId: current.id, appointmentId: appointment.id };
        }
        return { kind: 'pending', paymentRequestId: current.id, appointmentId: appointment.id };
      }
      if (current.status === 'provider_outcome_unknown') {
        return { kind: 'unknown', paymentRequestId: current.id, appointmentId: appointment.id };
      }
      if (current.paymentUrl && (!current.linkExpiresAt || current.linkExpiresAt.getTime() > Date.now())) {
        return { kind: 'existing', paymentRequestId: current.id, appointmentId: appointment.id };
      }
      if (current.status === 'link_sent' && current.linkExpiresAt && current.linkExpiresAt.getTime() <= Date.now()) {
        await tx.paymentRequest.update({ where: { id: current.id }, data: { status: 'expired' } });
      } else {
        return { kind: 'unknown', paymentRequestId: current.id, appointmentId: appointment.id };
      }
    }
    const reservation = await tx.paymentRequest.create({ data: {
      tenantId: input.tenantId,
      branchId: appointment.branchId,
      patientId: appointment.patientId ?? undefined,
      appointmentId: appointment.id,
      amount: input.amount,
      currency: 'USD',
      status: 'provider_pending',
      reason: input.reason,
      mode: input.mode,
      dueAt: input.dueAt,
    } });
    return { kind: 'claimed', paymentRequestId: reservation.id, appointmentId: appointment.id };
  });
}

async function finalizeAppointmentRevenuePayment(input: {
  tenantId: string;
  actorUserId: string;
  requestId: string;
  appointmentId: string;
  paymentRequestId: string;
  finalStatus: string;
  createDepositRequirement: boolean;
  depositRuleId?: string;
  dueAt: Date;
  reason: string;
  outcome: PaymentOutcome;
}): Promise<{
  appointmentIneligible: boolean;
  requestRow: Awaited<ReturnType<typeof db.paymentRequest.update>> | null;
  depositRequirement: Awaited<ReturnType<typeof db.depositRequirement.create>> | null;
}> {
  const result = await db.$transaction(async tx => {
    const appointment = await lockAppointmentPaymentState(tx, input.tenantId, input.appointmentId);
    if (!appointmentCanHoldPaymentAuthority(appointment)) {
      if (appointment) {
        await revokeAppointmentPaymentAuthorityTx(tx, {
          tenantId: input.tenantId,
          appointmentId: input.appointmentId,
          actorUserId: input.actorUserId,
          requestId: input.requestId,
          reason: 'appointment_cancelled',
        });
      }
      return { appointmentIneligible: true, requestRow: null, depositRequirement: null };
    }
    const requestRow = await tx.paymentRequest.findFirst({
      where: {
        id: input.paymentRequestId,
        tenantId: input.tenantId,
        appointmentId: input.appointmentId,
        status: { in: ['reconciliation_required', 'reconciliation_required_paid'] },
      },
    });
    if (!requestRow || !requestRow.paymentUrl) throw new Error('appointment_payment_provider_outcome_not_ready');
    const finalized = await tx.paymentRequest.update({
      where: { id: requestRow.id },
      data: { status: input.finalStatus },
    });
    const depositRequirement = input.createDepositRequirement || input.depositRuleId
      ? await tx.depositRequirement.create({ data: {
          tenantId: input.tenantId,
          branchId: finalized.branchId,
          patientId: finalized.patientId ?? undefined,
          appointmentId: input.appointmentId,
          depositRuleId: input.depositRuleId,
          paymentRequestId: finalized.id,
          status: input.finalStatus === 'link_sent' ? 'link_sent' : 'requested',
          requiredAmount: input.outcome.amount,
          collectedAmount: 0,
          reason: input.reason,
          mode: input.outcome.providerMode,
          dueAt: input.dueAt,
        } })
      : null;
    return { appointmentIneligible: false, requestRow: finalized, depositRequirement };
  });
  if (result.appointmentIneligible) {
    await processAppointmentPaymentAuthorityIntents(input.tenantId, input.appointmentId);
  }
  return result;
}

function mapTransaction(row: {
  id: string;
  branchId: string;
  patientId?: string | null;
  appointmentId?: string | null;
  amount: unknown;
  currency: string;
  status: string;
  mode: string;
  providerReference?: string | null;
  receivedAt?: Date | null;
  branch: { name: string };
  patient?: { firstName: string; lastName: string } | null;
}) {
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patientId ?? null,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : '—',
    appointmentId: row.appointmentId ?? null,
    amount: toNumber(row.amount),
    currency: row.currency,
    status: row.status,
    mode: row.mode,
    providerReference: row.providerReference ?? null,
    receivedAt: row.receivedAt?.toISOString() ?? null,
  };
}

function mapDepositRule(row: {
  id: string;
  branchId?: string | null;
  name: string;
  ruleType: string;
  description: string;
  active: boolean;
  depositRequired: boolean;
  amountType: string;
  amountValue: unknown;
  refundable: boolean;
  cancellationWindowHours: number;
  appliesToNewPatients: boolean;
  appliesToHighNoShowRisk: boolean;
  appliesToPremiumServices: boolean;
  appliesToSameDayAppointments: boolean;
  appliesToExemptPatients: boolean;
  sortOrder: number;
  branch?: { name: string } | null;
}) {
  return {
    id: row.id,
    branchId: row.branchId ?? null,
    branchName: row.branch?.name ?? null,
    name: row.name,
    ruleType: row.ruleType,
    description: row.description,
    active: row.active,
    depositRequired: row.depositRequired,
    amountType: row.amountType,
    amountValue: toNumber(row.amountValue),
    refundable: row.refundable,
    cancellationWindowHours: row.cancellationWindowHours,
    appliesToNewPatients: row.appliesToNewPatients,
    appliesToHighNoShowRisk: row.appliesToHighNoShowRisk,
    appliesToPremiumServices: row.appliesToPremiumServices,
    appliesToSameDayAppointments: row.appliesToSameDayAppointments,
    appliesToExemptPatients: row.appliesToExemptPatients,
    sortOrder: row.sortOrder,
  };
}

function mapDepositRequirement(row: {
  id: string;
  branchId: string;
  patientId?: string | null;
  appointmentId?: string | null;
  depositRuleId?: string | null;
  paymentRequestId?: string | null;
  status: string;
  requiredAmount: unknown;
  collectedAmount: unknown;
  waiverReason?: string | null;
  reason: string;
  mode: string;
  dueAt?: Date | null;
  collectedAt?: Date | null;
  branch: { name: string };
  patient?: { firstName: string; lastName: string } | null;
  appointment?: { service: string } | null;
  depositRule?: { name: string } | null;
}) {
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patientId ?? null,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : '—',
    appointmentId: row.appointmentId ?? null,
    appointmentService: row.appointment?.service ?? null,
    depositRuleId: row.depositRuleId ?? null,
    paymentRequestId: row.paymentRequestId ?? null,
    depositRuleName: row.depositRule?.name ?? null,
    status: row.status,
    requiredAmount: toNumber(row.requiredAmount),
    collectedAmount: toNumber(row.collectedAmount),
    waiverReason: row.waiverReason ?? null,
    reason: row.reason,
    mode: row.mode,
    dueAt: row.dueAt?.toISOString() ?? null,
    collectedAt: row.collectedAt?.toISOString() ?? null,
  };
}

function mapAlert(row: {
  id: string;
  branchId: string;
  patientId?: string | null;
  appointmentId?: string | null;
  sourceType: string;
  severity: string;
  title: string;
  description: string;
  evidence?: unknown;
  estimatedValue: unknown;
  status: string;
  recommendedAction: string;
  actionLink?: string | null;
  branch: { name: string };
  patient?: { firstName: string; lastName: string } | null;
  appointment?: { service: string } | null;
}) {
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    patientId: row.patientId ?? null,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : '—',
    appointmentId: row.appointmentId ?? null,
    appointmentService: row.appointment?.service ?? null,
    sourceType: row.sourceType,
    severity: row.severity,
    title: row.title,
    description: row.description,
    evidence: row.evidence ?? null,
    estimatedValue: row.estimatedValue == null ? null : toNumber(row.estimatedValue),
    status: row.status,
    recommendedAction: row.recommendedAction,
    actionLink: row.actionLink ?? null,
  };
}

async function loadOverview(context: RevenueContext, branchId?: string) {
  const filter = context.branchId ? { branchId: context.branchId } : branchId ? { branchId } : {};
  const [insurancePayers, patientInsurancePolicies, eligibilityVerifications, patientResponsibilityEstimates, priorAuthorizations, paymentRequests, paymentTransactions, depositRules, depositRequirements, revenueProtectionAlerts, integrationRunLogs] = await Promise.all([
    db.insurancePayer.findMany({ where: { tenantId: context.tenantId, active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], take: 50 }),
    db.patientInsurancePolicy.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, payer: { select: { name: true } } },
    }),
    db.eligibilityVerification.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }],
      take: 50,
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        payer: { select: { name: true } },
        policy: { select: { memberId: true, planName: true } },
      },
    }),
    db.patientResponsibilityEstimate.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        appointment: { select: { service: true } },
        eligibilityVerification: { select: { id: true } },
      },
    }),
    db.priorAuthorization.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: [{ dueAt: 'asc' }, { updatedAt: 'desc' }],
      take: 50,
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, payer: { select: { name: true } } },
    }),
    db.paymentRequest.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { service: true } } },
    }),
    db.paymentTransaction.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } } },
    }),
    // RLS (B-3): DepositRule is tenant-isolated — read under tenant context.
    runWithTenantContext(context.tenantId, tx => tx.depositRule.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      take: 50,
      include: { branch: { select: { name: true } } },
    })),
    // The depositRule include below also reads the RLS table, so wrap this read.
    runWithTenantContext(context.tenantId, tx => tx.depositRequirement.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        appointment: { select: { service: true } },
        depositRule: { select: { name: true } },
      },
    })),
    // RLS (B-3): RevenueProtectionAlert is tenant-isolated — read under context.
    runWithTenantContext(context.tenantId, tx => tx.revenueProtectionAlert.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: [{ severity: 'desc' }, { createdAt: 'desc' }],
      take: 50,
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        appointment: { select: { service: true } },
      },
    })),
    db.integrationRunLog.findMany({
      where: { tenantId: context.tenantId, ...filter },
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: { branch: { select: { name: true } } },
    }),
  ]);

  // Headline financial totals MUST be computed with DB aggregates, not by summing
  // the truncated `take: 50` collections above — otherwise the dashboard silently
  // under-reports past 50 contributing rows. All numbers are tenant-scoped (and,
  // for RLS tables, read under tenant context). The returned shape is unchanged.
  const { start: dueStart, end: dueEnd } = todayRange();
  // Statuses that are NOT genuinely-open AR. Failed/expired and cancellation-
  // fenced requests are dead (and expiry may spawn a fresh row). Collected and
  // refunded requests remain in the calculation because transaction-ledger net
  // determines whether the original balance is paid or restored after refund.
  const NON_OPEN_REQUEST_STATUSES = ['failed', 'expired', 'cancelled', 'cancelled_reconciliation_required', 'cancelled_refund_required', 'cancelled_settlement_detected', 'cancelled_partially_refunded', 'cancelled_refunded'];
  const [
    paymentsDueTodayCount,
    ledgerPaymentRequests,
    depositsCollectedAgg,
    failedPaymentsCount,
    succeededTransactionsAgg,
    refundedTransactionsAgg,
    revenueAtRiskAgg,
    collectedDeposits,
    succeededTxnRequestRows,
    ledgerTransactions,
  ] = await Promise.all([
    db.paymentRequest.count({ where: { tenantId: context.tenantId, ...filter, status: 'pending', dueAt: { gte: dueStart, lt: dueEnd } } }),
    db.paymentRequest.findMany({ where: { tenantId: context.tenantId, ...filter }, select: { id: true, amount: true, status: true, appointment: { select: { status: true } } } }),
    runWithTenantContext(context.tenantId, tx => tx.depositRequirement.aggregate({ _sum: { collectedAmount: true }, where: { tenantId: context.tenantId, ...filter, status: 'collected' } })),
    db.paymentTransaction.count({ where: { tenantId: context.tenantId, ...filter, status: 'failed' } }),
    db.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: context.tenantId, ...filter, status: { in: ['succeeded', 'paid', 'post_cancel_succeeded'] } } }),
    db.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: context.tenantId, ...filter, status: 'refunded' } }),
    runWithTenantContext(context.tenantId, tx => tx.revenueProtectionAlert.aggregate({ _sum: { estimatedValue: true }, where: { tenantId: context.tenantId, ...filter, status: { not: 'resolved' } } })),
    // Collected deposits (to add manually-collected ones that have no transaction).
    runWithTenantContext(context.tenantId, tx => tx.depositRequirement.findMany({ where: { tenantId: context.tenantId, ...filter, status: 'collected' }, select: { paymentRequestId: true, collectedAmount: true } })),
    // Payment requests that already have a succeeded/paid transaction — a collected
    // deposit linked to one of these is ALREADY counted in the transaction total.
    db.paymentTransaction.findMany({ where: { tenantId: context.tenantId, ...filter, status: { in: ['succeeded', 'paid'] }, paymentRequestId: { not: null } }, select: { paymentRequestId: true } }),
    db.paymentTransaction.groupBy({ by: ['paymentRequestId', 'status'], where: { tenantId: context.tenantId, ...filter, paymentRequestId: { not: null }, status: { in: ['succeeded', 'paid', 'post_cancel_succeeded', 'refunded'] } }, _sum: { amount: true } }),
  ]);

  const ledgerByRequest = new Map<string, { collected: number; refunded: number }>();
  for (const row of ledgerTransactions) {
    if (!row.paymentRequestId) continue;
    const value = ledgerByRequest.get(row.paymentRequestId) ?? { collected: 0, refunded: 0 };
    if (row.status === 'refunded') value.refunded += toNumber(row._sum.amount);
    else value.collected += toNumber(row._sum.amount);
    ledgerByRequest.set(row.paymentRequestId, value);
  }
  const unpaidBalancesTotal = ledgerPaymentRequests.reduce((total, request) => {
    if (NON_OPEN_REQUEST_STATUSES.includes(request.status) || request.appointment?.status === 'CANCELED') return total;
    const ledger = ledgerByRequest.get(request.id) ?? { collected: 0, refunded: 0 };
    const netCollected = Math.max(0, ledger.collected - ledger.refunded);
    return total + Math.max(0, toNumber(request.amount) - Math.min(toNumber(request.amount), netCollected));
  }, 0);
  const depositsCollectedTotal = toNumber(depositsCollectedAgg._sum.collectedAmount);
  // revenueProtected must count each economic event ONCE. A webhook-settled deposit is
  // written as BOTH a succeeded paymentTransaction AND a collected DepositRequirement,
  // so naively adding both aggregates double-counts it. The money-movement truth is the
  // net of transactions (succeeded/paid minus refunded); to that we add only the
  // manually-collected deposits that have NO linked transaction. Refunds reduce the
  // total via the refunded transactions (and their deposit flips out of 'collected').
  const succeededTxnRequestIds = new Set(
    succeededTxnRequestRows.map(r => r.paymentRequestId).filter((x): x is string => Boolean(x)),
  );
  const manualDepositsTotal = collectedDeposits
    .filter(d => !d.paymentRequestId || !succeededTxnRequestIds.has(d.paymentRequestId))
    .reduce((sum, d) => sum + toNumber(d.collectedAmount), 0);
  const netTransactionsTotal = toNumber(succeededTransactionsAgg._sum.amount) - toNumber(refundedTransactionsAgg._sum.amount);
  const grossCollectedTotal = toNumber(succeededTransactionsAgg._sum.amount);
  const refundedTotal = toNumber(refundedTransactionsAgg._sum.amount);
  const summary = {
    paymentsDueToday: paymentsDueTodayCount,
    // copaysExpected and unpaidBalances share the same definition (genuinely-open requests).
    copaysExpected: unpaidBalancesTotal,
    depositsCollected: depositsCollectedTotal,
    unpaidBalances: unpaidBalancesTotal,
    failedPayments: failedPaymentsCount,
    revenueProtected: netTransactionsTotal + manualDepositsTotal,
    grossCollected: grossCollectedTotal + manualDepositsTotal,
    refunded: refundedTotal,
    netCollected: netTransactionsTotal + manualDepositsTotal,
    outstanding: unpaidBalancesTotal,
    revenueAtRisk: toNumber(revenueAtRiskAgg._sum.estimatedValue),
  };

  return {
    summary,
    insurancePayers: insurancePayers.map(mapPayer),
    patientInsurancePolicies: patientInsurancePolicies.map(row => ({
      id: row.id,
      branchId: row.branchId,
      branchName: row.branch.name,
      patientId: row.patientId,
      patientName: `${row.patient.firstName} ${row.patient.lastName}`,
      payerId: row.payerId ?? null,
      payerName: row.payer?.name ?? '—',
      planName: row.planName,
      memberId: maskedMemberIdentifier(row.memberId),
      groupNumber: row.groupNumber ?? null,
      relationship: row.relationship ?? null,
      subscriberName: row.subscriberName ?? null,
      payerReference: redactMemberEquivalentReference(row.payerReference, row.memberId),
      verificationStatus: row.verificationStatus,
      active: row.active,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
    })),
    eligibilityVerifications: eligibilityVerifications.map(mapVerification),
    patientResponsibilityEstimates: patientResponsibilityEstimates.map(row => ({
      id: row.id,
      branchId: row.branchId,
      branchName: row.branch.name,
      patientId: row.patientId,
      patientName: `${row.patient.firstName} ${row.patient.lastName}`,
      appointmentId: row.appointmentId ?? null,
      appointmentService: row.appointment?.service ?? null,
      eligibilityVerificationId: row.eligibilityVerificationId ?? null,
      estimatedInsurancePortion: toNumber(row.estimatedInsurancePortion),
      estimatedPatientResponsibility: toNumber(row.estimatedPatientResponsibility),
      recommendedCollectAmount: toNumber(row.recommendedCollectAmount),
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
    })),
    priorAuthorizations: priorAuthorizations.map(mapPriorAuth),
    paymentRequests: paymentRequests.map(mapPaymentRequest),
    paymentTransactions: paymentTransactions.map(mapTransaction),
    depositRules: depositRules.map(mapDepositRule),
    depositRequirements: depositRequirements.map(mapDepositRequirement),
    revenueProtectionAlerts: revenueProtectionAlerts.map(mapAlert),
    integrationRunLogs: integrationRunLogs.map(row => ({
      ...serializeIntegrationRun(row),
      branchId: row.branchId ?? null,
      branchName: row.branch?.name ?? null,
    })),
  };
}

export const revenueProtectionRoutes: FastifyPluginAsync = async app => {
  app.get('/overview', { preHandler: billingRead }, async request => {
    const query = listLimit.parse(request.query);
    branchFilter(request, query.branchId);
    const result = await loadOverview({ tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined }, query.branchId);
    await audit(request, { action: 'revenueProtection.overview.read', resource: 'revenueProtection', metadata: { branchId: request.auth.branchId ?? query.branchId ?? null } });
    return result;
  });

  app.get('/integration-status', { preHandler: billingRead }, async request => {
    const insuranceProvider = createInsuranceProvider();
    const paymentProvider = createPaymentProvider();
    const paymentRuntime = providerRuntimeConfiguration(env.PAYMENT_PROVIDER);
    const insuranceRuntime = providerRuntimeConfiguration(env.INSURANCE_PROVIDER);
    const legacyPaymentReadiness = paymentProviderStatus();
    const [recentRuns, attestations, payerList, paymentConnection, insuranceConnection] = await Promise.all([
      db.integrationRunLog.findMany({
        where: { tenantId: request.auth.tenantId, ...branchFilter(request, undefined) },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
      db.integrationVerificationAttestation.findMany({
        where: { tenantId: request.auth.tenantId, ...branchFilter(request, undefined) },
        orderBy: { sequence: 'desc' },
        take: 8,
      }),
      db.insurancePayer.count({ where: { tenantId: request.auth.tenantId, active: true } }),
      db.paymentProviderConnection.findFirst({ where: { tenantId: request.auth.tenantId, providerKey: env.PAYMENT_PROVIDER }, select: { id: true, status: true, updatedAt: true } }),
      db.integration.findFirst({ where: { tenantId: request.auth.tenantId, key: env.INSURANCE_PROVIDER }, select: { id: true, status: true, updatedAt: true } }),
    ]);
    const paymentReadiness = evaluateProviderReadiness({
      tenantId: request.auth.tenantId, provider: env.PAYMENT_PROVIDER, mode: paymentRuntime.mode,
      implementation: 'payments', selected: paymentRuntime.selected,
      credentialMaterial: paymentRuntime.credentialMaterial,
      requiredCredentialCount: paymentRuntime.requiredCredentialCount, durableRow: paymentConnection,
      latestRun: attestations.find(row => row.provider === env.PAYMENT_PROVIDER && row.providerMode === paymentRuntime.mode && row.operation === 'test-connection'),
      fingerprintSecret: env.INTEGRATION_FINGERPRINT_SECRET,
    });
    const insuranceReadiness = evaluateProviderReadiness({
      tenantId: request.auth.tenantId, provider: env.INSURANCE_PROVIDER, mode: insuranceRuntime.mode,
      implementation: 'insurance', selected: insuranceRuntime.selected,
      credentialMaterial: insuranceRuntime.credentialMaterial,
      requiredCredentialCount: insuranceRuntime.requiredCredentialCount,
      durableRow: insuranceConnection,
      latestRun: attestations.find(row => row.provider === env.INSURANCE_PROVIDER && row.providerMode === insuranceRuntime.mode && row.operation === 'test-connection'),
      fingerprintSecret: env.INTEGRATION_FINGERPRINT_SECRET,
    });

    const result = {
      insurance: {
        provider: env.INSURANCE_PROVIDER,
        providerName: insuranceProvider.displayName,
        mode: insuranceRuntime.mode,
        label: insuranceReadiness.operational
          ? (insuranceProvider.providerKey === 'stedi'
            ? `Stedi ${insuranceRuntime.mode === 'live' ? 'Live Active' : 'Sandbox Active'}`
            : `${insuranceProvider.displayName} Active`)
          : insuranceReadiness.configured ? 'Configured — provider reachability not freshly verified' : 'Not Configured',
        ...publicProviderReadiness(insuranceReadiness),
      },
      payment: {
        provider: env.PAYMENT_PROVIDER,
        providerName: paymentProvider.displayName,
        mode: paymentRuntime.mode,
        label: paymentReadiness.operational
          ? (paymentProvider.providerKey === 'stripe'
            ? `Stripe ${paymentRuntime.mode === 'live' ? 'Live Active' : 'Test Mode Active'}`
            : `${paymentProvider.displayName} Active`)
          : paymentReadiness.configured ? 'Configured — provider reachability not freshly verified' : 'Not Configured',
        ...publicProviderReadiness(paymentReadiness),
        apiConfigured: legacyPaymentReadiness.configured,
        webhookVerified: legacyPaymentReadiness.webhookVerified,
        operationallyReady: paymentReadiness.operational,
      },
      payerCount: payerList,
      recentRuns: recentRuns.length,
      latestRun: recentRuns[0] ? serializeIntegrationRun(recentRuns[0]) : null,
    };
    await audit(request, { action: 'revenueProtection.integrationStatus.read', resource: 'integrationStatus', metadata: { recentRunCount: recentRuns.length } });
    return result;
  });

  app.get('/eligibility', { preHandler: [insuranceFeature, billingRead] }, async request => {
    const query = listLimit.parse(request.query);
    const filter = { ...branchFilter(request, query.branchId), ...(query.patientId ? { patientId: query.patientId } : {}), ...(query.appointmentId ? { appointmentId: query.appointmentId } : {}) };
    const [insurancePayers, patientInsurancePolicies, eligibilityVerifications, patientResponsibilityEstimates] = await Promise.all([
      db.insurancePayer.findMany({ where: { tenantId: request.auth.tenantId, active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], take: query.limit }),
      db.patientInsurancePolicy.findMany({
        where: { tenantId: request.auth.tenantId, ...filter },
        orderBy: { updatedAt: 'desc' },
        take: query.limit,
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, payer: { select: { name: true } } },
      }),
      db.eligibilityVerification.findMany({
        where: { tenantId: request.auth.tenantId, ...filter },
        orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }],
        take: query.limit,
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, payer: { select: { name: true } }, policy: { select: { memberId: true, planName: true } } },
      }),
      db.patientResponsibilityEstimate.findMany({
        where: { tenantId: request.auth.tenantId, ...filter },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { service: true } }, eligibilityVerification: { select: { id: true } } },
      }),
    ]);
    const result = {
      insurancePayers: insurancePayers.map(mapPayer),
      patientInsurancePolicies: patientInsurancePolicies.map(row => ({
        id: row.id,
        branchId: row.branchId,
        branchName: row.branch.name,
        patientId: row.patientId,
        patientName: `${row.patient.firstName} ${row.patient.lastName}`,
        payerId: row.payerId ?? null,
        payerName: row.payer?.name ?? '—',
        planName: row.planName,
        memberId: maskedMemberIdentifier(row.memberId),
        groupNumber: row.groupNumber ?? null,
        relationship: row.relationship ?? null,
        subscriberName: row.subscriberName ?? null,
        payerReference: redactMemberEquivalentReference(row.payerReference, row.memberId),
        verificationStatus: row.verificationStatus,
        active: row.active,
        verifiedAt: row.verifiedAt?.toISOString() ?? null,
      })),
      eligibilityVerifications: eligibilityVerifications.map(mapVerification),
      patientResponsibilityEstimates: patientResponsibilityEstimates.map(row => ({
        id: row.id,
        branchId: row.branchId,
        branchName: row.branch.name,
        patientId: row.patientId,
        patientName: `${row.patient.firstName} ${row.patient.lastName}`,
        appointmentId: row.appointmentId ?? null,
        appointmentService: row.appointment?.service ?? null,
        eligibilityVerificationId: row.eligibilityVerificationId ?? null,
        estimatedInsurancePortion: toNumber(row.estimatedInsurancePortion),
        estimatedPatientResponsibility: toNumber(row.estimatedPatientResponsibility),
        recommendedCollectAmount: toNumber(row.recommendedCollectAmount),
        reason: row.reason,
        createdAt: row.createdAt.toISOString(),
      })),
    };
    await audit(request, { action: 'eligibility.list', resource: 'eligibilityVerification', metadata: { count: eligibilityVerifications.length, branchId: request.auth.branchId ?? query.branchId ?? null } });
    return result;
  });

  app.get('/appointment-queue', { preHandler: [insuranceFeature, billingRead] }, async request => {
    const query = listLimit.parse(request.query);
    const filter = branchFilter(request, query.branchId);
    const rows = await db.appointment.findMany({
      where: {
        tenantId: request.auth.tenantId,
        deletedAt: null,
        ...filter,
      },
      orderBy: { startsAt: 'asc' },
      take: query.limit,
      include: {
        branch: { select: { name: true, timezone: true } },
        patient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            patientInsurancePolicies: {
              where: { tenantId: request.auth.tenantId, active: true },
              orderBy: { updatedAt: 'desc' },
              take: 1,
              include: { payer: { select: { name: true } } },
            },
            eligibilityVerifications: {
              where: { tenantId: request.auth.tenantId },
              orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }],
              take: 1,
              include: { payer: { select: { name: true } }, policy: { select: { memberId: true, groupNumber: true } } },
            },
            priorAuthorizations: {
              where: { tenantId: request.auth.tenantId },
              orderBy: [{ dueAt: 'asc' }, { updatedAt: 'desc' }],
              take: 1,
            },
          },
        },
      },
    });

    await audit(request, { action: 'eligibility.appointmentQueue.list', resource: 'appointment', metadata: { count: rows.length, branchId: request.auth.branchId ?? query.branchId ?? null } });
    return { appointments: rows.map(mapAppointmentQueueRow) };
  });

  app.post('/eligibility/check', { preHandler: [insuranceFeature, billingWrite] }, async (request, reply) => {
    const body = z.object({
      branchId: uuid.optional(),
      patientId: uuid.optional(),
      appointmentId: uuid.optional(),
      payerId: uuid.optional(),
      policyId: uuid.optional(),
      serviceType: z.string().trim().min(2).max(120).optional(),
      serviceTypeCode: z.string().trim().regex(/^[A-Za-z0-9]{1,3}$/).optional(),
    }).parse(request.body);

    if (!body.patientId && !body.appointmentId) {
      throw app.httpErrors.badRequest('A patient or appointment context is required');
    }

    // Truthful provider gating: never fabricate an eligible result when the
    // eligibility provider is unconfigured (and never run mock in production).
    const providerStatus = eligibilityProviderStatus();
    if (providerStatus.setupRequired) {
      return reply.code(409).send({ status: 'setup_required', setupRequired: true, provider: providerStatus.provider, missing: providerStatus.missing, message: `Configure the ${providerStatus.provider} eligibility provider to run real checks.` });
    }
    await emitBusinessEvent(request.auth.tenantId, { eventType: 'insurance.eligibility.requested', entityType: 'appointment', entityId: body.appointmentId ?? body.patientId ?? null, sourceModule: 'insurance', payload: { provider: providerStatus.provider } }).catch(() => {});

    const entities = await resolveBranchIdAndEntities(request, { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined }, body);
    if (body.patientId && !entities.patient) throw app.httpErrors.notFound('Patient not found');
    if (body.appointmentId && !entities.appointment) throw app.httpErrors.notFound('Appointment not found');
    const payer = body.payerId
      ? await db.insurancePayer.findFirst({ where: { id: body.payerId, tenantId: request.auth.tenantId, active: true } })
      : await selectDefaultPayer({ tenantId: request.auth.tenantId, branchId: entities.branchId });
    const policy = await ensurePolicy({ tenantId: request.auth.tenantId, branchId: entities.branchId }, entities, payer?.id, body.policyId);
    if (!policy || !policy.payer) throw app.httpErrors.badRequest('Select an active patient policy with a configured payer before checking eligibility');
    if (payer && policy.payer.id !== payer.id) throw app.httpErrors.badRequest('Selected payer does not match the policy');
    const selectedPayer = payer ?? policy.payer;
    const provider = createInsuranceProvider();

    let outcome: EligibilityOutcome;
    try {
      outcome = await provider.runEligibilityCheck({
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        patient: entities.patient ?? undefined,
        appointment: entities.appointment ?? undefined,
        payer: { id: selectedPayer.id, name: selectedPayer.name, tradingPartnerServiceId: selectedPayer.tradingPartnerServiceId, sourceProvider: selectedPayer.sourceProvider },
        policy: policy ? {
          id: policy.id,
          planName: policy.planName,
          memberId: policy.memberId,
          groupNumber: policy.groupNumber,
          subscriberName: policy.subscriberName,
        } : undefined,
        // Live Stedi receives only an explicitly supplied, validated service
        // type code. A free-text appointment label is not silently converted
        // into a clinical/billing fact. Mock/sandbox can still use the label.
        serviceType: provider.mode === 'live'
          ? body.serviceTypeCode?.toUpperCase()
          : body.serviceType ?? entities.appointment?.service,
        dateOfService: entities.appointment?.startsAt,
      });
    } catch (error) {
      if (error instanceof EligibilityFactsError) {
        return reply.code(422).send({
          status: 'input_incomplete',
          provider: providerStatus.provider,
          missing: error.missing,
          message: 'Live eligibility was not submitted because required patient, payer, provider, or service facts are missing or invalid.',
        });
      }
      if (!(error instanceof ProviderOperationError)) throw error;
      await emitBusinessEvent(request.auth.tenantId, { eventType: 'insurance.eligibility.failed', entityType: 'appointment', entityId: body.appointmentId ?? body.patientId ?? null, sourceModule: 'insurance', payload: { provider: providerStatus.provider, reason: 'provider_unavailable' } }).catch(() => {});
      return reply.code(503).send({ status: 'provider_unavailable', retryable: true, provider: providerStatus.provider, message: 'Eligibility provider is temporarily unavailable. No eligibility result was created.' });
    }

    const checkedAt = new Date(outcome.checkedAt);
    const decisive = outcome.coverageStatus === 'active' || outcome.coverageStatus === 'inactive';
    const expiresAt = decisive ? new Date(checkedAt.getTime() + ELIGIBILITY_DECISION_VALIDITY_DAYS * 86_400_000) : null;
    const decisionSource = outcome.providerMode === 'live' ? 'payer_live' : outcome.providerMode === 'sandbox' ? 'sandbox' : 'mock';
    const verification = await db.eligibilityVerification.create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        patientId: entities.patient?.id ?? body.patientId!,
        appointmentId: entities.appointment?.id ?? body.appointmentId ?? undefined,
        payerId: selectedPayer.id,
        policyId: policy?.id ?? undefined,
        providerMode: outcome.providerMode,
        coverageStatus: outcome.coverageStatus,
        planName: outcome.planName,
        payerName: outcome.payerName,
        copay: outcome.copay,
        deductibleRemaining: outcome.deductibleRemaining,
        coinsurance: outcome.coinsurance,
        coverageActive: outcome.coverageActive,
        eligibilityMessage: outcome.eligibilityMessage,
        payerReference: outcome.payerReference,
        checkedAt,
        decisionSource,
        expiresAt,
        normalizedResponse: {
          ...outcome,
          providerMode: outcome.providerMode,
          providerName: outcome.providerName,
        } as Prisma.InputJsonValue,
        ...(outcome.storeRawResponse && outcome.rawResponse ? { rawResponse: outcome.rawResponse as Prisma.InputJsonValue } : {}),
      },
    });

    const decisiveVerificationAt = decisive ? checkedAt : null;
    await Promise.all([
      db.patient.updateMany({
        where: { id: entities.patient?.id ?? body.patientId!, tenantId: request.auth.tenantId },
        data: {
          eligibilityStatus: outcome.coverageStatus === 'active' ? 'ACTIVE' : outcome.coverageStatus === 'inactive' ? 'INACTIVE' : 'NEEDS_REVIEW',
          eligibilityLastVerifiedAt: decisiveVerificationAt,
        },
      }),
      entities.appointment
        ? db.appointment.updateMany({
            where: { id: entities.appointment.id, tenantId: request.auth.tenantId },
            data: {
              eligibilityStatus: outcome.coverageStatus === 'active' ? 'ACTIVE' : outcome.coverageStatus === 'inactive' ? 'INACTIVE' : 'NEEDS_REVIEW',
              eligibilityLastVerifiedAt: decisiveVerificationAt,
            },
          })
        : Promise.resolve(),
      policy
        ? db.patientInsurancePolicy.update({
            where: { id: policy.id },
            data: {
              verificationStatus: outcome.coverageStatus === 'active' ? 'verified' : outcome.coverageStatus === 'inactive' ? 'inactive' : 'needs_review',
              verifiedAt: decisiveVerificationAt,
            },
          })
        : Promise.resolve(),
    ]);

    const verificationDetails = await db.eligibilityVerification.findUnique({
      where: { id: verification.id },
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        payer: { select: { name: true } },
        policy: { select: { memberId: true, planName: true, groupNumber: true } },
      },
    });
    if (!verificationDetails) {
      throw app.httpErrors.internalServerError('Unable to load verification details');
    }

    await db.benefitSnapshot.create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        verificationId: verification.id,
        summary: outcome.eligibilityMessage,
        details: {
          coverageStatus: outcome.coverageStatus,
          payerName: outcome.payerName,
          planName: outcome.planName,
          copay: outcome.copay,
          deductibleRemaining: outcome.deductibleRemaining,
          coinsurance: outcome.coinsurance,
          needsPriorAuth: outcome.needsPriorAuth,
          benefitUncertainty: outcome.benefitUncertainty,
        },
      },
    });

    // A responsibility estimate based on omitted payer benefit amounts would
    // turn database sentinel zeroes into a fabricated patient quote.
    if (entities.patient && !outcome.benefitDataIncomplete && !outcome.benefitUncertainty) {
      await buildResponsibilityEstimate(
        { tenantId: request.auth.tenantId, branchId: entities.branchId },
        entities.branchId,
        entities.patient.id,
        entities.appointment?.id ?? body.appointmentId ?? null,
        verification.id,
        outcome,
      );
    }

    const alert = await createEligibilityAlert(
      { tenantId: request.auth.tenantId, branchId: entities.branchId },
      entities.branchId,
      entities.patient?.id ?? body.patientId ?? null,
      entities.appointment?.id ?? body.appointmentId ?? null,
      outcome,
      verification.id,
    );

    await integrationRunLogWriter(db).create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        provider: provider.providerKey,
        providerMode: outcome.providerMode,
        operation: 'eligibility.check',
        status: 'success',
        requestSummary: {
          patientId: body.patientId ?? entities.patient?.id ?? null,
          appointmentId: body.appointmentId ?? entities.appointment?.id ?? null,
          payerId: payer?.id ?? null,
        },
        responseSummary: {
          coverageStatus: outcome.coverageStatus,
          payerName: outcome.payerName,
          planName: outcome.planName,
          copay: outcome.copay,
          deductibleRemaining: outcome.deductibleRemaining,
          coinsurance: outcome.coinsurance,
        },
      },
    });

    // Intelligence: completion/needs-review/failed event + rule-based denial
    // prevention for the linked appointment (creates signals/tasks/alerts).
    const eligEvent = !outcome.coverageActive ? 'insurance.eligibility.failed' : outcome.benefitUncertainty ? 'insurance.eligibility.needs_review' : 'insurance.eligibility.completed';
    await emitBusinessEvent(request.auth.tenantId, { eventType: eligEvent as 'insurance.eligibility.completed', entityType: 'eligibilityVerification', entityId: verification.id, sourceModule: 'insurance', payload: { coverageStatus: outcome.coverageStatus, appointmentId: verification.appointmentId } }).catch(() => {});
    if (verification.appointmentId) {
      await runDenialPreventionForAppointment(request.auth.tenantId, verification.appointmentId, { actorUserId: request.auth.userId, branchId: entities.branchId }).catch(() => {});
    }
    await audit(request, {
      action: 'eligibility.checked',
      resource: 'eligibilityVerification',
      resourceId: verification.id,
      metadata: { branchId: entities.branchId, providerMode: outcome.providerMode, coverageStatus: outcome.coverageStatus },
    });

    return reply.send({
      verificationId: verification.id,
      id: verification.id,
      branchId: verificationDetails.branchId,
      branchName: verificationDetails.branch.name,
      patientId: verificationDetails.patientId,
      patientName: `${verificationDetails.patient.firstName} ${verificationDetails.patient.lastName}`,
      appointmentId: verificationDetails.appointmentId ?? null,
      payerId: verificationDetails.payerId ?? null,
      payerName: verificationDetails.payer?.name ?? outcome.payerName,
      policyId: verificationDetails.policyId ?? null,
      memberId: maskedMemberIdentifier(verificationDetails.policy?.memberId ?? outcome.memberId),
      planName: verificationDetails.planName,
      coverageStatus: verificationDetails.coverageStatus.toUpperCase(),
      coverageActive: verificationDetails.coverageActive,
      // Honesty: a benefit field the payer omitted is reported as null (unknown),
      // never as a fabricated dollar figure.
      copay: outcome.missingBenefitFields.includes('copay') ? null : toNumber(verificationDetails.copay),
      deductibleRemaining: outcome.missingBenefitFields.includes('deductibleRemaining') ? null : toNumber(verificationDetails.deductibleRemaining),
      coinsurance: outcome.missingBenefitFields.includes('coinsurance') ? null : toNumber(verificationDetails.coinsurance),
      benefitDataIncomplete: outcome.benefitDataIncomplete,
      missingBenefitFields: outcome.missingBenefitFields,
      invalidBenefitFields: outcome.invalidBenefitFields,
      eligibilityMessage: verificationDetails.eligibilityMessage,
      payerReference: redactMemberEquivalentReference(verificationDetails.payerReference, verificationDetails.policy?.memberId, outcome.memberId),
      checkedAt: verificationDetails.checkedAt.toISOString(),
      reviewedAt: verificationDetails.reviewedAt?.toISOString() ?? null,
      reviewedBy: verificationDetails.reviewedByUserId,
      source: verificationDetails.decisionSource,
      expiresAt: verificationDetails.expiresAt?.toISOString() ?? null,
      // Report the TRUE provider mode ('mock' | 'sandbox' | 'live'); never relabel a
      // genuine live Stedi check as sandbox.
      providerMode: verificationDetails.providerMode,
      alertId: alert?.id ?? null,
      priorAuthRequired: outcome.priorAuthRequired,
      recommendedAction: outcome.recommendedAction,
      riskLevel: outcome.riskLevel,
      revenueAtRisk: outcome.revenueAtRisk,
      benefitUncertainty: outcome.benefitUncertainty,
    });
  });

  app.patch('/eligibility/:id/status', { preHandler: [insuranceFeature, billingWrite] }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ coverageStatus: z.enum(MANUAL_ELIGIBILITY_STATUSES) }).strict().parse(request.body);
    const existing = await db.eligibilityVerification.findFirst({
      where: { id: params.id, tenantId: request.auth.tenantId },
      include: { patient: { select: { firstName: true, lastName: true } }, branch: { select: { name: true } }, policy: true },
    });
    if (!existing) throw app.httpErrors.notFound('Eligibility verification not found');
    assertBranchAccess(request, existing.branchId);

    const currentStatus = existing.coverageStatus.trim().toLowerCase();
    const allowedTransitions: Record<string, readonly (typeof MANUAL_ELIGIBILITY_STATUSES)[number][]> = {
      active: ['verified', 'inactive', 'needs_review'],
      verified: ['verified', 'inactive', 'needs_review'],
      inactive: ['verified', 'inactive', 'needs_review'],
      uncertain: ['verified', 'inactive', 'needs_review'],
      needs_review: ['verified', 'inactive', 'needs_review'],
      error: ['inactive', 'needs_review'],
    };
    if (!(allowedTransitions[currentStatus] ?? ['needs_review']).includes(body.coverageStatus)) {
      throw app.httpErrors.conflict(`Cannot transition eligibility from ${currentStatus || 'unknown'} to ${body.coverageStatus}`);
    }
    const coverageActive = body.coverageStatus === 'verified';
    const patientStatus = coverageActive ? 'ACTIVE' : body.coverageStatus === 'inactive' ? 'INACTIVE' : 'NEEDS_REVIEW';
    // `verifiedAt` on legacy patient/policy projections is the effective time
    // of any decisive human review (verified OR inactive), not an implication
    // that inactive coverage was verified active.
    const reviewedAt = body.coverageStatus === 'needs_review' ? null : new Date();
    let row;
    try {
      row = await db.$transaction(async tx => {
      const fresh = await tx.eligibilityVerification.findFirst({
        where: { id: params.id, tenantId: request.auth.tenantId },
        include: { policy: { select: { coverageOrder: true } } },
      });
      if (!fresh) throw app.httpErrors.notFound('Eligibility verification not found');
      const latestPatientTarget = await tx.eligibilityVerification.findFirst({ where: { tenantId: request.auth.tenantId, patientId: fresh.patientId }, orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }], select: { id: true } });
      const latestAppointmentTarget = fresh.appointmentId
        ? await tx.eligibilityVerification.findFirst({ where: { tenantId: request.auth.tenantId, appointmentId: fresh.appointmentId }, orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }], select: { id: true } })
        : null;
      const latestPolicyTarget = fresh.policyId
        ? await tx.eligibilityVerification.findFirst({ where: { tenantId: request.auth.tenantId, policyId: fresh.policyId }, orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }], select: { id: true } })
        : null;
      const latestTargets = [latestPatientTarget, latestAppointmentTarget, latestPolicyTarget];
      if (latestTargets.some(target => target && target.id !== fresh.id)) {
        throw app.httpErrors.conflict('A newer eligibility verification exists; refresh before applying a manual status');
      }
      const freshStatus = fresh.coverageStatus.trim().toLowerCase();
      if (!(allowedTransitions[freshStatus] ?? ['needs_review']).includes(body.coverageStatus)) {
        throw app.httpErrors.conflict(`Cannot transition eligibility from ${freshStatus || 'unknown'} to ${body.coverageStatus}`);
      }
      const priorNormalized = asRecord(fresh.normalizedResponse);
      const update = await tx.eligibilityVerification.updateMany({
        where: {
          id: params.id,
          tenantId: request.auth.tenantId,
          coverageStatus: fresh.coverageStatus,
          updatedAt: fresh.updatedAt,
        },
        data: {
          coverageStatus: body.coverageStatus,
          coverageActive,
          providerMode: 'manual',
          decisionSource: 'manual',
          reviewedAt,
          reviewedByUserId: reviewedAt ? request.auth.userId : null,
          expiresAt: reviewedAt
            ? new Date(reviewedAt.getTime() + ELIGIBILITY_DECISION_VALIDITY_DAYS * 86_400_000)
            : null,
          eligibilityMessage: body.coverageStatus === 'verified'
            ? 'Coverage manually verified by authorized staff; no payer response is implied.'
            : body.coverageStatus === 'needs_review' ? 'Coverage requires manual review.' : 'Coverage manually marked inactive.',
          normalizedResponse: {
            ...priorNormalized,
            manualOverride: {
              previousStatus: fresh.coverageStatus,
              status: body.coverageStatus,
              reviewedAt: reviewedAt?.toISOString() ?? null,
              reviewedByUserId: reviewedAt ? request.auth.userId : null,
              source: 'manual',
            },
          } as Prisma.InputJsonValue,
        },
      });
      if (update.count !== 1) throw app.httpErrors.conflict('Eligibility status changed concurrently; refresh and retry');
      if (!fresh.policyId || fresh.policy?.coverageOrder === 1) {
        await tx.patient.updateMany({ where: { id: fresh.patientId, tenantId: request.auth.tenantId }, data: { eligibilityStatus: patientStatus, eligibilityLastVerifiedAt: reviewedAt } });
      }
      if (fresh.appointmentId) {
        await tx.appointment.updateMany({ where: { id: fresh.appointmentId, tenantId: request.auth.tenantId }, data: { eligibilityStatus: patientStatus, eligibilityLastVerifiedAt: reviewedAt } });
      }
      if (fresh.policyId) {
        await tx.patientInsurancePolicy.update({ where: { id: fresh.policyId }, data: { verificationStatus: body.coverageStatus, verifiedAt: reviewedAt } });
      }
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        action: 'eligibility.status.updated',
        resource: 'eligibilityVerification',
        resourceId: fresh.id,
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
        metadata: { previousStatus: fresh.coverageStatus, coverageStatus: body.coverageStatus, source: 'manual' },
      } });
        return tx.eligibilityVerification.findUniqueOrThrow({ where: { id: fresh.id } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw app.httpErrors.conflict('Eligibility status changed concurrently; refresh and retry');
      }
      throw error;
    }

    return reply.send({
      id: row.id,
      coverageStatus: row.coverageStatus,
      coverageActive: row.coverageActive,
      checkedAt: row.checkedAt.toISOString(),
      reviewedAt: reviewedAt?.toISOString() ?? null,
      reviewedBy: reviewedAt ? request.auth.userId : null,
      source: 'manual',
      expiresAt: reviewedAt
        ? new Date(reviewedAt.getTime() + ELIGIBILITY_DECISION_VALIDITY_DAYS * 86_400_000).toISOString()
        : null,
    });
  });

  app.get('/prior-auth', { preHandler: [insuranceFeature, billingRead] }, async request => {
    const query = listLimit.parse(request.query);
    const filter = branchFilter(request, query.branchId);
    const rows = await db.priorAuthorization.findMany({
      where: { tenantId: request.auth.tenantId, ...filter },
      orderBy: [{ dueAt: 'asc' }, { updatedAt: 'desc' }],
      take: query.limit,
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, payer: { select: { name: true } } },
    });
    await audit(request, { action: 'priorAuth.list', resource: 'priorAuthorization', metadata: { count: rows.length, branchId: request.auth.branchId ?? query.branchId ?? null } });
    return { priorAuthorizations: rows.map(mapPriorAuth) };
  });

  app.patch('/prior-auth/:id/status', { preHandler: [insuranceFeature, billingWrite] }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      status: z.string().min(2).max(80),
      notes: z.string().max(1000).optional(),
    }).parse(request.body);
    const existing = await db.priorAuthorization.findFirst({
      where: { id: params.id, tenantId: request.auth.tenantId },
    });
    if (!existing) throw app.httpErrors.notFound('Prior authorization not found');
    assertBranchAccess(request, existing.branchId);
    const row = await db.priorAuthorization.update({
      where: { id: params.id },
      data: { status: body.status, notes: body.notes ?? existing.notes, lastUpdatedAt: new Date() },
    });
    await audit(request, {
      action: 'priorAuth.status.updated',
      resource: 'priorAuthorization',
      resourceId: row.id,
      metadata: { status: body.status },
    });
    await emitBusinessEvent(request.auth.tenantId, { eventType: 'insurance.prior_auth.updated', entityType: 'priorAuthorization', entityId: row.id, sourceModule: 'insurance', payload: { status: row.status, appointmentId: row.appointmentId } }).catch(() => {});
    if (row.appointmentId) {
      await runDenialPreventionForAppointment(request.auth.tenantId, row.appointmentId, { actorUserId: request.auth.userId, branchId: row.branchId }).catch(() => {});
    }
    return reply.send({
      id: row.id,
      status: row.status,
      notes: row.notes ?? null,
      lastUpdatedAt: row.lastUpdatedAt?.toISOString() ?? null,
    });
  });

  app.get('/payments', { preHandler: [paymentsFeature, billingRead] }, async request => {
    const query = listLimit.parse(request.query);
    const filter = branchFilter(request, query.branchId);
    const [paymentRequests, paymentTransactions, depositRequirements] = await Promise.all([
      db.paymentRequest.findMany({
        where: { tenantId: request.auth.tenantId, ...filter },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { service: true } } },
      }),
      db.paymentTransaction.findMany({
        where: { tenantId: request.auth.tenantId, ...filter },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } } },
      }),
      // RLS (B-3): the depositRule include reads a tenant-isolated table, so
      // this read runs under tenant context (payment reads above are untouched).
      runWithTenantContext(request.auth.tenantId, tx => tx.depositRequirement.findMany({
        where: { tenantId: request.auth.tenantId, ...filter },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { service: true } }, depositRule: { select: { name: true } } },
      })),
    ]);
    const result = {
      paymentRequests: paymentRequests.map(mapPaymentRequest),
      paymentTransactions: paymentTransactions.map(mapTransaction),
      depositRequirements: depositRequirements.map(mapDepositRequirement),
    };
    await audit(request, { action: 'payment.list', resource: 'paymentRequest', metadata: { requestCount: paymentRequests.length, transactionCount: paymentTransactions.length, branchId: request.auth.branchId ?? query.branchId ?? null } });
    return result;
  });

  app.post('/payment/request', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const body = z.object({
      branchId: uuid.optional(),
      patientId: uuid.optional(),
      appointmentId: uuid.optional(),
      amount: moneyAmount,
      reason: z.string().min(2).max(240),
      depositRuleId: uuid.optional(),
      dueAt: z.coerce.date().optional(),
      createDepositRequirement: z.boolean().default(false),
    }).parse(request.body);

    if (!body.patientId && !body.appointmentId) {
      throw app.httpErrors.badRequest('A patient or appointment context is required');
    }

    // Truthful provider gating (matches checkout.ts): a placeholder/unconfigured
    // provider (square/paypal/clover/authorize_net, or Stripe without a key) must
    // NOT issue a "real" payment request. Fail fast BEFORE claiming idempotency or
    // persisting anything so no fabricated request is created in a pilot posture.
    const paymentStatus = paymentProviderStatus();
    if (paymentStatus.setupRequired) {
      return reply.code(200).send({ status: 'setup_required', setupRequired: true, provider: paymentStatus.provider, message: `Connect ${paymentStatus.provider} to issue real payment requests.` });
    }
    // Optional client idempotency: replays with the same Idempotency-Key return
    // the original payment request instead of creating a duplicate (and a
    // duplicate provider charge).
    const idempotencyHeader = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'].trim() : '';
    const idempotencyScope = 'payment.request';
    const idempotencyKey = idempotencyHeader ? `${request.auth.tenantId}:${idempotencyHeader}` : '';
    if (idempotencyKey) {
      const claim = await claimIdempotency(idempotencyScope, idempotencyKey, request.auth.tenantId);
      if (!claim.claimed) {
        if (claim.resultId) {
          const existing = await db.paymentRequest.findFirst({
            where: { id: claim.resultId, tenantId: request.auth.tenantId },
            include: {
              branch: { select: { name: true } },
              patient: { select: { firstName: true, lastName: true } },
              appointment: { select: { service: true } },
              depositRequirements: { select: { id: true }, take: 1 },
            },
          });
          if (existing) {
            assertBranchAccess(request, existing.branchId);
            return reply.code(200).send({ ...mapPaymentRequest(existing), depositRequirementId: existing.depositRequirements[0]?.id ?? null });
          }
        }
        throw app.httpErrors.conflict('A payment request for this idempotency key is already being processed');
      }
    }

    const entities = await resolveBranchIdAndEntities(request, { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined }, body);
    if (body.patientId && !entities.patient) throw app.httpErrors.notFound('Patient not found');
    if (body.appointmentId && !entities.appointment) throw app.httpErrors.notFound('Appointment not found');
    if (!entities.appointment && !paymentStatus.mock) {
      if (idempotencyKey) {
        await db.idempotencyKey.deleteMany({ where: { scope: idempotencyScope, key: idempotencyKey, resultId: null } });
      }
      return reply.code(409).send({
        status: 'appointment_checkout_required',
        retryable: false,
        message: 'Live processor requests require an appointment so CareCommand can reserve and fence one durable payment authority before provider dispatch.',
      });
    }
    const depositRule = await resolveDepositRuleForBranch(request, body.depositRuleId, entities.branchId);
    const provider = createPaymentProvider();
    const dueAt = body.dueAt ?? new Date();
    const reservation = entities.appointment
      ? await reserveAppointmentRevenuePayment({
          tenantId: request.auth.tenantId,
          branchId: entities.branchId,
          patientId: entities.patient?.id ?? null,
          appointmentId: entities.appointment.id,
          amount: body.amount,
          reason: body.reason,
          mode: paymentStatus.mode,
          dueAt,
        })
      : null;
    if (entities.appointment && !reservation) {
      if (idempotencyKey) {
        await db.idempotencyKey.deleteMany({ where: { scope: idempotencyScope, key: idempotencyKey, resultId: null } });
      }
      return reply.code(409).send({ status: 'appointment_cancelled', error: 'payment_authority_revoked', retryable: false, message: 'A payment request cannot be created for a cancelled or deleted appointment.' });
    }
    if (reservation && reservation.kind !== 'claimed') {
      if (idempotencyKey) await recordIdempotencyResult(idempotencyScope, idempotencyKey, reservation.paymentRequestId);
      if (reservation.kind === 'pending') {
        return reply.code(202).send({ status: 'link_creation_in_progress', retryable: true, paymentRequestId: reservation.paymentRequestId });
      }
      if (reservation.kind === 'unknown') {
        return reply.code(409).send({ status: 'reconciliation_required', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      const existing = await db.paymentRequest.findFirst({
        where: { id: reservation.paymentRequestId, tenantId: request.auth.tenantId, appointmentId: reservation.appointmentId },
        include: {
          branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } },
          appointment: { select: { service: true } }, depositRequirements: { select: { id: true }, take: 1 },
        },
      });
      if (!existing?.paymentUrl) {
        return reply.code(409).send({ status: 'reconciliation_required', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      assertBranchAccess(request, existing.branchId);
      return reply.code(200).send({ ...mapPaymentRequest(existing), reused: true, depositRequirementId: existing.depositRequirements[0]?.id ?? null });
    }
    let outcome: PaymentOutcome;
    try {
      outcome = await provider.createPaymentRequest({
          tenantId: request.auth.tenantId,
          branchId: entities.branchId,
          paymentRequestId: reservation?.paymentRequestId,
          patient: entities.patient ?? undefined,
          appointment: entities.appointment ?? undefined,
          amount: body.amount,
          reason: body.reason,
          depositRule: depositRule
            ? { id: depositRule.id, name: depositRule.name, ruleType: depositRule.ruleType, depositRequired: depositRule.depositRequired, amountType: depositRule.amountType, amountValue: toNumber(depositRule.amountValue), refundable: depositRule.refundable, cancellationWindowHours: depositRule.cancellationWindowHours }
            : undefined,
      });
    } catch (error) {
      if (!(error instanceof ProviderOperationError)) throw error;
      if (reservation) {
        await persistAppointmentPaymentProviderOutcome(
          request.auth.tenantId,
          reservation.appointmentId,
          reservation.paymentRequestId,
          { currency: 'USD', status: 'unknown', providerMode: paymentStatus.mode },
          new Date(),
          provider.providerKey,
        );
        if (idempotencyKey) await recordIdempotencyResult(idempotencyScope, idempotencyKey, reservation.paymentRequestId);
      }
      await emitBusinessEvent(request.auth.tenantId, { eventType: 'payment.failed', entityType: 'appointment', entityId: body.appointmentId ?? body.patientId ?? null, sourceModule: 'revenue-protection', payload: { provider: paymentStatus.provider, reason: 'provider_unavailable' } }).catch(() => {});
      return reply.code(503).send({
        status: 'provider_unavailable', retryable: false, reconciliationRequired: true,
        provider: paymentStatus.provider,
        paymentRequestId: reservation?.paymentRequestId,
        message: reservation
          ? 'The payment provider did not confirm the outcome. A reconciliation record was retained; reconcile with the provider before retrying.'
          : 'The payment provider did not confirm the outcome. No local payment request was created; reconcile with the provider before retrying.',
      });
    }

    let requestRowId: string;
    let depositRequirement = null;
    if (reservation) {
      let boundary;
      try {
        boundary = await persistAppointmentPaymentProviderOutcome(
          request.auth.tenantId,
          reservation.appointmentId,
          reservation.paymentRequestId,
          outcome,
          new Date(Date.now() + 72 * 3600_000),
          provider.providerKey,
        );
      } catch (error) {
        request.log.error({ err: error, paymentRequestId: reservation.paymentRequestId }, 'Provider created a payment request but its local outcome could not be persisted');
        if (idempotencyKey) await recordIdempotencyResult(idempotencyScope, idempotencyKey, reservation.paymentRequestId);
        return reply.code(503).send({
          status: 'reconciliation_required', error: 'payment_provider_outcome_persistence_failed', retryable: false,
          paymentRequestId: reservation.paymentRequestId,
        });
      }
      if (idempotencyKey) await recordIdempotencyResult(idempotencyScope, idempotencyKey, reservation.paymentRequestId);
      if (boundary.appointmentIneligible) {
        return reply.code(409).send({ status: 'appointment_cancelled', error: 'provider_authority_revoked', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      if (boundary.count !== 1 || !outcome.paymentUrl) {
        return reply.code(502).send({ status: 'reconciliation_required', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      const finalized = await finalizeAppointmentRevenuePayment({
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        requestId: request.id,
        appointmentId: reservation.appointmentId,
        paymentRequestId: reservation.paymentRequestId,
        finalStatus: outcome.status,
        createDepositRequirement: body.createDepositRequirement,
        depositRuleId: body.depositRuleId,
        dueAt,
        reason: body.reason,
        outcome,
      });
      if (finalized.appointmentIneligible || !finalized.requestRow) {
        return reply.code(409).send({ status: 'appointment_cancelled', error: 'provider_authority_revoked', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      requestRowId = finalized.requestRow.id;
      depositRequirement = finalized.depositRequirement;
    } else {
      const created = await db.paymentRequest.create({ data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        patientId: entities.patient?.id ?? body.patientId ?? undefined,
        amount: outcome.amount,
        currency: outcome.currency,
        status: outcome.status,
        reason: body.reason,
        mode: outcome.providerMode,
        paymentUrl: outcome.paymentUrl ?? null,
        providerReference: outcome.providerReference,
        dueAt,
      } });
      requestRowId = created.id;
      if (body.createDepositRequirement || body.depositRuleId) {
        depositRequirement = await db.depositRequirement.create({ data: {
          tenantId: request.auth.tenantId,
          branchId: entities.branchId,
          patientId: entities.patient?.id ?? body.patientId ?? undefined,
          depositRuleId: body.depositRuleId ?? undefined,
          paymentRequestId: created.id,
          status: 'requested',
          requiredAmount: outcome.amount,
          collectedAmount: 0,
          reason: body.reason,
          mode: outcome.providerMode,
          dueAt,
        } });
      }
    }
    const requestRow = await db.paymentRequest.findUniqueOrThrow({
      where: { id: requestRowId },
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { service: true } } },
    });

    await integrationRunLogWriter(db).create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        provider: provider.providerKey,
        providerMode: outcome.providerMode,
        operation: 'payment.request',
        status: 'success',
        requestSummary: {
          patientId: entities.patient?.id ?? body.patientId ?? null,
          appointmentId: entities.appointment?.id ?? body.appointmentId ?? null,
          amount: body.amount,
          reason: body.reason,
        },
        responseSummary: {
          providerReference: outcome.providerReference,
          paymentUrl: outcome.paymentUrl ?? null,
        },
      },
    });

    if (idempotencyKey) {
      await recordIdempotencyResult(idempotencyScope, idempotencyKey, requestRow.id);
    }

    await audit(request, {
      action: 'payment.request.created',
      resource: 'paymentRequest',
      resourceId: requestRow.id,
      metadata: { amount: outcome.amount, providerReference: outcome.providerReference },
    });

    return reply.code(201).send({
      id: requestRow.id,
      branchId: requestRow.branchId,
      branchName: requestRow.branch.name,
      patientId: requestRow.patientId ?? null,
      patientName: requestRow.patient ? `${requestRow.patient.firstName} ${requestRow.patient.lastName}` : '—',
      appointmentId: requestRow.appointmentId ?? null,
      appointmentService: requestRow.appointment?.service ?? null,
      amount: toNumber(requestRow.amount),
      currency: requestRow.currency,
      status: requestRow.status,
      reason: requestRow.reason,
      mode: requestRow.mode,
      paymentUrl: requestRow.paymentUrl ?? null,
      providerReference: requestRow.providerReference ?? null,
      dueAt: requestRow.dueAt?.toISOString() ?? null,
      depositRequirementId: depositRequirement ? depositRequirement.id : null,
    });
  });

  app.post('/payment-link', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const body = z.object({
      branchId: uuid.optional(),
      patientId: uuid.optional(),
      appointmentId: uuid.optional(),
      amount: moneyAmount,
      reason: z.string().min(2).max(240),
      depositRuleId: uuid.optional(),
      dueAt: z.coerce.date().optional(),
      createDepositRequirement: z.boolean().default(true),
    }).parse(request.body);

    if (!body.patientId && !body.appointmentId) {
      throw app.httpErrors.badRequest('A patient or appointment context is required');
    }

    // Truthful provider gating (matches checkout.ts): never fabricate a payment
    // link from a placeholder/unconfigured provider.
    const linkProviderStatus = paymentProviderStatus();
    if (linkProviderStatus.setupRequired) {
      return reply.code(200).send({ status: 'setup_required', setupRequired: true, provider: linkProviderStatus.provider, message: `Connect ${linkProviderStatus.provider} to generate real payment links.` });
    }
    const entities = await resolveBranchIdAndEntities(request, { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined }, body);
    if (body.patientId && !entities.patient) throw app.httpErrors.notFound('Patient not found');
    if (body.appointmentId && !entities.appointment) throw app.httpErrors.notFound('Appointment not found');
    if (!entities.appointment && !linkProviderStatus.mock) {
      return reply.code(409).send({
        status: 'appointment_checkout_required',
        retryable: false,
        message: 'Live processor links require an appointment so CareCommand can reserve and fence one durable payment authority before provider dispatch.',
      });
    }
    const depositRule = await resolveDepositRuleForBranch(request, body.depositRuleId, entities.branchId);
    const provider = createPaymentProvider();
    const dueAt = body.dueAt ?? new Date();
    const reservation = entities.appointment
      ? await reserveAppointmentRevenuePayment({
          tenantId: request.auth.tenantId,
          branchId: entities.branchId,
          patientId: entities.patient?.id ?? null,
          appointmentId: entities.appointment.id,
          amount: body.amount,
          reason: body.reason,
          mode: linkProviderStatus.mode,
          dueAt,
        })
      : null;
    if (entities.appointment && !reservation) {
      return reply.code(409).send({ status: 'appointment_cancelled', error: 'payment_authority_revoked', retryable: false, message: 'A payment link cannot be created for a cancelled or deleted appointment.' });
    }
    if (reservation && reservation.kind !== 'claimed') {
      if (reservation.kind === 'pending') {
        return reply.code(202).send({ status: 'link_creation_in_progress', retryable: true, paymentRequestId: reservation.paymentRequestId });
      }
      if (reservation.kind === 'unknown') {
        return reply.code(409).send({ status: 'reconciliation_required', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      const existing = await db.paymentRequest.findFirst({
        where: { id: reservation.paymentRequestId, tenantId: request.auth.tenantId, appointmentId: reservation.appointmentId },
        include: {
          branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } },
          appointment: { select: { service: true } }, depositRequirements: { select: { id: true }, take: 1 },
        },
      });
      if (!existing?.paymentUrl) {
        return reply.code(409).send({ status: 'reconciliation_required', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      assertBranchAccess(request, existing.branchId);
      return reply.code(200).send({ ...mapPaymentRequest(existing), reused: true, depositRequirementId: existing.depositRequirements[0]?.id ?? null });
    }
    let outcome: PaymentOutcome;
    try {
      outcome = await provider.createPaymentLink({
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        paymentRequestId: reservation?.paymentRequestId,
        patient: entities.patient ?? undefined,
        appointment: entities.appointment ?? undefined,
        amount: body.amount,
        reason: body.reason,
        depositRule: depositRule
          ? { id: depositRule.id, name: depositRule.name, ruleType: depositRule.ruleType, depositRequired: depositRule.depositRequired, amountType: depositRule.amountType, amountValue: toNumber(depositRule.amountValue), refundable: depositRule.refundable, cancellationWindowHours: depositRule.cancellationWindowHours }
          : undefined,
      });
    } catch (error) {
      if (!(error instanceof ProviderOperationError)) throw error;
      if (reservation) {
        await persistAppointmentPaymentProviderOutcome(
          request.auth.tenantId,
          reservation.appointmentId,
          reservation.paymentRequestId,
          { currency: 'USD', status: 'unknown', providerMode: linkProviderStatus.mode },
          new Date(),
          provider.providerKey,
        );
      }
      await emitBusinessEvent(request.auth.tenantId, { eventType: 'payment.failed', entityType: 'appointment', entityId: body.appointmentId ?? body.patientId ?? null, sourceModule: 'revenue-protection', payload: { provider: linkProviderStatus.provider, reason: 'provider_unavailable' } }).catch(() => {});
      return reply.code(503).send({
        status: 'provider_unavailable', retryable: false, reconciliationRequired: true,
        provider: linkProviderStatus.provider,
        paymentRequestId: reservation?.paymentRequestId,
        message: reservation
          ? 'The payment provider did not confirm the link. A reconciliation record was retained; reconcile with the provider before retrying.'
          : 'The payment provider did not confirm the link. No local payment request was created; reconcile with the provider before retrying.',
      });
    }

    let requestRowId: string;
    let depositRequirement = null;
    if (reservation) {
      let boundary;
      try {
        boundary = await persistAppointmentPaymentProviderOutcome(
          request.auth.tenantId,
          reservation.appointmentId,
          reservation.paymentRequestId,
          outcome,
          new Date(Date.now() + 72 * 3600_000),
          provider.providerKey,
        );
      } catch (error) {
        request.log.error({ err: error, paymentRequestId: reservation.paymentRequestId }, 'Provider created a payment link but its local outcome could not be persisted');
        return reply.code(503).send({
          status: 'reconciliation_required', error: 'payment_provider_outcome_persistence_failed', retryable: false,
          paymentRequestId: reservation.paymentRequestId,
        });
      }
      if (boundary.appointmentIneligible) {
        return reply.code(409).send({ status: 'appointment_cancelled', error: 'provider_authority_revoked', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      if (boundary.count !== 1 || !outcome.paymentUrl) {
        return reply.code(502).send({ status: 'reconciliation_required', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      const finalized = await finalizeAppointmentRevenuePayment({
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        requestId: request.id,
        appointmentId: reservation.appointmentId,
        paymentRequestId: reservation.paymentRequestId,
        finalStatus: 'link_sent',
        createDepositRequirement: body.createDepositRequirement,
        depositRuleId: body.depositRuleId,
        dueAt,
        reason: body.reason,
        outcome,
      });
      if (finalized.appointmentIneligible || !finalized.requestRow) {
        return reply.code(409).send({ status: 'appointment_cancelled', error: 'provider_authority_revoked', retryable: false, paymentRequestId: reservation.paymentRequestId });
      }
      requestRowId = finalized.requestRow.id;
      depositRequirement = finalized.depositRequirement;
    } else {
      const created = await db.paymentRequest.create({ data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        patientId: entities.patient?.id ?? body.patientId ?? undefined,
        amount: outcome.amount,
        currency: outcome.currency,
        status: 'link_sent',
        reason: body.reason,
        mode: outcome.providerMode,
        paymentUrl: outcome.paymentUrl ?? null,
        providerReference: outcome.providerReference,
        dueAt,
      } });
      requestRowId = created.id;
      if (body.createDepositRequirement || body.depositRuleId) {
        depositRequirement = await db.depositRequirement.create({ data: {
          tenantId: request.auth.tenantId,
          branchId: entities.branchId,
          patientId: entities.patient?.id ?? body.patientId ?? undefined,
          depositRuleId: body.depositRuleId ?? undefined,
          paymentRequestId: created.id,
          status: 'requested',
          requiredAmount: outcome.amount,
          collectedAmount: 0,
          reason: body.reason,
          mode: outcome.providerMode,
          dueAt,
        } });
      }
    }
    const requestRow = await db.paymentRequest.findUniqueOrThrow({
      where: { id: requestRowId },
      include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { service: true } } },
    });

    await integrationRunLogWriter(db).create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: entities.branchId,
        provider: provider.providerKey,
        providerMode: outcome.providerMode,
        operation: 'payment.link',
        status: 'success',
        requestSummary: {
          patientId: entities.patient?.id ?? body.patientId ?? null,
          appointmentId: entities.appointment?.id ?? body.appointmentId ?? null,
          amount: body.amount,
          reason: body.reason,
        },
        responseSummary: {
          providerReference: outcome.providerReference,
          paymentUrl: outcome.paymentUrl ?? null,
        },
      },
    });

    await audit(request, {
      action: 'payment.link.created',
      resource: 'paymentRequest',
      resourceId: requestRow.id,
      metadata: { providerReference: outcome.providerReference },
    });

    return reply.code(201).send({
      id: requestRow.id,
      branchId: requestRow.branchId,
      branchName: requestRow.branch.name,
      patientId: requestRow.patientId ?? null,
      patientName: requestRow.patient ? `${requestRow.patient.firstName} ${requestRow.patient.lastName}` : '—',
      appointmentId: requestRow.appointmentId ?? null,
      appointmentService: requestRow.appointment?.service ?? null,
      amount: toNumber(requestRow.amount),
      currency: requestRow.currency,
      status: requestRow.status,
      reason: requestRow.reason,
      mode: requestRow.mode,
      paymentUrl: requestRow.paymentUrl ?? null,
      providerReference: requestRow.providerReference ?? null,
      dueAt: requestRow.dueAt?.toISOString() ?? null,
      depositRequirementId: depositRequirement ? depositRequirement.id : null,
    });
  });

  app.patch('/payment/:id/status', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      status: z.enum(PAYMENT_REQUEST_STATUSES),
    }).strict().parse(request.body);
    // A generic status edit must never mint or reverse money. Provider
    // webhooks own processor settlements/refunds; human evidence uses the
    // two-person reconciliation workflow below.
    if (body.status === 'collected' || body.status === 'refunded') {
      throw app.httpErrors.conflict('Money status requires a verified provider webhook or an approved manual reconciliation case');
    }
    const existing = await db.paymentRequest.findFirst({
      where: { id: params.id, tenantId: request.auth.tenantId },
    });
    if (!existing) throw app.httpErrors.notFound('Payment request not found');
    assertBranchAccess(request, existing.branchId);

    const transitions: Record<string, readonly string[]> = {
      pending: ['failed', 'expired', 'cancelled'],
      link_sent: ['failed', 'expired', 'cancelled'],
      failed: ['cancelled'],
      expired: ['cancelled'],
    };
    if (!(transitions[existing.status] ?? []).includes(body.status)) {
      throw app.httpErrors.conflict(`Payment request cannot transition from ${existing.status} to ${body.status}`);
    }

    const row = await db.paymentRequest.update({
      where: { id: params.id },
      data: { status: body.status },
    });

    await audit(request, {
      action: 'payment.status.updated',
      resource: 'paymentRequest',
      resourceId: row.id,
      metadata: { status: body.status },
    });

    return reply.send({
      id: row.id,
      status: row.status,
      providerReference: row.providerReference ?? null,
    });
  });

  // ----- Governed manual reconciliation -----------------------------------
  const reconciliationCaseView = (row: {
    id: string; paymentRequestId: string; branchId: string; amount: Prisma.Decimal; currency: string;
    evidenceReference: string; note: string; status: string; requestedByUserId: string;
    paymentLedgerVersion: number; reviewedByUserId: string | null; reviewNote: string | null;
    reviewedAt: Date | null; createdAt: Date; updatedAt: Date;
    requestedBy?: { displayName: string } | null; reviewedBy?: { displayName: string } | null;
    paymentRequest?: { status: string; ledgerVersion: number; providerReference: string | null; paymentUrl: string | null } | null;
  }, request: FastifyRequest) => {
    const paymentEligible = Boolean(row.paymentRequest && isManualReconciliationEligible(row.paymentRequest.status));
    const ledgerCurrent = Boolean(row.paymentRequest && row.paymentRequest.ledgerVersion === row.paymentLedgerVersion);
    const independentPrivilegedReviewer = row.requestedByUserId !== request.auth.userId
      && COLLECT_PRIVILEGED_ROLES.includes(request.auth.role as typeof COLLECT_PRIVILEGED_ROLES[number]);
    const canReject = row.status === 'pending_review' && independentPrivilegedReviewer;
    const canApprove = canReject && paymentEligible && ledgerCurrent;
    return {
      id: row.id,
      paymentRequestId: row.paymentRequestId,
      branchId: row.branchId,
      amount: toNumber(row.amount),
      currency: row.currency,
      evidenceReference: row.evidenceReference,
      note: row.note,
      status: row.status,
      requestedByUserId: row.requestedByUserId,
      requestedByName: row.requestedBy?.displayName ?? null,
      paymentLedgerVersion: row.paymentLedgerVersion,
      reviewedByUserId: row.reviewedByUserId,
      reviewedByName: row.reviewedBy?.displayName ?? null,
      reviewNote: row.reviewNote,
      reviewedAt: row.reviewedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      paymentStatus: row.paymentRequest?.status ?? null,
      paymentLedgerCurrent: ledgerCurrent,
      providerReferencePresent: Boolean(row.paymentRequest?.providerReference),
      localCheckoutActive: Boolean(row.paymentRequest?.paymentUrl),
      canReview: canApprove,
      canApprove,
      canReject,
      approvalBlockReason: row.status !== 'pending_review'
        ? 'case_not_pending'
        : row.requestedByUserId === request.auth.userId
          ? 'requester_cannot_review'
          : !paymentEligible
            ? 'payment_terminal'
            : !ledgerCurrent
              ? 'payment_ledger_changed'
              : COLLECT_PRIVILEGED_ROLES.includes(request.auth.role as typeof COLLECT_PRIVILEGED_ROLES[number])
                ? null
                : 'review_permission_required',
      rejectionBlockReason: row.status !== 'pending_review'
        ? 'case_not_pending'
        : row.requestedByUserId === request.auth.userId
          ? 'requester_cannot_review'
          : COLLECT_PRIVILEGED_ROLES.includes(request.auth.role as typeof COLLECT_PRIVILEGED_ROLES[number])
            ? null
            : 'review_permission_required',
      reviewBlockReason: canApprove ? null : (row.status !== 'pending_review'
        ? 'case_not_pending'
        : row.requestedByUserId === request.auth.userId
          ? 'requester_cannot_review'
          : !paymentEligible
            ? 'payment_terminal'
            : !ledgerCurrent
              ? 'payment_ledger_changed'
              : 'review_permission_required'),
    };
  };

  const reconciliationInclude = {
    requestedBy: { select: { displayName: true } },
    reviewedBy: { select: { displayName: true } },
    paymentRequest: { select: { status: true, ledgerVersion: true, providerReference: true, paymentUrl: true } },
  } satisfies Prisma.PaymentReconciliationCaseInclude;

  app.get('/payment-reconciliations', { preHandler: [paymentsFeature, billingRead] }, async request => {
    const query = z.object({
      branchId: uuid.optional(),
      paymentRequestId: uuid.optional(),
      status: z.enum(['pending_review', 'approved', 'rejected', 'cancelled']).optional(),
      cursor: uuid.optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
    }).strict().parse(request.query);
    const scope = { tenantId: request.auth.tenantId, ...branchFilter(request, query.branchId) };
    if (query.cursor) {
      const cursor = await runWithTenantContext(request.auth.tenantId, tx => tx.paymentReconciliationCase.findFirst({
        where: { id: query.cursor, ...scope },
        select: { id: true },
      }));
      if (!cursor) throw app.httpErrors.badRequest('Pagination cursor is outside the authorized reconciliation scope');
    }
    const rows = await runWithTenantContext(request.auth.tenantId, tx => tx.paymentReconciliationCase.findMany({
      where: { ...scope, ...(query.paymentRequestId ? { paymentRequestId: query.paymentRequestId } : {}), ...(query.status ? { status: query.status } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      take: query.limit + 1,
      include: reconciliationInclude,
    }));
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    await audit(request, { action: 'payment.reconciliation.list', resource: 'paymentReconciliationCase', metadata: { count: page.length, branchId: request.auth.branchId ?? query.branchId ?? null, status: query.status ?? null } });
    return { cases: page.map(row => reconciliationCaseView(row, request)), nextCursor: hasMore ? page.at(-1)?.id ?? null : null };
  });

  app.get('/payment-reconciliations/:id', { preHandler: [paymentsFeature, billingRead] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const row = await runWithTenantContext(request.auth.tenantId, tx => tx.paymentReconciliationCase.findFirst({
      where: { id, tenantId: request.auth.tenantId },
      include: reconciliationInclude,
    }));
    if (!row) throw app.httpErrors.notFound('Reconciliation case not found');
    assertBranchAccess(request, row.branchId);
    await audit(request, { action: 'payment.reconciliation.read', resource: 'paymentReconciliationCase', resourceId: id });
    return reconciliationCaseView(row, request);
  });

  app.post('/payment/:id/reconciliations', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      amount: moneyAmount,
      evidenceReference: z.string().trim().min(3).max(160),
      note: z.string().trim().min(10).max(500),
    }).strict().parse(request.body);

    const payment = await db.paymentRequest.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!payment) throw app.httpErrors.notFound('Payment request not found');
    assertBranchAccess(request, payment.branchId);

    try {
      const result = await runWithTenantContext(request.auth.tenantId, async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.request:' + id}, 0))`;
        const fresh = await tx.paymentRequest.findFirst({ where: { id, tenantId: request.auth.tenantId } });
        if (!fresh) throw app.httpErrors.notFound('Payment request not found');
        if (!isManualReconciliationEligible(fresh.status)) throw app.httpErrors.conflict('A cancelled or closed payment request cannot be reconciled');
        const paid = await tx.paymentTransaction.aggregate({
          _sum: { amount: true },
          where: { tenantId: request.auth.tenantId, paymentRequestId: id, status: { in: ['succeeded', 'paid'] } },
        });
        const pendingReservations = await tx.paymentReconciliationCase.aggregate({
          _sum: { amount: true },
          where: { tenantId: request.auth.tenantId, paymentRequestId: id, status: 'pending_review' },
        });
        const remaining = roundMoney(toNumber(fresh.amount) - toNumber(paid._sum.amount) - toNumber(pendingReservations._sum.amount));
        if (remaining <= 0) throw app.httpErrors.conflict('The remaining balance is already fully reserved or collected');
        if (body.amount > remaining) throw app.httpErrors.badRequest('Reconciliation amount exceeds the remaining requested balance');
        const row = await tx.paymentReconciliationCase.create({
          data: {
            tenantId: request.auth.tenantId,
            branchId: fresh.branchId,
            paymentRequestId: fresh.id,
            amount: body.amount,
            currency: fresh.currency,
            evidenceReference: body.evidenceReference,
            note: body.note,
            requestedByUserId: request.auth.userId,
            paymentLedgerVersion: fresh.ledgerVersion,
          },
        });
        await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.reconciliation.requested', 'paymentReconciliationCase', row.id, { paymentRequestId: fresh.id, amount: body.amount, currency: fresh.currency }) });
        return row;
      });
      return reply.code(201).send({ id: result.id, paymentRequestId: result.paymentRequestId, amount: toNumber(result.amount), currency: result.currency, status: result.status, createdAt: result.createdAt.toISOString() });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw app.httpErrors.conflict('This evidence reference has already been submitted');
      throw error;
    }
  });

  app.post('/payment-reconciliations/:id/review', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().min(10).max(500) }).strict().parse(request.body);
    if (!COLLECT_PRIVILEGED_ROLES.includes(request.auth.role as typeof COLLECT_PRIVILEGED_ROLES[number])) {
      throw app.httpErrors.forbidden('Your role cannot approve manual money reconciliation');
    }

    const preview = await runWithTenantContext(request.auth.tenantId, tx => tx.paymentReconciliationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } }));
    if (!preview) throw app.httpErrors.notFound('Reconciliation case not found');
    assertBranchAccess(request, preview.branchId);
    if (preview.requestedByUserId === request.auth.userId) throw app.httpErrors.forbidden('The requester cannot review their own reconciliation case');

    const result = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.reconciliation:' + id}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.request:' + preview.paymentRequestId}, 0))`;
      const row = await tx.paymentReconciliationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!row) throw app.httpErrors.notFound('Reconciliation case not found');
      if (row.status !== 'pending_review') throw app.httpErrors.conflict('Reconciliation case has already been reviewed');
      if (row.requestedByUserId === request.auth.userId) throw app.httpErrors.forbidden('The requester cannot review their own reconciliation case');
      const payment = await tx.paymentRequest.findFirst({ where: { id: row.paymentRequestId, tenantId: request.auth.tenantId } });
      if (!payment) throw app.httpErrors.conflict('Payment request is no longer available for reconciliation review');
      const reviewedAt = new Date();
      if (body.decision === 'reject') {
        const rejected = await tx.paymentReconciliationCase.update({ where: { id }, data: { status: 'rejected', reviewedByUserId: request.auth.userId, reviewedAt, reviewNote: body.note } });
        await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.reconciliation.rejected', 'paymentReconciliationCase', id, { paymentRequestId: row.paymentRequestId }) });
        return rejected;
      }

      if (!isManualReconciliationEligible(payment.status)) throw app.httpErrors.conflict('Payment request is no longer eligible for reconciliation approval');

      if (payment.ledgerVersion !== row.paymentLedgerVersion) throw app.httpErrors.conflict('Payment ledger changed after evidence was submitted; reject this case and create a new one');
      const paid = await tx.paymentTransaction.aggregate({
        _sum: { amount: true },
        where: { tenantId: request.auth.tenantId, paymentRequestId: payment.id, status: { in: ['succeeded', 'paid'] } },
      });
      const previouslyPaid = toNumber(paid._sum.amount);
      const amount = toNumber(row.amount);
      const requested = toNumber(payment.amount);
      const totalPaid = roundMoney(previouslyPaid + amount);
      if (totalPaid > requested) throw app.httpErrors.conflict('Payment balance changed; approval would over-collect');

      await tx.paymentTransaction.create({
        data: {
          tenantId: payment.tenantId,
          branchId: payment.branchId,
          patientId: payment.patientId ?? undefined,
          appointmentId: payment.appointmentId ?? undefined,
          paymentRequestId: payment.id,
          amount,
          currency: payment.currency,
          status: 'succeeded',
          mode: 'manual_reconciliation',
          providerReference: `reconciliation:${row.id}`,
          receivedAt: reviewedAt,
          rawResponse: { source: 'manual_reconciliation', reconciliationCaseId: row.id },
        },
      });
      const fullyCollected = totalPaid === requested;
      const nextPayment = await tx.paymentRequest.update({
        where: { id: payment.id },
        data: {
          status: fullyCollected ? 'collected' : 'manual_partial_reconciliation_required',
          paymentUrl: null,
          publicToken: null,
          linkExpiresAt: new Date(),
          ledgerVersion: { increment: 1 },
        },
      });
      const requirements = await tx.depositRequirement.findMany({ where: { tenantId: payment.tenantId, paymentRequestId: payment.id } });
      for (const requirement of requirements) {
        const next = roundMoney(toNumber(requirement.collectedAmount) + amount);
        if (next > toNumber(requirement.requiredAmount)) throw app.httpErrors.conflict('Linked deposit balance changed; approval would over-collect');
        await tx.depositRequirement.update({
          where: { id: requirement.id },
          data: { collectedAmount: next, collectedAt: reviewedAt, status: next === toNumber(requirement.requiredAmount) ? 'collected' : 'partially_collected' },
        });
      }
      if (payment.patientId) await decrementOutstandingBalance(payment.tenantId, payment.patientId, amount, tx);
      if (!fullyCollected && isExternalProviderMode(payment.mode)) {
        const existingCancellation = await tx.paymentOperationCase.findFirst({ where: {
          tenantId: payment.tenantId,
          paymentRequestId: payment.id,
          kind: 'provider_session_cancellation',
          status: { in: ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
        } });
        if (!existingCancellation) await tx.paymentOperationCase.create({ data: {
          tenantId: payment.tenantId,
          branchId: payment.branchId,
          paymentRequestId: payment.id,
          kind: 'provider_session_cancellation',
          status: 'requested',
          amount: 0,
          currency: payment.currency,
          reason: 'Partial manual reconciliation revoked local checkout; the external checkout session must be deactivated before any further collection.',
          evidence: { reconciliationCaseId: row.id, providerReference: payment.providerReference, localCheckoutRevoked: true },
          providerReference: payment.providerReference,
          requestedByUserId: request.auth.userId,
          paymentLedgerVersion: nextPayment.ledgerVersion,
          providerTargetAmount: 0,
        } });
      }
      const approved = await tx.paymentReconciliationCase.update({ where: { id }, data: { status: 'approved', reviewedByUserId: request.auth.userId, reviewedAt, reviewNote: body.note } });
      await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.reconciliation.approved', 'paymentReconciliationCase', id, { paymentRequestId: payment.id, amount, currency: payment.currency, fullyCollected, localCheckoutRevoked: true, providerDeactivationRequired: !fullyCollected && isExternalProviderMode(payment.mode) }) });
      return approved;
    });
    return reply.send({ id: result.id, paymentRequestId: result.paymentRequestId, status: result.status, reviewedAt: result.reviewedAt?.toISOString() ?? null });
  });

  // ----- Refund/dispute/provider-operation queue --------------------------
  const isNeverDispatchedManualRefundFailure = (row: {
    kind: string; status: string; lastErrorCode: string | null; evidence: Prisma.JsonValue | null;
  }) => {
    const evidence = asRecord(row.evidence);
    return row.kind === 'refund'
      && row.status === 'provider_failed'
      && row.lastErrorCode === 'MANUAL_PROVIDER_REFUND_REQUIRED'
      && evidence.providerDispatchAttempted === false
      && evidence.providerRequestAccepted !== true;
  };

  const operationCaseView = (row: {
    id: string; paymentRequestId: string; branchId: string; kind: string; status: string;
    amount: Prisma.Decimal; currency: string; reason: string; evidence: Prisma.JsonValue | null;
    deadlineAt: Date | null; providerReference: string | null; requestedByUserId: string | null;
    approvedByUserId: string | null; approvedAt: Date | null; initiatedAt: Date | null;
    completedAt: Date | null; fanoutStatus: string; lastErrorCode: string | null; version: number;
    paymentLedgerVersion: number; createdAt: Date; updatedAt: Date;
  }) => {
    const providerLifecycleState = row.lastErrorCode === 'PROVIDER_REFUND_ACTION_REQUIRED'
      ? 'action_required'
      : row.lastErrorCode === 'PROVIDER_REFUND_STATUS_UNKNOWN'
        ? 'status_unknown'
        : row.lastErrorCode === 'PROVIDER_REFUND_RECONCILIATION_REQUIRED'
          ? 'reconciliation_required'
          : null;
    const refundReservationReleaseAllowed = row.kind === 'refund' && (
      ['requested', 'approved'].includes(row.status)
      || isNeverDispatchedManualRefundFailure(row)
    );
    return {
      ...row,
      amount: toNumber(row.amount),
      deadlineAt: row.deadlineAt?.toISOString() ?? null,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      initiatedAt: row.initiatedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      refundReservationHeld: row.kind === 'refund'
        && ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'].includes(row.status),
      refundReservationReleaseAllowed,
      providerLifecycleState,
      providerReconciliationRequired: providerLifecycleState === 'reconciliation_required',
      providerLifecycleMessage: providerLifecycleState === 'action_required'
        ? 'The provider accepted this refund but requires action. Its allocation remains reserved until authenticated terminal failure/cancellation or cumulative refund accounting confirms it.'
        : providerLifecycleState === 'status_unknown'
          ? 'The provider accepted this refund with an unrecognized lifecycle status. Its allocation remains reserved pending authenticated terminal resolution or cumulative refund accounting.'
          : providerLifecycleState === 'reconciliation_required'
            ? 'A provider dispatch was attempted, but the provider configuration or actionable reference is now unavailable. Its allocation remains reserved pending authenticated provider reconciliation and cannot be cancelled or replaced.'
          : null,
      followUpDeliveryFailed: row.fanoutStatus === 'failed' && row.lastErrorCode === 'DISPUTE_ALERT_FANOUT_FAILED',
    };
  };

  app.get('/payment-operations', { preHandler: [paymentsFeature, billingRead] }, async request => {
    const query = z.object({
      branchId: uuid.optional(),
      kind: z.enum(['refund', 'dispute', 'provider_session_cancellation']).optional(),
      status: z.string().trim().min(2).max(40).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }).strict().parse(request.query);
    const rows = await runWithTenantContext(request.auth.tenantId, tx => tx.paymentOperationCase.findMany({
      where: { tenantId: request.auth.tenantId, ...branchFilter(request, query.branchId), ...(query.kind ? { kind: query.kind } : {}), ...(query.status ? { status: query.status } : {}) },
      orderBy: [{ deadlineAt: 'asc' }, { createdAt: 'asc' }],
      take: query.limit,
    }));
    await audit(request, { action: 'payment.operation.list', resource: 'paymentOperationCase', metadata: { count: rows.length } });
    return { cases: rows.map(operationCaseView) };
  });

  app.get('/payment-operations/:id', { preHandler: [paymentsFeature, billingRead] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const row = await runWithTenantContext(request.auth.tenantId, tx => tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } }));
    if (!row) throw app.httpErrors.notFound('Payment operation case not found');
    assertBranchAccess(request, row.branchId);
    await audit(request, { action: 'payment.operation.read', resource: 'paymentOperationCase', resourceId: id });
    return operationCaseView(row);
  });

  app.post('/payment/:id/refunds', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ amount: moneyAmount, reason: z.string().trim().min(10).max(500), evidenceReferences: z.array(z.string().trim().min(3).max(160)).min(1).max(20) }).strict().parse(request.body);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.request:' + id}, 0))`;
      const payment = await tx.paymentRequest.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!payment) throw app.httpErrors.notFound('Payment request not found');
      assertBranchAccess(request, payment.branchId);
      const settled = await tx.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: request.auth.tenantId, paymentRequestId: id, status: { in: ['succeeded', 'paid', 'post_cancel_succeeded'] } } });
      const refunded = await tx.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: request.auth.tenantId, paymentRequestId: id, status: 'refunded' } });
      const reserved = await tx.paymentOperationCase.aggregate({ _sum: { amount: true }, where: { tenantId: request.auth.tenantId, paymentRequestId: id, kind: 'refund', status: { in: ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'] } } });
      const available = roundMoney(toNumber(settled._sum.amount) - toNumber(refunded._sum.amount) - toNumber(reserved._sum.amount));
      if (body.amount > available) throw app.httpErrors.conflict('Refund amount exceeds the unrefunded, unreserved settlement balance');
      const created = await tx.paymentOperationCase.create({ data: {
        tenantId: request.auth.tenantId,
        branchId: payment.branchId,
        paymentRequestId: id,
        kind: 'refund',
        status: 'requested',
        amount: body.amount,
        currency: payment.currency,
        reason: body.reason,
        evidence: { references: body.evidenceReferences },
        requestedByUserId: request.auth.userId,
        paymentLedgerVersion: payment.ledgerVersion,
        providerTargetAmount: roundMoney(toNumber(payment.providerRefundedAmount) + toNumber(reserved._sum.amount) + body.amount),
      } });
      await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.refund.requested', 'paymentOperationCase', created.id, { paymentRequestId: id, amount: body.amount, currency: payment.currency }) });
      return created;
    });
    return reply.code(201).send(operationCaseView(row));
  });

  app.post('/payment-operations/:id/approve', { preHandler: [paymentsFeature, billingWrite] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ version: z.number().int().positive(), note: z.string().trim().min(10).max(500) }).strict().parse(request.body);
    if (!COLLECT_PRIVILEGED_ROLES.includes(request.auth.role as typeof COLLECT_PRIVILEGED_ROLES[number])) throw app.httpErrors.forbidden('Your role cannot approve provider money operations');
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.operation:' + id}, 0))`;
      const current = await tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!current) throw app.httpErrors.notFound('Payment operation case not found');
      assertBranchAccess(request, current.branchId);
      if (current.kind !== 'refund' || current.status !== 'requested' || current.version !== body.version) throw app.httpErrors.conflict('Operation case changed; refresh before approval');
      if (current.requestedByUserId === request.auth.userId) throw app.httpErrors.forbidden('The requester cannot approve their own refund');
      const payment = await tx.paymentRequest.findUniqueOrThrow({ where: { id: current.paymentRequestId } });
      if (payment.ledgerVersion !== current.paymentLedgerVersion) throw app.httpErrors.conflict('Payment ledger changed after the refund request; create a new request');
      const updated = await tx.paymentOperationCase.update({ where: { id }, data: {
        status: 'approved', approvedByUserId: request.auth.userId, approvedAt: new Date(), evidence: { ...asRecord(current.evidence), approvalNote: body.note }, version: { increment: 1 },
      } });
      await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.refund.approved', 'paymentOperationCase', id, { paymentRequestId: current.paymentRequestId, amount: toNumber(current.amount) }) });
      return updated;
    });
    return operationCaseView(row);
  });

  app.post('/payment-operations/:id/cancel', { preHandler: [paymentsFeature, billingWrite] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ version: z.number().int().positive(), note: z.string().trim().min(10).max(500) }).strict().parse(request.body);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      const preview = await tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!preview) throw app.httpErrors.notFound('Payment operation case not found');
      assertBranchAccess(request, preview.branchId);
      // Refund creation and every Stripe money webhook take this same request
      // lock. Taking it before the operation lock makes cancellation and
      // cumulative provider allocation one serial state machine.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.request:' + preview.paymentRequestId}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.operation:' + id}, 0))`;
      const current = await tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!current) throw app.httpErrors.notFound('Payment operation case not found');
      const cancellable = ['requested', 'approved', 'provider_failed', 'needs_response', 'response_ready'].includes(current.status);
      if (!cancellable || current.version !== body.version) throw app.httpErrors.conflict('Operation case changed or can no longer be cancelled');
      if (current.kind === 'refund' && current.status === 'provider_failed' && !isNeverDispatchedManualRefundFailure(current)) {
        throw app.httpErrors.conflict('A dispatched or provider-accepted refund cannot release its reservation until authenticated terminal provider failure/cancellation or cumulative refund accounting');
      }
      const isOwnUnreviewedRequest = current.status === 'requested' && current.requestedByUserId === request.auth.userId;
      const isPrivilegedReviewer = COLLECT_PRIVILEGED_ROLES.includes(request.auth.role as typeof COLLECT_PRIVILEGED_ROLES[number]);
      if (!isOwnUnreviewedRequest && !isPrivilegedReviewer) throw app.httpErrors.forbidden('Your role cannot cancel this provider money operation');
      const updated = await tx.paymentOperationCase.update({ where: { id }, data: {
        status: 'cancelled', completedAt: new Date(), fanoutStatus: 'not_required', lastErrorCode: null,
        evidence: { ...asRecord(current.evidence), cancellationNote: body.note }, version: { increment: 1 },
      } });
      let rebasedCases = 0;
      if (current.kind === 'refund') {
        const applied = toNumber(current.providerAppliedAmount);
        if (applied !== 0) throw app.httpErrors.conflict('A provider-applied refund can no longer be cancelled');
        const rebase = await tx.paymentOperationCase.updateMany({
          where: {
            tenantId: current.tenantId,
            paymentRequestId: current.paymentRequestId,
            kind: 'refund',
            status: { in: ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
            providerTargetAmount: { gt: current.providerTargetAmount },
          },
          data: { providerTargetAmount: { decrement: current.amount }, version: { increment: 1 } },
        });
        rebasedCases = rebase.count;
      }
      await tx.auditEvent.create({ data: paymentAuditData(request, `payment.${current.kind}.operation.cancelled`, 'paymentOperationCase', id, {
        paymentRequestId: current.paymentRequestId,
        previousStatus: current.status,
        cancellationNote: body.note,
        rebasedCases,
      }) });
      return updated;
    });
    return operationCaseView(row);
  });

  app.post('/payment-operations/:id/evidence', { preHandler: [paymentsFeature, billingWrite] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ version: z.number().int().positive(), evidenceReferences: z.array(z.string().trim().min(3).max(160)).min(1).max(30), responseNote: z.string().trim().min(10).max(500) }).strict().parse(request.body);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.operation:' + id}, 0))`;
      const current = await tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!current) throw app.httpErrors.notFound('Payment operation case not found');
      assertBranchAccess(request, current.branchId);
      if (current.kind !== 'dispute' || !['needs_response', 'provider_failed'].includes(current.status) || current.version !== body.version) throw app.httpErrors.conflict('Dispute case changed; refresh before adding evidence');
      if (current.deadlineAt && current.deadlineAt.getTime() <= Date.now()) throw app.httpErrors.conflict('The provider evidence deadline has passed; escalate for manual provider review');
      const updated = await tx.paymentOperationCase.update({ where: { id }, data: {
        status: 'response_ready', evidence: { ...asRecord(current.evidence), references: body.evidenceReferences, responseNote: body.responseNote }, fanoutStatus: 'not_required', lastErrorCode: null, version: { increment: 1 },
      } });
      await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.dispute.evidence.prepared', 'paymentOperationCase', id, { paymentRequestId: current.paymentRequestId, evidenceCount: body.evidenceReferences.length }) });
      return updated;
    });
    return operationCaseView(row);
  });

  app.post('/payment-operations/:id/initiate', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ version: z.number().int().positive() }).strict().parse(request.body);
    const prepared = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.operation:' + id}, 0))`;
      const current = await tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!current) throw app.httpErrors.notFound('Payment operation case not found');
      assertBranchAccess(request, current.branchId);
      const allowed = (current.kind === 'refund' && (
        ['approved', 'provider_dispatching'].includes(current.status)
        || (current.status === 'provider_failed' && current.lastErrorCode === 'PROVIDER_OPERATION_FAILED')
      ))
        || (current.kind === 'dispute' && current.status === 'response_ready')
        || (current.kind === 'provider_session_cancellation' && ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'].includes(current.status));
      if (!allowed || current.version !== body.version) throw app.httpErrors.conflict('Operation case changed or is not ready for provider initiation');
      const payment = await tx.paymentRequest.findUniqueOrThrow({ where: { id: current.paymentRequestId } });
      if (payment.ledgerVersion !== current.paymentLedgerVersion) throw app.httpErrors.conflict('Payment ledger changed before provider initiation; create a new reviewed operation');

      if (current.kind === 'dispute') {
        const updated = await tx.paymentOperationCase.update({ where: { id }, data: {
          status: 'provider_failed',
          fanoutStatus: 'failed',
          lastErrorCode: 'MANUAL_PROVIDER_DISPUTE_SUBMISSION_REQUIRED',
          initiatedAt: new Date(),
          evidence: { ...asRecord(current.evidence), providerSubmissionSupported: false, manualProviderActionRequired: true },
          version: { increment: 1 },
        } });
        await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.dispute.manual_provider_action.required', 'paymentOperationCase', id, {
          paymentRequestId: current.paymentRequestId,
          errorCode: 'MANUAL_PROVIDER_DISPUTE_SUBMISSION_REQUIRED',
        }) });
        return { outcome: 'manual_required' as const, row: updated };
      }

      if (current.kind !== 'dispute') {
        const providerOperationKind = current.kind === 'refund' ? 'refund' : 'provider_session_cancellation';
        const providerConfigured = env.PAYMENT_PROVIDER === 'stripe' && Boolean(env.STRIPE_SECRET_KEY);
        const aliases = await tx.paymentProviderReference.findMany({
          where: { tenantId: payment.tenantId, paymentRequestId: payment.id, provider: 'stripe' },
          select: { reference: true, referenceType: true },
        });
        const reference = providerOperationKind === 'provider_session_cancellation'
          ? [current.providerReference, payment.providerReference, ...aliases.filter(alias => alias.referenceType === 'checkout_session').map(alias => alias.reference)]
            .find(candidate => isActionableStripeReference(providerOperationKind, candidate ?? null)) ?? null
          : [...aliases.filter(alias => alias.referenceType === 'charge').map(alias => alias.reference), ...aliases.filter(alias => alias.referenceType === 'payment_intent').map(alias => alias.reference), payment.providerReference]
            .find(candidate => isActionableStripeReference(providerOperationKind, candidate ?? null)) ?? null;
        const providerActionable = isExternalProviderMode(payment.mode)
          && providerConfigured
          && isActionableStripeReference(providerOperationKind, reference);
        if (!providerActionable) {
          const priorEvidence = asRecord(current.evidence);
          const providerDispatchAttempted = priorEvidence.providerDispatchAttempted === true
            || current.lastErrorCode === 'PROVIDER_OPERATION_FAILED';
          const refundPreviouslyDispatched = current.kind === 'refund' && (
            providerDispatchAttempted
            || priorEvidence.providerRequestAccepted === true
          );
          const lastErrorCode = current.kind === 'refund'
            ? (refundPreviouslyDispatched ? 'PROVIDER_REFUND_RECONCILIATION_REQUIRED' : 'MANUAL_PROVIDER_REFUND_REQUIRED')
            : 'MANUAL_PROVIDER_SESSION_DEACTIVATION_REQUIRED';
          const updated = await tx.paymentOperationCase.update({ where: { id }, data: {
            status: 'provider_failed',
            fanoutStatus: current.kind === 'refund' ? 'not_required' : 'failed',
            lastErrorCode,
            initiatedAt: new Date(),
            evidence: {
              ...priorEvidence,
              providerActionable: false,
              // Dispatch and acceptance facts are monotonic. A later loss of
              // configuration/reference can require reconciliation, but can
              // never make an indeterminate provider request "undispatched".
              providerDispatchAttempted,
              providerRequestAccepted: priorEvidence.providerRequestAccepted === true,
              providerReconciliationRequired: refundPreviouslyDispatched,
              manualProviderActionRequired: true,
              paymentMode: payment.mode,
              providerReferencePresent: Boolean(reference),
            },
            version: { increment: 1 },
          } });
          await tx.auditEvent.create({ data: paymentAuditData(request, refundPreviouslyDispatched
            ? 'payment.refund.provider_reconciliation.required'
            : `payment.${current.kind}.manual_provider_action.required`, 'paymentOperationCase', id, {
            paymentRequestId: current.paymentRequestId,
            paymentMode: payment.mode,
            providerReferencePresent: Boolean(reference),
            errorCode: lastErrorCode,
          }) });
          if (refundPreviouslyDispatched) return { outcome: 'reconciliation_required' as const, row: updated };
          return { outcome: 'manual_required' as const, row: updated };
        }
        return { outcome: 'provider_ready' as const, row: current, payment, providerReference: reference };
      }

      throw new Error('UNREACHABLE_PAYMENT_OPERATION_KIND');
    });
    if (prepared.outcome === 'manual_required' || prepared.outcome === 'reconciliation_required') {
      return reply.code(409).send({
        ...operationCaseView(prepared.row),
        providerOperationRequired: false,
        providerOperationSucceeded: false,
        manualProviderActionRequired: true,
        providerReconciliationRequired: prepared.outcome === 'reconciliation_required',
        retryable: false,
      });
    }

    const dispatchResult = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'payment.operation:' + id}, 0))`;
      const current = await tx.paymentOperationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!current) throw app.httpErrors.notFound('Payment operation case not found');
      if (current.status === 'succeeded') return { outcome: 'already_succeeded' as const, row: current };
      if (current.version !== prepared.row.version || !['approved', 'requested', 'provider_dispatching', 'provider_pending', 'provider_failed'].includes(current.status)) {
        throw app.httpErrors.conflict('Operation case changed before provider dispatch');
      }
      const updated = await tx.paymentOperationCase.update({ where: { id }, data: {
        status: 'provider_dispatching',
        initiatedAt: new Date(),
        fanoutStatus: current.kind === 'refund' ? 'not_required' : 'pending',
        lastErrorCode: null,
        evidence: { ...asRecord(current.evidence), providerDispatchAttempted: true },
        version: { increment: 1 },
      } });
      await tx.auditEvent.create({ data: paymentAuditData(request, `payment.${current.kind}.provider_operation.requested`, 'paymentOperationCase', id, { paymentRequestId: current.paymentRequestId }) });
      return { outcome: 'dispatching' as const, row: updated };
    });
    if (dispatchResult.outcome === 'already_succeeded') {
      return reply.send({ ...operationCaseView(dispatchResult.row), providerOperationRequired: true, providerOperationSucceeded: true });
    }
    const dispatching = dispatchResult.row;

    const provider = new StripePaymentProvider();
    try {
      if (prepared.row.kind === 'refund') {
        const reference = prepared.providerReference!;
        const providerResult = await provider.initiateRefund(reference, toNumber(prepared.row.amount), prepared.row.id);
        const updated = await runWithTenantContext(request.auth.tenantId, async tx => {
          await persistStripeReferenceAliases(tx, prepared.payment, [providerResult.providerReference], `provider-response:${id}`);
          await tx.paymentOperationCase.updateMany({ where: { id, status: 'provider_dispatching', version: dispatching.version }, data: {
            status: 'provider_pending',
            providerReference: providerResult.providerReference,
            evidence: { ...asRecord(dispatching.evidence), providerRequestAccepted: true, providerStatus: providerResult.status },
            lastErrorCode: null,
            version: { increment: 1 },
          } });
          await integrationRunLogWriter(tx).create({ data: {
            tenantId: prepared.payment.tenantId,
            branchId: prepared.payment.branchId,
            provider: 'stripe',
            providerMode: prepared.payment.mode,
            operation: 'refund.create',
            status: 'success',
            correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, prepared.payment.tenantId, 'refund.create', id),
            requestSummary: { eventType: 'payment_operation_dispatch' },
            responseSummary: { providerReference: providerResult.providerReference, providerStatus: providerResult.status },
          } });
          await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.refund.provider_request.accepted', 'paymentOperationCase', id, { paymentRequestId: prepared.payment.id, providerStatus: providerResult.status }) });
          return tx.paymentOperationCase.findUniqueOrThrow({ where: { id } });
        });
        if (!['provider_pending', 'succeeded'].includes(updated.status)) {
          return reply.code(409).send({
            ...operationCaseView(updated),
            providerOperationRequired: true,
            providerOperationSucceeded: false,
            providerResponseSuperseded: true,
            retryable: updated.status === 'provider_failed' && updated.lastErrorCode === 'PROVIDER_OPERATION_FAILED',
          });
        }
        return reply.send({ ...operationCaseView(updated), providerOperationRequired: true, providerOperationSucceeded: updated.status === 'succeeded' });
      }

      const reference = prepared.providerReference!;
      const providerResult = await provider.expireCheckoutSession(reference, prepared.row.id);
      const updated = await runWithTenantContext(request.auth.tenantId, async tx => {
        const transition = await tx.paymentOperationCase.updateMany({ where: { id, status: 'provider_dispatching', version: dispatching.version }, data: {
          status: 'succeeded',
          providerReference: providerResult.providerReference,
          providerAppliedAmount: 0,
          completedAt: new Date(),
          fanoutStatus: 'completed',
          lastErrorCode: null,
          evidence: { ...asRecord(dispatching.evidence), providerSessionExpired: true, providerStatus: providerResult.status },
          version: { increment: 1 },
        } });
        if (transition.count === 1) {
          await tx.paymentRequest.updateMany({
            where: { id: prepared.payment.id, tenantId: prepared.payment.tenantId, status: 'cancelled_reconciliation_required' },
            data: { status: 'cancelled', ledgerVersion: { increment: 1 } },
          });
        }
        await integrationRunLogWriter(tx).create({ data: {
          tenantId: prepared.payment.tenantId,
          branchId: prepared.payment.branchId,
          provider: 'stripe',
          providerMode: prepared.payment.mode,
          operation: 'checkout.session.expire',
          status: 'success',
          correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, prepared.payment.tenantId, 'checkout.session.expire', id),
          requestSummary: { eventType: 'payment_operation_compensation' },
          responseSummary: { providerReference: providerResult.providerReference, providerStatus: providerResult.status },
        } });
        await tx.auditEvent.create({ data: paymentAuditData(request, 'payment.provider_session.deactivated', 'paymentOperationCase', id, { paymentRequestId: prepared.payment.id, providerStatus: providerResult.status }) });
        return tx.paymentOperationCase.findUniqueOrThrow({ where: { id } });
      });
      if (updated.status !== 'succeeded') {
        return reply.code(409).send({ ...operationCaseView(updated), providerOperationRequired: true, providerOperationSucceeded: false, providerResponseSuperseded: true, retryable: updated.status === 'provider_failed' && updated.lastErrorCode === 'PROVIDER_OPERATION_FAILED' });
      }
      return reply.send({ ...operationCaseView(updated), providerOperationRequired: true, providerOperationSucceeded: updated.status === 'succeeded' });
    } catch (error) {
      const failureResult = await runWithTenantContext(request.auth.tenantId, async tx => {
        const transition = await tx.paymentOperationCase.updateMany({ where: { id, status: 'provider_dispatching', version: dispatching.version }, data: {
          status: 'provider_failed',
          fanoutStatus: prepared.row.kind === 'refund' ? 'not_required' : 'failed',
          lastErrorCode: 'PROVIDER_OPERATION_FAILED',
          version: { increment: 1 },
        } });
        const row = await tx.paymentOperationCase.findUniqueOrThrow({ where: { id } });
        const rowEvidence = asRecord(row.evidence);
        const authenticatedProviderStateSuperseded = transition.count === 0 && (
          row.status === 'succeeded'
          || (prepared.row.kind === 'refund'
            && rowEvidence.providerRequestAccepted === true
            && (
              row.status === 'provider_pending'
              || (row.status === 'provider_failed' && ['PROVIDER_REFUND_ACTION_REQUIRED', 'PROVIDER_REFUND_STATUS_UNKNOWN'].includes(row.lastErrorCode ?? ''))
              || (row.status === 'failed' && row.lastErrorCode === 'PROVIDER_REFUND_FAILED')
            ))
        );
        if (authenticatedProviderStateSuperseded) {
          await integrationRunLogWriter(tx).create({ data: {
            tenantId: prepared.payment.tenantId,
            branchId: prepared.payment.branchId,
            provider: 'stripe',
            providerMode: prepared.payment.mode,
            operation: prepared.row.kind === 'refund' ? 'refund.create' : 'checkout.session.expire',
            status: 'superseded',
            correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, prepared.payment.tenantId, prepared.row.kind === 'refund' ? 'refund.create' : 'checkout.session.expire', id),
            requestSummary: { eventType: 'payment_operation_superseded' },
            responseSummary: { retainedStatus: row.status, retainedErrorCode: row.lastErrorCode, authenticatedProviderState: true },
            errorMessage: 'PROVIDER_TRANSPORT_ERROR_WEBHOOK_SUPERSEDED',
          } });
          await tx.auditEvent.create({ data: paymentAuditData(request, `payment.${prepared.row.kind}.provider_transport_error.webhook_superseded`, 'paymentOperationCase', id, {
            paymentRequestId: prepared.payment.id,
            retainedStatus: row.status,
            retainedErrorCode: row.lastErrorCode,
            providerRequestAccepted: rowEvidence.providerRequestAccepted === true,
          }) });
          return { row, webhookSuperseded: true };
        }
        await integrationRunLogWriter(tx).create({ data: {
          tenantId: prepared.payment.tenantId,
          branchId: prepared.payment.branchId,
          provider: 'stripe',
          providerMode: prepared.payment.mode,
          operation: prepared.row.kind === 'refund' ? 'refund.create' : 'checkout.session.expire',
          status: 'failed',
          correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, prepared.payment.tenantId, prepared.row.kind === 'refund' ? 'refund.create' : 'checkout.session.expire', id),
          requestSummary: { eventType: 'payment_operation_failure' },
          errorMessage: 'PROVIDER_OPERATION_FAILED',
        } });
        await tx.auditEvent.create({ data: paymentAuditData(request, `payment.${prepared.row.kind}.provider_operation.failed`, 'paymentOperationCase', id, { paymentRequestId: prepared.payment.id, errorCode: 'PROVIDER_OPERATION_FAILED' }) });
        return { row, webhookSuperseded: false };
      });
      if (failureResult.webhookSuperseded) {
        const providerOperationSucceeded = failureResult.row.status === 'succeeded';
        const payload = {
          ...operationCaseView(failureResult.row),
          providerOperationRequired: true,
          providerOperationSucceeded,
          providerResponseSuperseded: true,
          retryable: false,
        };
        return providerOperationSucceeded ? reply.send(payload) : reply.code(409).send(payload);
      }
      request.log.error({ err: error, operationCaseId: id }, 'Payment provider operation failed without claiming success');
      return reply.code(503).send({
        ...operationCaseView(failureResult.row),
        providerOperationRequired: true,
        providerOperationSucceeded: false,
        retryable: failureResult.row.status === 'provider_failed' && failureResult.row.lastErrorCode === 'PROVIDER_OPERATION_FAILED',
      });
    }
  });

  // Stripe webhook moved to the public, signature-verified plugin
  // `revenueProtectionWebhookRoutes` (registered outside the authenticated
  // scope, since Stripe cannot present a JWT).

  app.get('/deposit-rules', { preHandler: [paymentsFeature, billingRead] }, async request => {
    const query = listLimit.parse(request.query);
    const filter = branchFilter(request, query.branchId);
    const rows = await runWithTenantContext(request.auth.tenantId, tx => tx.depositRule.findMany({
      where: { tenantId: request.auth.tenantId, ...filter },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      take: query.limit,
      include: { branch: { select: { name: true } } },
    }));
    await audit(request, { action: 'depositRule.list', resource: 'depositRule', metadata: { count: rows.length, branchId: request.auth.branchId ?? query.branchId ?? null } });
    return { depositRules: rows.map(mapDepositRule) };
  });

  app.post('/deposit-rules', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const body = z.object({
      branchId: uuid.optional(),
      name: z.string().min(2).max(160),
      ruleType: z.string().min(2).max(80),
      description: z.string().min(2).max(500),
      active: z.boolean().default(true),
      depositRequired: z.boolean().default(true),
      amountType: z.enum(['fixed', 'fixed_amount', 'percentage', 'none']).default('fixed'),
      amountValue: nonnegativeMoneyAmount.default(0),
      refundable: z.boolean().default(true),
      cancellationWindowHours: z.coerce.number().int().min(0).default(24),
      appliesToNewPatients: z.boolean().default(false),
      appliesToHighNoShowRisk: z.boolean().default(false),
      appliesToPremiumServices: z.boolean().default(false),
      appliesToSameDayAppointments: z.boolean().default(false),
      appliesToExemptPatients: z.boolean().default(false),
      sortOrder: z.coerce.number().int().min(0).default(0),
    }).refine(value => value.amountType !== 'percentage' || value.amountValue <= 100, { message: 'Percentage deposit cannot exceed 100', path: ['amountValue'] }).parse(request.body);
    const branchId = branchIdForWrite(request, body.branchId);
    if (branchId) assertBranchAccess(request, branchId);
    const row = await runWithTenantContext(request.auth.tenantId, tx => tx.depositRule.create({
      data: {
        tenantId: request.auth.tenantId,
        branchId: branchId ?? undefined,
        name: body.name,
        ruleType: body.ruleType,
        description: body.description,
        active: body.active,
        depositRequired: body.depositRequired,
        amountType: body.amountType,
        amountValue: body.amountValue,
        refundable: body.refundable,
        cancellationWindowHours: body.cancellationWindowHours,
        appliesToNewPatients: body.appliesToNewPatients,
        appliesToHighNoShowRisk: body.appliesToHighNoShowRisk,
        appliesToPremiumServices: body.appliesToPremiumServices,
        appliesToSameDayAppointments: body.appliesToSameDayAppointments,
        appliesToExemptPatients: body.appliesToExemptPatients,
        sortOrder: body.sortOrder,
      },
      include: { branch: { select: { name: true } } },
    }));
    await audit(request, { action: 'depositRule.created', resource: 'depositRule', resourceId: row.id });
    return reply.code(201).send(mapDepositRule(row));
  });

  app.patch('/deposit-rules/:id', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      branchId: uuid.optional(),
      name: z.string().min(2).max(160).optional(),
      ruleType: z.string().min(2).max(80).optional(),
      description: z.string().min(2).max(500).optional(),
      active: z.boolean().optional(),
      depositRequired: z.boolean().optional(),
      amountType: z.enum(['fixed', 'fixed_amount', 'percentage', 'none']).optional(),
      amountValue: nonnegativeMoneyAmount.optional(),
      refundable: z.boolean().optional(),
      cancellationWindowHours: z.coerce.number().int().min(0).optional(),
      appliesToNewPatients: z.boolean().optional(),
      appliesToHighNoShowRisk: z.boolean().optional(),
      appliesToPremiumServices: z.boolean().optional(),
      appliesToSameDayAppointments: z.boolean().optional(),
      appliesToExemptPatients: z.boolean().optional(),
      sortOrder: z.coerce.number().int().min(0).optional(),
    }).parse(request.body);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.depositRule.findFirst({ where: { id: params.id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Deposit rule not found');
      assertBranchAccess(request, existing.branchId ?? request.auth.branchId ?? existing.branchId ?? '');
      if (request.auth.branchId && !existing.branchId) {
        throw app.httpErrors.forbidden('Branch-restricted accounts cannot modify tenant-wide deposit rules');
      }
      const targetBranchId = body.branchId === undefined ? existing.branchId : branchIdForWrite(request, body.branchId);
      if (targetBranchId) assertBranchAccess(request, targetBranchId);
      return tx.depositRule.update({
        where: { id: params.id },
        data: {
          ...body,
          branchId: targetBranchId ?? existing.branchId ?? undefined,
        },
        include: { branch: { select: { name: true } } },
      });
    });
    await audit(request, { action: 'depositRule.updated', resource: 'depositRule', resourceId: row.id, metadata: body });
    return reply.send(mapDepositRule(row));
  });

  app.patch('/deposit-requirements/:id/status', { preHandler: [paymentsFeature, billingWrite] }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      status: z.enum(DEPOSIT_REQUIREMENT_STATUSES),
      reason: z.string().max(240).optional(),
      collectedAmount: nonnegativeMoneyAmount.optional(),
      waiverReason: z.string().max(240).optional(),
    }).parse(request.body);
    if (['collected', 'refunded', 'waived'].includes(body.status) || body.collectedAmount != null) {
      throw app.httpErrors.conflict('Money status requires a verified provider webhook or approved manual reconciliation; use the dedicated waiver route for waivers');
    }
    const existing = await db.depositRequirement.findFirst({
      where: { id: params.id, tenantId: request.auth.tenantId },
    });
    if (!existing) throw app.httpErrors.notFound('Deposit requirement not found');
    assertBranchAccess(request, existing.branchId);

    const transitions: Record<string, readonly string[]> = {
      required: ['requested', 'cancelled'],
      requested: ['link_sent', 'failed', 'expired', 'cancelled'],
      link_sent: ['failed', 'expired', 'cancelled'],
      failed: ['requested', 'cancelled'],
      expired: ['requested', 'cancelled'],
    };
    if (!(transitions[existing.status] ?? []).includes(body.status)) {
      throw app.httpErrors.conflict(`Deposit requirement cannot transition from ${existing.status} to ${body.status}`);
    }

    const row = await db.depositRequirement.update({
      where: { id: params.id },
      data: {
        status: body.status,
        waiverReason: body.waiverReason ?? existing.waiverReason,
        reason: body.reason ?? existing.reason,
      },
    });

    await audit(request, {
      action: 'depositRequirement.status.updated',
      resource: 'depositRequirement',
      resourceId: row.id,
      metadata: { status: body.status },
    });

    return reply.send({
      id: row.id,
      status: row.status,
      requiredAmount: toNumber(row.requiredAmount),
      collectedAmount: toNumber(row.collectedAmount),
      waiverReason: row.waiverReason ?? null,
      collectedAt: row.collectedAt?.toISOString() ?? null,
    });
  });

  app.get('/leaks', { preHandler: billingRead }, async request => {
    const query = listLimit.parse(request.query);
    const filter = branchFilter(request, query.branchId);
    const rows = await runWithTenantContext(request.auth.tenantId, tx => tx.revenueProtectionAlert.findMany({
      where: { tenantId: request.auth.tenantId, ...filter },
      orderBy: [{ severity: 'desc' }, { createdAt: 'desc' }],
      take: query.limit,
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        appointment: { select: { service: true } },
      },
    }));
    await audit(request, { action: 'revenueProtectionAlert.list', resource: 'revenueProtectionAlert', metadata: { count: rows.length, branchId: request.auth.branchId ?? query.branchId ?? null } });
    return { revenueProtectionAlerts: rows.map(mapAlert) };
  });

  app.patch('/leaks/:id/status', { preHandler: billingWrite }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      status: z.string().min(2).max(80),
      createRecoveryTask: z.boolean().default(false),
      taskTitle: z.string().max(240).optional(),
      taskPriority: z.string().max(40).optional(),
    }).parse(request.body);
    const { existing, row } = await runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.revenueProtectionAlert.findFirst({
        where: { id: params.id, tenantId: request.auth.tenantId },
        include: {
          patient: { select: { firstName: true, lastName: true } },
          appointment: { select: { service: true } },
          branch: { select: { name: true } },
        },
      });
      if (!existing) throw app.httpErrors.notFound('Revenue protection alert not found');
      assertBranchAccess(request, existing.branchId);
      const row = await tx.revenueProtectionAlert.update({
        where: { id: params.id },
        data: { status: body.status },
      });
      return { existing, row };
    });

    let task = null;
    if (body.createRecoveryTask || body.status === 'task_created') {
      task = await db.staffTask.create({
        data: {
          tenantId: request.auth.tenantId,
          branchId: existing.branchId,
          title: body.taskTitle ?? `${existing.title} recovery task`,
          priority: body.taskPriority ?? (existing.severity === 'high' ? 'high' : 'medium'),
        },
      });
    }

    await audit(request, {
      action: 'revenueProtectionAlert.status.updated',
      resource: 'revenueProtectionAlert',
      resourceId: row.id,
      metadata: { status: body.status, taskId: task?.id ?? null },
    });

    return reply.send({
      id: row.id,
      status: row.status,
      taskId: task?.id ?? null,
    });
  });
};

// ===========================================================================
// Public Stripe webhook (no JWT — Stripe cannot present one).
// Verifies the Stripe signature over the raw body, is idempotent on the Stripe
// event id, and never double-records a payment transaction on redelivery.
// ===========================================================================
export const revenueProtectionWebhookRoutes: FastifyPluginAsync = async app => {
  app.post('/webhooks/stripe', async (request, reply) => {
    const secret = env.STRIPE_WEBHOOK_SECRET;
    const signatureRaw = request.headers['stripe-signature'];
    const signatureHeader = Array.isArray(signatureRaw) ? signatureRaw[0] : signatureRaw;

    if (secret) {
      if (!verifyStripeSignature(request.rawBody, signatureHeader, secret)) {
        request.log.warn({ ip: request.ip }, 'Stripe webhook signature verification failed');
        return reply.code(400).send({ error: 'INVALID_SIGNATURE' });
      }
    } else {
      // A webhook without a configured verifier cannot establish tenant
      // authority in any environment.
      request.log.error('Stripe webhook rejected: STRIPE_WEBHOOK_SECRET not configured');
      return reply.code(503).send({ error: 'WEBHOOK_NOT_CONFIGURED' });
    }

    const event = z.object({
      id: z.string().min(4).max(255),
      type: z.string().min(3).max(160),
      data: z.object({ object: z.record(z.string(), z.unknown()).optional() }).partial().optional(),
    }).partial().parse(request.body ?? {});
    if (!event.id || !event.type) return reply.code(400).send({ error: 'INVALID_EVENT' });
    const eventId = event.id;

    const object = (event.data?.object ?? {}) as Record<string, unknown>;
    const metadata = asRecord(object.metadata);
    const providerCandidates = [...new Set([object.id, object.payment_intent, object.charge, object.latest_charge].filter(
      (value): value is string => typeof value === 'string',
    ))];
    const requestIdCandidates = [...new Set([object.client_reference_id, metadata.carecommand_payment_request_id].filter(
      (value): value is string => typeof value === 'string' && uuid.safeParse(value).success,
    ))];
    if (providerCandidates.length === 0 && requestIdCandidates.length === 0) {
      return reply.code(200).send({ received: true });
    }

    // The Stripe signature is verified above. Only then may the opaque provider
    // reference cross the narrow bootstrap resolver. Multiple distinct matches
    // fail closed instead of selecting an arbitrary tenant.
    const resolvedMatches = (await Promise.all([
      ...providerCandidates.map(candidate => resolveStripeProviderReference(candidate)),
      ...requestIdCandidates.map(candidate => resolveStripePaymentRequest(candidate)),
    ])).filter((row): row is NonNullable<typeof row> => row !== null);
    const distinctMatches = [...new Map(resolvedMatches.map(row => [`${row.tenantId}:${row.resourceId}`, row])).values()];
    if (distinctMatches.length !== 1) {
      request.log.info({ eventId: event.id, type: event.type }, 'Stripe webhook: no matching payment request');
      return reply.code(200).send({ received: true });
    }
    const resolved = distinctMatches[0];
    enterTenantContext({ tenantId: resolved.tenantId, actorId: `webhook:stripe:${resolved.resourceId}`, actorRole: 'WEBHOOK', source: 'webhook', requestId: request.id });

    // Idempotent on the Stripe event id, but crash-safe: a claimed key is only a
    // true DUPLICATE once processing has COMPLETED (recorded a resultId). A
    // claimed-but-not-completed key means a prior attempt threw before finishing.
    const claim = await claimIdempotency('stripe.webhook', event.id, resolved.tenantId);
    if (!claim.claimed && claim.resultId) {
      return reply.code(200).send({ received: true, duplicate: true });
    }

    const paymentRequest = await db.paymentRequest.findFirst({ where: { id: resolved.resourceId, tenantId: resolved.tenantId } });
    if (!paymentRequest) return reply.code(200).send({ received: true, matched: false });
    // The HMAC and a pre-existing trusted reference resolved this payment.
    // Record every normal Stripe lifecycle alias before later events need it.
    await db.$transaction(tx => persistStripeReferenceAliases(tx, paymentRequest, providerCandidates, eventId));

    const succeeded = ['checkout.session.completed', 'payment_intent.succeeded', 'charge.succeeded'].includes(event.type)
      || object.payment_status === 'paid';
    const refunded = event.type === 'charge.refunded';
    const refundLifecycle = ['refund.created', 'refund.updated', 'refund.failed', 'charge.refund.updated'].includes(event.type);
    const disputed = ['charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'].includes(event.type);
    const failed = ['payment_intent.payment_failed', 'charge.failed'].includes(event.type);
    const expired = ['checkout.session.expired', 'payment_link.expired'].includes(event.type);

    // Reconcile against the ACTUAL settled amount reported by Stripe (minor units),
    // not the requested amount — a partial/adjusted settlement must be recorded truthfully.
    const eventMinorUnits = strictMinorUnits(object.amount_total, object.amount_received, object.amount);
    const refundMinorUnits = strictMinorUnits(object.amount_refunded);
    const eventCurrency = typeof object.currency === 'string' ? object.currency.toUpperCase() : null;
    const quarantineMoneyEvent = async (reason: string) => {
      await db.$transaction(async tx => {
        const locked = await lockStripeReconciliation(tx, eventId, paymentRequest.id);
        if (locked.eventComplete) return;
        const preservesPaidFact = ['collected', 'partially_collected', 'partially_refunded', 'reconciliation_required_paid'].includes(locked.paymentStatus ?? '');
        const preservesCancellation = (locked.paymentStatus ?? '').startsWith('cancelled_') || locked.paymentStatus === 'cancelled';
        const preservesManualReconciliation = (locked.paymentStatus ?? '').startsWith('manual_');
        await tx.paymentRequest.updateMany({
          where: { id: paymentRequest.id, tenantId: paymentRequest.tenantId },
          data: { status: preservesCancellation || preservesManualReconciliation ? locked.paymentStatus! : preservesPaidFact ? 'reconciliation_required_paid' : 'reconciliation_required', paymentUrl: null, publicToken: null, linkExpiresAt: new Date() },
        });
        await tx.auditEvent.create({
          data: {
            tenantId: paymentRequest.tenantId,
            action: 'payment.webhook.reconciliation_required',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            ipAddress: request.ip,
            metadata: { eventId: event.id, type: event.type, reason },
          },
        });
        await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
      });
    };
    if ((succeeded && eventMinorUnits == null) || (refunded && refundMinorUnits == null)) {
      request.log.error({ eventId: event.id, type: event.type, paymentRequestId: paymentRequest.id }, 'Stripe money event rejected: exact amount is missing or invalid');
      await quarantineMoneyEvent('amount_missing_or_invalid');
      return reply.code(200).send({ received: true, reconciliationRequired: true, error: 'PAYMENT_AMOUNT_REQUIRED' });
    }
    if ((succeeded || refunded) && eventCurrency !== paymentRequest.currency.toUpperCase()) {
      request.log.error({ eventId: event.id, type: event.type, paymentRequestId: paymentRequest.id }, 'Stripe money event rejected: currency is missing or mismatched');
      await quarantineMoneyEvent('currency_missing_or_mismatched');
      return reply.code(200).send({ received: true, reconciliationRequired: true, error: 'PAYMENT_CURRENCY_MISMATCH' });
    }
    const settledAmount = eventMinorUnits == null ? 0 : eventMinorUnits / 100;
    // Stripe charge.refunded.amount_refunded is cumulative for the charge.
    // The transaction below derives a monotonic delta from the last accepted
    // cumulative provider value; this variable intentionally means cumulative.
    const refundCumulativeAmount = refundMinorUnits == null ? 0 : refundMinorUnits / 100;

    if (succeeded) {
      const successResult = await db.$transaction(async tx => {
        const locked = await lockStripeReconciliation(tx, eventId, paymentRequest.id);
        if (locked.eventComplete) return 'duplicate' as const;
        const manualSettlement = await tx.paymentTransaction.aggregate({
          _sum: { amount: true },
          where: {
            tenantId: paymentRequest.tenantId,
            paymentRequestId: paymentRequest.id,
            mode: 'manual_reconciliation',
            status: { in: ['succeeded', 'paid'] },
          },
        });
        if (toNumber(manualSettlement._sum.amount) > 0) {
          const previouslyAcceptedProviderSettlement = await tx.paymentTransaction.findFirst({ where: {
            tenantId: paymentRequest.tenantId,
            paymentRequestId: paymentRequest.id,
            status: { in: ['succeeded', 'paid'] },
            mode: { not: 'manual_reconciliation' },
          } });
          if (previouslyAcceptedProviderSettlement) {
            await tx.auditEvent.create({ data: {
              tenantId: paymentRequest.tenantId,
              action: 'payment.post_reconciliation_provider_replay.ignored',
              resource: 'paymentRequest',
              resourceId: paymentRequest.id,
              metadata: { eventId: event.id, settledAmount, acceptedTransactionId: previouslyAcceptedProviderSettlement.id },
            } });
            await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
            return 'post_reconciliation_replay' as const;
          }
          const alreadyQuarantined = await tx.paymentTransaction.findFirst({ where: {
            tenantId: paymentRequest.tenantId,
            paymentRequestId: paymentRequest.id,
            status: 'post_reconciliation_succeeded',
          } });
          if (alreadyQuarantined) {
            await tx.auditEvent.create({ data: {
              tenantId: paymentRequest.tenantId,
              action: 'payment.post_reconciliation_settlement.replay_ignored',
              resource: 'paymentRequest',
              resourceId: paymentRequest.id,
              metadata: { eventId: event.id, settledAmount, firstQuarantinedTransactionId: alreadyQuarantined.id },
            } });
            await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
            return 'post_reconciliation_replay' as const;
          }
          const next = await tx.paymentRequest.update({
            where: { id: paymentRequest.id },
            data: {
              status: 'manual_reconciliation_settlement_detected',
              paymentUrl: null,
              publicToken: null,
              linkExpiresAt: new Date(),
              ledgerVersion: { increment: 1 },
            },
          });
          await tx.paymentTransaction.create({ data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            patientId: paymentRequest.patientId ?? undefined,
            appointmentId: paymentRequest.appointmentId ?? undefined,
            paymentRequestId: paymentRequest.id,
            amount: settledAmount,
            currency: paymentRequest.currency,
            status: 'post_reconciliation_succeeded',
            mode: paymentRequest.mode,
            providerReference: typeof object.id === 'string' ? object.id : paymentRequest.providerReference ?? undefined,
            receivedAt: new Date(),
            rawResponse: { eventId: event.id, type: event.type, source: 'stripe-webhook', postManualReconciliation: true, settledAmount },
          } });
          await tx.paymentOperationCase.updateMany({
            where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, kind: 'provider_session_cancellation', status: { in: ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'] } },
            data: { status: 'provider_failed', fanoutStatus: 'failed', lastErrorCode: 'SETTLED_AFTER_MANUAL_RECONCILIATION', completedAt: new Date(), version: { increment: 1 } },
          });
          const existingRefund = await tx.paymentOperationCase.findFirst({ where: {
            tenantId: paymentRequest.tenantId,
            paymentRequestId: paymentRequest.id,
            kind: 'refund',
            status: { in: ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
          } });
          if (!existingRefund) await tx.paymentOperationCase.create({ data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            paymentRequestId: paymentRequest.id,
            kind: 'refund',
            status: 'requested',
            amount: settledAmount,
            currency: paymentRequest.currency,
            reason: 'Processor settlement arrived after manual reconciliation; the provider funds are quarantined for independent refund review.',
            evidence: { eventId: event.id, reconciliationRequired: true, postManualReconciliation: true },
            providerEventId: event.id,
            paymentLedgerVersion: next.ledgerVersion,
            providerTargetAmount: roundMoney(toNumber(paymentRequest.providerRefundedAmount) + settledAmount),
          } });
          await tx.auditEvent.create({ data: {
            tenantId: paymentRequest.tenantId,
            action: 'payment.post_reconciliation_settlement.detected',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId: event.id, settledAmount, manualSettledAmount: toNumber(manualSettlement._sum.amount), arReduced: false },
          } });
          await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type } } });
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'post_reconciliation_settlement' as const;
        }
        if (locked.paymentStatus === 'cancelled_reconciliation_required') {
          const next = await tx.paymentRequest.update({
            where: { id: paymentRequest.id },
            data: { status: 'cancelled_settlement_detected', paymentUrl: null, publicToken: null, linkExpiresAt: new Date(), ledgerVersion: { increment: 1 } },
          });
          await tx.paymentTransaction.create({ data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            patientId: paymentRequest.patientId ?? undefined,
            appointmentId: paymentRequest.appointmentId ?? undefined,
            paymentRequestId: paymentRequest.id,
            amount: settledAmount,
            currency: paymentRequest.currency,
            status: 'post_cancel_succeeded',
            mode: paymentRequest.mode,
            providerReference: typeof object.id === 'string' ? object.id : paymentRequest.providerReference ?? undefined,
            receivedAt: new Date(),
            rawResponse: { eventId: event.id, type: event.type, source: 'stripe-webhook', postCancellation: true, settledAmount },
          } });
          await tx.paymentOperationCase.updateMany({
            where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, kind: 'provider_session_cancellation', status: { in: ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'] } },
            data: { status: 'provider_failed', fanoutStatus: 'failed', lastErrorCode: 'SETTLED_AFTER_CANCELLATION', completedAt: new Date(), version: { increment: 1 } },
          });
          const existingRefund = await tx.paymentOperationCase.findFirst({ where: {
            tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, kind: 'refund', status: { in: ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
          } });
          if (!existingRefund) await tx.paymentOperationCase.create({ data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            paymentRequestId: paymentRequest.id,
            kind: 'refund',
            status: 'requested',
            amount: settledAmount,
            currency: paymentRequest.currency,
            reason: 'Provider settled after appointment cancellation; refund review is required.',
            evidence: { eventId: event.id, appointmentId: paymentRequest.appointmentId, postCancellation: true },
            providerEventId: event.id,
            paymentLedgerVersion: next.ledgerVersion,
            providerTargetAmount: settledAmount,
          } });
          await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.post_cancel_settlement.detected', resource: 'paymentRequest', resourceId: paymentRequest.id, metadata: { eventId: event.id, settledAmount, appointmentId: paymentRequest.appointmentId } } });
          await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type } } });
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'post_cancel_settlement' as const;
        }
        const revokedAuthority = await tx.paymentAuthorityIntent.findUnique({
          where: { paymentRequestId_operation: { paymentRequestId: paymentRequest.id, operation: 'deactivate' } },
          select: { id: true },
        });
        if (revokedAuthority && ['cancelled', 'expired', 'reconciliation_required_paid'].includes(locked.paymentStatus ?? '')) {
          const existingQuarantine = await tx.paymentTransaction.findFirst({
            where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: 'quarantined' },
            select: { id: true },
          });
          if (!existingQuarantine) {
            await tx.paymentTransaction.create({
              data: {
                tenantId: paymentRequest.tenantId,
                branchId: paymentRequest.branchId,
                patientId: paymentRequest.patientId ?? undefined,
                appointmentId: paymentRequest.appointmentId ?? undefined,
                paymentRequestId: paymentRequest.id,
                amount: settledAmount,
                currency: paymentRequest.currency,
                status: 'quarantined',
                mode: paymentRequest.mode,
                providerReference: typeof object.id === 'string' ? object.id : paymentRequest.providerReference ?? undefined,
                receivedAt: new Date(),
                rawResponse: { eventId: event.id, type: event.type, source: 'stripe-webhook', settledAmount, reason: 'settled_after_local_authority_revocation' },
              },
            });
          }
          await tx.paymentRequest.update({ where: { id: paymentRequest.id }, data: { status: 'reconciliation_required_paid', paymentUrl: null, publicToken: null } });
          await recordLateSettlementReconciliationTx(tx, {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            patientId: paymentRequest.patientId,
            appointmentId: paymentRequest.appointmentId,
            paymentRequestId: paymentRequest.id,
            providerReference: typeof object.id === 'string' ? object.id : paymentRequest.providerReference,
          });
          await integrationRunLogWriter(tx).create({ data: {
            tenantId: paymentRequest.tenantId, branchId: paymentRequest.branchId,
            provider: 'stripe', providerMode: paymentRequest.mode, operation: 'webhook.late_settlement', status: 'reconciliation_required',
            requestSummary: { eventType: event.type }, responseSummary: { quarantined: true },
          } });
          await tx.auditEvent.create({ data: {
            tenantId: paymentRequest.tenantId, action: 'payment.late_settlement.quarantined', resource: 'paymentRequest', resourceId: paymentRequest.id,
            metadata: { eventId: event.id, appointmentId: paymentRequest.appointmentId, settledAmount },
          } });
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'quarantined' as const;
        }
        if (!['pending', 'link_sent', 'provider_pending', 'reconciliation_required', 'reconciliation_required_paid'].includes(locked.paymentStatus ?? '')) {
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'terminal_state' as const;
        }
        const requestedAmount = toNumber(paymentRequest.amount);
        const settlementDisposition = settledAmount === requestedAmount ? 'exact' : settledAmount < requestedAmount ? 'partial' : 'overpayment';
        await tx.paymentTransaction.create({
          data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            patientId: paymentRequest.patientId ?? undefined,
            appointmentId: paymentRequest.appointmentId ?? undefined,
            paymentRequestId: paymentRequest.id,
            amount: settledAmount,
            currency: paymentRequest.currency,
            status: 'succeeded',
            mode: paymentRequest.mode,
            providerReference: typeof object.id === 'string' ? object.id : paymentRequest.providerReference ?? undefined,
            receivedAt: new Date(),
            rawResponse: { eventId: event.id, type: event.type, source: 'stripe-webhook', settledAmount },
          },
        });
        await tx.paymentRequest.update({
          where: { id: paymentRequest.id },
          data: {
            status: settlementDisposition === 'exact' ? 'collected' : settlementDisposition === 'partial' ? 'partially_collected' : 'reconciliation_required_paid',
            paymentUrl: null,
            publicToken: null,
            linkExpiresAt: new Date(),
            ledgerVersion: { increment: 1 },
          },
        });
        // Appointment Checkout: settle the linked deposit requirement(s) at the
        // actually-settled amount.
        const requirements = await tx.depositRequirement.findMany({
          where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: { notIn: ['waived', 'cancelled', 'refunded'] } },
        });
        for (const requirement of requirements) {
          const appliedAmount = Math.min(settledAmount, toNumber(requirement.requiredAmount));
          await tx.depositRequirement.update({
            where: { id: requirement.id },
            data: {
              status: appliedAmount === toNumber(requirement.requiredAmount) ? 'collected' : 'partially_collected',
              collectedAmount: appliedAmount,
              collectedAt: new Date(),
            },
          });
        }
        // AR reconciliation (#7): a real settlement reduces the patient's outstanding
        // balance (clamped at 0 — the column is non-negative by constraint).
        if (paymentRequest.patientId) {
          const amountAppliedToAr = Math.min(settledAmount, requestedAmount);
          await tx.$executeRaw`UPDATE "Patient" SET "outstandingBalance" = GREATEST(0, "outstandingBalance" - ${amountAppliedToAr}::numeric) WHERE "id" = ${paymentRequest.patientId}::uuid AND "tenantId" = ${paymentRequest.tenantId}::uuid`;
        }
        await integrationRunLogWriter(tx).create({
          data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            provider: 'stripe',
            providerMode: paymentRequest.mode,
            operation: 'webhook.payment',
            status: 'success',
            requestSummary: { eventType: event.type },
            responseSummary: { settlementDisposition },
          },
        });
        await integrationRunLogWriter(tx).create({ data: {
          tenantId: paymentRequest.tenantId,
          branchId: paymentRequest.branchId,
          provider: 'internal-workflow',
          providerMode: paymentRequest.mode,
          operation: 'payment.success.workflow_fanout',
          status: 'pending',
          requestSummary: { eventType: event.type },
          correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, paymentRequest.tenantId, 'payment.success.workflow_fanout', eventId),
        } });
        await tx.auditEvent.create({
          data: {
            tenantId: paymentRequest.tenantId,
            action: 'payment.succeeded',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId: event.id, appointmentId: paymentRequest.appointmentId, settledAmount, requestedAmount, settlementDisposition },
          },
        });
        await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type } } });
        // Mark the webhook idempotency key COMPLETED atomically with the money
        // movement: only now is a redelivery a true duplicate. If any step above
        // fails, this update rolls back too, leaving the key reprocessable.
        await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
        return settlementDisposition;
      });
      if (successResult === 'duplicate') return reply.code(200).send({ received: true, duplicate: true });
      if (successResult === 'terminal_state') return reply.code(200).send({ received: true, ignored: 'terminal_payment_state' });
      if (successResult === 'post_cancel_settlement') return reply.code(200).send({ received: true, reconciliationRequired: true, status: 'post_cancel_settlement_detected' });
      if (successResult === 'post_reconciliation_settlement') return reply.code(200).send({ received: true, reconciliationRequired: true, status: 'post_manual_reconciliation_settlement_detected' });
      if (successResult === 'post_reconciliation_replay') return reply.code(200).send({ received: true, reconciliationRequired: true, ignored: 'post_manual_reconciliation_settlement_replay' });
      if (successResult === 'quarantined') return reply.code(200).send({ received: true, reconciliationRequired: true, settlementApplied: false });
      // The money movement, mandatory audit, and idempotency completion above
      // are already committed. Workflow propagation is optional downstream
      // fan-out: its failure must never turn a durably processed Stripe event
      // into a 500 that invites needless provider redelivery.
      try {
        await recordWorkflowEvent(paymentRequest.tenantId, { eventType: 'payment.succeeded', entityType: 'paymentRequest', entityId: paymentRequest.id, sourceModule: 'payments', payload: { appointmentId: paymentRequest.appointmentId } });
        await integrationRunLogWriter(db).updateMany({ where: { tenantId: paymentRequest.tenantId, operation: 'payment.success.workflow_fanout', status: 'pending', correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, paymentRequest.tenantId, 'payment.success.workflow_fanout', eventId) }, data: { status: 'success', responseSummary: { delivered: true } } });
      } catch (error) {
        request.log.warn({ err: error, eventId: event.id, operation: 'payment_success_workflow_event' }, 'Optional payment success workflow event fan-out failed');
        await integrationRunLogWriter(db).updateMany({ where: { tenantId: paymentRequest.tenantId, operation: 'payment.success.workflow_fanout', status: 'pending', correlationDigest: integrationCorrelationDigest(env.INTEGRATION_FINGERPRINT_SECRET ?? env.JWT_SECRET, paymentRequest.tenantId, 'payment.success.workflow_fanout', eventId) }, data: { status: 'failed', errorMessage: 'PAYMENT_SUCCESS_WORKFLOW_FANOUT_FAILED' } });
      }
      if (successResult === 'partial' || successResult === 'overpayment') {
        try {
          await runWithTenantContext(paymentRequest.tenantId, tx => tx.revenueProtectionAlert.create({
            data: {
              tenantId: paymentRequest.tenantId,
              branchId: paymentRequest.branchId,
              patientId: paymentRequest.patientId ?? undefined,
              appointmentId: paymentRequest.appointmentId ?? undefined,
              sourceType: 'payment_amount_variance',
              severity: 'high',
              title: successResult === 'partial' ? 'Partial payment requires reconciliation' : 'Overpayment requires reconciliation',
              description: 'The processor-settled amount differs from the requested amount. Review the provider record and patient ledger.',
              estimatedValue: Math.abs(settledAmount - toNumber(paymentRequest.amount)),
              status: 'open',
              recommendedAction: 'Reconcile the amount variance in the payment provider and patient ledger.',
              actionLink: paymentRequest.appointmentId ? `appointment/${paymentRequest.appointmentId}` : null,
            },
          }));
        } catch (error) {
          request.log.warn({ err: error, eventId: event.id }, 'Optional payment variance alert fan-out failed');
        }
      }
    } else if (refunded) {
      // Refund: record a `refunded` transaction (reduces net revenueProtected), reverse
      // the request/deposit collection state, and restore the patient's AR balance.
      const refundResult = await db.$transaction(async tx => {
        const locked = await lockStripeReconciliation(tx, eventId, paymentRequest.id);
        if (locked.eventComplete) return 'duplicate' as const;
        if (!['collected', 'partially_collected', 'manual_partial_reconciliation_required', 'manual_reconciliation_settlement_detected', 'reconciliation_required_paid', 'partially_refunded', 'cancelled_settlement_detected', 'cancelled_refund_required', 'cancelled_partially_refunded'].includes(locked.paymentStatus ?? '')) {
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'terminal_state' as const;
        }
        const currentPayment = await tx.paymentRequest.findUniqueOrThrow({ where: { id: paymentRequest.id } });
        const settled = await tx.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: { in: ['succeeded', 'paid', 'post_cancel_succeeded', 'post_reconciliation_succeeded'] } } });
        const arBearingSettled = await tx.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: { in: ['succeeded', 'paid'] } } });
        const nonArBearingSettled = await tx.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: { in: ['post_cancel_succeeded', 'post_reconciliation_succeeded'] } } });
        const alreadyRefunded = await tx.paymentTransaction.aggregate({ _sum: { amount: true }, where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: 'refunded' } });
        const settledTotal = toNumber(settled._sum.amount);
        const transactionRefundTotal = toNumber(alreadyRefunded._sum.amount);
        const previousProviderCumulative = toNumber(currentPayment.providerRefundedAmount);
        if (Math.abs(transactionRefundTotal - previousProviderCumulative) > 0.001) {
          return 'provider_refund_state_mismatch' as const;
        }
        if (refundCumulativeAmount < previousProviderCumulative) {
          await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.refund.out_of_order_ignored', resource: 'paymentRequest', resourceId: paymentRequest.id, metadata: { eventId: event.id, previousProviderCumulative, receivedProviderCumulative: refundCumulativeAmount } } });
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'out_of_order' as const;
        }
        if (refundCumulativeAmount === previousProviderCumulative) {
          await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.refund.cumulative_replay_ignored', resource: 'paymentRequest', resourceId: paymentRequest.id, metadata: { eventId: event.id, providerCumulative: refundCumulativeAmount } } });
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return 'cumulative_replay' as const;
        }
        if (refundCumulativeAmount > settledTotal) {
          return 'refund_exceeds_settlement' as const;
        }
        const refundDelta = roundMoney(refundCumulativeAmount - previousProviderCumulative);
        const cumulativeRefund = refundCumulativeAmount;
        const netSettled = roundMoney(settledTotal - cumulativeRefund);
        await tx.paymentTransaction.create({
          data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            patientId: paymentRequest.patientId ?? undefined,
            appointmentId: paymentRequest.appointmentId ?? undefined,
            paymentRequestId: paymentRequest.id,
            amount: refundDelta,
            currency: paymentRequest.currency,
            status: 'refunded',
            mode: paymentRequest.mode,
            providerReference: typeof object.id === 'string' ? object.id : paymentRequest.providerReference ?? undefined,
            receivedAt: new Date(),
            rawResponse: { eventId: event.id, type: event.type, source: 'stripe-webhook', refundDelta, providerCumulative: refundCumulativeAmount },
          },
        });
        const cancelledPayment = currentPayment.status.startsWith('cancelled_');
        const manualQuarantinePayment = currentPayment.status.startsWith('manual_');
        await tx.paymentRequest.update({ where: { id: paymentRequest.id }, data: {
          status: cancelledPayment
            ? (netSettled === 0 ? 'cancelled_refunded' : 'cancelled_partially_refunded')
            : manualQuarantinePayment
              ? (netSettled === 0 ? 'manual_reconciliation_provider_refunded' : 'manual_reconciliation_provider_partially_refunded')
              : (netSettled === 0 ? 'refunded' : 'partially_refunded'),
          providerRefundedAmount: refundCumulativeAmount,
          ledgerVersion: { increment: 1 },
        } });
        const requirements = await tx.depositRequirement.findMany({ where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, status: { not: 'waived' } } });
        for (const requirement of requirements) {
          const remainingDeposit = Math.min(netSettled, toNumber(requirement.requiredAmount));
          await tx.depositRequirement.update({
            where: { id: requirement.id },
            data: { status: remainingDeposit === 0 ? 'refunded' : remainingDeposit === toNumber(requirement.requiredAmount) ? 'collected' : 'partially_collected', collectedAmount: remainingDeposit },
          });
        }
        // AR reconciliation: a refund restores the previously-reduced outstanding balance.
        if (paymentRequest.patientId) {
          const requestedAmount = toNumber(paymentRequest.amount);
          // Only settlements accepted before cancellation reduced patient AR.
          // A quarantined post-cancellation settlement must never make a later
          // refund inflate AR that was not reduced in the first place.
          const arBearingTotal = toNumber(arBearingSettled._sum.amount);
          const nonArBearingTotal = toNumber(nonArBearingSettled._sum.amount);
          const arBearingRefundBefore = Math.max(0, previousProviderCumulative - nonArBearingTotal);
          const arBearingRefundAfter = Math.max(0, refundCumulativeAmount - nonArBearingTotal);
          const arBefore = Math.min(requestedAmount, Math.max(0, arBearingTotal - arBearingRefundBefore));
          const arAfter = Math.min(requestedAmount, Math.max(0, arBearingTotal - arBearingRefundAfter));
          const amountRestoredToAr = roundMoney(arBefore - arAfter);
          if (amountRestoredToAr > 0) {
            await tx.patient.updateMany({ where: { id: paymentRequest.patientId, tenantId: paymentRequest.tenantId }, data: { outstandingBalance: { increment: amountRestoredToAr } } });
          }
        }
        const refundCases = await tx.paymentOperationCase.findMany({
          where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, kind: 'refund', status: { in: ['approved', 'provider_dispatching', 'provider_pending', 'provider_failed', 'requested'] } },
          orderBy: { providerTargetAmount: 'asc' },
        });
        for (const operation of refundCases) {
          const target = toNumber(operation.providerTargetAmount);
          const start = roundMoney(target - toNumber(operation.amount));
          const applied = roundMoney(Math.max(0, Math.min(toNumber(operation.amount), refundCumulativeAmount - start)));
          const fulfilled = applied === toNumber(operation.amount);
          await tx.paymentOperationCase.update({ where: { id: operation.id }, data: {
            status: fulfilled ? 'succeeded' : 'provider_pending',
            providerAppliedAmount: applied,
            fanoutStatus: fulfilled ? 'completed' : 'pending',
            completedAt: fulfilled ? new Date() : null,
            lastErrorCode: null,
            version: { increment: 1 },
          } });
        }
        await integrationRunLogWriter(tx).create({
          data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            provider: 'stripe',
            providerMode: paymentRequest.mode,
            operation: 'webhook.refund',
            status: 'success',
            requestSummary: { eventType: event.type },
            responseSummary: { status: 'refund_accounted' },
          },
        });
        await tx.auditEvent.create({
          data: {
            tenantId: paymentRequest.tenantId,
            action: 'payment.refunded',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId: event.id, appointmentId: paymentRequest.appointmentId, refundDelta, providerCumulative: refundCumulativeAmount, netSettled },
          },
        });
        await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type } } });
        // A refund is complete only when its money state and mandatory audit
        // evidence are durable together. An audit failure rolls this whole
        // transaction back and leaves the original claim reprocessable.
        await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
        return 'processed' as const;
      });
      if (refundResult === 'duplicate') return reply.code(200).send({ received: true, duplicate: true });
      if (refundResult === 'terminal_state') return reply.code(200).send({ received: true, ignored: 'terminal_payment_state' });
      if (refundResult === 'out_of_order') return reply.code(200).send({ received: true, ignored: 'out_of_order_cumulative_refund' });
      if (refundResult === 'cumulative_replay') return reply.code(200).send({ received: true, ignored: 'cumulative_refund_replay' });
      if (refundResult === 'provider_refund_state_mismatch') {
        await quarantineMoneyEvent('provider_refund_state_mismatch');
        return reply.code(200).send({ received: true, reconciliationRequired: true, error: 'PROVIDER_REFUND_STATE_MISMATCH' });
      }
      if (refundResult === 'refund_exceeds_settlement') {
        await quarantineMoneyEvent('refund_exceeds_settled_amount');
        return reply.code(200).send({ received: true, reconciliationRequired: true, error: 'REFUND_EXCEEDS_SETTLED_AMOUNT' });
      }
    } else if (refundLifecycle) {
      // Refund objects report provider-request lifecycle, while charge.refunded
      // remains the authoritative cumulative accounting fact. Correlate the
      // exact operation by immutable re_ alias, or by the operation id that was
      // included in the authenticated Stripe request metadata. Never infer a
      // money delta from an individual Refund object's amount.
      const refundLifecycleResult = await db.$transaction(async tx => {
        const locked = await lockStripeReconciliation(tx, eventId, paymentRequest.id);
        if (locked.eventComplete) return 'duplicate' as const;
        const refundReference = typeof object.id === 'string' && object.id.startsWith('re_') ? object.id : null;
        const operationId = typeof metadata.carecommand_operation_id === 'string' && uuid.safeParse(metadata.carecommand_operation_id).success
          ? metadata.carecommand_operation_id
          : null;
        const matches = await tx.paymentOperationCase.findMany({ where: {
          tenantId: paymentRequest.tenantId,
          paymentRequestId: paymentRequest.id,
          kind: 'refund',
          OR: [
            ...(refundReference ? [{ providerReference: refundReference }] : []),
            ...(operationId ? [{ id: operationId }] : []),
          ],
        } });
        const providerStatus = typeof object.status === 'string' ? object.status.toLowerCase() : null;
        const failureReason = typeof object.failure_reason === 'string' ? object.failure_reason : null;
        if (matches.length === 1) {
          const operation = matches[0]!;
          if (['succeeded', 'cancelled', 'failed'].includes(operation.status)) {
            await tx.auditEvent.create({ data: {
              tenantId: paymentRequest.tenantId,
              action: 'payment.refund.provider_lifecycle.terminal_ignored',
              resource: 'paymentOperationCase',
              resourceId: operation.id,
              metadata: { eventId, type: event.type, retainedStatus: operation.status, providerStatus },
            } });
          } else {
            const providerTerminalFailure = event.type === 'refund.failed' || ['failed', 'canceled', 'cancelled'].includes(providerStatus ?? '');
            const providerActionRequired = providerStatus === 'requires_action';
            const nextStatus = providerTerminalFailure ? 'failed' : providerActionRequired ? 'provider_failed' : 'provider_pending';
            const lastErrorCode = providerTerminalFailure
              ? 'PROVIDER_REFUND_FAILED'
              : providerActionRequired
                ? 'PROVIDER_REFUND_ACTION_REQUIRED'
                : providerStatus && ['pending', 'succeeded'].includes(providerStatus)
                  ? null
                  : 'PROVIDER_REFUND_STATUS_UNKNOWN';
            await tx.paymentOperationCase.update({ where: { id: operation.id }, data: {
              status: lastErrorCode === 'PROVIDER_REFUND_STATUS_UNKNOWN' ? 'provider_failed' : nextStatus,
              providerReference: refundReference ?? operation.providerReference,
              // Provider lifecycle status is not an operational follow-up
              // delivery. Only a real downstream delivery attempt may mark
              // fanout failed; lifecycle attention is represented separately.
              fanoutStatus: 'not_required',
              lastErrorCode,
              completedAt: providerTerminalFailure ? new Date() : null,
              evidence: {
                ...asRecord(operation.evidence),
                providerRequestAccepted: true,
                providerStatus,
                providerFailureReason: failureReason,
                providerAccountingPending: providerStatus === 'succeeded',
                providerLifecycleEventId: eventId,
              },
              version: { increment: 1 },
            } });
            let rebasedCases = 0;
            if (providerTerminalFailure) {
              const remainingAllocation = roundMoney(toNumber(operation.amount) - toNumber(operation.providerAppliedAmount));
              if (remainingAllocation > 0) {
                const rebase = await tx.paymentOperationCase.updateMany({
                  where: {
                    tenantId: paymentRequest.tenantId,
                    paymentRequestId: paymentRequest.id,
                    kind: 'refund',
                    status: { in: ['requested', 'approved', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
                    providerTargetAmount: { gt: operation.providerTargetAmount },
                  },
                  data: { providerTargetAmount: { decrement: remainingAllocation }, version: { increment: 1 } },
                });
                rebasedCases = rebase.count;
              }
            }
            await tx.auditEvent.create({ data: {
              tenantId: paymentRequest.tenantId,
              action: providerTerminalFailure ? 'payment.refund.provider_failed' : 'payment.refund.provider_lifecycle.updated',
              resource: 'paymentOperationCase',
              resourceId: operation.id,
              metadata: { eventId, type: event.type, providerStatus, failureReason, accountingApplied: false, rebasedCases },
            } });
          }
        } else {
          await tx.auditEvent.create({ data: {
            tenantId: paymentRequest.tenantId,
            action: matches.length === 0 ? 'payment.refund.provider_lifecycle.unmatched' : 'payment.refund.provider_lifecycle.ambiguous',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId, type: event.type, providerStatus, refundReference, operationId, matchCount: matches.length },
          } });
        }
        await integrationRunLogWriter(tx).create({ data: {
          tenantId: paymentRequest.tenantId,
          branchId: paymentRequest.branchId,
          provider: 'stripe',
          providerMode: paymentRequest.mode,
          operation: 'webhook.refund_lifecycle',
          status: matches.length === 1 ? 'success' : 'failed',
          requestSummary: { eventType: event.type },
          responseSummary: { status: providerStatus, resultCode: 'AMBIGUOUS_MATCH' },
          ...(matches.length === 1 ? {} : { errorMessage: matches.length === 0 ? 'REFUND_OPERATION_NOT_FOUND' : 'REFUND_OPERATION_AMBIGUOUS' }),
        } });
        await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId, type: event.type } } });
        await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: eventId }, data: { resultId: paymentRequest.id } });
        return matches.length === 1 ? 'processed' as const : 'unmatched' as const;
      });
      if (refundLifecycleResult === 'duplicate') return reply.code(200).send({ received: true, duplicate: true });
      if (refundLifecycleResult === 'unmatched') return reply.code(200).send({ received: true, reconciliationRequired: true, error: 'REFUND_OPERATION_UNRESOLVED' });
    } else if (disputed) {
      // The durable dispute fact, its mandatory audit evidence, and webhook
      // completion are one unit. The operational alert is downstream fan-out:
      // useful, but it must never decide whether Stripe receives an ACK.
      const disputeResult = await db.$transaction(async tx => {
        const locked = await lockStripeReconciliation(tx, eventId, paymentRequest.id);
        if (locked.eventComplete) return 'duplicate' as const;
        const providerDisputeId = typeof object.id === 'string' ? object.id : null;
        const providerStatus = typeof object.status === 'string' ? object.status.toLowerCase() : null;
        const evidenceDetails = asRecord(object.evidence_details);
        const dueBySeconds = strictMinorUnits(evidenceDetails.due_by);
        const deadlineAt = dueBySeconds == null ? null : new Date(dueBySeconds * 1000);
        const disputeStatus = providerStatus === 'won' ? 'won' : providerStatus === 'lost' ? 'lost' : providerStatus === 'under_review' ? 'submitted' : 'needs_response';
        const existingCase = providerDisputeId ? await tx.paymentOperationCase.findFirst({ where: {
          tenantId: paymentRequest.tenantId,
          paymentRequestId: paymentRequest.id,
          kind: 'dispute',
          providerReference: providerDisputeId,
        } }) : null;
        if (existingCase) {
          if (['won', 'lost'].includes(existingCase.status)) {
            await tx.auditEvent.create({ data: {
              tenantId: paymentRequest.tenantId,
              action: 'payment.dispute.out_of_order_ignored',
              resource: 'paymentOperationCase',
              resourceId: existingCase.id,
              metadata: { eventId: event.id, retainedStatus: existingCase.status, receivedStatus: disputeStatus, completedAt: existingCase.completedAt?.toISOString() ?? null },
            } });
            await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type, ignored: 'terminal_dispute_state' } } });
            await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
            return 'terminal_ignored' as const;
          }
          await tx.paymentOperationCase.update({ where: { id: existingCase.id }, data: {
            status: disputeStatus,
            deadlineAt,
            evidence: { providerStatus, reasonCode: typeof object.reason === 'string' ? object.reason : null, evidenceDue: Boolean(evidenceDetails.due_by) },
            fanoutStatus: disputeStatus === 'needs_response' ? 'pending' : existingCase.fanoutStatus,
            completedAt: ['won', 'lost'].includes(disputeStatus) ? new Date() : null,
            version: { increment: 1 },
          } });
        } else {
          await tx.paymentOperationCase.create({ data: {
            tenantId: paymentRequest.tenantId,
            branchId: paymentRequest.branchId,
            paymentRequestId: paymentRequest.id,
            kind: 'dispute',
            status: disputeStatus,
            amount: eventMinorUnits == null ? 0 : eventMinorUnits / 100,
            currency: paymentRequest.currency,
            reason: 'Provider dispute requires operator evidence review and a deadline-bound response.',
            evidence: { providerStatus, reasonCode: typeof object.reason === 'string' ? object.reason : null, evidenceDue: Boolean(evidenceDetails.due_by) },
            deadlineAt,
            providerReference: providerDisputeId,
            providerEventId: event.id,
            fanoutStatus: disputeStatus === 'needs_response' ? 'pending' : 'not_required',
            paymentLedgerVersion: paymentRequest.ledgerVersion,
            providerTargetAmount: 0,
            completedAt: ['won', 'lost'].includes(disputeStatus) ? new Date() : null,
          } });
        }
        await integrationRunLogWriter(tx).create({
          data: {
            tenantId: paymentRequest.tenantId, branchId: paymentRequest.branchId,
            provider: 'stripe', providerMode: paymentRequest.mode, operation: 'webhook.dispute',
            status: 'success', requestSummary: { eventType: event.type }, responseSummary: { status: 'dispute_recorded' },
          },
        });
        await tx.auditEvent.create({
          data: {
            tenantId: paymentRequest.tenantId,
            action: 'payment.dispute.created',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId: event.id, appointmentId: paymentRequest.appointmentId },
          },
        });
        await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type } } });
        await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
        return 'processed' as const;
      });
      if (disputeResult === 'duplicate') return reply.code(200).send({ received: true, duplicate: true });
      if (disputeResult === 'terminal_ignored') return reply.code(200).send({ received: true, ignored: 'terminal_dispute_state' });
      try {
        await runWithTenantContext(paymentRequest.tenantId, tx => tx.revenueProtectionAlert.create({
          data: {
            tenantId: paymentRequest.tenantId, branchId: paymentRequest.branchId,
            patientId: paymentRequest.patientId ?? undefined, appointmentId: paymentRequest.appointmentId ?? undefined,
            sourceType: 'payment_dispute', severity: 'high',
            title: 'Payment dispute opened',
            description: 'The configured payment provider reported a dispute or chargeback. Review the provider record for amount, deadlines, and required evidence.',
            estimatedValue: eventMinorUnits == null ? null : eventMinorUnits / 100, status: 'open',
            recommendedAction: 'Review the dispute in the configured payment provider and follow its evidence workflow promptly.',
            actionLink: paymentRequest.appointmentId ? `appointment/${paymentRequest.appointmentId}` : null,
          },
        }));
        await runWithTenantContext(paymentRequest.tenantId, tx => tx.paymentOperationCase.updateMany({
          where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, kind: 'dispute', fanoutStatus: 'pending' },
          data: { fanoutStatus: 'completed', lastErrorCode: null, version: { increment: 1 } },
        }));
      } catch (error) {
        request.log.warn({ err: error, eventId: event.id, operation: 'payment_dispute_alert' }, 'Optional payment dispute alert fan-out failed');
        await runWithTenantContext(paymentRequest.tenantId, tx => tx.paymentOperationCase.updateMany({
          where: { tenantId: paymentRequest.tenantId, paymentRequestId: paymentRequest.id, kind: 'dispute', fanoutStatus: 'pending' },
          data: { fanoutStatus: 'failed', lastErrorCode: 'DISPUTE_ALERT_FANOUT_FAILED', version: { increment: 1 } },
        }));
      }
    } else if (failed || expired) {
      const newStatus = failed ? 'failed' : 'expired';
      // Commit the guarded terminal transition, mandatory evidence, and webhook
      // completion together. The conditional update prevents an out-of-order
      // failure/expiry event from regressing a concurrently collected request.
      const terminal = await db.$transaction(async tx => {
        const locked = await lockStripeReconciliation(tx, eventId, paymentRequest.id);
        if (locked.eventComplete) return { duplicate: true, ignored: false };
        if (expired) {
          const providerSessionReference = providerCandidates.find(candidate => candidate.startsWith('cs_')) ?? null;
          await tx.paymentOperationCase.updateMany({
            where: {
              tenantId: paymentRequest.tenantId,
              paymentRequestId: paymentRequest.id,
              kind: 'provider_session_cancellation',
              status: { in: ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'] },
              ...(providerSessionReference ? { OR: [{ providerReference: providerSessionReference }, { providerReference: null }] } : {}),
            },
            data: {
              status: 'succeeded',
              providerReference: providerSessionReference ?? undefined,
              providerAppliedAmount: 0,
              completedAt: new Date(),
              fanoutStatus: 'completed',
              lastErrorCode: null,
              version: { increment: 1 },
            },
          });
          if (locked.paymentStatus === 'cancelled_reconciliation_required') {
            await tx.paymentRequest.updateMany({
              where: { id: paymentRequest.id, tenantId: paymentRequest.tenantId, status: 'cancelled_reconciliation_required' },
              data: { status: 'cancelled', ledgerVersion: { increment: 1 } },
            });
          }
        }
        if (!['pending', 'link_sent', 'provider_pending', 'reconciliation_required'].includes(locked.paymentStatus ?? '')) {
          await tx.auditEvent.create({ data: {
            tenantId: paymentRequest.tenantId,
            action: expired ? 'payment.provider_session.expired' : 'payment.webhook.terminal_transition.ignored',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId: event.id, type: event.type, retainedStatus: locked.paymentStatus },
          } });
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return { duplicate: false, ignored: true };
        }
        const updated = await tx.paymentRequest.updateMany({
          where: { id: paymentRequest.id, status: { in: ['pending', 'link_sent', 'provider_pending', 'reconciliation_required'] } },
          data: { status: newStatus },
        });
        if (updated.count === 0) {
          await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
          return { duplicate: false, ignored: true };
        }
        await tx.auditEvent.create({
          data: {
            tenantId: paymentRequest.tenantId,
            action: failed ? 'payment.failed' : 'payment.expired',
            resource: 'paymentRequest',
            resourceId: paymentRequest.id,
            metadata: { eventId: event.id, type: event.type },
          },
        });
        await tx.auditEvent.create({ data: { tenantId: paymentRequest.tenantId, action: 'payment.webhook.received', resource: 'paymentRequest', resourceId: paymentRequest.id, ipAddress: request.ip, metadata: { eventId: event.id, type: event.type } } });
        await tx.idempotencyKey.updateMany({ where: { scope: 'stripe.webhook', key: event.id }, data: { resultId: paymentRequest.id } });
        return { duplicate: false, ignored: false };
      });
      if (terminal.duplicate) return reply.code(200).send({ received: true, duplicate: true });
      if (terminal.ignored) {
        return reply.code(200).send({ received: true, ignored: 'terminal_payment_state' });
      }

      // Dedupe the follow-up task/alert per (request,outcome) so distinct
      // provider failure events don't spam revenue protection.
      const failureClaim = await claimIdempotency('payment.failure', `${paymentRequest.tenantId}:${paymentRequest.id}:${newStatus}`, paymentRequest.tenantId);
      if (failureClaim.claimed) {
        try {
          await db.staffTask.create({
            data: {
              tenantId: paymentRequest.tenantId, branchId: paymentRequest.branchId,
              title: failed ? 'Review failed deposit payment' : 'Resend expired deposit link',
              priority: failed ? 'high' : 'normal', status: 'OPEN',
              metadata: { source: 'payment_webhook', paymentRequestId: paymentRequest.id, appointmentId: paymentRequest.appointmentId, event: event.type },
            },
          });
        } catch (error) {
          request.log.warn({ err: error, eventId: event.id, operation: 'payment_failure_task' }, 'Optional payment failure task fan-out failed');
        }
        if (paymentRequest.appointmentId || paymentRequest.patientId) {
          try {
            await runWithTenantContext(paymentRequest.tenantId, tx => tx.revenueProtectionAlert.create({
              data: {
                tenantId: paymentRequest.tenantId, branchId: paymentRequest.branchId,
                patientId: paymentRequest.patientId ?? undefined, appointmentId: paymentRequest.appointmentId ?? undefined,
                sourceType: 'deposit_payment', severity: failed ? 'high' : 'medium',
                title: failed ? 'Deposit payment failed' : 'Deposit link expired unpaid',
                description: failed ? 'A patient deposit payment failed and needs follow-up.' : 'A deposit payment link expired before payment.',
                estimatedValue: paymentRequest.amount, status: 'open',
                recommendedAction: failed ? 'Contact the patient and resend a payment link.' : 'Resend a fresh deposit payment link.',
                actionLink: paymentRequest.appointmentId ? `appointment/${paymentRequest.appointmentId}` : null,
              },
            }));
          } catch (error) {
            request.log.warn({ err: error, eventId: event.id, operation: 'payment_failure_alert' }, 'Optional payment failure alert fan-out failed');
          }
        }
        try {
          await recordWorkflowEvent(paymentRequest.tenantId, { eventType: failed ? 'payment.failed' : 'payment.expired', entityType: 'paymentRequest', entityId: paymentRequest.id, sourceModule: 'payments', payload: { appointmentId: paymentRequest.appointmentId } });
        } catch (error) {
          request.log.warn({ err: error, eventId: event.id, operation: 'payment_failure_workflow_event' }, 'Optional payment workflow event fan-out failed');
        }
      }
    }

    // Terminal completion for every reconciled path (success already recorded the
    // result atomically above; this also covers failed/expired and irrelevant
    // event types). Recording a resultId marks the event fully processed so a later
    // redelivery is acknowledged as a duplicate rather than reprocessed.
    await recordIdempotencyResult('stripe.webhook', event.id, paymentRequest.id);
    return reply.code(200).send({ received: true });
  });
};
