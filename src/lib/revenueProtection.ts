import { apiRequest } from './api';
import { formatCurrency } from '../utils/formatters';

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
    apiConfigured?: boolean;
    webhookVerified?: boolean;
    operationallyReady?: boolean;
  };
  payerCount: number;
  recentRuns: number;
  latestRun?: { provider: string; providerMode: RevenueProtectionMode; operation: string; status: string; createdAt: string } | null;
}

export interface PaymentOperationCase {
  id: string;
  paymentRequestId: string;
  branchId: string;
  kind: 'refund' | 'dispute' | 'provider_session_cancellation';
  status: string;
  amount: number;
  currency: string;
  reason: string;
  evidence?: unknown;
  deadlineAt?: string | null;
  providerReference?: string | null;
  requestedByUserId?: string | null;
  approvedByUserId?: string | null;
  approvedAt?: string | null;
  initiatedAt?: string | null;
  completedAt?: string | null;
  fanoutStatus: string;
  lastErrorCode?: string | null;
  refundReservationHeld: boolean;
  refundReservationReleaseAllowed: boolean;
  providerLifecycleState?: 'action_required' | 'status_unknown' | 'reconciliation_required' | null;
  providerLifecycleMessage?: string | null;
  providerReconciliationRequired: boolean;
  followUpDeliveryFailed: boolean;
  version: number;
  paymentLedgerVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentReconciliationCase {
  id: string;
  paymentRequestId: string;
  branchId: string;
  amount: number;
  currency: string;
  evidenceReference: string;
  note: string;
  status: 'pending_review' | 'approved' | 'rejected' | 'cancelled';
  requestedByUserId: string;
  requestedByName?: string | null;
  paymentLedgerVersion: number;
  reviewedByUserId?: string | null;
  reviewedByName?: string | null;
  reviewNote?: string | null;
  reviewedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  paymentStatus?: string | null;
  paymentLedgerCurrent: boolean;
  providerReferencePresent: boolean;
  localCheckoutActive: boolean;
  canReview: boolean;
  canApprove: boolean;
  canReject: boolean;
  approvalBlockReason?: string | null;
  rejectionBlockReason?: string | null;
  reviewBlockReason?: string | null;
}

export interface AppointmentVerificationQueueRow {
  id: string;
  branchId: string;
  branchName: string;
  patientId: string;
  patientName: string;
  appointmentTime: string;
  appointmentTimeLocal?: { date: string; time: string; timezone: string; timezoneLabel: string };
  branchTimezone?: string;
  serviceType: string;
  payerName: string;
  memberId: string;
  groupNumber?: string | null;
  eligibilityStatus: string;
  copay: number | null;
  deductibleRemaining: number | null;
  priorAuthStatus: string;
  verificationId?: string | null;
  priorAuthId?: string | null;
  coverageActive: boolean;
  coverageStatus: string;
  checkedAt?: string | null;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  source?: string | null;
  expiresAt?: string | null;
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
  copay: number | null;
  deductibleRemaining: number | null;
  coinsurance: number | null;
  coverageActive: boolean;
  eligibilityMessage: string;
  payerReference?: string | null;
  checkedAt: string;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  source?: string | null;
  expiresAt?: string | null;
  expired?: boolean;
  priorAuthRequired?: boolean | null;
  recommendedAction?: string;
  riskLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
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
  estimatedValue: number | null;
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

export const ELIGIBILITY_SERVICE_TYPE_OPTIONS = [
  { code: '30', label: 'Health benefit plan coverage' },
  { code: '98', label: 'Professional physician visit' },
  { code: 'MH', label: 'Mental health' },
  { code: 'A6', label: 'Psychotherapy' },
  { code: '35', label: 'Dental care' },
  { code: 'AL', label: 'Vision / optometry' },
  { code: 'UC', label: 'Urgent care' },
] as const;

export type EligibilityCheckResponse = EligibilityVerification | {
  status: 'setup_required' | 'input_incomplete' | 'provider_unavailable';
  setupRequired?: boolean;
  provider: string;
  missing?: string[];
  message: string;
};

export async function fetchRevenueProtectionOverview(branchId?: string) {
  return apiRequest<RevenueProtectionOverview>(branchId ? `/v1/revenue-protection/overview?branchId=${branchId}` : '/v1/revenue-protection/overview');
}

export async function fetchRevenueProtectionIntegrationStatus() {
  return apiRequest<RevenueProtectionIntegrationStatus>('/v1/revenue-protection/integration-status');
}

export async function checkEligibility(input: { patientId?: string; appointmentId?: string; branchId?: string; payerId?: string; serviceTypeCode: string }) {
  return apiRequest<EligibilityCheckResponse>('/v1/revenue-protection/eligibility/check', {
    method: 'POST',
    body: JSON.stringify(input),
  });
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

export async function createPaymentLink(input: { patientId?: string; appointmentId?: string; branchId?: string; amount: number; reason: string; depositRuleId?: string; dueAt?: string; createDepositRequirement?: boolean }) {
  return apiRequest<PaymentRequest>('/v1/revenue-protection/payment-link', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updatePaymentStatus(id: string, status: string, providerReference?: string) {
  return apiRequest<{ id: string; status: string; providerReference?: string | null }>(`/v1/revenue-protection/payment/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status, providerReference }),
  });
}

export async function submitPaymentReconciliation(paymentRequestId: string, input: { amount: number; evidenceReference: string; note: string }) {
  return apiRequest<PaymentReconciliationCase>(`/v1/revenue-protection/payment/${paymentRequestId}/reconciliations`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function fetchPaymentReconciliations(input: { branchId?: string; status?: PaymentReconciliationCase['status']; cursor?: string; limit?: number } = {}) {
  const params = new URLSearchParams();
  if (input.branchId) params.set('branchId', input.branchId);
  if (input.status) params.set('status', input.status);
  if (input.cursor) params.set('cursor', input.cursor);
  if (input.limit) params.set('limit', String(input.limit));
  const suffix = params.size ? `?${params.toString()}` : '';
  return apiRequest<{ cases: PaymentReconciliationCase[]; nextCursor: string | null }>(`/v1/revenue-protection/payment-reconciliations${suffix}`);
}

export async function fetchPaymentReconciliation(id: string) {
  return apiRequest<PaymentReconciliationCase>(`/v1/revenue-protection/payment-reconciliations/${id}`);
}

export async function reviewPaymentReconciliation(id: string, decision: 'approve' | 'reject', note: string) {
  return apiRequest<{ id: string; paymentRequestId: string; status: string; reviewedAt: string | null }>(`/v1/revenue-protection/payment-reconciliations/${id}/review`, {
    method: 'POST',
    body: JSON.stringify({ decision, note }),
  });
}

export async function fetchPaymentOperations(branchId?: string) {
  const params = new URLSearchParams();
  if (branchId) params.set('branchId', branchId);
  const suffix = params.size ? `?${params.toString()}` : '';
  return apiRequest<{ cases: PaymentOperationCase[] }>(`/v1/revenue-protection/payment-operations${suffix}`);
}

export async function requestRefund(paymentRequestId: string, input: { amount: number; reason: string; evidenceReferences: string[] }) {
  return apiRequest<PaymentOperationCase>(`/v1/revenue-protection/payment/${paymentRequestId}/refunds`, { method: 'POST', body: JSON.stringify(input) });
}

export async function approvePaymentOperation(id: string, version: number, note: string) {
  return apiRequest<PaymentOperationCase>(`/v1/revenue-protection/payment-operations/${id}/approve`, { method: 'POST', body: JSON.stringify({ version, note }) });
}

export async function cancelPaymentOperation(id: string, version: number, note: string) {
  return apiRequest<PaymentOperationCase>(`/v1/revenue-protection/payment-operations/${id}/cancel`, { method: 'POST', body: JSON.stringify({ version, note }) });
}

export async function prepareDisputeEvidence(id: string, version: number, evidenceReferences: string[], responseNote: string) {
  return apiRequest<PaymentOperationCase>(`/v1/revenue-protection/payment-operations/${id}/evidence`, { method: 'POST', body: JSON.stringify({ version, evidenceReferences, responseNote }) });
}

export async function initiatePaymentOperation(id: string, version: number) {
  return apiRequest<PaymentOperationCase & { providerOperationRequired: boolean; providerOperationSucceeded: boolean; manualProviderActionRequired?: boolean }>(`/v1/revenue-protection/payment-operations/${id}/initiate`, { method: 'POST', body: JSON.stringify({ version }) });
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
