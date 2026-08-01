import { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardList, Loader2, CheckCircle2, AlertCircle, Copy, Check, RefreshCw, FileText, Send, XCircle } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import { ApiError, apiRequest } from '../lib/api';
import { mapPatient, type ApiPatient } from '../lib/apiAdapters';
import {
  intakeApi, INTAKE_STATUS_META, SECTION_LABEL,
  type IntakeGapDisposition, type IntakePacket, type IntakePacketDetail,
  type IntakeReviewAction, type IntakeReviewOverride, type IntakeReviewOverrideReasonCode,
} from '../lib/intake';

type SecureLinkReceipt = { link: string; revision: number; purpose: 'new' | 'reopen' | 'resend' };

const MODAL_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

function useAccessibleModal(onClose: () => void, escapeDisabled = false) {
  const modalRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const disabledRef = useRef(escapeDisabled);
  useEffect(() => {
    closeRef.current = onClose;
    disabledRef.current = escapeDisabled;
  }, [onClose, escapeDisabled]);
  useEffect(() => {
    const restoreTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const modal = modalRef.current;
    const focusable = () => modal ? Array.from(modal.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE)).filter(element => element.tabIndex !== -1) : [];
    (modal?.querySelector<HTMLElement>('[data-autofocus]') ?? focusable()[0] ?? modal)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!disabledRef.current) { event.preventDefault(); closeRef.current(); }
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) { event.preventDefault(); modal?.focus(); return; }
      const first = items[0]; const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      restoreTarget?.focus();
    };
  }, []);
  return modalRef;
}

export default function IntakeQueue() {
  const [packets, setPackets] = useState<IntakePacket[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [tab, setTab] = useState<'queue' | 'all'>('queue');
  // Originate a new intake for a patient (createPacket) directly from the queue.
  const [patients, setPatients] = useState<ReturnType<typeof mapPatient>[]>([]);
  const [originatePatientId, setOriginatePatientId] = useState('');
  const [originating, setOriginating] = useState(false);
  const [originateNotice, setOriginateNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [secureLink, setSecureLink] = useState<SecureLinkReceipt | null>(null);

  const reload = useCallback(async () => {
    try {
      const rows = tab === 'queue' ? await intakeApi.queue() : await intakeApi.listPackets();
      setPackets(rows);
      setSelectedId(prev => (prev && rows.some(r => r.intakePacketId === prev) ? prev : rows[0]?.intakePacketId ?? ''));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load intake packets');
    } finally {
      setLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    let active = true;
    void (async () => {
      setLoading(true);
      try {
        const rows = tab === 'queue' ? await intakeApi.queue() : await intakeApi.listPackets();
        if (!active) return;
        setPackets(rows);
        setSelectedId(prev => (prev && rows.some(r => r.intakePacketId === prev) ? prev : rows[0]?.intakePacketId ?? ''));
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : 'Failed to load intake packets');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [tab]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await apiRequest<{ data: ApiPatient[] } | ApiPatient[]>('/v1/patients?limit=200');
        const rows = Array.isArray(res) ? res : res.data;
        if (active) setPatients(rows.map(mapPatient));
      } catch { /* patient list is optional for the queue */ }
    })();
    return () => { active = false; };
  }, []);

  async function originateIntake() {
    if (!originatePatientId) return;
    setOriginating(true);
    setOriginateNotice(null);
    try {
      const packet = await intakeApi.createPacket({ patientId: originatePatientId, source: 'staff' });
      const link = packet.publicUrl || (packet.publicToken ? `/intake/${packet.publicToken}` : null);
      if (link) setSecureLink({ link, revision: packet.revision, purpose: 'new' });
      setOriginateNotice({ kind: 'ok', text: link ? 'Intake link created. Use the secure handoff dialog to copy it.' : 'Intake packet created.' });
      setOriginatePatientId('');
      await reload();
      if (packet.intakePacketId) { setTab('all'); setSelectedId(packet.intakePacketId); }
    } catch (e) {
      setOriginateNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to create intake' });
    } finally {
      setOriginating(false);
    }
  }

  return (
    <div className="space-y-6 pb-8">
      <PageHeader title="Patient Intake" subtitle="Pre-visit intake packets, consent capture, and the staff review queue." badge="New" badgeColor="violet" />
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex items-center gap-1 bg-[var(--s2)] border border-[var(--b1)] p-1 rounded-xl w-max">
          {(['queue', 'all'] as const).map(t => (
            <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${tab === t ? 'bg-[var(--indigo)] text-white' : 'text-t3 hover:text-t1'}`}>{t === 'queue' ? 'Review queue' : 'All packets'}</button>
          ))}
        </div>
        {/* Originate a new intake for a patient (createPacket). */}
        <div className="flex items-center gap-2 bg-[var(--s2)] border border-[var(--b1)] p-1 rounded-xl">
          <select aria-label="Patient for new intake" value={originatePatientId} onChange={e => setOriginatePatientId(e.target.value)} className="px-2.5 py-1.5 rounded-lg bg-transparent text-xs text-t1 outline-none max-w-[200px]">
            <option value="">Send intake to…</option>
            {patients.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button type="button" disabled={!originatePatientId || originating} onClick={() => void originateIntake()} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-40">
            <Send className="w-3.5 h-3.5" /> {originating ? 'Sending…' : 'Send intake'}
          </button>
        </div>
      </div>
      {originateNotice && <p role={originateNotice.kind === 'error' ? 'alert' : 'status'} aria-live="polite" className={`text-xs font-semibold ${originateNotice.kind === 'ok' ? 'text-emerald-v' : 'text-red-v'}`}>{originateNotice.text}</p>}
      {error && <p role="alert" className="text-sm text-red-v">{error}</p>}
      {loading ? (
        <div className="cc-card p-10 text-center text-sm text-t3" role="status" aria-live="polite"><Loader2 aria-hidden="true" className="inline w-5 h-5 animate-spin" /> <span className="sr-only">Loading intake queue…</span></div>
      ) : (
        <div className="grid lg:grid-cols-[320px_1fr] gap-5">
          <div className="cc-card p-3 space-y-1.5 h-max">
            {packets.length === 0 && <p className="px-1 py-3 text-xs text-t3">No intake packets {tab === 'queue' ? 'awaiting review' : 'yet'}.</p>}
            {packets.map(p => {
              const meta = INTAKE_STATUS_META[p.status] ?? { label: p.status, badge: 'badge-blue' };
              return (
                <button key={p.intakePacketId} type="button" onClick={() => setSelectedId(p.intakePacketId)} className={`w-full rounded-lg px-2.5 py-2 text-left transition-colors ${selectedId === p.intakePacketId ? 'bg-[var(--s2)] text-t1' : 'text-t2 hover:bg-[var(--s2)]'}`}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold truncate">{p.appointmentId ? 'Appointment intake' : p.patientId ? 'Patient intake' : 'Lead intake'}</span>
                    <span className={`badge ${meta.badge} shrink-0`}>{meta.label}</span>
                  </span>
                  <span className="text-[10px] text-t3">{p.source} · readiness {p.readinessScore}%</span>
                </button>
              );
            })}
          </div>
          <div>{selectedId ? <PacketDetail key={selectedId} id={selectedId} onChanged={reload} onSecureLink={setSecureLink} /> : <div className="cc-card p-10 text-center text-sm text-t3">Select an intake packet.</div>}</div>
        </div>
      )}
      {secureLink && <SecureLinkModal receipt={secureLink} onClose={() => setSecureLink(null)} />}
    </div>
  );
}

function PacketDetail({ id, onChanged, onSecureLink }: { id: string; onChanged: () => void; onSecureLink: (receipt: SecureLinkReceipt) => void }) {
  const [packet, setPacket] = useState<IntakePacketDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reviewAction, setReviewAction] = useState<IntakeReviewAction | null>(null);
  const [reopenOpen, setReopenOpen] = useState(false);

  const load = useCallback(async () => { try { setPacket(await intakeApi.getPacket(id)); } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load'); } }, [id]);
  useEffect(() => { let a = true; void (async () => { try { const p = await intakeApi.getPacket(id); if (a) setPacket(p); } catch (e) { if (a) setError(e instanceof Error ? e.message : 'Failed'); } })(); return () => { a = false; }; }, [id]);

  async function run(fn: () => Promise<void>) {
    setBusy(true); setError(null); setNotice(null);
    try { await fn(); }
    catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed');
      if (e instanceof ApiError && e.status === 409) await load();
    } finally { setBusy(false); }
  }

  if (error && !packet) return <div className="cc-card p-5 text-sm text-red-v">{error}</div>;
  if (!packet) return <div className="cc-card p-10 text-center text-sm text-t3" role="status" aria-live="polite"><Loader2 aria-hidden="true" className="inline w-5 h-5 animate-spin" /> <span className="sr-only">Loading intake packet…</span></div>;
  const meta = INTAKE_STATUS_META[packet.status] ?? { label: packet.status, badge: 'badge-blue' };

  return (
    <div className="space-y-5">
      <div className="cc-card p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-t1 flex items-center gap-2"><ClipboardList className="w-4 h-4 text-indigo" /> Intake packet</h3>
          <span className={`badge ${meta.badge}`}>{meta.label}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-t3">
          <span>Revision {packet.revision}</span>
          <span>Source: {packet.source}</span>
          <span>Readiness: <span className="text-t2 font-semibold">{packet.readinessScore}%</span></span>
          {packet.submittedAt && <span>Submitted {new Date(packet.submittedAt).toLocaleDateString()}</span>}
          {packet.setupRequired && <span className="text-amber-v inline-flex items-center gap-1"><AlertCircle className="w-3 h-3" /> Document upload needs object storage</span>}
        </div>
        {notice && <p role="status" aria-live="polite" className="text-[11px] text-emerald-v">{notice}</p>}
        {error && <p role="alert" aria-live="assertive" className="text-[11px] text-red-v">{error}</p>}
        {packet.secureLinkReissueRequired && <p role="alert" className="rounded-lg border border-amber-300/40 bg-amber-50/10 px-3 py-2 text-[11px] text-amber-v">A prior migration invalidated this correction link. Generate a replacement link before telling the patient it was sent.</p>}
        {packet.publicStatusLinkLost && <p role="status" className="rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-[11px] text-t2">The historical public status link could not be recovered. The revision history is preserved; reopen it only if the patient needs a new secure link.</p>}
        <div className="flex flex-wrap gap-2">
          {packet.allowedActions.includes('approve') && (
            <button type="button" disabled={busy} onClick={() => setReviewAction('approve')} className="inline-flex items-center gap-1.5 rounded-lg bg-indigo px-2.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"><CheckCircle2 className="w-3.5 h-3.5" /> Review for approval</button>
          )}
          {packet.allowedActions.includes('mark_needs_review') && (
            <button type="button" disabled={busy} onClick={() => setReviewAction('needs_review')} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[11px] font-semibold text-t2 hover:bg-[var(--s2)] disabled:opacity-50"><AlertCircle className="w-3.5 h-3.5" /> Record gaps</button>
          )}
          {packet.allowedActions.includes('reject') && (
            <button type="button" disabled={busy} onClick={() => setReviewAction('reject')} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[11px] font-semibold text-red-v hover:bg-[var(--s2)] disabled:opacity-50"><XCircle className="w-3.5 h-3.5" /> Deny revision</button>
          )}
          {packet.allowedActions.includes('resend') && (
            <button type="button" disabled={busy} onClick={() => run(async () => { const r = await intakeApi.resend(id); onSecureLink({ link: r.publicUrl || `/intake/${r.publicToken}`, revision: packet.revision, purpose: 'resend' }); setNotice('Replacement link generated for secure handoff.'); await load(); })} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[11px] font-semibold text-t2 hover:bg-[var(--s2)] disabled:opacity-50"><RefreshCw className="w-3.5 h-3.5" /> Replace link</button>
          )}
          {packet.allowedActions.includes('reopen') && (
            <button type="button" disabled={busy} onClick={() => setReopenOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[11px] font-semibold text-t2 hover:bg-[var(--s2)] disabled:opacity-50"><RefreshCw className="w-3.5 h-3.5" /> Reopen for correction</button>
          )}
        </div>
      </div>

      <div className="cc-card p-5">
        <h4 className="text-sm font-bold text-t1 mb-3 flex items-center gap-2"><FileText className="w-4 h-4 text-indigo" /> Sections</h4>
        <div className="space-y-1.5">
          {packet.sections.map(s => {
            const done = s.status === 'completed';
            return (
              <div key={s.sectionType} className="flex items-center justify-between rounded-lg border border-[var(--b1)] px-3 py-2 text-xs">
                <span className="text-t2">{SECTION_LABEL[s.sectionType] ?? s.sectionType}</span>
                <span className={`badge ${done ? 'badge-emerald' : s.status === 'needs_review' ? 'badge-amber' : 'badge-blue'}`}>{s.status.replace('_', ' ')}</span>
              </div>
            );
          })}
        </div>
        {packet.consentRecords.length > 0 && (
          <div className="mt-3 pt-3 border-t border-[var(--b1)]">
            <p className="text-[11px] font-bold uppercase tracking-wide text-t3 mb-1.5">Consent captured</p>
            <div className="flex flex-wrap gap-1.5">
              {packet.consentRecords.map((c, i) => <span key={i} className={`badge ${c.status === 'accepted' ? 'badge-emerald' : 'badge-red'}`}>{c.consentType.replace(/_/g, ' ')}: {c.status}</span>)}
            </div>
          </div>
        )}
      </div>

      {reviewAction && (
        <ReviewDecisionModal packet={packet} action={reviewAction} busy={busy} onClose={() => setReviewAction(null)} onConfirm={override => run(async () => {
          await intakeApi.review(id, reviewAction, packet.updatedAt, override);
          setReviewAction(null);
          setNotice(reviewAction === 'approve' ? 'Packet approved with server-recorded review evidence.' : reviewAction === 'reject' ? 'Packet revision denied.' : 'Packet marked for review.');
          await load(); onChanged();
        })} />
      )}
      {reopenOpen && (
        <ReopenModal busy={busy} onClose={() => setReopenOpen(false)} onConfirm={() => run(async () => {
          const result = await intakeApi.reopen(id);
          const generated = result.publicUrl || (result.publicToken ? `/intake/${result.publicToken}` : null);
          if (!generated) throw new Error('The server did not return a correction link. Do not tell the patient a link was sent.');
          onSecureLink({ link: generated, revision: result.revision, purpose: 'reopen' });
          setReopenOpen(false); setNotice(`Revision ${result.revision} created for correction.`);
          await onChanged();
        })} />
      )}
    </div>
  );
}

function ReopenModal({ busy, onClose, onConfirm }: { busy: boolean; onClose: () => void; onConfirm: () => void }) {
  const modalRef = useAccessibleModal(onClose, busy);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="reopen-title" aria-describedby="reopen-description">
      <div ref={modalRef} tabIndex={-1} className="cc-card w-full max-w-md p-5 space-y-3 outline-none">
        <h3 id="reopen-title" className="text-base font-bold text-t1">Create a correction revision?</h3>
        <div id="reopen-description" className="space-y-3"><p className="text-xs text-t3">This closes the current revision and creates a new patient-editable link. The link is shown once for deliberate secure handoff.</p><p className="rounded-lg bg-[var(--s2)] px-3 py-2 text-xs text-t2">The server records the reviewer, source revision, new revision, and time. Continue only after confirming the patient needs a correction link.</p></div>
        <div className="flex justify-end gap-2"><button data-autofocus type="button" disabled={busy} onClick={onClose} className="rounded-lg border border-[var(--b1)] px-3 py-2 text-xs font-semibold text-t2">Cancel</button><button type="button" disabled={busy} onClick={onConfirm} className="rounded-lg bg-indigo px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{busy ? 'Creating…' : 'Create revision and link'}</button></div>
      </div>
    </div>
  );
}

const OVERRIDE_REASON_OPTIONS: Array<{ value: IntakeReviewOverrideReasonCode; label: string }> = [
  { value: 'clinical_judgment', label: 'Clinical judgment' },
  { value: 'patient_unable', label: 'Patient unable to complete' },
  { value: 'not_applicable', label: 'Required section not applicable' },
  { value: 'operational_exception', label: 'Operational exception' },
];

function ReviewDecisionModal({ packet, action, busy, onClose, onConfirm }: {
  packet: IntakePacketDetail; action: IntakeReviewAction; busy: boolean; onClose: () => void;
  onConfirm: (override?: IntakeReviewOverride) => Promise<void> | void;
}) {
  const gaps = packet.unresolvedRequiredSections ?? [];
  const requiresOverride = action === 'approve' && packet.approvalRequiresOverride;
  const [reasonCode, setReasonCode] = useState<IntakeReviewOverrideReasonCode>('clinical_judgment');
  const [overrideReason, setOverrideReason] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [gapEvidence, setGapEvidence] = useState<Record<string, { disposition: IntakeGapDisposition | ''; reason: string }>>(() => Object.fromEntries(gaps.map(sectionType => [sectionType, { disposition: '', reason: '' }])));
  const allGapsClassified = gaps.every(sectionType => Boolean(gapEvidence[sectionType]?.disposition) && (gapEvidence[sectionType]?.reason.trim().length ?? 0) >= 5);
  const valid = requiresOverride ? authorized && overrideReason.trim().length >= 10 && allGapsClassified : confirmed;
  const title = action === 'approve' ? 'Approve intake revision' : action === 'reject' ? 'Deny intake revision' : 'Record intake gaps';
  const modalRef = useAccessibleModal(onClose, busy);

  function submit() {
    if (!valid) return;
    const override: IntakeReviewOverride | undefined = requiresOverride ? {
      reasonCode,
      reason: overrideReason.trim(),
      gaps: gaps.map(sectionType => ({ sectionType, disposition: gapEvidence[sectionType]!.disposition as IntakeGapDisposition, reason: gapEvidence[sectionType]!.reason.trim() })),
    } : undefined;
    void onConfirm(override);
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="review-decision-title" aria-describedby="review-decision-description">
      <div ref={modalRef} tabIndex={-1} className="cc-card w-full max-w-lg p-5 space-y-4 max-h-[90vh] overflow-y-auto outline-none">
        <div><h3 id="review-decision-title" className="text-base font-bold text-t1">{title}</h3><p id="review-decision-description" className="mt-1 text-xs text-t3">The server remains authoritative and records the reviewer and transition. Opening this dialog does not change the packet.</p></div>
        {requiresOverride ? <>
          <div className="rounded-lg border border-amber-300/40 bg-amber-50/10 px-3 py-2 text-xs text-amber-v">The server reports {gaps.length} unresolved required {gaps.length === 1 ? 'section' : 'sections'}. Approval requires an authorized, audited override covering each one exactly once.</div>
          <label className="block space-y-1"><span className="text-xs font-semibold text-t2">Override reason code</span><select value={reasonCode} onChange={e => setReasonCode(e.target.value as IntakeReviewOverrideReasonCode)} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1">{OVERRIDE_REASON_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
          <label className="block space-y-1"><span className="text-xs font-semibold text-t2">Override reason</span><textarea aria-label="Override reason" value={overrideReason} onChange={e => setOverrideReason(e.target.value)} rows={3} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1" aria-describedby="override-reason-help" /><span id="override-reason-help" className="text-[11px] text-t3">Required; at least 10 characters. Avoid unnecessary sensitive detail.</span></label>
          <fieldset className="space-y-3"><legend className="text-xs font-semibold text-t2">Required gap dispositions</legend>{gaps.map(sectionType => <div key={sectionType} className="rounded-lg border border-[var(--b1)] p-3 space-y-2"><p className="text-xs font-semibold text-t2">{SECTION_LABEL[sectionType] ?? sectionType}</p><label className="block space-y-1"><span className="text-[11px] text-t3">Disposition</span><select aria-label={`${SECTION_LABEL[sectionType] ?? sectionType} disposition`} value={gapEvidence[sectionType]?.disposition ?? ''} onChange={e => setGapEvidence(current => ({ ...current, [sectionType]: { ...current[sectionType], disposition: e.target.value as IntakeGapDisposition } }))} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2 py-1.5 text-xs text-t1"><option value="">Select disposition…</option><option value="waived_by_staff">Waived by authorized staff</option><option value="deferred_to_visit">Deferred to visit</option><option value="not_applicable">Not applicable</option></select></label><label className="block space-y-1"><span className="text-[11px] text-t3">Gap-specific reason</span><textarea aria-label={`${SECTION_LABEL[sectionType] ?? sectionType} gap reason`} value={gapEvidence[sectionType]?.reason ?? ''} onChange={e => setGapEvidence(current => ({ ...current, [sectionType]: { ...current[sectionType], reason: e.target.value } }))} rows={2} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2 py-1.5 text-xs text-t1" /></label></div>)}</fieldset>
          <label className="flex items-start gap-2 text-xs text-t2"><input type="checkbox" checked={authorized} onChange={e => setAuthorized(e.target.checked)} /> I am authorized to waive or defer these required sections and understand this evidence is audited.</label>
        </> : <label className="flex items-start gap-2 rounded-lg bg-[var(--s2)] px-3 py-3 text-xs text-t2"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /> {action === 'approve' ? 'I verified the server-reported packet is complete and approve this revision.' : action === 'reject' ? 'I intend to deny this revision. The endpoint records the denial transition and reviewer; it does not accept a narrative denial reason.' : 'I intend to mark this packet needs review. The endpoint records the transition and reviewer.'}</label>}
        <div className="flex justify-end gap-2"><button type="button" disabled={busy} onClick={onClose} className="rounded-lg border border-[var(--b1)] px-3 py-2 text-xs font-semibold text-t2">Cancel</button><button type="button" disabled={busy || !valid} onClick={submit} className={`rounded-lg px-3 py-2 text-xs font-semibold text-white disabled:opacity-50 ${action === 'reject' ? 'bg-red-v' : 'bg-indigo'}`}>{busy ? 'Recording…' : action === 'approve' ? 'Record approval' : action === 'reject' ? 'Record denial' : 'Record follow-up'}</button></div>
      </div>
    </div>
  );
}

function SecureLinkModal({ receipt, onClose }: { receipt: SecureLinkReceipt; onClose: () => void }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const absoluteLink = (() => { try { return new URL(receipt.link, window.location.origin).toString(); } catch { return receipt.link; } })();
  const heading = receipt.purpose === 'reopen' ? `Correction revision ${receipt.revision} created` : receipt.purpose === 'resend' ? 'Replacement intake link created' : 'Intake link created';
  const modalRef = useAccessibleModal(onClose);

  async function copy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable');
      await navigator.clipboard.writeText(absoluteLink);
      setCopyState('copied');
    } catch { setCopyState('failed'); }
  }

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="secure-link-title" aria-describedby="secure-link-description">
      <div ref={modalRef} tabIndex={-1} className="cc-card w-full max-w-lg p-5 space-y-3 outline-none">
        <h3 id="secure-link-title" className="text-base font-bold text-t1">{heading}</h3>
        <p id="secure-link-description" className="text-xs text-t3">Copy this patient-scoped link through an approved secure channel. It remains available here until you explicitly close this dialog and is not saved in browser storage.</p>
        <label className="block space-y-1"><span className="text-xs font-semibold text-t2">Patient intake link</span><input readOnly value={absoluteLink} onFocus={event => event.currentTarget.select()} className="w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-xs text-t1" /></label>
        <div aria-live="polite" className={`min-h-4 text-xs ${copyState === 'failed' ? 'text-red-v' : 'text-emerald-v'}`}>{copyState === 'copied' ? 'Copied to clipboard.' : copyState === 'failed' ? 'Clipboard access failed. Select the link and copy it manually.' : ''}</div>
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className="rounded-lg border border-[var(--b1)] px-3 py-2 text-xs font-semibold text-t2">Close and clear</button><button type="button" onClick={() => void copy()} className="inline-flex items-center gap-1.5 rounded-lg bg-indigo px-3 py-2 text-xs font-semibold text-white">{copyState === 'copied' ? <Check aria-hidden="true" className="w-3.5 h-3.5" /> : <Copy aria-hidden="true" className="w-3.5 h-3.5" />} {copyState === 'copied' ? 'Copied' : 'Copy link'}</button></div>
      </div>
    </div>
  );
}
