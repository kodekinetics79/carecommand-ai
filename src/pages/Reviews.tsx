import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { Star, CheckCircle2, AlertCircle, Sparkles, TrendingUp, MessageSquare, ShieldCheck, BellRing } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import { useApiResource } from '../hooks/useApiResource';
import { mapProviderProfile, mapReview, type ApiProviderProfile, type ApiReview } from '../lib/apiAdapters';
import { apiRequest } from '../lib/api';

interface ApiReputationCase {
  id: string;
  branchId: string;
  branch: { name: string };
  badReviewRisk: number;
  complaintCategory: string;
  unresolvedComplaint: string;
  workflowStatus: string;
  recoveryWorkflow: string;
  suggestedReply: string;
  npsScore: number;
  publicTrend: string;
  staffComplaintDetected: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ApiReviewRequest {
  id: string;
  branchId: string;
  branch: { name: string };
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'CALL' | 'VIDEO';
  requestType: string;
  status: string;
  message: string;
  sentAt?: string | null;
  respondedAt?: string | null;
  ratingReceived?: number | null;
  updatedAt: string;
  deliveryIntent?: {
    id: string;
    state: string;
    attemptCount: number;
    maxAttempts: number;
    nextAttemptAt: string;
    lastFailureCode?: string | null;
    submittedAt?: string | null;
    updatedAt: string;
  } | null;
}

interface ReputationResponse {
  summary: {
    unresolvedCases: number;
    avgBadReviewRisk: number | null;
    avgNpsScore: number | null;
    pendingReviewRequests: number;
  };
  cases: ApiReputationCase[];
  reviewRequests: ApiReviewRequest[];
  contracts: {
    caseFieldsAreStoredRecords: boolean;
    requestDeliveryGovernedChannels: ['sms'];
    requestDeliveryUnsupportedChannels: string[];
    providerSubmissionIsNotDelivery: true;
    deliveryRequiresAuthenticatedProviderCallback: true;
    externalPublicationPerformed: false;
  };
}

export default function Reviews() {
  const navigate = useNavigate();
  const { data: reviewRecords, loading: reviewLoading, error: reviewError, reload } = useApiResource<ApiReview, ReturnType<typeof mapReview>>('/v1/reviews?limit=100', [], mapReview);
  const { data: branchOptions, error: branchError, reload: reloadBranches } = useApiResource<{ id: string; name: string }, { id: string; name: string }>('/v1/branches?limit=100', [], row => row);
  const { data: providerRecords, error: providerError, reload: reloadProviders } = useApiResource<ApiProviderProfile, ReturnType<typeof mapProviderProfile>>('/v1/providers/overview?limit=100', [], mapProviderProfile);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [responseDrafts, setResponseDrafts] = useState<Record<string, string>>({});
  const [evidenceReferences, setEvidenceReferences] = useState<Record<string, string>>({});
  const [evidenceKinds, setEvidenceKinds] = useState<Record<string, 'provider_receipt' | 'https_url' | 'external_reference'>>({});
  const [externalAttestations, setExternalAttestations] = useState<Record<string, boolean>>({});
  const [reconciliationReasons, setReconciliationReasons] = useState<Record<string, string>>({});
  const [mutationError, setMutationError] = useState<string | null>(null);

  async function saveResponseDraft(id: string, response: string, expectedUpdatedAt: string) {
    if (!response.trim()) {
      setMutationError('Enter response text before saving a local draft.');
      return;
    }
    setRespondingId(id);
    setMutationError(null);
    try {
      await apiRequest(`/v1/reviews/${id}/respond`, {
        method: 'PATCH',
        body: JSON.stringify({
          action: 'save_draft', response: response.trim(), expectedUpdatedAt,
          reason: 'Staff saved a local response draft for review',
        }),
      });
      reload();
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The response draft was not saved.');
    } finally {
      setRespondingId(null);
    }
  }
  async function recordExternalResponse(id: string, response: string, expectedUpdatedAt: string) {
    const evidenceReference = evidenceReferences[id]?.trim();
    const evidenceKind = evidenceKinds[id] ?? 'provider_receipt';
    if (!response.trim() || !evidenceReference || !externalAttestations[id]) {
      setMutationError('Enter the exact external response and evidence reference, then confirm you personally verified it.');
      return;
    }
    setRespondingId(id);
    setMutationError(null);
    try {
      await apiRequest(`/v1/reviews/${id}/respond`, {
        method: 'PATCH',
        body: JSON.stringify({
          action: 'record_external_response', response: response.trim(), expectedUpdatedAt,
          reason: 'Staff personally verified the exact response on the external platform',
          evidence: { kind: evidenceKind, reference: evidenceReference }, attestation: true,
        }),
      });
      reload();
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The external-response attestation was not recorded.');
    } finally {
      setRespondingId(null);
    }
  }
  async function reconcileReview(id: string, expectedUpdatedAt: string, resolution: 'restore_as_draft' | 'mark_unresponded') {
    const reason = reconciliationReasons[id]?.trim();
    if (!reason) {
      setMutationError('Enter a reconciliation reason before resolving the legacy response state.');
      return;
    }
    setRespondingId(id);
    setMutationError(null);
    try {
      await apiRequest(`/v1/reviews/${id}/reconcile`, {
        method: 'PATCH',
        body: JSON.stringify({ resolution, expectedUpdatedAt, reason }),
      });
      reload();
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The review reconciliation was not recorded.');
    } finally {
      setRespondingId(null);
    }
  }
  const [reputation, setReputation] = useState<ReputationResponse>({
    summary: { unresolvedCases: 0, avgBadReviewRisk: null, avgNpsScore: null, pendingReviewRequests: 0 },
    cases: [],
    reviewRequests: [],
    contracts: {
      caseFieldsAreStoredRecords: true,
      requestDeliveryGovernedChannels: ['sms'],
      requestDeliveryUnsupportedChannels: ['email', 'whatsapp', 'push', 'call', 'video'],
      providerSubmissionIsNotDelivery: true,
      deliveryRequiresAuthenticatedProviderCallback: true,
      externalPublicationPerformed: false,
    },
  });
  const [reputationSource, setReputationSource] = useState<'live' | 'loading' | 'error'>('loading');
  const [reputationError, setReputationError] = useState<string | null>(null);
  const [caseBusy, setCaseBusy] = useState<string | null>(null);
  const [caseReasons, setCaseReasons] = useState<Record<string, string>>({});
  const [requestReasons, setRequestReasons] = useState<Record<string, string>>({});
  const [requestBusy, setRequestBusy] = useState<string | null>(null);
  const [requestSuccess, setRequestSuccess] = useState<string | null>(null);
  const [deliveryDispositions, setDeliveryDispositions] = useState<Record<string, 'confirmed_not_sent' | 'confirmed_sent' | 'outcome_unknown'>>({});
  const [deliveryEvidence, setDeliveryEvidence] = useState<Record<string, string>>({});
  const [deliveryAttestations, setDeliveryAttestations] = useState<Record<string, boolean>>({});
  const avgRating = reviewRecords.length > 0 ? (reviewRecords.reduce((sum, review) => sum + review.rating, 0) / reviewRecords.length).toFixed(1) : '—';
  const positiveCount = reviewRecords.filter(review => review.sentiment === 'positive').length;
  const unrespondedNegative = reviewRecords.filter(review => review.sentiment === 'negative' && review.responseStatus !== 'external_response_attested');
  const sentimentPct = reviewRecords.length > 0 ? `${Math.round((positiveCount / reviewRecords.length) * 100)}%` : '—';
  const ratingDist = [5, 4, 3, 2, 1].map(rating => ({ star: rating, count: reviewRecords.filter(review => review.rating === rating).length }));

  async function retryReputation() {
    setReputationSource('loading');
    setReputationError(null);
    try {
      setReputation(await apiRequest<ReputationResponse>('/v1/reputation?limit=10'));
      setReputationSource('live');
    } catch (error) {
      setReputationError(error instanceof Error ? error.message : 'Unable to load reputation data');
      setReputationSource('error');
    }
  }

  useEffect(() => {
    let active = true;
    void apiRequest<ReputationResponse>('/v1/reputation?limit=10').then(row => {
      if (!active) return;
      setReputation(row);
      setReputationSource('live');
    }).catch(error => {
      if (!active) return;
      setReputationError(error instanceof Error ? error.message : 'Unable to load reputation data');
      setReputationSource('error');
    });
    return () => { active = false; };
  }, []);

  async function triageCase(item: ApiReputationCase, status: 'acknowledged' | 'escalated' | 'resolved') {
    const reason = caseReasons[item.id]?.trim();
    if (!reason) {
      setMutationError('Enter a case-triage reason before recording the status.');
      return;
    }
    setCaseBusy(item.id);
    setMutationError(null);
    try {
      await apiRequest(`/v1/reputation/cases/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status, reason, expectedUpdatedAt: item.updatedAt }),
      });
      const refreshed = await apiRequest<ReputationResponse>('/v1/reputation?limit=10');
      setReputation(refreshed);
      setCaseReasons(current => ({ ...current, [item.id]: '' }));
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The case status was not recorded.');
    } finally {
      setCaseBusy(null);
    }
  }

  async function mutateReviewRequest(item: ApiReviewRequest, action: 'dispatch' | 'disposition') {
    const reason = requestReasons[item.id]?.trim();
    if (action === 'dispatch' && !reason) {
      setMutationError('Enter a delivery reason before continuing.');
      return;
    }
    setRequestBusy(item.id);
    setMutationError(null);
    setRequestSuccess(null);
    try {
      const disposition = deliveryDispositions[item.id] ?? 'outcome_unknown';
      const evidenceReference = deliveryEvidence[item.id]?.trim();
      if (action === 'disposition' && (!item.deliveryIntent || !evidenceReference || !deliveryAttestations[item.id])) {
        setMutationError('Select a verified outcome, provide its evidence reference, and attest that you checked provider records.');
        return;
      }
      await apiRequest(action === 'dispatch'
        ? `/v1/reviews/requests/${item.id}/dispatch`
        : `/v1/reviews/requests/delivery-intents/${item.deliveryIntent?.id}/disposition`, {
        method: 'POST',
        headers: action === 'dispatch' ? { 'Idempotency-Key': crypto.randomUUID() } : undefined,
        body: JSON.stringify(action === 'dispatch' ? { reason, expectedUpdatedAt: item.updatedAt } : {
          expectedUpdatedAt: item.deliveryIntent!.updatedAt,
          disposition,
          reasonCode: 'provider_console_verified',
          attested: true,
          evidenceReference,
        }),
      });
      setRequestReasons(current => ({ ...current, [item.id]: '' }));
      setRequestSuccess(action === 'dispatch'
        ? 'The request was queued. Provider submission and final delivery remain unconfirmed until persisted evidence arrives.'
        : disposition === 'confirmed_not_sent'
          ? 'The verified not-sent disposition was recorded and one bounded retry was authorized.'
          : 'The provider outcome disposition was recorded. No resend was authorized.');
      await retryReputation();
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The review-request action failed.');
    } finally {
      setRequestBusy(null);
    }
  }

  const loadError = reviewError || branchError || providerError || reputationError;
  const loading = reviewLoading || reputationSource === 'loading';

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Reviews & Reputation"
        subtitle="Stored reviews, local response drafts, case triage, and recorded review-request status."
        badge={loadError ? 'One or more data sources unavailable' : loading ? 'Loading' : `${reputation.summary.unresolvedCases} open cases · ${unrespondedNegative.length} negative reviews need draft review`}
        badgeColor="red"
        actions={
          <button type="button" onClick={() => navigate('/campaigner')} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition">
            <Sparkles className="w-4 h-4" /> Open campaign workspace
          </button>
        }
      />

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>One or more live sources are unavailable; unavailable data is not shown as an empty result: {loadError}</span>
          <div className="flex gap-2">
            {reviewError && <button type="button" onClick={reload} className="rounded-lg border border-red-300 bg-white px-3 py-1 font-semibold">Retry reviews</button>}
            {reputationError && <button type="button" onClick={retryReputation} className="rounded-lg border border-red-300 bg-white px-3 py-1 font-semibold">Retry reputation</button>}
            {branchError && <button type="button" onClick={reloadBranches} className="rounded-lg border border-red-300 bg-white px-3 py-1 font-semibold">Retry branches</button>}
            {providerError && <button type="button" onClick={reloadProviders} className="rounded-lg border border-red-300 bg-white px-3 py-1 font-semibold">Retry providers</button>}
          </div>
        </div>
      )}
      {mutationError && <div role="alert" aria-live="assertive" tabIndex={-1} className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{mutationError}</div>}
      {requestSuccess && <div role="status" aria-live="polite" className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{requestSuccess}</div>}

      <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Avg Rating" value={avgRating} subtitle="Loaded review records" icon={<Star className="w-4 h-4" />} accent="amber" />
        <StatCard title="Total Reviews" value={reviewError ? '—' : reviewRecords.length} subtitle={reviewError ? 'Review source unavailable' : 'Loaded records; no date filter'} icon={<MessageSquare className="w-4 h-4" />} accent="blue" />
        <StatCard title="Positive Sentiment" value={reviewError ? '—' : sentimentPct} subtitle={reviewError ? 'Review source unavailable' : 'Stored sentiment labels'} icon={<TrendingUp className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Bad Review Risk" value={reputationSource !== 'live' || reputation.summary.avgBadReviewRisk == null ? '—' : `${reputation.summary.avgBadReviewRisk}%`} subtitle="Average stored case score" icon={<ShieldCheck className="w-4 h-4" />} accent="red" />
        <StatCard title="Pending Requests" value={reputationSource === 'live' ? reputation.summary.pendingReviewRequests : '—'} subtitle="Exact count of PENDING records in scope" icon={<BellRing className="w-4 h-4" />} accent="violet" />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_360px]">
        <div className="space-y-4">
          <BentoCard title="Review Feed" subtitle="Latest loaded records · source labels are stored values">
            <div className="space-y-3">
              {reviewRecords.map((r) => (
                <div key={r.id} className={`p-4 rounded-2xl border transition-all hover:bg-[var(--s3)] ${
                  r.sentiment === 'negative' ? 'border-[var(--b2)] bg-[var(--red-soft)]' :
                  r.sentiment === 'positive' ? 'border-[var(--b1)]' : 'border-[var(--b1)]'
                }`}>
                  <div className="flex items-start justify-between gap-3 mb-2">
                    <div className="flex items-center gap-2">
                      <div className="w-8 h-8 rounded-full bg-[var(--s3)] flex items-center justify-center text-t2 text-[10px] font-bold shrink-0">
                        {r.patientName.split(' ').map(n => n[0]).join('')}
                      </div>
                      <div>
                        <p className="text-sm font-bold text-t1">{r.patientName}</p>
                        <div className="flex items-center gap-1">
                          {[...Array(5)].map((_, i) => (
                            <Star key={i} className={`w-3 h-3 ${i < r.rating ? 'fill-amber-400 text-amber-400' : 'text-t3 fill-[var(--s3)]'}`} />
                          ))}
                          <span className="text-[10px] text-t3 ml-1">{r.date}</span>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`badge ${r.platform === 'google' ? 'badge-blue' : 'badge-blue'}`}>{r.platform}</span>
                      <span className={`badge ${r.sentiment === 'positive' ? 'badge-emerald' : r.sentiment === 'negative' ? 'badge-red' : 'badge-blue'}`}>{r.sentiment}</span>
                    </div>
                  </div>
                  <p className="text-xs text-t2 leading-relaxed mb-3">"{r.text}"</p>
                  {r.responseText && (
                    <div className="p-2.5 rounded-xl bg-[var(--s3)] border border-[var(--b1)] mb-2">
                      <p className="text-[10px] font-bold text-t3 mb-1">{r.responseStatus === 'external_response_attested' ? 'External response attested by staff' : r.responseStatus === 'reconciliation_required' ? 'Legacy claim requires staff reconciliation' : 'Local response draft — not published'}</p>
                      <p className="text-xs text-t2">{r.responseText}</p>
                      {r.responseEvidenceReference && <p className="mt-1 text-[10px] text-t3">Recorded evidence reference: {r.responseEvidenceReference}</p>}
                    </div>
                  )}
                  {r.responseStatus === 'external_response_attested'
                    ? <span className="flex items-center gap-1 text-[10px] font-semibold text-t2"><CheckCircle2 className="w-3 h-3" /> Staff attestation recorded; CareCommand did not publish or provider-verify it</span>
                    : r.responseStatus === 'reconciliation_required'
                      ? <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3">
                        <p className="text-xs font-semibold text-amber-900">Fail-closed legacy state: this is not treated as responded and remains in needs-review.</p>
                        <input value={reconciliationReasons[r.id] ?? ''} onChange={event => setReconciliationReasons(current => ({ ...current, [r.id]: event.target.value }))} maxLength={500} className="w-full rounded-lg border border-amber-300 bg-white px-2 py-1.5 text-xs" placeholder="Reconciliation reason" />
                        <div className="flex flex-wrap gap-2">
                          <button type="button" disabled={respondingId === r.id || !r.responseText} onClick={() => reconcileReview(r.id, r.updatedAt, 'restore_as_draft')} className="rounded-lg border border-amber-400 px-2 py-1 text-[10px] font-semibold disabled:opacity-40">Restore as local draft</button>
                          <button type="button" disabled={respondingId === r.id} onClick={() => reconcileReview(r.id, r.updatedAt, 'mark_unresponded')} className="rounded-lg border border-amber-400 px-2 py-1 text-[10px] font-semibold disabled:opacity-40">Mark truthfully unresponded</button>
                        </div>
                      </div>
                    : <div className="space-y-2">
                      <label className="block text-[10px] font-bold text-t3">Local response draft
                        <textarea value={responseDrafts[r.id] ?? r.responseText ?? ''} onChange={event => setResponseDrafts(current => ({ ...current, [r.id]: event.target.value }))} rows={3} maxLength={4000} className="mt-1 w-full rounded-xl border border-[var(--b1)] bg-[var(--s2)] p-2 text-xs text-t1" placeholder="Write a response for staff review. Saving does not publish it." />
                      </label>
                      <button type="button" disabled={respondingId === r.id} onClick={() => saveResponseDraft(r.id, responseDrafts[r.id] ?? r.responseText ?? '', r.updatedAt)} className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo bg-[var(--indigo-soft)] px-3 py-1.5 rounded-lg hover:opacity-80 transition-colors disabled:opacity-40"><Sparkles className="w-3 h-3" /> {respondingId === r.id ? 'Saving…' : 'Save local draft'}</button>
                      {r.platform.trim().toLowerCase() === 'internal'
                        ? <p className="text-[10px] text-t3">Internal records cannot carry an external-provider response attestation.</p>
                        : <div className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] p-2.5 space-y-2">
                        <p className="text-[10px] font-bold text-t2">Record an already-published response</p>
                        <select aria-label={`External evidence kind for ${r.id}`} value={evidenceKinds[r.id] ?? 'provider_receipt'} onChange={event => setEvidenceKinds(current => ({ ...current, [r.id]: event.target.value as 'provider_receipt' | 'https_url' | 'external_reference' }))} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2 py-1.5 text-xs text-t1">
                          <option value="provider_receipt">Provider receipt</option>
                          <option value="https_url">HTTPS evidence URL</option>
                          <option value="external_reference">External reference</option>
                        </select>
                        <input aria-label={`External evidence reference for ${r.id}`} value={evidenceReferences[r.id] ?? ''} onChange={event => setEvidenceReferences(current => ({ ...current, [r.id]: event.target.value }))} maxLength={500} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2 py-1.5 text-xs text-t1" placeholder="External URL, provider receipt, or verification reference" />
                        <label className="flex items-start gap-2 text-[10px] text-t2">
                          <input type="checkbox" checked={externalAttestations[r.id] ?? false} onChange={event => setExternalAttestations(current => ({ ...current, [r.id]: event.target.checked }))} />
                          I personally verified this exact response is already visible on the named external platform. CareCommand will only record evidence and will not publish it.
                        </label>
                        <button type="button" disabled={respondingId === r.id || !(externalAttestations[r.id] && evidenceReferences[r.id]?.trim() && (responseDrafts[r.id] ?? r.responseText ?? '').trim())} onClick={() => recordExternalResponse(r.id, responseDrafts[r.id] ?? r.responseText ?? '', r.updatedAt)} className="rounded-lg border border-[var(--b1)] px-2 py-1 text-[10px] font-semibold text-t2 disabled:opacity-40">Record verified external response</button>
                      </div>}
                      {r.sentiment === 'negative' && <span className="inline-flex items-center gap-1 text-[10px] text-red-v"><AlertCircle className="h-3 w-3" /> Review before any external posting</span>}
                    </div>}
                </div>
              ))}
              {!reviewLoading && !reviewError && reviewRecords.length === 0 && <p className="text-xs text-t3">No review records exist in the current scope.</p>}
            </div>
          </BentoCard>
        </div>

        <div className="space-y-4">
          <BentoCard title="Reputation Cases" subtitle="Stored case fields and governed triage" headerRight={
          <span className={`badge ${reputationSource === 'live' ? 'badge-emerald' : reputationSource === 'error' ? 'badge-red' : 'badge-blue'}`}>{reputationSource === 'live' ? 'Live DB' : reputationSource === 'error' ? 'Unavailable' : 'Loading'}</span>
          }>
            <div className="space-y-3">
              {reputation.cases.map((item) => (
                <div key={item.id} className={`rounded-xl border border-[var(--b1)] p-3 ${item.staffComplaintDetected ? 'bg-[var(--red-soft)]' : 'bg-[var(--s2)]'}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-t1">{item.branch.name}</p>
                      <p className="text-[10px] text-t3 mt-0.5">{item.complaintCategory} · {item.workflowStatus}</p>
                    </div>
                    <span className="badge badge-red">{item.badReviewRisk}% risk</span>
                  </div>
                  <p className="text-xs text-t2 mt-2 leading-relaxed">{item.unresolvedComplaint}</p>
                  <p className="text-[11px] text-t3 mt-2">Stored public-trend label: {item.publicTrend} · stored NPS: {item.npsScore}{item.staffComplaintDetected ? ' · stored staff-complaint flag' : ''}</p>
                  <p className="text-[11px] text-indigo mt-2 font-semibold">Stored workflow note: {item.recoveryWorkflow}</p>
                  <div className="mt-2 p-2.5 rounded-lg bg-[var(--s3)] border border-[var(--b1)]">
                    <p className="text-[10px] font-bold text-t3 mb-1">Stored suggested reply · provenance not asserted</p>
                    <p className="text-xs text-t2">{item.suggestedReply}</p>
                  </div>
                  {!['resolved', 'dismissed'].includes(item.workflowStatus.toLowerCase()) && (
                    <div className="mt-2 space-y-2">
                      <label className="block text-[10px] font-bold text-t3">Triage reason
                        <input value={caseReasons[item.id] ?? ''} onChange={event => setCaseReasons(current => ({ ...current, [item.id]: event.target.value }))} maxLength={500} className="mt-1 w-full rounded-lg border border-[var(--b1)] bg-[var(--s3)] px-2 py-1.5 text-xs text-t1" placeholder="Evidence reviewed and reason for status" />
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {['open', 'new'].includes(item.workflowStatus.toLowerCase()) && <button type="button" disabled={caseBusy === item.id} onClick={() => triageCase(item, 'acknowledged')} className="rounded-lg border border-[var(--b1)] px-2 py-1 text-[10px] font-semibold text-t2 disabled:opacity-40">Acknowledge</button>}
                        {item.workflowStatus.toLowerCase() !== 'escalated' && <button type="button" disabled={caseBusy === item.id} onClick={() => triageCase(item, 'escalated')} className="rounded-lg border border-[var(--b1)] px-2 py-1 text-[10px] font-semibold text-red-v disabled:opacity-40">Escalate</button>}
                        <button type="button" disabled={caseBusy === item.id} onClick={() => triageCase(item, 'resolved')} className="rounded-lg bg-[var(--indigo-soft)] px-2 py-1 text-[10px] font-semibold text-indigo disabled:opacity-40">Resolve</button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
              {reputationSource === 'error' && <p className="text-xs text-red-700">Reputation cases are unavailable; an empty result is not inferred.</p>}
              {reputationSource === 'live' && reputation.cases.length === 0 && (
                <p className="text-xs text-t3">No reputation cases exist in the current scope.</p>
              )}
            </div>
          </BentoCard>

          <BentoCard title="Recorded Review Requests" subtitle="Governed delivery lifecycle · provider submission is not delivery; DELIVERED requires an authenticated callback">
            <div className="space-y-2.5">
              {reputation.reviewRequests.map((request) => (
                <div key={request.id} className="p-3 rounded-xl border border-[var(--b1)] bg-[var(--s2)]">
                  <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-t1">{request.requestType}</p>
                    <p className="text-[10px] text-t3 mt-0.5">{request.branch.name} · {request.channel.toLowerCase()} · {request.deliveryIntent?.state ?? request.status}</p>
                    <p className="text-[11px] text-t2 mt-2">{request.message}</p>
                    {request.deliveryIntent?.lastFailureCode && <p className="text-[10px] text-red-700 mt-1">Failure code: {request.deliveryIntent.lastFailureCode}</p>}
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-xs font-bold text-t1">{request.ratingReceived ? `${request.ratingReceived}★` : '—'}</p>
                    <p className="text-[10px] text-t3">{request.respondedAt
                      ? `Response timestamp ${new Date(request.respondedAt).toLocaleDateString()}`
                      : request.sentAt
                        ? `Confirmed delivered ${new Date(request.sentAt).toLocaleDateString()}`
                        : request.deliveryIntent?.submittedAt
                          ? `Provider-submitted ${new Date(request.deliveryIntent.submittedAt).toLocaleDateString()} · delivery unconfirmed`
                          : 'Not submitted'}</p>
                  </div>
                  </div>
                  {request.status === 'PENDING' && request.channel !== 'SMS' && (
                    <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-2 text-[10px] font-semibold text-amber-900">
                      Email delivery is not yet supported; use the approved manual workflow. No automated dispatch is available.
                    </p>
                  )}
                  {((request.status === 'PENDING' && request.channel === 'SMS') || request.deliveryIntent?.state === 'DLQ') && (
                    <div className="mt-3 space-y-2">
                      {request.status === 'PENDING' && <>
                        <label className="block text-[10px] font-bold text-t3" htmlFor={`request-reason-${request.id}`}>Delivery action reason</label>
                        <input id={`request-reason-${request.id}`} value={requestReasons[request.id] ?? ''} onChange={event => setRequestReasons(current => ({ ...current, [request.id]: event.target.value }))} maxLength={500} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s3)] px-2 py-1.5 text-xs" placeholder="Consent and destination reviewed" />
                      </>}
                      {request.deliveryIntent?.state === 'DLQ' && <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-2">
                        <p className="text-[10px] text-amber-900">Ambiguous provider outcomes are never resent automatically. Only documented confirmation that nothing was sent can authorize one bounded retry.</p>
                        <select aria-label={`Verified provider outcome for ${request.id}`} value={deliveryDispositions[request.id] ?? 'outcome_unknown'} onChange={event => setDeliveryDispositions(current => ({ ...current, [request.id]: event.target.value as 'confirmed_not_sent' | 'confirmed_sent' | 'outcome_unknown' }))} className="w-full rounded-lg border border-amber-300 bg-white px-2 py-1.5 text-xs">
                          <option value="outcome_unknown">Outcome remains unknown — close without resend</option>
                          <option value="confirmed_sent">Provider confirms submitted — close without resend</option>
                          <option value="confirmed_not_sent">Provider confirms not sent — authorize bounded retry</option>
                        </select>
                        <input aria-label={`Provider evidence reference for ${request.id}`} value={deliveryEvidence[request.id] ?? ''} onChange={event => setDeliveryEvidence(current => ({ ...current, [request.id]: event.target.value }))} className="w-full rounded-lg border border-amber-300 bg-white px-2 py-1.5 text-xs" placeholder="provider:REFERENCE123" />
                        <label className="flex items-start gap-2 text-[10px] text-amber-900"><input type="checkbox" checked={deliveryAttestations[request.id] ?? false} onChange={event => setDeliveryAttestations(current => ({ ...current, [request.id]: event.target.checked }))} />I checked the provider record identified above and attest this disposition is accurate.</label>
                      </div>}
                      <button type="button" disabled={requestBusy === request.id} onClick={() => mutateReviewRequest(request, request.status === 'PENDING' ? 'dispatch' : 'disposition')} className="rounded-lg bg-[var(--indigo-soft)] px-3 py-1.5 text-xs font-semibold text-indigo disabled:opacity-40">
                        {requestBusy === request.id ? 'Working…' : request.status === 'PENDING' ? 'Queue SMS review request' : 'Record verified disposition'}
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {reputationSource === 'error' && <p className="text-xs text-red-700">Review requests are unavailable; an empty result is not inferred.</p>}
              {reputationSource === 'live' && reputation.reviewRequests.length === 0 && (
                <p className="text-xs text-t3">No live review requests yet.</p>
              )}
            </div>
          </BentoCard>

          <BentoCard title="Rating Distribution" subtitle="Loaded review records">
            <div className="space-y-2.5">
              {ratingDist.map(({ star, count }) => (
                <div key={star} className="flex items-center gap-2">
                  <div className="flex items-center gap-0.5 w-16 shrink-0">
                    {[...Array(star)].map((_, i) => <Star key={i} className="w-2.5 h-2.5 fill-amber-400 text-amber-400" />)}
                  </div>
                  <div className="flex-1"><ProgressBar value={count} max={reviewRecords.length} color={star >= 4 ? 'emerald' : star === 3 ? 'amber' : 'red'} /></div>
                  <span className="text-xs font-bold text-t2 w-4 text-right shrink-0">{count}</span>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Branch Reputation" subtitle="Avg rating by location">
            <div className="space-y-2.5">
              {branchOptions.map((b) => {
                const br = reviewRecords.filter(r => r.branchId === b.id);
                const avg = br.length > 0 ? (br.reduce((s, r) => s + r.rating, 0) / br.length).toFixed(1) : 'N/A';
                const score = parseFloat(avg);
                return (
                  <div key={b.id} className="flex items-center justify-between gap-3 p-3 rounded-xl border border-[var(--b1)] hover:bg-[var(--s3)] transition-colors">
                    <div>
                      <p className="text-xs font-bold text-t1">{b.name}</p>
                      <p className="text-[10px] text-t3">{br.length} reviews</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                      <span className={`text-sm font-bold ${score >= 4.5 ? 'text-emerald-v' : score >= 4 ? 'text-amber-v' : 'text-red-v'}`}>{avg}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </BentoCard>

          <BentoCard title="Provider Rating Records" subtitle="Stored provider fields; no cross-platform attribution asserted">
            <div className="space-y-2.5">
              {providerRecords.filter(doc => doc.rating !== null).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)).slice(0, 5).map((doc) => (
                <div key={doc.id} className="flex items-center justify-between gap-3">
                  <p className="text-xs font-semibold text-t1 truncate">{doc.name}</p>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Star className="w-3 h-3 fill-amber-400 text-amber-400" />
                    <span className="text-xs font-bold text-t1">{doc.rating}</span>
                    <span className="text-[10px] text-t3">({doc.reviewCount})</span>
                  </div>
                </div>
              ))}
              {providerRecords.every(doc => doc.rating === null) && <p className="text-xs text-t3">Provider-attributed ratings are unavailable because no governed attribution source is connected.</p>}
            </div>
          </BentoCard>

        </div>
      </div>
    </div>
  );
}
