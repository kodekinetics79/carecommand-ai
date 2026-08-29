import { apiRequest } from './api';
import { formatCurrency } from '../utils/formatters';
import { eligibilityRequestHeaders, runEligibilityAction } from './eligibilityIdempotency';

export type RevenueProtectionMode = 'mock' | 'sandbox' | 'live';

export interface RevenueProtectionSummary {
  paymentsDueToday: number;
  copaysExpected: number;
  depositsCollected: number;
  unpaidBalances: number;
  failedPayments: number;
  revenueProtected: number;
  revenueAtRisk: number;
}

export interface RevenueProtectionIntegrationStatus {
  insurance: {
    provider: string;
    providerName: string;
    mode: RevenueProtectionMode;
    label: string;
    configured: boolean;
  };
  payment: {
    provider: string;
    providerName: string;
    mode: RevenueProtectionMode;
    label: string;
    configured: boolean;
  };
  payerCount: number;
  recentRuns: number;
  latestRun?: { provider: string; providerMode: RevenueProtectionMode; operation: string; status: string; createdAt: string } | null;
}

export interface AppointmentVerificationQueueRow {
  id: string;
  branchId: string;
  branchName: string;
  patientId: string;
  patientName: string;
  appointmentTime: string;
  serviceType: string;
  payerName: string;
  memberId: string;
  groupNumber?: string | null;
  eligibilityStatus: string;
  /** Null when no verification has run, or the payer reported no value. Never render as $0. */
  copay: number | null;
  deductibleRemaining: number | null;
  priorAuthStatus: string;
  verificationId?: string | null;
  priorAuthId?: string | null;
  coverageActive: boolean;
  coverageStatus: string;
  checkedAt?: string | null;
  providerMode: string;
  payerReference?: string | null;
  recommendedAction: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
}

export interface InsurancePayer {
  id: string;
  name: string;
  tradingPartnerServiceId?: string | null;
  sourceProvider: string;
  active: boolean;
  sortOrder: number;
}

export interface PatientInsurancePolicy {
  id: string;
  branchId: string;
  branchName: string;
  patientId: string;
  patientName: string;
  payerId?: string | null;
  payerName: string;
  planName: string;
  memberId: string;
  groupNumber?: string | null;
  relationship?: string | null;
  subscriberName?: string | null;
  payerReference?: string | null;
  verificationStatus: string;
  active: boolean;
  verifiedAt?: string | null;
}

export interface EligibilityVerification {
  verificationId?: string;
  id: string;
  branchId: string;
  branchName: string;
  patientId: string;
  patientName: string;
  appointmentId?: string | null;
  payerId?: string | null;
  payerName: string;
  policyId?: string | null;
  memberId?: string | null;
  providerMode: string;
  coverageStatus: string;
  planName: string;
  /**
   * Payer-reported benefits. `null` means the payer did not report the field —
   * which is NOT the same as reporting zero, and must never be rendered as
   * "$0". `benefitDataIncomplete` and `missingBenefitFields` name the gap.
   */
  copay: number | null;
  deductibleRemaining: number | null;
  coinsurance: number | null;
  benefitDataIncomplete?: boolean;
  missingBenefitFields?: string[];
  coverageActive: boolean;
  eligibilityMessage: string;
  payerReference?: string | null;
  checkedAt: string;
  priorAuthRequired?: boolean;
  recommendedAction?: string;
  /** UNKNOWN when the deductible was not reported — an ungradeable case. */
  riskLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';
  /** Null unless a real patient-responsibility estimate produced a figure. */
  revenueAtRisk?: number | null;
}

export interface PatientResponsibilityEstimate {
  id: string;
  branchId: string;
  branchName: string;
  patientId: string;
  patientName: string;
  appointmentId?: string | null;
  appointmentService?: string | null;
  eligibilityVerificationId?: string | null;
  estimatedInsurancePortion: number;
  estimatedPatientResponsibility: number;
  recommendedCollectAmount: number;
  reason: string;
  createdAt: string;
}

export interface PriorAuthorization {
  id: string;
  branchId: string;
  branchName: string;
  patientId?: string | null;
  patientName: string;
  appointmentId?: string | null;
  payerId?: string | null;
  payerName: string;
  serviceName: string;
  authNumber?: string | null;
  status: string;
  dueAt?: string | null;
  notes?: string | null;
  lastUpdatedAt?: string | null;
}

export interface PaymentRequest {
  id: string;
  branchId: string;
  branchName: string;
  patientId?: string | null;
  patientName: string;
  appointmentId?: string | null;
  appointmentService?: string | null;
  amount: number;
  currency: string;
  status: string;
  reason: string;
  mode: RevenueProtectionMode;
  paymentUrl?: string | null;
  providerReference?: string | null;
  dueAt?: string | null;
}

export interface PaymentTransaction {
  id: string;
  branchId: string;
  branchName: string;
  patientId?: string | null;
  patientName: string;
  appointmentId?: string | null;
  amount: number;
  currency: string;
  status: string;
  mode: RevenueProtectionMode;
  providerReference?: string | null;
  receivedAt?: string | null;
}

export interface DepositRule {
  id: string;
  branchId?: string | null;
  branchName?: string | null;
  name: string;
  ruleType: string;
  description: string;
  active: boolean;
  depositRequired: boolean;
  amountType: string;
  amountValue: number;
  refundable: boolean;
  cancellationWindowHours: number;
  appliesToNewPatients: boolean;
  appliesToHighNoShowRisk: boolean;
  appliesToPremiumServices: boolean;
  appliesToSameDayAppointments: boolean;
  appliesToExemptPatients: boolean;
  sortOrder: number;
}

export interface DepositRequirement {
  id: string;
  branchId: string;
  branchName: string;
  patientId?: string | null;
  patientName: string;
  appointmentId?: string | null;
  appointmentService?: string | null;
  depositRuleId?: string | null;
  paymentRequestId?: string | null;
  depositRuleName?: string | null;
  status: string;
  requiredAmount: number;
  collectedAmount: number;
  waiverReason?: string | null;
  reason: string;
  mode: RevenueProtectionMode;
  dueAt?: string | null;
  collectedAt?: string | null;
}

export interface RevenueProtectionAlert {
  id: string;
  branchId: string;
  branchName: string;
  patientId?: string | null;
  patientName: string;
  appointmentId?: string | null;
  appointmentService?: string | null;
  sourceType: string;
  severity: string;
  title: string;
  description: string;
  evidence?: unknown;
  estimatedValue: number;
  status: string;
  recommendedAction: string;
  actionLink?: string | null;
}

export interface IntegrationRunLog {
  id: string;
  branchId?: string | null;
  branchName?: string | null;
  provider: string;
  providerMode: RevenueProtectionMode;
  operation: string;
  status: string;
  requestSummary?: unknown;
  responseSummary?: unknown;
  errorMessage?: string | null;
  createdAt: string;
}

export interface RevenueProtectionOverview {
  summary: RevenueProtectionSummary;
  insurancePayers: InsurancePayer[];
  patientInsurancePolicies: PatientInsurancePolicy[];
  eligibilityVerifications: EligibilityVerification[];
  patientResponsibilityEstimates: PatientResponsibilityEstimate[];
  priorAuthorizations: PriorAuthorization[];
  paymentRequests: PaymentRequest[];
  paymentTransactions: PaymentTransaction[];
  depositRules: DepositRule[];
  depositRequirements: DepositRequirement[];
  revenueProtectionAlerts: RevenueProtectionAlert[];
  integrationRunLogs: IntegrationRunLog[];
}

export async function fetchRevenueProtectionOverview(branchId?: string) {
  return apiRequest<RevenueProtectionOverview>(branchId ? `/v1/revenue-protection/overview?branchId=${branchId}` : '/v1/revenue-protection/overview');
}

export async function fetchRevenueProtectionIntegrationStatus() {
  return apiRequest<RevenueProtectionIntegrationStatus>('/v1/revenue-protection/integration-status');
}

export async function checkEligibility(input: { patientId?: string; appointmentId?: string; branchId?: string; payerId?: string; serviceType?: string }, idempotencyKey?: string) {
  const send = (key: string) => apiRequest<EligibilityVerification>('/v1/revenue-protection/eligibility/check', { method: 'POST', headers: eligibilityRequestHeaders(key), body: JSON.stringify(input) });
  return idempotencyKey ? send(idempotencyKey) : runEligibilityAction('revenue_protection_v1', input, send);
}

export async function markEligibilityVerified(id: string) {
  return apiRequest<{ id: string; coverageStatus: string; coverageActive: boolean; checkedAt: string }>(`/v1/revenue-protection/eligibility/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ coverageStatus: 'verified' }),
  });
}

export async function updatePriorAuthStatus(id: string, status: string, notes?: string) {
  return apiRequest<{ id: string; status: string; notes?: string | null; lastUpdatedAt?: string | null }>(`/v1/revenue-protection/prior-auth/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status, notes }),
  });
}

export async function createPaymentRequest(input: { patientId?: string; appointmentId?: string; branchId?: string; amount: number; reason: string; depositRuleId?: string; dueAt?: string; createDepositRequirement?: boolean }) {
  return apiRequest<PaymentRequest>('/v1/revenue-protection/payment/request', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/**
 * Creates a payment link.
 *
 * `idempotencyKey` is derived from what the link is FOR, not from the click, so
 * a double-click, a retry after a slow response, or a second operator acting on
 * the same row all collapse to one link. Without it the server minted a second
 * chargeable URL each time, and the patient received two live payment links for
 * one visit.
 */
export async function createPaymentLink(input: { patientId?: string; appointmentId?: string; branchId?: string; amount: number; reason: string; depositRuleId?: string; dueAt?: string; createDepositRequirement?: boolean }) {
  const subject = input.appointmentId ?? input.patientId ?? 'unscoped';
  const idempotencyKey = `link:${subject}:${input.amount}:${input.reason}`;
  return apiRequest<PaymentRequest>('/v1/revenue-protection/payment-link', {
    method: 'POST',
    headers: { 'idempotency-key': idempotencyKey },
    body: JSON.stringify(input),
  });
}

export async function updatePaymentStatus(id: string, status: string, providerReference?: string) {
  return apiRequest<{ id: string; status: string; providerReference?: string | null }>(`/v1/revenue-protection/payment/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status, providerReference }),
  });
}

export async function updateDepositRule(id: string, input: Partial<DepositRule> & { branchId?: string | null }) {
  return apiRequest<DepositRule>(`/v1/revenue-protection/deposit-rules/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function createDepositRule(input: {
  branchId?: string | null;
  name: string;
  ruleType: string;
  description: string;
  active?: boolean;
  depositRequired?: boolean;
  amountType?: string;
  amountValue?: number;
  refundable?: boolean;
  cancellationWindowHours?: number;
  appliesToNewPatients?: boolean;
  appliesToHighNoShowRisk?: boolean;
  appliesToPremiumServices?: boolean;
  appliesToSameDayAppointments?: boolean;
  appliesToExemptPatients?: boolean;
  sortOrder?: number;
}) {
  return apiRequest<DepositRule>('/v1/revenue-protection/deposit-rules', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateDepositRequirementStatus(id: string, input: { status: string; reason?: string; collectedAmount?: number; waiverReason?: string }) {
  return apiRequest<{ id: string; status: string; requiredAmount: number; collectedAmount: number; waiverReason?: string | null; collectedAt?: string | null }>(`/v1/revenue-protection/deposit-requirements/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function updateAlertStatus(id: string, input: { status: string; createRecoveryTask?: boolean; taskTitle?: string; taskPriority?: string }) {
  return apiRequest<{ id: string; status: string; taskId?: string | null }>(`/v1/revenue-protection/leaks/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function fetchAppointmentVerificationQueue(branchId?: string) {
  const suffix = branchId ? `?branchId=${branchId}` : '';
  return apiRequest<{ appointments: AppointmentVerificationQueueRow[] }>(`/v1/revenue-protection/appointment-queue${suffix}`);
}

export async function fetchEligibilityHistory(patientId: string, branchId?: string) {
  const params = new URLSearchParams({ patientId });
  if (branchId) params.set('branchId', branchId);
  return apiRequest<{ eligibilityVerifications: EligibilityVerification[] }>(`/v1/revenue-protection/eligibility?${params.toString()}`);
}

export function formatProtectionAmount(amount: number) {
  return formatCurrency(amount);
}

/**
 * Renders a payer-reported benefit amount.
 *
 * `null` means the 271 carried no value for this field. That is a different
 * claim from "$0.00 due", and quoting a patient $0 because the payer stayed
 * silent is the error this helper exists to make impossible. Callers pass their
 * own currency formatter so this module stays free of display concerns.
 */
export function formatBenefit(value: number | null | undefined, format: (amount: number) => string): string {
  return value === null || value === undefined ? 'Not reported' : format(value);
}
