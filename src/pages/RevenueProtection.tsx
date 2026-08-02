import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CreditCard,
  DollarSign,
  ExternalLink,
  FileBadge2,
  ShieldCheck,
  Sparkles,
  RefreshCw,
  Wallet,
} from 'lucide-react';
import BentoCard from '../components/ui/BentoCard';
import StatCard from '../components/ui/StatCard';
import ProgressBar from '../components/ui/ProgressBar';
import { formatCurrency } from '../utils/formatters';
import { useApiResource } from '../hooks/useApiResource';
import { setupRequiredGuidance } from '../lib/api';
import {
  checkEligibility,
  ELIGIBILITY_SERVICE_TYPE_OPTIONS,
  createDepositRule,
  createPaymentLink,
  approvePaymentOperation,
  cancelPaymentOperation,
  fetchAppointmentVerificationQueue,
  fetchPaymentOperations,
  fetchPaymentReconciliations,
  fetchRevenueProtectionIntegrationStatus,
  fetchRevenueProtectionOverview,
  markEligibilityVerified,
  initiatePaymentOperation,
  prepareDisputeEvidence,
  requestRefund,
  reviewPaymentReconciliation,
  submitPaymentReconciliation,
  updateAlertStatus,
  updateDepositRequirementStatus,
  updateDepositRule,
  updatePriorAuthStatus,
  type DepositRequirement,
  type DepositRule,
  type EligibilityVerification,
  type PatientInsurancePolicy,
  type PriorAuthorization,
  type RevenueProtectionAlert,
  type RevenueProtectionIntegrationStatus,
  type RevenueProtectionOverview,
  type AppointmentVerificationQueueRow,
  type PaymentOperationCase,
  type PaymentReconciliationCase,
} from '../lib/revenueProtection';

type ClinicOption = { id: string; name: string; location: string };
type PaymentActionRow = {
  id: string;
  branchId: string;
  branchName: string;
  patientId?: string | null;
  patientName: string;
  appointmentId?: string | null;
  appointmentService?: string | null;
  paymentRequestId?: string | null;
  amount?: number;
  recommendedCollectAmount?: number;
  currency?: string;
  status?: string;
  reason: string;
  mode?: string;
  paymentUrl?: string | null;
  providerReference?: string | null;
  dueAt?: string | null;
};

const clinicOptions: ClinicOption[] = [{ id: 'all', name: 'All clinics', location: 'Network-wide' }];

const advisorPrompts = [
  { label: 'Which appointments should require deposits?', question: 'Which appointments should require deposits?', advisorType: 'revenue' as const },
  { label: 'Which patients should pay before arrival?', question: 'Which patients should pay before arrival?', advisorType: 'revenue' as const },
  { label: 'Which patients today have insurance risk?', question: 'Which patients today have insurance risk?', advisorType: 'operations' as const },
  { label: 'Which prior authorisations need action?', question: 'Which prior authorisations need action?', advisorType: 'operations' as const },
  { label: 'Where are we risking denials?', question: 'Where are we risking denials?', advisorType: 'competitor' as const },
  { label: 'Which failed payments need follow-up?', question: 'Which failed payments need follow-up?', advisorType: 'front-desk' as const },
  { label: 'How much revenue can we protect today?', question: 'How much revenue can we protect today?', advisorType: 'revenue' as const },
];

function riskBadgeClass(status: string) {
  const value = status.toLowerCase();
  if (value.includes('inactive') || value.includes('failed') || value.includes('denied') || value.includes('high')) return 'badge badge-red';
  if (value.includes('uncertain') || value.includes('expired') || value.includes('pending') || value.includes('submitted') || value.includes('follow')) return 'badge badge-amber';
  return 'badge badge-emerald';
}

function modeBanner(status: RevenueProtectionIntegrationStatus | null) {
  if (!status) return 'Mock Mode';
  const insuranceLabel = status.insurance.label;
  const paymentLabel = status.payment.label;
  if (insuranceLabel === paymentLabel) return insuranceLabel;
  return `${insuranceLabel} · ${paymentLabel}`;
}

function estimateForVerification(overview: RevenueProtectionOverview | null, verification: EligibilityVerification) {
  return overview?.patientResponsibilityEstimates.find(item => item.eligibilityVerificationId === verification.id) ?? null;
}

function estimateForQueueRow(overview: RevenueProtectionOverview | null, row: AppointmentVerificationQueueRow) {
  return overview?.patientResponsibilityEstimates.find(item => item.patientId === row.patientId && item.appointmentId === row.id) ?? null;
}

function useRevenueProtectionData(selectedClinicId: 'all' | string) {
  const [overview, setOverview] = useState<RevenueProtectionOverview | null>(null);
  const [integrationStatus, setIntegrationStatus] = useState<RevenueProtectionIntegrationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadIndex, setReloadIndex] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetchRevenueProtectionOverview(selectedClinicId === 'all' ? undefined : selectedClinicId),
      fetchRevenueProtectionIntegrationStatus(),
    ])
      .then(([nextOverview, nextStatus]) => {
        if (!active) return;
        setOverview(nextOverview);
        setIntegrationStatus(nextStatus);
      })
      .catch(loadError => {
        if (!active) return;
        setError(loadError instanceof Error ? loadError.message : 'Unable to load revenue protection');
      })
      .finally(() => {
        if (!active) return;
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedClinicId, reloadIndex]);

  return {
    overview,
    integrationStatus,
    loading,
    error,
    reload: useCallback(() => {
      setLoading(true);
      setError(null);
      setReloadIndex(current => current + 1);
    }, []),
  };
}

export default function RevenueProtection() {
  const navigate = useNavigate();
  const { data: branchOptions } = useApiResource<ClinicOption, ClinicOption>('/v1/branches?limit=100', [], row => row);
  const [selectedClinicId, setSelectedClinicId] = useState<'all' | string>('all');
  const [section, setSection] = useState<'insurance' | 'payments'>('insurance');
  const [eligibilityServiceTypeCode, setEligibilityServiceTypeCode] = useState('30');
  const { overview, integrationStatus, loading, error, reload } = useRevenueProtectionData(selectedClinicId);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [appointmentQueue, setAppointmentQueue] = useState<AppointmentVerificationQueueRow[]>([]);
  const [queueLoading, setQueueLoading] = useState(true);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [paymentOperations, setPaymentOperations] = useState<PaymentOperationCase[]>([]);
  const [paymentReconciliations, setPaymentReconciliations] = useState<PaymentReconciliationCase[]>([]);
  const [reconciliationNextCursor, setReconciliationNextCursor] = useState<string | null>(null);
  const [operationsLoading, setOperationsLoading] = useState(true);
  const [ruleDraft, setRuleDraft] = useState({
    name: 'Same-day deposit',
    ruleType: 'same-day',
    description: 'Collect a deposit for same-day appointments.',
    amountValue: 75,
  });

  const paymentLinkCount = overview?.paymentRequests.filter(item => item.status === 'link_sent').length ?? 0;
  const activeCoverageCount = appointmentQueue.filter(item => item.coverageActive).length;
  const verifiedPolicies = overview?.patientInsurancePolicies.filter(item => item.verificationStatus === 'verified').length ?? 0;
  const openAlerts = overview?.revenueProtectionAlerts.filter(item => item.status !== 'resolved').length ?? 0;
  const depositCollectedCount = overview?.depositRequirements.filter(item => item.status === 'collected').length ?? 0;
  const depositWaivedCount = overview?.depositRequirements.filter(item => item.status === 'waived').length ?? 0;

  useEffect(() => {
    let active = true;
    void (async () => {
      setQueueLoading(true);
      setQueueError(null);
      try {
        const result = await fetchAppointmentVerificationQueue(selectedClinicId === 'all' ? undefined : selectedClinicId);
        if (!active) return;
        setAppointmentQueue(result.appointments);
      } catch (loadError) {
        if (!active) return;
        setQueueError(loadError instanceof Error ? loadError.message : 'Unable to load insurance verification queue');
      } finally {
        if (active) setQueueLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [selectedClinicId, reload]);

  const refreshPaymentOperations = useCallback(async () => {
    setOperationsLoading(true);
    try {
      const branchId = selectedClinicId === 'all' ? undefined : selectedClinicId;
      const [operations, reconciliations] = await Promise.all([
        fetchPaymentOperations(branchId),
        fetchPaymentReconciliations({ branchId }),
      ]);
      setPaymentOperations(operations.cases);
      setPaymentReconciliations(reconciliations.cases);
      setReconciliationNextCursor(reconciliations.nextCursor);
    } finally {
      setOperationsLoading(false);
    }
  }, [selectedClinicId]);

  useEffect(() => {
    let active = true;
    void (async () => {
      setOperationsLoading(true);
      try {
        const branchId = selectedClinicId === 'all' ? undefined : selectedClinicId;
        const [operations, reconciliations] = await Promise.all([
          fetchPaymentOperations(branchId),
          fetchPaymentReconciliations({ branchId }),
        ]);
        if (active) {
          setPaymentOperations(operations.cases);
          setPaymentReconciliations(reconciliations.cases);
          setReconciliationNextCursor(reconciliations.nextCursor);
        }
      } catch (loadError) {
        if (active) setActionError(loadError instanceof Error ? loadError.message : 'Unable to load payment operations');
      } finally {
        if (active) setOperationsLoading(false);
      }
    })();
    return () => { active = false; };
  }, [selectedClinicId, overview]);

  async function withRefresh<T>(key: string, action: () => Promise<T>) {
    setActionBusy(key);
    setMessage(null);
    setActionError(null);
    try {
      const result = await action();
      setMessage('Updated successfully');
      await reload();
      return result;
    } catch (actionError) {
      const text = setupRequiredGuidance(actionError) ?? (actionError instanceof Error ? actionError.message : 'Action failed');
      setActionError(text);
      throw actionError;
    } finally {
      setActionBusy(null);
    }
  }

  const handleRunEligibility = async (row: PatientInsurancePolicy) => {
    await withRefresh(`eligibility-${row.id}`, () => checkEligibility({
      patientId: row.patientId,
      branchId: row.branchId,
      payerId: row.payerId ?? undefined,
      serviceTypeCode: eligibilityServiceTypeCode,
    }));
  };

  const handleVerifyInsurance = async (row: AppointmentVerificationQueueRow) => {
    await withRefresh(`verify-${row.id}`, () => checkEligibility({
      patientId: row.patientId,
      appointmentId: row.id,
      branchId: row.branchId,
      serviceTypeCode: eligibilityServiceTypeCode,
    }));
  };

  const handleMarkVerified = async (row: EligibilityVerification) => {
    await withRefresh(`verified-${row.id}`, () => markEligibilityVerified(row.id));
  };

  const handleRequestDeposit = async (row: EligibilityVerification) => {
    const estimate = estimateForVerification(overview, row);
    if (!estimate) {
      setActionError('Deposit unavailable until payer financial benefits are known and a responsibility estimate exists.');
      return;
    }
    const amount = estimate.recommendedCollectAmount;
    await withRefresh(`deposit-${row.id}`, () => createPaymentLink({
      patientId: row.patientId,
      appointmentId: row.appointmentId ?? undefined,
      branchId: row.branchId,
      amount,
      reason: `Deposit request for ${row.patientName}`,
      createDepositRequirement: true,
    }));
  };

  const handleSendPaymentLink = async (row: PaymentActionRow) => {
    const amount = row.amount ?? row.recommendedCollectAmount;
    if (amount == null) {
      setActionError('Payment link unavailable because no reviewed amount is available.');
      return;
    }
    await withRefresh(`link-${row.id}`, () => createPaymentLink({
      patientId: row.patientId ?? undefined,
      appointmentId: row.appointmentId ?? undefined,
      branchId: row.branchId,
      amount,
      reason: 'Patient responsibility payment link',
      createDepositRequirement: true,
    }));
  };

  const handleRequestRefund = async (row: PaymentActionRow) => {
    if (!row.paymentRequestId && !row.id) return;
    const amount = Number(window.prompt('Refund amount (provider-confirmed funds only)', String(row.amount ?? '')));
    if (!Number.isFinite(amount) || amount <= 0) return;
    const reason = window.prompt('Refund reason (minimum 10 characters)');
    const evidence = window.prompt('Provider/evidence reference (no card data or clinical notes)');
    if (!reason || !evidence) return;
    await withRefresh(`refund-${row.id}`, () => requestRefund(row.paymentRequestId ?? row.id, { amount, reason, evidenceReferences: [evidence] }));
    await refreshPaymentOperations();
  };

  const handleSubmitReconciliation = async (row: PaymentActionRow) => {
    const amount = Number(window.prompt('Amount supported by the independent payment evidence', String(row.amount ?? '')));
    if (!Number.isFinite(amount) || amount <= 0) return;
    const evidenceReference = window.prompt('Evidence reference (secure repository identifier; never card data)');
    const note = window.prompt('Evidence summary for an independent reviewer (minimum 10 characters)');
    if (!evidenceReference || !note) return;
    await withRefresh(`reconciliation-submit-${row.id}`, () => submitPaymentReconciliation(row.paymentRequestId ?? row.id, { amount, evidenceReference, note }));
    await refreshPaymentOperations();
  };

  const handleReviewReconciliation = async (row: PaymentReconciliationCase, decision: 'approve' | 'reject') => {
    const note = window.prompt(`${decision === 'approve' ? 'Approval' : 'Rejection'} note (minimum 10 characters)`);
    if (!note) return;
    await withRefresh(`reconciliation-${row.id}`, () => reviewPaymentReconciliation(row.id, decision, note));
    await refreshPaymentOperations();
  };

  const handleLoadMoreReconciliations = async () => {
    if (!reconciliationNextCursor) return;
    setOperationsLoading(true);
    try {
      const result = await fetchPaymentReconciliations({
        branchId: selectedClinicId === 'all' ? undefined : selectedClinicId,
        cursor: reconciliationNextCursor,
      });
      setPaymentReconciliations(current => [...current, ...result.cases]);
      setReconciliationNextCursor(result.nextCursor);
    } catch (loadError) {
      setActionError(loadError instanceof Error ? loadError.message : 'Unable to load more reconciliation cases');
    } finally {
      setOperationsLoading(false);
    }
  };

  const handleApproveOperation = async (row: PaymentOperationCase) => {
    const note = window.prompt('Approval note (a different privileged reviewer is required)');
    if (!note) return;
    await withRefresh(`operation-${row.id}`, () => approvePaymentOperation(row.id, row.version, note));
    await refreshPaymentOperations();
  };

  const handlePrepareDispute = async (row: PaymentOperationCase) => {
    const evidence = window.prompt('Evidence reference (secure repository identifier only)');
    const note = window.prompt('Provider response summary (minimum 10 characters)');
    if (!evidence || !note) return;
    await withRefresh(`operation-${row.id}`, () => prepareDisputeEvidence(row.id, row.version, [evidence], note));
    await refreshPaymentOperations();
  };

  const handleInitiateOperation = async (row: PaymentOperationCase) => {
    const result = await withRefresh(`operation-${row.id}`, () => initiatePaymentOperation(row.id, row.version));
    setMessage(result.providerOperationSucceeded
      ? 'The provider confirmed checkout-session deactivation.'
      : 'The provider accepted the operation. Money movement is not recorded until a verified provider webhook confirms it.');
    await refreshPaymentOperations();
  };

  const handleCancelOperation = async (row: PaymentOperationCase) => {
    const note = window.prompt('Cancellation/rejection reason (minimum 10 characters)');
    if (!note) return;
    await withRefresh(`operation-${row.id}`, () => cancelPaymentOperation(row.id, row.version, note));
    await refreshPaymentOperations();
  };

  const handleWaiveDeposit = async (row: DepositRequirement) => {
    const reason = window.prompt('Why is this deposit being waived?', row.waiverReason ?? 'Clinic manager approved');
    if (!reason) return;
    await withRefresh(`waive-${row.id}`, () => updateDepositRequirementStatus(row.id, { status: 'waived', waiverReason: reason, reason: row.reason }));
  };

  const handleCreateRule = async () => {
    await withRefresh('create-rule', () => createDepositRule({
      branchId: selectedClinicId === 'all' ? null : selectedClinicId,
      name: ruleDraft.name,
      ruleType: ruleDraft.ruleType,
      description: ruleDraft.description,
      active: true,
      depositRequired: true,
      amountType: 'fixed',
      amountValue: ruleDraft.amountValue,
      refundable: true,
      cancellationWindowHours: 24,
      appliesToNewPatients: false,
      appliesToHighNoShowRisk: true,
      appliesToPremiumServices: false,
      appliesToSameDayAppointments: true,
      appliesToExemptPatients: false,
      sortOrder: (overview?.depositRules.length ?? 0) + 1,
    }));
  };

  const handleToggleRule = async (row: DepositRule) => {
    await withRefresh(`toggle-${row.id}`, () => updateDepositRule(row.id, { active: !row.active }));
  };

  const handleUpdateAlert = async (row: RevenueProtectionAlert) => {
    await withRefresh(`alert-${row.id}`, () => updateAlertStatus(row.id, {
      status: 'task_created',
      createRecoveryTask: true,
      taskTitle: `${row.title} recovery`,
      taskPriority: row.severity === 'high' ? 'high' : 'medium',
    }));
  };

  const handlePriorAuthStatus = async (row: PriorAuthorization, status: string) => {
    await withRefresh(`pa-${row.id}-${status}`, () => updatePriorAuthStatus(row.id, status, row.notes ?? undefined));
  };

  const openAdvisory = (question: string) => {
    navigate('/advisory', { state: { question, advisorType: 'revenue' } });
  };

  return (
    <div className="space-y-3 pb-6">
      {/* Slim toolbar — the topbar breadcrumb carries the page title. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`badge ph-badge-${integrationStatus?.insurance.mode === 'mock' && integrationStatus?.payment.mode === 'mock' ? 'amber' : 'emerald'}`}>{integrationStatus ? modeBanner(integrationStatus) : 'Loading'}</span>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => navigate('/advisory')} className="inline-flex items-center gap-2 rounded-lg border border-[var(--b1)] bg-white px-3 py-1.5 text-[13px] font-semibold text-t1 hover:bg-[var(--s2)] transition">
            <Sparkles className="w-4 h-4 text-t3" /> Ask Advisors
          </button>
          <button type="button" onClick={() => navigate('/crm')} className="inline-flex items-center gap-2 rounded-lg border border-[var(--b1)] bg-white px-3 py-1.5 text-[13px] font-semibold text-t1 hover:bg-[var(--s2)] transition">
            <ExternalLink className="w-4 h-4 text-t3" /> Open CRM
          </button>
          <button type="button" onClick={() => navigate('/opportunities')} className="inline-flex items-center gap-2 rounded-lg bg-[var(--indigo)] px-3 py-1.5 text-[13px] font-semibold text-white hover:opacity-90 transition">
            <AlertTriangle className="w-4 h-4" /> Revenue Leaks
          </button>
        </div>
      </div>

      {/* Compact status + scope bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--b1)] bg-[var(--s1)] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
          <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-t1"><ShieldCheck className="w-4 h-4 text-indigo" /> Revenue protection</span>
          <span className="text-[12px] text-t3">{integrationStatus?.insurance.label ?? 'Mock Mode'} · {integrationStatus?.payment.label ?? 'Mock Mode'} · {openAlerts} open alert{openAlerts === 1 ? '' : 's'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select value={eligibilityServiceTypeCode} onChange={event => setEligibilityServiceTypeCode(event.target.value)} aria-label="Eligibility service type"
            className="rounded-lg border border-[var(--b1)] bg-white px-3 py-1.5 text-xs text-t1 outline-none">
            {ELIGIBILITY_SERVICE_TYPE_OPTIONS.map(option => <option key={option.code} value={option.code}>{option.code} — {option.label}</option>)}
          </select>
          <select value={selectedClinicId} onChange={e => setSelectedClinicId(e.target.value)} aria-label="Clinic scope"
            className="rounded-lg border border-[var(--b1)] bg-white px-3 py-1.5 text-xs text-t1 outline-none">
            {[...clinicOptions, ...branchOptions].map(clinic => <option key={clinic.id} value={clinic.id}>{clinic.name}</option>)}
          </select>
          <button type="button" onClick={() => void reload()} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] bg-white px-3 py-1.5 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          {loading && <span className="badge badge-blue">Loading</span>}
        </div>
      </div>
      {(message || error || actionError) && (
        <p className={`text-xs font-semibold ${error || actionError ? 'text-red-v' : 'text-indigo'}`}>{actionError ?? error ?? message}</p>
      )}

      <div className="grid gap-3 grid-cols-2 xl:grid-cols-7">
        <StatCard title="Payments Due Today" value={overview?.summary.paymentsDueToday ?? 0} subtitle="Copay / deposit queue" icon={<CreditCard className="w-4 h-4" />} accent="blue" />
        <StatCard title="Copays Expected" value={formatCurrency(overview?.summary.copaysExpected ?? 0)} subtitle="Collect before arrival" icon={<DollarSign className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Deposits Collected" value={formatCurrency(overview?.summary.depositsCollected ?? 0)} subtitle="Completed bookings" icon={<Wallet className="w-4 h-4" />} accent="violet" />
        <StatCard title="Unpaid Balances" value={formatCurrency(overview?.summary.unpaidBalances ?? 0)} subtitle="At risk balances" icon={<AlertTriangle className="w-4 h-4" />} accent="red" />
        <StatCard title="Failed Payments" value={overview?.summary.failedPayments ?? 0} subtitle="Needs follow-up" icon={<FileBadge2 className="w-4 h-4" />} accent="amber" />
        <StatCard title="Revenue Protected" value={formatCurrency(overview?.summary.revenueProtected ?? 0)} subtitle="Recovered / collected" icon={<CheckCircle2 className="w-4 h-4" />} accent="emerald" />
        <StatCard title="At Risk" value={overview ? formatCurrency(overview.summary.revenueAtRisk) : '—'} subtitle="Known value of open alerts" icon={<AlertTriangle className="w-4 h-4" />} accent="red" />
      </div>

      {/* Section tabs — view one group at a glance */}
      <div className="flex items-center gap-1 bg-[var(--s1)] border border-[var(--b1)] p-1 rounded-xl w-fit" role="tablist" aria-label="Revenue protection sections">
        <button type="button" role="tab" aria-selected={section === 'insurance' ? 'true' : 'false'} onClick={() => setSection('insurance')} className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition ${section === 'insurance' ? 'bg-[var(--indigo)] text-white shadow-sm' : 'text-t3 hover:text-t1 hover:bg-[var(--s3)]'}`}><ShieldCheck className="w-3.5 h-3.5" /> Insurance &amp; Eligibility</button>
        <button type="button" role="tab" aria-selected={section === 'payments' ? 'true' : 'false'} onClick={() => setSection('payments')} className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition ${section === 'payments' ? 'bg-[var(--indigo)] text-white shadow-sm' : 'text-t3 hover:text-t1 hover:bg-[var(--s3)]'}`}><CreditCard className="w-3.5 h-3.5" /> Payments &amp; Deposits</button>
      </div>

      <div>
        <div className={`space-y-3 ${section === 'insurance' ? '' : 'hidden'}`}>
          <BentoCard title="Appointment Verification Queue" subtitle="Real appointments awaiting insurance checks">
            {queueError && <p className="mb-3 text-xs text-red-v">{queueError}</p>}
            <div className="grid gap-3 md:grid-cols-3">
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <p className="text-xs font-bold uppercase tracking-widest text-t3">Queue status</p>
                <p className="mt-2 text-sm font-semibold text-t1">{queueLoading ? 'Loading queue…' : `${activeCoverageCount}/${appointmentQueue.length} active`}</p>
                <p className="mt-1 text-xs text-t3">This table reflects the same saved insurance workflow used in Scheduling and Patient Profile.</p>
              </div>
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <p className="text-xs font-bold uppercase tracking-widest text-t3">Mode</p>
                <p className="mt-2 text-sm font-semibold text-t1">{modeBanner(integrationStatus)}</p>
                <p className="mt-1 text-xs text-t3">Mock Mode appears whenever Stedi or payment providers are not configured.</p>
              </div>
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <p className="text-xs font-bold uppercase tracking-widest text-t3">Open alerts</p>
                <p className="mt-2 text-sm font-semibold text-t1">{openAlerts}</p>
                <p className="mt-1 text-xs text-t3">Inactive coverage creates revenue protection alerts automatically.</p>
              </div>
            </div>

            <div className="mt-4 overflow-hidden rounded-2xl border border-[var(--b1)]">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-[var(--s3)] text-xs uppercase tracking-widest text-t3">
                    <tr>
                      <th className="px-4 py-3">Patient</th>
                      <th className="px-4 py-3">Appointment</th>
                      <th className="px-4 py-3">Payer</th>
                      <th className="px-4 py-3">Member ID</th>
                      <th className="px-4 py-3">Eligibility</th>
                      <th className="px-4 py-3">Copay</th>
                      <th className="px-4 py-3">Deductible</th>
                      <th className="px-4 py-3">Prior Auth</th>
                      <th className="px-4 py-3">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {appointmentQueue.map(row => {
                      const estimate = estimateForQueueRow(overview, row);
                      return (
                        <tr key={row.id} className="border-t border-[var(--b1)] bg-[var(--s2)]">
                          <td className="px-4 py-3 text-t1">
                            <p className="font-semibold">{row.patientName}</p>
                            <p className="text-xs text-t3">{row.branchName}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">
                            <p className="font-semibold">{row.appointmentTimeLocal ? `${row.appointmentTimeLocal.time} ${row.appointmentTimeLocal.timezoneLabel}` : 'Timezone unavailable'}</p>
                            <p className="text-xs text-t3">{row.appointmentTimeLocal?.date ?? 'Date unavailable'} · {row.branchTimezone ?? 'Zone unavailable'}</p>
                            <p className="text-xs text-t3">{row.serviceType}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{row.payerName}</td>
                          <td className="px-4 py-3 text-t2">{row.memberId}</td>
                          <td className="px-4 py-3">
                            <span className={riskBadgeClass(row.coverageStatus)}>{row.eligibilityStatus}</span>
                            <p className="mt-2 text-xs text-t3 leading-relaxed">{row.recommendedAction}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{row.eligibilityStatus === 'Active' ? row.copay == null ? 'Unknown' : formatCurrency(row.copay) : '—'}</td>
                          <td className="px-4 py-3 text-t2">{row.eligibilityStatus === 'Active' ? row.deductibleRemaining == null ? 'Unknown' : formatCurrency(row.deductibleRemaining) : '—'}</td>
                          <td className="px-4 py-3"><span className={riskBadgeClass(row.priorAuthStatus)}>{row.priorAuthStatus}</span></td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={actionBusy === `verify-${row.id}`}
                                onClick={() => void handleVerifyInsurance(row)}
                                className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-50"
                              >
                                {actionBusy === `verify-${row.id}` ? 'Verifying…' : 'Verify Insurance'}
                              </button>
                              <button
                                type="button"
                                onClick={() => navigate(`/patients/${row.patientId}`)}
                                className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition"
                              >
                                Open Patient
                              </button>
                              {estimate && <span className="badge badge-blue">Collect {formatCurrency(estimate.recommendedCollectAmount)}</span>}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {!queueLoading && appointmentQueue.length === 0 && (
                      <tr>
                        <td colSpan={9} className="px-4 py-8 text-center text-sm text-t3">
                          No appointments are waiting for verification in this clinic scope.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </BentoCard>

          <BentoCard title="Insurance Readiness Overview" subtitle="Payers, policies, and verification status">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <p className="text-xs font-bold uppercase tracking-widest text-t3">Coverage readiness</p>
                  <span className="badge badge-emerald">{activeCoverageCount}/{overview?.eligibilityVerifications.length ?? 0} active</span>
                </div>
                <ProgressBar value={Math.min(100, Math.round((activeCoverageCount / Math.max(overview?.eligibilityVerifications.length ?? 1, 1)) * 100))} color="emerald" />
                <p className="mt-2 text-xs text-t3">Verified policies: {verifiedPolicies}</p>
              </div>
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <p className="text-xs font-bold uppercase tracking-widest text-t3 mb-2">Accepted payers</p>
                <div className="flex flex-wrap gap-2">
                  {overview?.insurancePayers.map(payer => (
                    <span key={payer.id} className="badge badge-blue">
                      {payer.name}
                    </span>
                  ))}
                </div>
                <p className="mt-3 text-xs text-t3">Sandbox or mock mode is clearly labelled above.</p>
              </div>
            </div>

            <div className="mt-4 overflow-hidden rounded-2xl border border-[var(--b1)]">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-[var(--s3)] text-xs uppercase tracking-widest text-t3">
                    <tr>
                      <th className="px-4 py-3">Patient</th>
                      <th className="px-4 py-3">Policy</th>
                      <th className="px-4 py-3">Payer</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(overview?.patientInsurancePolicies ?? []).map(policy => (
                      <tr key={policy.id} className="border-t border-[var(--b1)] bg-[var(--s2)]">
                        <td className="px-4 py-3 text-t1">
                          <p className="font-semibold">{policy.patientName}</p>
                          <p className="text-xs text-t3">{policy.branchName}</p>
                        </td>
                        <td className="px-4 py-3 text-t2">
                          <p className="font-semibold">{policy.planName}</p>
                          <p className="text-xs text-t3">{policy.memberId}</p>
                        </td>
                        <td className="px-4 py-3 text-t2">{policy.payerName}</td>
                        <td className="px-4 py-3"><span className={riskBadgeClass(policy.verificationStatus)}>{policy.verificationStatus}</span></td>
                        <td className="px-4 py-3">
                          <button type="button" disabled={actionBusy === `eligibility-${policy.id}`} onClick={() => void handleRunEligibility(policy)} className="inline-flex items-center gap-2 rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--indigo-soft)] transition disabled:opacity-50">
                            <RefreshCw className="w-3.5 h-3.5" /> {actionBusy === `eligibility-${policy.id}` ? 'Running…' : 'Run Eligibility Check'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </BentoCard>

          <BentoCard title="Eligibility Work Queue" subtitle="Latest checks and next actions">
            <div className="overflow-hidden rounded-2xl border border-[var(--b1)]">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-[var(--s3)] text-xs uppercase tracking-widest text-t3">
                    <tr>
                      <th className="px-4 py-3">Patient</th>
                      <th className="px-4 py-3">Coverage</th>
                      <th className="px-4 py-3">Copay</th>
                      <th className="px-4 py-3">Deductible</th>
                      <th className="px-4 py-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(overview?.eligibilityVerifications ?? []).map(row => {
                      const estimate = estimateForVerification(overview, row);
                      return (
                        <tr key={row.id} className="border-t border-[var(--b1)] bg-[var(--s2)]">
                          <td className="px-4 py-3">
                            <p className="font-semibold text-t1">{row.patientName}</p>
                            <p className="text-xs text-t3">{row.branchName} · {row.payerName}</p>
                          </td>
                          <td className="px-4 py-3">
                            <span className={riskBadgeClass(row.coverageStatus)}>{row.coverageStatus}</span>
                            <p className="mt-2 text-xs text-t3 leading-relaxed">{row.eligibilityMessage}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{row.copay == null ? 'Unknown' : formatCurrency(row.copay)}</td>
                          <td className="px-4 py-3 text-t2">{row.deductibleRemaining == null ? 'Unknown' : formatCurrency(row.deductibleRemaining)}</td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap gap-2">
                              <button type="button" disabled={actionBusy === `verified-${row.id}`} onClick={() => void handleMarkVerified(row)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition disabled:opacity-50">
                                {actionBusy === `verified-${row.id}` ? 'Saving…' : 'Mark Verified'}
                              </button>
                              <button type="button" title={!estimate ? 'Financial benefits are unknown; review payer data first.' : undefined} disabled={!estimate || actionBusy === `deposit-${row.id}`} onClick={() => void handleRequestDeposit(row)} className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-50">
                                {actionBusy === `deposit-${row.id}` ? 'Requesting…' : estimate ? 'Request Deposit' : 'Deposit Unavailable'}
                              </button>
                              <button type="button" onClick={() => navigate(`/patients/${row.patientId}`)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition">
                                Open Patient
                              </button>
                              {estimate && (
                                <span className="badge badge-blue">
                                  Recommend {formatCurrency(estimate.recommendedCollectAmount)}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </BentoCard>

          <BentoCard title="Prior Authorization Tracker" subtitle="Track approvals before the appointment hits the room">
            <div className="overflow-hidden rounded-2xl border border-[var(--b1)]">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-[var(--s3)] text-xs uppercase tracking-widest text-t3">
                    <tr>
                      <th className="px-4 py-3">Patient</th>
                      <th className="px-4 py-3">Service</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Due</th>
                      <th className="px-4 py-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(overview?.priorAuthorizations ?? []).map(row => (
                      <tr key={row.id} className="border-t border-[var(--b1)] bg-[var(--s2)]">
                        <td className="px-4 py-3">
                          <p className="font-semibold text-t1">{row.patientName}</p>
                          <p className="text-xs text-t3">{row.branchName} · {row.payerName}</p>
                        </td>
                        <td className="px-4 py-3 text-t2">{row.serviceName}</td>
                        <td className="px-4 py-3"><span className={riskBadgeClass(row.status)}>{row.status}</span></td>
                        <td className="px-4 py-3 text-t2">{row.dueAt ? new Date(row.dueAt).toLocaleDateString() : '—'}</td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-2">
                            {['pending', 'submitted', 'approved', 'needs_action', 'resolved'].map(status => (
                              <button
                                key={status}
                                type="button"
                                disabled={actionBusy === `pa-${row.id}-${status}`}
                                onClick={() => void handlePriorAuthStatus(row, status)}
                                className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition disabled:opacity-50"
                              >
                                {actionBusy === `pa-${row.id}-${status}` ? 'Saving…' : status}
                              </button>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </BentoCard>

          <BentoCard title="Patient Responsibility Estimator" subtitle="Estimated insurance portion, patient responsibility, and recommended collect amount">
            <div className="overflow-hidden rounded-2xl border border-[var(--b1)]">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-[var(--s3)] text-xs uppercase tracking-widest text-t3">
                    <tr>
                      <th className="px-4 py-3">Patient</th>
                      <th className="px-4 py-3">Estimate</th>
                      <th className="px-4 py-3">Reason</th>
                      <th className="px-4 py-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(overview?.patientResponsibilityEstimates ?? []).map(row => (
                      <tr key={row.id} className="border-t border-[var(--b1)] bg-[var(--s2)]">
                        <td className="px-4 py-3">
                          <p className="font-semibold text-t1">{row.patientName}</p>
                          <p className="text-xs text-t3">{row.branchName} · {row.appointmentService ?? 'No appointment'}</p>
                        </td>
                        <td className="px-4 py-3 text-t2 space-y-1">
                          <p>Insurance: {formatCurrency(row.estimatedInsurancePortion)}</p>
                          <p>Patient: {formatCurrency(row.estimatedPatientResponsibility)}</p>
                          <p className="font-semibold text-emerald-v">Collect now: {formatCurrency(row.recommendedCollectAmount)}</p>
                        </td>
                        <td className="px-4 py-3 text-xs text-t3 leading-relaxed">{row.reason}</td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            disabled={actionBusy === `link-${row.id}`}
                            onClick={() => void handleSendPaymentLink(row)}
                            className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-50"
                          >
                            {actionBusy === `link-${row.id}` ? 'Sending…' : 'Send Payment Link'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </BentoCard>
        </div>

        <div className={`space-y-3 ${section === 'payments' ? '' : 'hidden'}`}>
          <BentoCard title="Payment Command Center" subtitle="Collect copays, deposit payments, and follow up on failures">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <p className="text-xs font-bold uppercase tracking-widest text-t3">Integration status</p>
                <div className="mt-2 space-y-2 text-sm text-t1">
                  <p>{integrationStatus?.payment.label ?? 'Mock Mode'}</p>
                  <p className="text-xs text-t3">API credentials: {integrationStatus?.payment.apiConfigured ?? integrationStatus?.payment.configured ? 'Configured' : 'Missing'}</p>
                  <p className="text-xs text-t3">Signed webhook verifier: {integrationStatus?.payment.webhookVerified ? 'Configured' : 'Missing'}</p>
                  <p className="text-xs text-t3">Operational readiness: {integrationStatus?.payment.operationallyReady ?? integrationStatus?.payment.configured ? 'Ready for configured mode' : 'Setup required'}</p>
                </div>
              </div>
              <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                <p className="text-xs font-bold uppercase tracking-widest text-t3">Summary</p>
                <div className="mt-2 space-y-1 text-sm text-t1">
                  <p>{paymentLinkCount} payment links sent</p>
                  <p>{depositCollectedCount} deposits collected</p>
                  <p>{depositWaivedCount} deposits waived</p>
                </div>
              </div>
            </div>

            <div className="mt-4 space-y-2">
              {(overview?.paymentRequests ?? []).map(row => (
                <div key={row.id} className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-bold text-t1">{row.patientName}</p>
                        <span className={riskBadgeClass(row.status)}>{row.status}</span>
                      </div>
                      <p className="text-xs text-t3 mt-1">{row.branchName} · {row.appointmentService ?? row.reason}</p>
                      <p className="text-xs text-t3 mt-2">Mode: {row.mode} · Ref: {row.providerReference ?? '—'}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xl font-bold text-t1">{formatCurrency(row.amount)}</p>
                      <p className="text-xs text-t3">{row.currency}</p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {['pending', 'link_sent', 'provider_pending', 'reconciliation_required', 'manual_partial_reconciliation_required'].includes(row.status) && (
                      <button type="button" disabled={actionBusy === `reconciliation-submit-${row.id}`} onClick={() => void handleSubmitReconciliation(row)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition disabled:opacity-50">
                        {actionBusy === `reconciliation-submit-${row.id}` ? 'Submitting…' : 'Submit Evidence for Review'}
                      </button>
                    )}
                    {['collected', 'partially_collected', 'partially_refunded', 'cancelled_refund_required', 'cancelled_settlement_detected'].includes(row.status) && (
                      <button type="button" disabled={actionBusy === `refund-${row.id}`} onClick={() => void handleRequestRefund(row)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition disabled:opacity-50">
                        {actionBusy === `refund-${row.id}` ? 'Submitting…' : 'Request Refund Review'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!row.paymentUrl}
                      title={row.paymentUrl ? 'Open secure payment page' : 'No payment page is available for this request'}
                      onClick={() => { if (row.paymentUrl) window.open(row.paymentUrl, '_blank', 'noopener,noreferrer'); }}
                      className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition"
                    >
                      Open Link
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Manual Reconciliation Review Queue" subtitle="Paginated evidence cases with independent-review and ledger-current controls">
            {operationsLoading && <p className="text-xs text-t3">Loading reconciliation queue…</p>}
            {!operationsLoading && paymentReconciliations.length === 0 && <p className="text-xs text-t3">No manual reconciliation evidence cases are available in this clinic scope.</p>}
            <div className="space-y-2">
              {paymentReconciliations.map(row => (
                <article key={row.id} className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4" aria-label={`Reconciliation case ${row.id}`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-bold text-t1">Evidence {row.evidenceReference}</p>
                        <span className={riskBadgeClass(row.status)}>{row.status.replaceAll('_', ' ')}</span>
                        {!row.paymentLedgerCurrent && <span className="badge badge-red">ledger changed</span>}
                      </div>
                      <p className="mt-1 text-xs text-t3">Submitted by {row.requestedByName ?? 'authorized user'} · {new Date(row.createdAt).toLocaleString()}</p>
                      <p className="mt-1 text-xs text-t3">{row.note}</p>
                      <p className="mt-2 text-xs text-t3">Payment {row.paymentRequestId.slice(0, 8)} · payment status {row.paymentStatus ?? 'unavailable'} · evidence ledger v{row.paymentLedgerVersion}</p>
                      {row.reviewNote && <p className="mt-1 text-xs text-t3">Review: {row.reviewNote}</p>}
                      {row.approvalBlockReason && row.status === 'pending_review' && <p className="mt-1 text-xs text-amber-v">Approval blocked: {row.approvalBlockReason.replaceAll('_', ' ')}</p>}
                    </div>
                    <div className="text-right">
                      <p className="text-xl font-bold text-t1">{formatCurrency(row.amount)}</p>
                      <p className="text-xs text-t3">{row.currency}</p>
                    </div>
                  </div>
                  {row.status === 'pending_review' && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" disabled={!row.canApprove || actionBusy === `reconciliation-${row.id}`} onClick={() => void handleReviewReconciliation(row, 'approve')} className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Approve as independent reviewer</button>
                      <button type="button" disabled={!row.canReject || actionBusy === `reconciliation-${row.id}`} onClick={() => void handleReviewReconciliation(row, 'reject')} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 disabled:opacity-50">Reject stale or unsupported evidence</button>
                    </div>
                  )}
                </article>
              ))}
            </div>
            {reconciliationNextCursor && (
              <button type="button" disabled={operationsLoading} onClick={() => void handleLoadMoreReconciliations()} className="mt-3 rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 disabled:opacity-50">Load more reconciliation cases</button>
            )}
          </BentoCard>

          <BentoCard title="Refund, Dispute & Provider Operation Queue" subtitle="Durable two-person review, evidence deadlines, and provider-confirmed outcomes">
            {operationsLoading && <p className="text-xs text-t3">Loading operator queue…</p>}
            {!operationsLoading && paymentOperations.length === 0 && <p className="text-xs text-t3">No refund, dispute, or external session operations are pending in this clinic scope.</p>}
            <div className="space-y-2">
              {paymentOperations.map(row => (
                <div key={row.id} className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-bold text-t1">{row.kind.replaceAll('_', ' ')}</p>
                        <span className={riskBadgeClass(row.status)}>{row.status}</span>
                        {row.followUpDeliveryFailed && <span className="badge badge-red">follow-up delivery failed</span>}
                      </div>
                      <p className="mt-1 text-xs text-t3">{row.reason}</p>
                      <p className="mt-2 text-xs text-t3">Case {row.id.slice(0, 8)} · ledger v{row.paymentLedgerVersion} · case v{row.version}</p>
                      {row.deadlineAt && <p className="mt-1 text-xs font-semibold text-red-v">Provider deadline: {new Date(row.deadlineAt).toLocaleString()}</p>}
                      {row.providerLifecycleMessage && <p className="mt-1 text-xs font-semibold text-amber-v">{row.providerLifecycleMessage}</p>}
                      {row.lastErrorCode && !row.providerLifecycleMessage && <p className="mt-1 text-xs text-red-v">Action required: {row.lastErrorCode}</p>}
                    </div>
                    <p className="text-xl font-bold text-t1">{row.amount > 0 ? formatCurrency(row.amount) : 'No money claim'}</p>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {row.kind === 'refund' && row.status === 'requested' && (
                      <button type="button" disabled={actionBusy === `operation-${row.id}`} onClick={() => void handleApproveOperation(row)} className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Approve as second reviewer</button>
                    )}
                    {row.kind === 'dispute' && ['needs_response', 'provider_failed'].includes(row.status) && (
                      <button type="button" disabled={actionBusy === `operation-${row.id}`} onClick={() => void handlePrepareDispute(row)} className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Prepare evidence response</button>
                    )}
                    {((row.kind === 'refund' && (['approved', 'provider_dispatching'].includes(row.status) || (row.status === 'provider_failed' && row.lastErrorCode === 'PROVIDER_OPERATION_FAILED'))) || (row.kind === 'dispute' && row.status === 'response_ready')) && (
                      <button type="button" disabled={actionBusy === `operation-${row.id}`} onClick={() => void handleInitiateOperation(row)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 disabled:opacity-50">{row.kind === 'dispute' ? 'Route to manual provider submission' : 'Queue provider operation'}</button>
                    )}
                    {row.kind === 'provider_session_cancellation' && ['requested', 'provider_dispatching', 'provider_pending', 'provider_failed'].includes(row.status) && (
                      <button type="button" disabled={actionBusy === `operation-${row.id}`} onClick={() => void handleInitiateOperation(row)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 disabled:opacity-50">Deactivate provider checkout</button>
                    )}
                    {((row.kind === 'refund' && row.refundReservationReleaseAllowed)
                      || (row.kind !== 'refund' && ['requested', 'approved', 'provider_failed', 'needs_response', 'response_ready'].includes(row.status))) && (
                      <button type="button" disabled={actionBusy === `operation-${row.id}`} onClick={() => void handleCancelOperation(row)} className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 disabled:opacity-50">Cancel / reject case</button>
                    )}
                    {row.kind === 'refund' && row.refundReservationHeld && !row.refundReservationReleaseAllowed && row.status !== 'provider_pending' && (
                      <span className="text-xs text-t3">Refund allocation remains reserved until authenticated terminal provider resolution or cumulative accounting.</span>
                    )}
                    {row.status === 'provider_pending' && <span className="text-xs text-t3">Awaiting verified provider webhook; no success is claimed.</span>}
                    {row.status === 'provider_dispatching' && <span className="text-xs text-t3">Provider delivery is not yet durably acknowledged; retry uses the same idempotency key.</span>}
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Deposit Rule Engine" subtitle="Define when deposits are required and how much to collect">
            <div className="grid gap-3">
              <div className="grid gap-2 sm:grid-cols-2">
                <input aria-label="Deposit rule name" value={ruleDraft.name} onChange={e => setRuleDraft(prev => ({ ...prev, name: e.target.value }))} className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1 outline-none" placeholder="Rule name" />
                <input aria-label="Deposit rule type" value={ruleDraft.ruleType} onChange={e => setRuleDraft(prev => ({ ...prev, ruleType: e.target.value }))} className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1 outline-none" placeholder="Rule type" />
              </div>
              <input aria-label="Deposit rule description" value={ruleDraft.description} onChange={e => setRuleDraft(prev => ({ ...prev, description: e.target.value }))} className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1 outline-none" placeholder="Description" />
              <div className="grid gap-2 sm:grid-cols-[1fr_140px]">
                <input aria-label="Deposit amount" type="number" min="0" value={ruleDraft.amountValue} onChange={e => setRuleDraft(prev => ({ ...prev, amountValue: Number(e.target.value) }))} className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1 outline-none" placeholder="Amount" />
                <button type="button" disabled={actionBusy === 'create-rule'} onClick={() => void handleCreateRule()} className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-sm font-semibold text-white hover:opacity-90 transition disabled:opacity-50">
                  {actionBusy === 'create-rule' ? 'Saving…' : 'Create Rule'}
                </button>
              </div>
            </div>

            <div className="mt-4 space-y-2">
              {(overview?.depositRules ?? []).map(row => (
                <div key={row.id} className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-bold text-t1">{row.name}</p>
                        <span className={riskBadgeClass(row.active ? 'active' : 'inactive')}>{row.active ? 'active' : 'inactive'}</span>
                      </div>
                      <p className="text-xs text-t3 mt-1">{row.description}</p>
                      <p className="text-xs text-t3 mt-2">{row.branchName ?? 'Network-wide'} · {row.ruleType}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xl font-bold text-t1">
                        {row.amountType === 'percentage' ? `${row.amountValue}%` : formatCurrency(row.amountValue)}
                      </p>
                      <p className="text-xs text-t3">{row.refundable ? 'Refundable' : 'Non-refundable'}</p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={actionBusy === `toggle-${row.id}`}
                      onClick={() => void handleToggleRule(row)}
                      className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition disabled:opacity-50"
                    >
                      {actionBusy === `toggle-${row.id}` ? 'Saving…' : row.active ? 'Disable Rule' : 'Enable Rule'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Payment Work Queue" subtitle="Deposit requests and recovery work">
            <div className="space-y-2">
              {(overview?.depositRequirements ?? []).map(row => (
                <div key={row.id} className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-bold text-t1">{row.patientName}</p>
                        <span className={riskBadgeClass(row.status)}>{row.status}</span>
                      </div>
                      <p className="text-xs text-t3 mt-1">{row.branchName} · {row.appointmentService ?? row.depositRuleName ?? 'Deposit request'}</p>
                      <p className="text-xs text-t3 mt-2">{row.reason}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xl font-bold text-t1">{formatCurrency(row.requiredAmount)}</p>
                      <p className="text-xs text-t3">Collected {formatCurrency(row.collectedAmount)}</p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={actionBusy === `waive-${row.id}`}
                      onClick={() => void handleWaiveDeposit(row)}
                      className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition disabled:opacity-50"
                    >
                      {actionBusy === `waive-${row.id}` ? 'Saving…' : 'Waive Deposit with Reason'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSendPaymentLink({
                        id: row.id,
                        branchId: row.branchId,
                        branchName: row.branchName,
                        patientId: row.patientId,
                        patientName: row.patientName,
                      appointmentId: row.appointmentId ?? undefined,
                      appointmentService: row.appointmentService ?? undefined,
                      paymentRequestId: row.paymentRequestId ?? null,
                      amount: row.requiredAmount,
                        currency: 'USD',
                        status: row.status,
                        reason: row.reason,
                        mode: row.mode,
                        paymentUrl: undefined,
                        providerReference: undefined,
                        dueAt: row.dueAt ?? undefined,
                      })}
                      className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 transition"
                    >
                      Request Deposit
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Revenue Protection Alerts" subtitle="Turn risk into action">
            <div className="space-y-2">
              {(overview?.revenueProtectionAlerts ?? []).map(row => (
                <div key={row.id} className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-bold text-t1">{row.title}</p>
                        <span className={riskBadgeClass(row.severity)}>{row.severity}</span>
                      </div>
                      <p className="text-xs text-t3 mt-1">{row.branchName} · {row.patientName}</p>
                      <p className="text-xs text-t3 mt-2 leading-relaxed">{row.description}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xl font-bold text-t1">{row.estimatedValue == null ? 'Amount unknown' : formatCurrency(row.estimatedValue)}</p>
                      <p className="text-xs text-t3">{row.status}</p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={actionBusy === `alert-${row.id}`}
                      onClick={() => void handleUpdateAlert(row)}
                      className="rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-50"
                    >
                      {actionBusy === `alert-${row.id}` ? 'Saving…' : 'Convert Leak to Recovery Task'}
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate(row.actionLink ?? '/opportunities')}
                      className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs font-semibold text-t1 hover:bg-[var(--s2)] transition"
                    >
                      Open Related Module
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="AI Advisory Prompts" subtitle="Ask the built-in advisory team with this revenue context">
            <div className="grid gap-2 md:grid-cols-2">
              {advisorPrompts.map(prompt => (
                <button
                  key={prompt.label}
                  type="button"
                  onClick={() => openAdvisory(prompt.question)}
                  className="flex items-start justify-between gap-3 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3 text-left transition hover:bg-[var(--s3)]"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-t1">{prompt.label}</p>
                    <p className="mt-1 text-xs text-t3 leading-relaxed">Open the Advisory Room with live revenue protection context.</p>
                  </div>
                  <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-indigo" />
                </button>
              ))}
            </div>
          </BentoCard>
        </div>
      </div>
    </div>
  );
}
