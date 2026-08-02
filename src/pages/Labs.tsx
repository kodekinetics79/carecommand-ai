import { useEffect, useRef, useState } from 'react';
import { FileText, Clock, CheckCircle2, Archive, AlertCircle, LoaderCircle } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import { useApiResource } from '../hooks/useApiResource';
import { apiRequest } from '../lib/api';
import { mapPartnerReport, type ApiPartnerReport } from '../lib/apiAdapters';

const statusConfig: Record<string, { label: string; color: string; bg: string; icon: React.ReactNode }> = {
  'legacy-quarantined': { label: 'Legacy reconciliation required', color: 'text-red-v', bg: 'badge badge-red', icon: <AlertCircle className="w-3 h-3" /> },
  'ordered':         { label: 'Request recorded', color: 'text-blue-v',    bg: 'badge badge-blue',    icon: <Clock className="w-3 h-3" /> },
  'sample-collected':{ label: 'Collection reported', color: 'text-violet-v',  bg: 'badge badge-violet',  icon: <FileText className="w-3 h-3" /> },
  'pending-result':  { label: 'Awaiting source report', color: 'text-amber-v', bg: 'badge badge-amber', icon: <Clock className="w-3 h-3" /> },
  'result-received': { label: 'Document received', color: 'text-emerald-v', bg: 'badge badge-emerald', icon: <CheckCircle2 className="w-3 h-3" /> },
  'doctor-reviewed': { label: 'Review attested', color: 'text-t2', bg: 'badge badge-blue', icon: <Archive className="w-3 h-3" /> },
};

export default function Labs() {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [sourceAttested, setSourceAttested] = useState(false);
  const [reconcilingId, setReconcilingId] = useState<string | null>(null);
  const [reconciliationAttested, setReconciliationAttested] = useState(false);
  const [reconciliationUrgency, setReconciliationUrgency] = useState<'routine' | 'urgent' | 'stat'>('routine');
  const [reconciliationReason, setReconciliationReason] = useState<'source_record_verified' | 'partner_confirmed' | 'administrative_correction'>('source_record_verified');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstDialogControlRef = useRef<HTMLInputElement | null>(null);
  const dialogErrorRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);
  const { data: reportRecords, source, loading, error, reload, metadata, hasMore, loadingMore, loadMore } = useApiResource<ApiPartnerReport, ReturnType<typeof mapPartnerReport>>('/v1/partner-reports?limit=100', [], mapPartnerReport);
  const loadError = error;
  const canRenderData = !loading && (!loadError || source === 'live');
  const totals = metadata?.totals as { all?: number; open?: number; urgent?: number; received?: number; reviewed?: number } | undefined;
  const capabilities = metadata?.capabilities as { canReview?: boolean; canReconcileLegacy?: boolean; reviewIsFinal?: boolean; reviewRequiresSourceDocumentAttestation?: boolean } | undefined;
  const totalCount = totals?.all ?? reportRecords.length;
  const openCount = totals?.open ?? reportRecords.filter(order => order.status !== 'doctor-reviewed').length;
  const urgentCount = totals?.urgent ?? reportRecords.filter(order => order.urgency === 'urgent' || order.urgency === 'stat').length;
  const receivedCount = totals?.received ?? reportRecords.filter(order => order.status === 'result-received').length;
  const reviewedCount = totals?.reviewed ?? reportRecords.filter(order => order.status === 'doctor-reviewed').length;
  const canReview = capabilities?.canReview === true;
  const canReconcileLegacy = capabilities?.canReconcileLegacy === true;
  const activeDialogId = confirmingId ?? reconcilingId;
  const activeReport = activeDialogId ? reportRecords.find(report => report.id === activeDialogId) : undefined;
  const actionNotes = [
    urgentCount > 0 ? { title: `${urgentCount} high-priority report${urgentCount === 1 ? '' : 's'} need routing`, desc: 'Priority is staff-recorded workflow metadata, not a clinical interpretation.', urgency: 'high' } : null,
    receivedCount > 0 ? { title: `${receivedCount} document${receivedCount === 1 ? '' : 's'} recorded as received`, desc: 'An authorized clinician may attest review after checking the source document.', urgency: 'medium' } : null,
    openCount > 0 ? { title: `${openCount} open report${openCount === 1 ? '' : 's'} in the workflow`, desc: 'Monitor pending documents and follow up with the responsible provider.', urgency: 'medium' } : null,
  ].filter((note): note is { title: string; desc: string; urgency: string } => note !== null);

  function closeDialog() {
    setConfirmingId(null);
    setReconcilingId(null);
    setSourceAttested(false);
    setReconciliationAttested(false);
    window.setTimeout(() => returnFocusRef.current?.focus(), 0);
  }

  useEffect(() => {
    if (!activeDialogId) return;
    firstDialogControlRef.current?.focus();
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && busyId === null) {
        event.preventDefault();
        closeDialog();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [activeDialogId, busyId]);

  useEffect(() => {
    if (activeDialogId && mutationError) dialogErrorRef.current?.focus();
  }, [activeDialogId, mutationError]);

  async function markReviewed(orderId: string, summary?: string) {
    setBusyId(orderId);
    setMutationError(null);
    setSuccessMessage(null);
    try {
      const record = reportRecords.find(report => report.id === orderId);
      if (!record) throw new Error('Report is no longer in the loaded list. Reload and try again.');
      await apiRequest(`/v1/partner-reports/${orderId}/review`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'doctor-reviewed', summary, expectedUpdatedAt: record.updatedAt,
          attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true },
        }),
      });
      await reload();
      setSuccessMessage('Review attestation saved. The reviewed record is now final.');
      closeDialog();
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The review was not saved. Reload and try again.');
    } finally {
      setBusyId(null);
    }
  }

  async function reconcileLegacy(orderId: string) {
    setBusyId(orderId);
    setMutationError(null);
    setSuccessMessage(null);
    try {
      const record = reportRecords.find(report => report.id === orderId);
      if (!record) throw new Error('Report is no longer in the loaded list. Reload and try again.');
      await apiRequest(`/v1/partner-reports/${orderId}/reconcile-legacy`, {
        method: 'POST',
        body: JSON.stringify({
          status: 'ordered', urgency: reconciliationUrgency, expectedUpdatedAt: record.updatedAt,
          evidence: { sourceRecordChecked: true, reasonCode: reconciliationReason },
        }),
      });
      await reload();
      setSuccessMessage('Legacy record reconciled from verified source evidence and returned to the ordered workflow.');
      closeDialog();
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'The reconciliation was not saved. Reload and try again.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
    <div
      inert={activeDialogId ? true : undefined}
      aria-hidden={activeDialogId ? true : undefined}
      className={`space-y-6 pb-8 ${activeDialogId ? 'pointer-events-none select-none' : ''}`}
    >
      <PageHeader
        title="Documents & Partner Reports"
        subtitle="Registered document/report metadata and review attestations. This module is not a laboratory result system or EHR."
        badge={loadError ? 'Live Data Error' : `${urgentCount} High priority · ${source === 'live' ? 'Live DB' : 'Loading'}`}
        badgeColor="red"
      />

      {loadError && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Partner report data could not be loaded from the live API: {loadError}
        </div>
      )}
      {loading && !loadError && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3 text-sm text-t2">
          <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading document and partner-report records…
        </div>
      )}
      {mutationError && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Change was not saved: {mutationError}
        </div>
      )}
      {successMessage && <div role="status" aria-live="polite" className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{successMessage}</div>}

      {canRenderData && <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Open Reports" value={openCount} subtitle="Not in final reviewed state" icon={<FileText className="w-4 h-4" />} accent="blue" />
        <StatCard title="Priority Routing" value={urgentCount} subtitle="Staff-recorded priority" icon={<AlertCircle className="w-4 h-4" />} accent="red" />
        <StatCard title="Documents Received" value={receivedCount} subtitle="Awaiting review attestation" icon={<CheckCircle2 className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Reviewed Records" value={reviewedCount} subtitle="All matching records" icon={<Archive className="w-4 h-4" />} accent="amber" />
      </div>}

      {canRenderData && <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        {/* Document tracker */}
        <BentoCard title="Partner Report Tracker" subtitle={`Showing ${reportRecords.length} of ${totalCount} records · stable cursor feed`}>
          <div className="space-y-2.5">
            {reportRecords.map((order) => {
              const sc = statusConfig[order.status] ?? { label: 'Unknown status', color: 'text-t3', bg: 'badge badge-blue', icon: <Clock className="w-3 h-3" /> };
              const isUrgent = order.urgency === 'urgent' || order.urgency === 'stat';
              return (
                <div key={order.id} className="space-y-2.5">
                <div className={`p-4 rounded-2xl border transition-all hover:bg-[var(--s3)] ${
                  isUrgent ? 'border-[var(--b2)] bg-[var(--red-soft)]' :
                  order.status === 'result-received' ? 'border-[var(--b1)] bg-[var(--emerald-soft)]' :
                  'border-[var(--b1)]'
                }`}>
                  <div className="flex items-start justify-between gap-3 mb-1.5">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-bold text-t1">{order.testName}</p>
                        {isUrgent && <span className="badge badge-red">High routing priority</span>}
                      </div>
                      <p className="text-[11px] text-t3 mt-0.5">{order.patientName ?? 'No patient linked'} · {order.branchName ?? 'Branch unavailable'} · {order.lab}</p>
                    </div>
                    <span className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${sc.bg}`}>
                      {sc.icon}{sc.label}
                    </span>
                  </div>

                  {order.resultSummary && (
                    <div className="mt-2 p-2.5 rounded-xl bg-[var(--s3)] border border-[var(--b1)]">
                      <p className="text-[10px] font-bold text-t3 mb-0.5">Internal note</p>
                      <p className="text-[11px] text-t2">{order.resultSummary}</p>
                    </div>
                  )}
                  {order.reviewedAt && (
                    <p className="mt-2 text-[10px] text-t3">Reviewed by {order.reviewedBy ?? 'former/unavailable reviewer'} · {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: order.branchTimezone }).format(new Date(order.reviewedAt))} ({order.branchTimezone})</p>
                  )}

                  <div className="flex items-center justify-between gap-3 mt-2">
                    <p className="text-[10px] text-t3">Provider reference: {order.doctorName ?? 'Not recorded'}</p>
                    <div className="flex items-center gap-2">
                      {order.status === 'result-received' && (
                        canReview && order.reviewEligible ? <button
                          type="button"
                          disabled={busyId === order.id}
                          onClick={(event) => { returnFocusRef.current = event.currentTarget; setReconcilingId(null); setConfirmingId(order.id); setSourceAttested(false); setMutationError(null); setSuccessMessage(null); }}
                          className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo bg-[var(--indigo-soft)] px-2.5 py-1 rounded-lg hover:bg-[var(--s3)] transition-colors disabled:opacity-60"
                        ><CheckCircle2 className="w-3 h-3" /> Attest review</button>
                        : <span className="text-[10px] font-semibold text-t3">Read-only · clinical review permission required</span>
                      )}
                      {order.status === 'legacy-quarantined' && (
                        canReconcileLegacy ? <button
                          type="button"
                          disabled={busyId === order.id}
                          onClick={(event) => { returnFocusRef.current = event.currentTarget; setConfirmingId(null); setReconcilingId(order.id); setReconciliationAttested(false); setMutationError(null); setSuccessMessage(null); }}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--red-soft)] px-2.5 py-1 text-[10px] font-semibold text-red-v hover:bg-[var(--s3)] disabled:opacity-60"
                        ><AlertCircle className="w-3 h-3" /> Reconcile legacy evidence</button>
                        : <span className="text-[10px] font-semibold text-t3">Read-only · owner/admin reconciliation required</span>
                      )}
                    </div>
                  </div>
                </div>
                </div>
              );
            })}
          </div>
          {hasMore && (
            <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="mt-4 w-full rounded-xl border border-[var(--b1)] px-4 py-2 text-xs font-bold text-indigo hover:bg-[var(--s3)] disabled:opacity-50">
              {loadingMore ? 'Loading more reports…' : 'Load more reports'}
            </button>
          )}
        </BentoCard>

        {/* Right sidebar */}
        <div className="space-y-4">
          <BentoCard title="Workflow Notes" subtitle="Counts derived from all matching database records">
            <div className="space-y-3">
              {actionNotes.length === 0 && <p className="text-xs text-t3">No live report actions require attention.</p>}
              {actionNotes.map((note) => (
                <div key={note.title} className={`p-3.5 rounded-xl border transition-all ${note.urgency === 'high' ? 'border-[var(--b2)] bg-[var(--red-soft)]' : 'border-[var(--b1)] bg-[var(--amber-soft)]'}`}>
                  <p className="text-xs font-bold text-t1 mb-1 leading-tight">{note.title}</p>
                  <p className="text-[11px] text-t3 mb-2">{note.desc}</p>
                </div>
              ))}
            </div>
          </BentoCard>

          {/* Status breakdown */}
          <BentoCard title="Status Breakdown" subtitle="Loaded page by stage">
            <div className="space-y-2">
              {(['legacy-quarantined', 'ordered', 'sample-collected', 'pending-result', 'result-received', 'doctor-reviewed'] as const).map((status) => {
                const count = reportRecords.filter(o => o.status === status).length;
                const sc = statusConfig[status];
                return (
                  <div key={status} className="flex items-center justify-between gap-3 p-2.5 rounded-xl border border-[var(--b1)] hover:bg-[var(--s3)] transition-colors">
                    <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${sc.color}`}>
                      {sc.icon}{sc.label}
                    </span>
                    <span className="text-sm font-bold text-t1">{count}</span>
                  </div>
                );
              })}
            </div>
            {reportRecords.length === 0 && <p className="text-xs text-t3 mt-3">No live partner reports returned for this clinic.</p>}
            {typeof metadata?.nextCursor === 'string' && <p className="text-xs text-t3 mt-3">Additional records exist beyond this bounded view; headline totals include them.</p>}
          </BentoCard>

          <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-5 text-center">
            <FileText className="w-6 h-6 text-t3 mx-auto mb-2" />
            <p className="text-xs font-semibold text-t2 mb-1">Document upload unavailable</p>
            <p className="text-[11px] text-t3">No object-storage upload workflow is configured on this page. Register only truthful report metadata through an approved intake or integration workflow.</p>
          </div>
        </div>
      </div>}
    </div>
    {confirmingId && activeReport && (
      <div
        data-testid="clinical-dialog-backdrop"
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        onMouseDown={() => { if (busyId === null) closeDialog(); }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={`review-title-${activeReport.id}`}
          aria-describedby={`review-description-${activeReport.id}`}
          onMouseDown={event => event.stopPropagation()}
          className="w-full max-w-lg rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 shadow-2xl"
        >
          <h3 id={`review-title-${activeReport.id}`} className="text-sm font-bold text-slate-900">Final review attestation</h3>
          <p id={`review-description-${activeReport.id}`} className="mt-1 text-xs text-slate-700">This action is irreversible. It records your identity and freezes the reviewed report evidence.</p>
          {mutationError && (
            <div ref={dialogErrorRef} tabIndex={-1} role="alert" aria-live="assertive" className="mt-3 rounded-lg border border-red-300 bg-red-100 px-3 py-2 text-xs font-semibold text-red-800">
              Review was not saved: {mutationError}
            </div>
          )}
          <label className="mt-3 flex items-start gap-2 text-xs font-semibold text-slate-800">
            <input ref={firstDialogControlRef} type="checkbox" checked={sourceAttested} onChange={event => setSourceAttested(event.target.checked)} className="mt-0.5" />
            <span>I attest that I opened and reviewed the source document and understand this review record becomes final.</span>
          </label>
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={!sourceAttested || busyId === activeReport.id} onClick={() => void markReviewed(activeReport.id, activeReport.resultSummary)} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">
              {busyId === activeReport.id ? 'Saving attestation…' : 'Confirm final review'}
            </button>
            <button type="button" disabled={busyId === activeReport.id} onClick={closeDialog} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-40">Cancel</button>
          </div>
        </div>
      </div>
    )}
    {reconcilingId && activeReport && (
      <div
        data-testid="clinical-dialog-backdrop"
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        onMouseDown={() => { if (busyId === null) closeDialog(); }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={`reconcile-title-${activeReport.id}`}
          aria-describedby={`reconcile-description-${activeReport.id}`}
          onMouseDown={event => event.stopPropagation()}
          className="w-full max-w-lg rounded-2xl border-2 border-red-300 bg-red-50 p-5 shadow-2xl"
        >
          <h3 id={`reconcile-title-${activeReport.id}`} className="text-sm font-bold text-slate-900">Reconcile quarantined legacy evidence</h3>
          <p id={`reconcile-description-${activeReport.id}`} className="mt-1 text-xs text-slate-700">Use the original source record. This administrative action is audited and must not infer missing clinical meaning.</p>
          {mutationError && (
            <div ref={dialogErrorRef} tabIndex={-1} role="alert" aria-live="assertive" className="mt-3 rounded-lg border border-red-300 bg-red-100 px-3 py-2 text-xs font-semibold text-red-800">
              Reconciliation was not saved: {mutationError}
            </div>
          )}
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-800">Verified urgency
              <select value={reconciliationUrgency} onChange={event => setReconciliationUrgency(event.target.value as typeof reconciliationUrgency)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                <option value="routine">Routine</option><option value="urgent">Urgent</option><option value="stat">Stat</option>
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-800">Evidence reason
              <select value={reconciliationReason} onChange={event => setReconciliationReason(event.target.value as typeof reconciliationReason)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                <option value="source_record_verified">Source record verified</option><option value="partner_confirmed">Partner confirmed</option><option value="administrative_correction">Administrative correction</option>
              </select>
            </label>
          </div>
          <label className="mt-3 flex items-start gap-2 text-xs font-semibold text-slate-800">
            <input ref={firstDialogControlRef} type="checkbox" checked={reconciliationAttested} onChange={event => setReconciliationAttested(event.target.checked)} className="mt-0.5" />
            <span>I checked the original source record and confirm the selected workflow metadata is supported by that evidence.</span>
          </label>
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={!reconciliationAttested || busyId === activeReport.id} onClick={() => void reconcileLegacy(activeReport.id)} className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">
              {busyId === activeReport.id ? 'Saving reconciliation…' : 'Confirm audited reconciliation'}
            </button>
            <button type="button" disabled={busyId === activeReport.id} onClick={closeDialog} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-40">Cancel</button>
          </div>
        </div>
      </div>
    )}
    </>
  );
}
