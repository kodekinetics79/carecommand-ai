import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  ShieldCheck, ListChecks, FileText, AlertTriangle, Building2, Siren,
  ScrollText, SlidersHorizontal, BarChart3, RefreshCw, Plus, Trash2, History,
  Loader2, Check, X, Lock, ExternalLink,
  Download,
  ClipboardCheck, Scale,
} from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import { Field, TextInput, Select, Toggle } from '../components/ui/Field';
import { useSession } from '../hooks/useSession';
import {
  complianceApi as api, canWriteCompliance,
  CONTROL_STATUS_BADGE, CONTROL_STATUS_LABEL, REPORT_KEYS, REPORT_LABELS,
  type Control, type ControlStatus, type EvidenceVersion,
  type Risk, type Vendor, type Incident, type SecurityPolicy, type ReportBase, type ReportKey,
  type ComplianceTask, type ComplianceException, type AccessReview, type CompliancePolicy, type RetentionPolicy,
} from '../lib/compliance';
import { downloadCsv } from '../lib/api';

type Section = 'overview' | 'controls' | 'evidence' | 'risks' | 'workflows' | 'governance' | 'vendors' | 'incidents' | 'audit-logs' | 'security-policy' | 'reports';

const TABS: Array<{ id: Section; label: string; icon: React.ElementType }> = [
  { id: 'overview', label: 'Overview', icon: ShieldCheck },
  { id: 'controls', label: 'Controls', icon: ListChecks },
  { id: 'evidence', label: 'Evidence Vault', icon: FileText },
  { id: 'risks', label: 'Risks', icon: AlertTriangle },
  { id: 'workflows', label: 'Workflows', icon: ClipboardCheck },
  { id: 'governance', label: 'Policies & Retention', icon: Scale },
  { id: 'vendors', label: 'Vendor Risk', icon: Building2 },
  { id: 'incidents', label: 'Incidents', icon: Siren },
  { id: 'audit-logs', label: 'Audit Logs', icon: ScrollText },
  { id: 'security-policy', label: 'Security Policy', icon: SlidersHorizontal },
  { id: 'reports', label: 'Reports', icon: BarChart3 },
];

// Lint-safe async loader: setState only runs inside the resolved promise (after
// an await) or in event handlers, never synchronously in the effect body.
function useAsync<T>(factory: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // `factory` must be memoized by callers (useCallback) so the effect re-runs
  // when its inputs change (e.g. filters) and not on every render.
  useEffect(() => {
    let active = true;
    factory()
      .then(d => { if (active) { setData(d); setError(null); setLoading(false); } })
      .catch(e => { if (active) { setError(e instanceof Error ? e.message : 'Failed to load'); setLoading(false); } });
    return () => { active = false; };
  }, [factory, nonce]);
  const reload = useCallback(() => { setLoading(true); setNonce(n => n + 1); }, []);
  return { data, loading, error, reload };
}

function StateBlock({ loading, error, empty, children }: { loading: boolean; error: string | null; empty?: boolean; children: React.ReactNode }) {
  if (loading) return <div className="cc-card p-10 text-center text-sm text-t3"><Loader2 className="w-4 h-4 animate-spin inline mr-2" /> Loading…</div>;
  if (error) return <div className="cc-card p-6 text-sm text-red-v inline-flex items-center gap-2"><AlertTriangle className="w-4 h-4" /> {error}</div>;
  if (empty) return <div className="cc-card p-10 text-center text-sm text-t3">Nothing here yet.</div>;
  return <>{children}</>;
}

function Note({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'gap'; children: React.ReactNode }) {
  const cls = tone === 'warn' ? 'bg-[var(--amber-soft)] text-amber-v' : tone === 'gap' ? 'bg-[var(--red-soft)] text-red-v' : 'bg-[var(--blue-soft)] text-blue-v';
  return <div className={`flex items-start gap-2 rounded-xl border border-[var(--b1)] ${cls} px-3 py-2 text-[11px] font-semibold leading-snug`}><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> <span>{children}</span></div>;
}

function RefreshButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-1.5 text-xs font-semibold text-t2 hover:bg-[var(--s3)]">
      <RefreshCw className="w-3.5 h-3.5" /> Refresh
    </button>
  );
}

// A small truthful integration badge for report cards / status rows.
function IntegrationBadge({ integrated, status }: { integrated?: boolean; status?: string }) {
  if (integrated === false) return <span className="badge badge-red">{status ? status.replace(/_/g, ' ') : 'not integrated'}</span>;
  if (integrated === true) return <span className="badge badge-emerald">{status ?? 'integrated'}</span>;
  return <span className="badge badge-blue">{status ?? 'unknown'}</span>;
}

export default function ComplianceCenter() {
  const { section } = useParams<{ section?: Section }>();
  const navigate = useNavigate();
  const { user } = useSession();
  const canWrite = canWriteCompliance(user?.role);
  const active: Section = (TABS.find(t => t.id === section)?.id) ?? 'overview';

  return (
    <div className="space-y-6 pb-10">
      <PageHeader
        title="Compliance Readiness Center"
        subtitle="SOC 2 Readiness, HIPAA Alignment, and internal security baseline — a readiness posture, not a certification."
        badge={canWrite ? 'Read / write' : 'Read only'}
        badgeColor={canWrite ? 'violet' : 'blue'}
      />

      <div className="flex items-center gap-1 overflow-x-auto rounded-xl bg-[var(--s3)] p-1">
        {TABS.map(t => {
          const Icon = t.icon;
          return (
            <button key={t.id} type="button" onClick={() => navigate(`/compliance/${t.id}`)}
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${active === t.id ? 'bg-[var(--s2)] text-t1 shadow-sm' : 'text-t3 hover:text-t2'}`}>
              <Icon className="w-3.5 h-3.5" /> {t.label}
            </button>
          );
        })}
      </div>

      {active === 'overview' && <OverviewSection />}
      {active === 'controls' && <ControlsSection canWrite={canWrite} />}
      {active === 'evidence' && <EvidenceSection canWrite={canWrite} />}
      {active === 'risks' && <RisksSection canWrite={canWrite} />}
      {active === 'workflows' && <WorkflowsSection canWrite={canWrite} />}
      {active === 'governance' && <GovernanceSection canWrite={canWrite} />}
      {active === 'vendors' && <VendorsSection canWrite={canWrite} />}
      {active === 'incidents' && <IncidentsSection canWrite={canWrite} />}
      {active === 'audit-logs' && <AuditLogsSection />}
      {active === 'security-policy' && <SecurityPolicySection canWrite={canWrite} />}
      {active === 'reports' && <ReportsSection />}
    </div>
  );
}

// ===== Overview ============================================================
function OverviewSection() {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.dashboard(), []));
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><RefreshButton onClick={reload} /></div>
      <StateBlock loading={loading} error={error}>
        {data && (
          <div className="space-y-4">
            <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
              <StatCard title="Overall Readiness" value={`${data.overallReadinessScore}%`} subtitle="Weighted across frameworks" accent="violet" />
              <StatCard title="SOC 2 Readiness" value={`${data.soc2ReadinessPct}%`} accent="blue" />
              <StatCard title="HIPAA Alignment" value={`${data.hipaaAlignmentPct}%`} accent="cyan" />
              <StatCard title="Internal Baseline" value={`${data.internalBaselinePct}%`} accent="emerald" />
            </div>
            <Note>Readiness scores combine the recorded control status with current approved evidence. A control marked implemented contributes no score until qualifying evidence is linked; this is readiness evidence, not certification.</Note>
            <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
              <StatCard title="Open Risks" value={String(data.openRisks)} accent="amber" />
              <StatCard title="Not Implemented Controls" value={String(data.notImplementedControls)} accent="red" />
              <StatCard title="Missing Evidence" value={String(data.missingEvidenceCount)} accent="amber" />
              <StatCard title="Expiring Evidence (30d)" value={String(data.expiringEvidenceCount)} accent="blue" />
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <div className="cc-card p-5 space-y-3">
                <h3 className="text-sm font-bold text-t1">Posture (truthful status)</h3>
                <StatusRow label="MFA adoption">
                  <span className="badge badge-red">{data.mfaStatus.enforced ? 'enforced' : 'not enforced'}</span>
                  <span className="text-[11px] text-t3">{data.mfaStatus.note}</span>
                </StatusRow>
                <StatusRow label="Backup verification">
                  <IntegrationBadge integrated={data.backupStatus.integrated} status={data.backupStatus.status} />
                  <span className="text-[11px] text-t3">{data.backupStatus.lastRunAt ? `Last: ${new Date(data.backupStatus.lastRunAt).toLocaleString()}` : 'No verified run'}</span>
                </StatusRow>
                <StatusRow label="Audit trail">
                  <span className="badge badge-emerald">append-only</span>
                  <span className="text-[11px] text-t3">Tamper-resistant; enforced at the database.</span>
                </StatusRow>
                <StatusRow label="Tenant isolation">
                  <span className="badge badge-blue">release-evidence gated</span>
                  <span className="text-[11px] text-t3">This screen does not infer deployed database isolation; verify RLS and runtime-role evidence for the released environment.</span>
                </StatusRow>
                <StatusRow label="Security incidents">
                  <span className="badge badge-blue">{data.securityIncidents.open} open</span>
                  <span className="text-[11px] text-t3">{data.securityIncidents.total} total · {data.securityIncidents.resolved} resolved</span>
                </StatusRow>
              </div>

              <div className="cc-card p-5 space-y-2">
                <h3 className="text-sm font-bold text-t1 inline-flex items-center gap-2"><ScrollText className="w-4 h-4 text-indigo" /> Recent audit events</h3>
                {data.recentAuditEvents.length === 0 ? <p className="text-xs text-t3">No recent events.</p> : (
                  <div className="divide-y divide-[var(--b0)]">
                    {data.recentAuditEvents.map(e => (
                      <div key={e.id} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-t1 truncate">{e.action}</p>
                          <p className="text-[10px] text-t3 truncate">{e.resource}{e.resourceId ? ` · ${e.resourceId.slice(0, 8)}` : ''} · {e.actor}</p>
                        </div>
                        <span className="text-[10px] text-t3 shrink-0">{new Date(e.occurredAt).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </StateBlock>
    </div>
  );
}

function StatusRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--b1)] px-3 py-2">
      <span className="text-xs font-semibold text-t2">{label}</span>
      <div className="flex items-center gap-2 flex-wrap justify-end">{children}</div>
    </div>
  );
}

// ===== Controls ============================================================
function ControlsSection({ canWrite }: { canWrite: boolean }) {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.listControls(), []));
  const grouped = useMemo(() => {
    const map = new Map<string, Control[]>();
    for (const c of data ?? []) {
      const key = c.framework.name;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(c);
    }
    return [...map.entries()];
  }, [data]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-t3">Grouped by framework and category. {canWrite ? 'Update status, owner, notes, and review date.' : 'Read-only view.'}</p>
        <RefreshButton onClick={reload} />
      </div>
      <StateBlock loading={loading} error={error} empty={(data?.length ?? 0) === 0}>
        <div className="space-y-4">
          {grouped.map(([framework, controls]) => (
            <div key={framework} className="cc-card p-5 space-y-2">
              <h3 className="text-sm font-bold text-t1">{framework}</h3>
              <div className="divide-y divide-[var(--b0)]">
                {controls.map(c => <ControlRow key={c.id} control={c} canWrite={canWrite} onSaved={reload} />)}
              </div>
            </div>
          ))}
        </div>
      </StateBlock>
    </div>
  );
}

function ControlRow({ control, canWrite, onSaved }: { control: Control; canWrite: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<ControlStatus>(control.status);
  const [notes, setNotes] = useState(control.notes ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true); setError(null);
    try {
      await api.updateControl(control.id, { expectedUpdatedAt: control.updatedAt, status, notes, lastReviewedAt: new Date().toISOString() });
      setEditing(false);
      onSaved();
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to update control'); }
    finally { setBusy(false); }
  }

  return (
    <div className="py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-semibold text-t1">{control.title}</p>
            <span className={CONTROL_STATUS_BADGE[control.status]}>{CONTROL_STATUS_LABEL[control.status]}</span>
            <span className="badge badge-blue">{control.categoryKey.replace(/_/g, ' ')}</span>
          </div>
          <p className="text-[11px] text-t3 mt-0.5">{control.description}</p>
          <p className="text-[10px] text-t3 mt-1">
            Owner: {control.ownerUserId ? control.ownerUserId.slice(0, 8) : '—'} · Last reviewed: {control.lastReviewedAt ? new Date(control.lastReviewedAt).toLocaleDateString() : 'never'}
            {control.notes ? ` · ${control.notes}` : ''}
          </p>
        </div>
        {canWrite && !editing && (
          <button type="button" onClick={() => setEditing(true)} className="shrink-0 rounded-lg border border-[var(--b1)] px-2.5 py-1 text-[11px] font-semibold text-indigo hover:bg-[var(--s3)]">Edit</button>
        )}
      </div>
      {editing && (
        <div className="mt-2 grid gap-2 md:grid-cols-[200px_1fr_auto] items-end rounded-xl border border-dashed border-[var(--b2)] p-3">
          <Field label="Status">
            <Select value={status} onChange={e => setStatus(e.target.value as ControlStatus)}>
              {(Object.keys(CONTROL_STATUS_LABEL) as ControlStatus[]).map(s => <option key={s} value={s}>{CONTROL_STATUS_LABEL[s]}</option>)}
            </Select>
          </Field>
          <Field label="Notes"><TextInput value={notes} onChange={e => setNotes(e.target.value)} /></Field>
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={save} className="rounded-xl bg-indigo px-3 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">{busy ? '…' : 'Save'}</button>
            <button type="button" onClick={() => setEditing(false)} className="rounded-xl border border-[var(--b1)] px-3 py-2 text-sm text-t2 hover:bg-[var(--s3)]">Cancel</button>
          </div>
          {error && <p className="md:col-span-3 text-[10px] text-red-v">{error}</p>}
        </div>
      )}
    </div>
  );
}

// ===== Evidence Vault ======================================================
function EvidenceSection({ canWrite }: { canWrite: boolean }) {
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const { data, loading, error, reload } = useAsync(useCallback(() => api.listEvidence(includeDeleted), [includeDeleted]));
  const [adding, setAdding] = useState(false);
  const [versionsFor, setVersionsFor] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <Note>Evidence file custody is not enabled yet. Store an external evidence link and a content hash for now — records keep a tamper-evident version chain, not stored files.</Note>
      <div className="flex items-center justify-between gap-2">
        <Toggle checked={includeDeleted} onChange={setIncludeDeleted} label="Include soft-deleted" />
        <div className="flex items-center gap-2">
          <RefreshButton onClick={reload} />
          {canWrite && <button type="button" onClick={() => setAdding(a => !a)} className="inline-flex items-center gap-1.5 rounded-xl bg-indigo px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"><Plus className="w-3.5 h-3.5" /> New evidence</button>}
        </div>
      </div>

      {adding && canWrite && <EvidenceForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
      {mutationError && <p className="text-[11px] text-red-v">{mutationError}</p>}

      <StateBlock loading={loading} error={error} empty={(data?.length ?? 0) === 0}>
        <div className="space-y-2">
          {(data ?? []).map(ev => (
            <div key={ev.id} className={`cc-card p-4 ${ev.deletedAt ? 'opacity-60' : ''}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-sm font-semibold text-t1 truncate">{ev.title}</p>
                    <span className={`badge ${ev.reviewStatus === 'APPROVED' ? 'badge-emerald' : ev.reviewStatus === 'REJECTED' ? 'badge-red' : 'badge-amber'}`}>{ev.reviewStatus.toLowerCase()}</span>
                    {ev.deletedAt && <span className="badge badge-red">soft-deleted</span>}
                    <span className="badge badge-blue">{ev.sourceType}</span>
                  </div>
                  <p className="text-[11px] text-t3 mt-1 truncate">
                    {ev.externalUrl ? <a href={ev.externalUrl} target="_blank" rel="noreferrer" className="text-indigo inline-flex items-center gap-1">external link <ExternalLink className="w-3 h-3" /></a> : 'no external link'}
                    {ev.contentHash ? ` · hash ${ev.contentHash.slice(0, 12)}…` : ''}
                    {ev.expiresAt ? ` · expires ${new Date(ev.expiresAt).toLocaleDateString()}` : ''}
                    {` · ${ev.controlEvidence.length} linked control(s)`}
                  </p>
                  {ev.auditorNotes && <p className="text-[10px] text-t3 mt-0.5">Auditor: {ev.auditorNotes}</p>}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button type="button" onClick={() => setVersionsFor(versionsFor === ev.id ? null : ev.id)} className="rounded-lg border border-[var(--b1)] px-2 py-1 text-[11px] font-semibold text-t2 hover:bg-[var(--s3)] inline-flex items-center gap-1"><History className="w-3 h-3" /> Versions</button>
                  {canWrite && !ev.deletedAt && (
                    <button type="button" onClick={async () => { if (window.confirm('Soft delete this evidence metadata? The record is retained (deletedAt set), not erased.')) {
                      setMutationError(null);
                      try { await api.deleteEvidence(ev.id); reload(); }
                      catch (caught) { setMutationError(caught instanceof Error ? caught.message : 'Unable to delete evidence'); }
                    } }}
                      className="rounded-lg border border-[var(--b1)] px-2 py-1 text-[11px] font-semibold text-red-v hover:bg-[var(--red-soft)] inline-flex items-center gap-1"><Trash2 className="w-3 h-3" /> Soft delete</button>
                  )}
                </div>
              </div>
              {versionsFor === ev.id && <EvidenceVersions evidenceId={ev.id} />}
            </div>
          ))}
        </div>
      </StateBlock>
    </div>
  );
}

function EvidenceForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState('');
  const [externalUrl, setExternalUrl] = useState('');
  const [contentHash, setContentHash] = useState('');
  const [sourceType, setSourceType] = useState('manual');
  const [expiresAt, setExpiresAt] = useState('');
  const [auditorNotes, setAuditorNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    if (title.trim().length < 2) { setErr('Title is required'); return; }
    setBusy(true); setErr(null);
    try {
      await api.createEvidence({
        title: title.trim(),
        externalUrl: externalUrl.trim() || undefined,
        contentHash: contentHash.trim() || undefined,
        sourceType,
        expiresAt: expiresAt || undefined,
        auditorNotes: auditorNotes.trim() || undefined,
      });
      onSaved();
    } catch (e) { setErr(e instanceof Error ? e.message : 'Failed to save'); }
    finally { setBusy(false); }
  }

  return (
    <div className="cc-card p-5 space-y-3">
      <h3 className="text-sm font-bold text-t1">New evidence (metadata only)</h3>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Title" required><TextInput value={title} onChange={e => setTitle(e.target.value)} /></Field>
        <Field label="Source type"><TextInput value={sourceType} onChange={e => setSourceType(e.target.value)} /></Field>
        <Field label="External evidence link" hint="No file is stored by the app."><TextInput value={externalUrl} onChange={e => setExternalUrl(e.target.value)} placeholder="https://…" /></Field>
        <Field label="Content hash" hint="e.g. SHA-256 of the source artifact."><TextInput value={contentHash} onChange={e => setContentHash(e.target.value)} /></Field>
        <Field label="Expires at"><TextInput type="date" value={expiresAt} onChange={e => setExpiresAt(e.target.value)} /></Field>
        <Field label="Auditor notes"><TextInput value={auditorNotes} onChange={e => setAuditorNotes(e.target.value)} /></Field>
      </div>
      {err && <p className="text-[11px] font-semibold text-red-v">{err}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-xl border border-[var(--b1)] px-3 py-2 text-sm text-t2 hover:bg-[var(--s3)]">Cancel</button>
        <button type="button" disabled={busy} onClick={save} className="rounded-xl bg-indigo px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">{busy ? 'Saving…' : 'Create'}</button>
      </div>
    </div>
  );
}

function EvidenceVersions({ evidenceId }: { evidenceId: string }) {
  const { data, loading, error } = useAsync(useCallback(() => api.listEvidenceVersions(evidenceId), [evidenceId]));
  return (
    <div className="mt-3 rounded-xl border border-[var(--b1)] bg-[var(--s3)] p-3">
      <p className="text-[10px] font-bold uppercase tracking-widest text-t3 mb-2">Tamper-evident version chain</p>
      {loading && <p className="text-[11px] text-t3">Loading versions…</p>}
      {error && <p className="text-[11px] text-red-v">{error}</p>}
      <div className="space-y-1.5">
        {(data ?? []).map((v: EvidenceVersion) => (
          <div key={v.id} className="flex items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-t2">v{v.version} · {v.changeType}</span>
            <span className="font-mono text-t3 truncate">hash {v.rowHash.slice(0, 10)}… {v.prevHash ? `← ${v.prevHash.slice(0, 8)}…` : '(genesis)'}</span>
            <span className="text-t3 shrink-0">{new Date(v.createdAt).toLocaleString()}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ===== Risks ===============================================================
function RisksSection({ canWrite }: { canWrite: boolean }) {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.listRisks(), []));
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end gap-2">
        <RefreshButton onClick={reload} />
        {canWrite && <button type="button" onClick={() => setAdding(a => !a)} className="inline-flex items-center gap-1.5 rounded-xl bg-indigo px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"><Plus className="w-3.5 h-3.5" /> New risk</button>}
      </div>
      {adding && canWrite && <RiskForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
      <StateBlock loading={loading} error={error} empty={(data?.length ?? 0) === 0}>
        <div className="space-y-2">
          {(data ?? []).map((r: Risk) => (
            <div key={r.id} className="cc-card p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-sm font-semibold text-t1">{r.title}</p>
                    <span className={`badge ${r.status === 'CLOSED' ? 'badge-emerald' : r.status === 'OPEN' ? 'badge-red' : 'badge-amber'}`}>{r.status.toLowerCase()}</span>
                    <span className="badge badge-blue">score {r.score}</span>
                  </div>
                  <p className="text-[11px] text-t3 mt-0.5">{r.categoryKey.replace(/_/g, ' ')} · likelihood {r.likelihood} · impact {r.impact}</p>
                  {r.mitigationPlan && <p className="text-[10px] text-t3 mt-1">Mitigation: {r.mitigationPlan}</p>}
                </div>
                {canWrite && <RiskStatusControl risk={r} onSaved={reload} />}
              </div>
            </div>
          ))}
        </div>
      </StateBlock>
    </div>
  );
}

function RiskStatusControl({ risk, onSaved }: { risk: Risk; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <Select aria-label="Risk status" title="Risk status" value={risk.status} disabled={busy} onChange={async e => {
        setBusy(true); setError(null);
        try { await api.updateRisk(risk.id, { expectedUpdatedAt: risk.updatedAt, status: e.target.value }); onSaved(); }
        catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to update risk'); }
        finally { setBusy(false); }
      }} className="w-36 shrink-0">
        {['OPEN', 'MITIGATING', 'ACCEPTED', 'CLOSED'].map(s => <option key={s} value={s}>{s.toLowerCase()}</option>)}
      </Select>
      {error && <p className="max-w-48 text-[10px] text-red-v">{error}</p>}
    </div>
  );
}

function RiskForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState('');
  const [categoryKey, setCategoryKey] = useState('risk_management');
  const [likelihood, setLikelihood] = useState('medium');
  const [impact, setImpact] = useState('medium');
  const [score, setScore] = useState(40);
  const [mitigationPlan, setMitigation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    if (title.trim().length < 2) return;
    setBusy(true); setError(null);
    try { await api.createRisk({ title: title.trim(), categoryKey, likelihood, impact, score, mitigationPlan: mitigationPlan.trim() || undefined }); onSaved(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to create risk'); }
    finally { setBusy(false); }
  }
  return (
    <div className="cc-card p-5 space-y-3">
      <h3 className="text-sm font-bold text-t1">New risk</h3>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Title" required><TextInput value={title} onChange={e => setTitle(e.target.value)} /></Field>
        <Field label="Category"><TextInput value={categoryKey} onChange={e => setCategoryKey(e.target.value)} /></Field>
        <Field label="Likelihood"><Select value={likelihood} onChange={e => setLikelihood(e.target.value)}>{['low', 'medium', 'high'].map(o => <option key={o}>{o}</option>)}</Select></Field>
        <Field label="Impact"><Select value={impact} onChange={e => setImpact(e.target.value)}>{['low', 'medium', 'high'].map(o => <option key={o}>{o}</option>)}</Select></Field>
        <Field label="Score (0-100)"><TextInput type="number" value={score} onChange={e => setScore(Number(e.target.value))} /></Field>
        <Field label="Mitigation plan"><TextInput value={mitigationPlan} onChange={e => setMitigation(e.target.value)} /></Field>
      </div>
      {error && <p className="text-[11px] text-red-v">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-xl border border-[var(--b1)] px-3 py-2 text-sm text-t2 hover:bg-[var(--s3)]">Cancel</button>
        <button type="button" disabled={busy} onClick={save} className="rounded-xl bg-indigo px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">{busy ? 'Saving…' : 'Create'}</button>
      </div>
    </div>
  );
}

// ===== Remediation / review workflows =====================================
function WorkflowsSection({ canWrite }: { canWrite: boolean }) {
  const load = useCallback(async () => {
    const [tasks, exceptions, reviews] = await Promise.all([api.listTasks(), api.listExceptions(), api.listAccessReviews()]);
    return { tasks, exceptions, reviews };
  }, []);
  const { data, loading, error, reload } = useAsync(load);
  const [taskTitle, setTaskTitle] = useState('');
  const [reviewPeriod, setReviewPeriod] = useState('');
  const [exceptionTitle, setExceptionTitle] = useState('');
  const [exceptionReason, setExceptionReason] = useState('');
  const [exceptionExpiry, setExceptionExpiry] = useState('');
  const [mutationError, setMutationError] = useState<string | null>(null);

  const mutate = async (operation: () => Promise<unknown>) => {
    setMutationError(null);
    try { await operation(); reload(); }
    catch (caught) { setMutationError(caught instanceof Error ? caught.message : 'Unable to save workflow'); }
  };

  return (
    <div className="space-y-4">
      <Note>Tasks, exceptions, and access reviews are recorded workflows. An exception is not a compliance waiver, and an access-review record is not proof of completion until findings are recorded.</Note>
      {canWrite && (
        <div className="grid gap-3 lg:grid-cols-3">
          <div className="cc-card p-4 space-y-2">
            <h3 className="text-sm font-bold text-t1">New remediation task</h3>
            <TextInput value={taskTitle} onChange={e => setTaskTitle(e.target.value)} placeholder="Task title" />
            <button type="button" disabled={taskTitle.trim().length < 2} onClick={() => void mutate(async () => { await api.createTask({ title: taskTitle.trim() }); setTaskTitle(''); })} className="rounded-lg bg-indigo px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">Create task</button>
          </div>
          <div className="cc-card p-4 space-y-2">
            <h3 className="text-sm font-bold text-t1">Start access review</h3>
            <TextInput value={reviewPeriod} onChange={e => setReviewPeriod(e.target.value)} placeholder="e.g. 2026-Q3" />
            <button type="button" disabled={reviewPeriod.trim().length < 2} onClick={() => void mutate(async () => { await api.createAccessReview({ period: reviewPeriod.trim() }); setReviewPeriod(''); })} className="rounded-lg bg-indigo px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">Start review</button>
          </div>
          <div className="cc-card p-4 space-y-2">
            <h3 className="text-sm font-bold text-t1">Document exception</h3>
            <TextInput value={exceptionTitle} onChange={e => setExceptionTitle(e.target.value)} placeholder="Exception title" />
            <TextInput value={exceptionReason} onChange={e => setExceptionReason(e.target.value)} placeholder="Reason and compensating control" />
            <TextInput type="date" value={exceptionExpiry} onChange={e => setExceptionExpiry(e.target.value)} />
            <button type="button" disabled={exceptionTitle.trim().length < 2 || exceptionReason.trim().length < 10 || !exceptionExpiry} onClick={() => void mutate(async () => {
              await api.createException({ title: exceptionTitle.trim(), reason: exceptionReason.trim(), expiresAt: exceptionExpiry });
              setExceptionTitle(''); setExceptionReason(''); setExceptionExpiry('');
            })} className="rounded-lg bg-indigo px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">Record exception</button>
          </div>
        </div>
      )}
      {mutationError && <p className="text-[11px] text-red-v">{mutationError}</p>}
      <div className="flex justify-end"><RefreshButton onClick={reload} /></div>
      <StateBlock loading={loading} error={error}>
        {data && (
          <div className="grid gap-4 xl:grid-cols-3">
            <WorkflowList title="Remediation tasks" empty="No tasks recorded.">
              {data.tasks.map((task: ComplianceTask) => (
                <div key={task.id} className="border-b border-[var(--b0)] py-2 last:border-0">
                  <div className="flex items-center justify-between gap-2"><span className="text-xs font-semibold text-t1">{task.title}</span><span className="badge badge-blue">{task.status.toLowerCase()}</span></div>
                  {canWrite && !['COMPLETED', 'CANCELED'].includes(task.status) && <button type="button" onClick={() => void mutate(() => api.updateTask(task.id, { expectedUpdatedAt: task.updatedAt, status: 'COMPLETED' }))} className="mt-1 text-[10px] font-semibold text-emerald-v">Mark completed</button>}
                </div>
              ))}
            </WorkflowList>
            <WorkflowList title="Exceptions" empty="No exceptions recorded.">
              {data.exceptions.map((item: ComplianceException) => (
                <div key={item.id} className="border-b border-[var(--b0)] py-2 last:border-0">
                  <div className="flex items-center justify-between gap-2"><span className="text-xs font-semibold text-t1">{item.title}</span><span className={`badge ${item.effectiveStatus === 'active' ? 'badge-amber' : 'badge-blue'}`}>{item.effectiveStatus}</span></div>
                  <p className="text-[10px] text-t3">Expires {item.expiresAt ? new Date(item.expiresAt).toLocaleDateString() : 'not recorded'}</p>
                </div>
              ))}
            </WorkflowList>
            <WorkflowList title="Access reviews" empty="No access reviews recorded.">
              {data.reviews.map((review: AccessReview) => (
                <AccessReviewControl key={review.id} review={review} canWrite={canWrite} mutate={mutate} />
              ))}
            </WorkflowList>
          </div>
        )}
      </StateBlock>
    </div>
  );
}

function AccessReviewControl({
  review,
  canWrite,
  mutate,
}: {
  review: AccessReview;
  canWrite: boolean;
  mutate: (operation: () => Promise<unknown>) => Promise<void>;
}) {
  const [attestation, setAttestation] = useState('');
  const terminal = ['completed', 'canceled'].includes(review.status);
  return (
    <div className="border-b border-[var(--b0)] py-2 last:border-0">
      <div className="flex items-center justify-between gap-2"><span className="text-xs font-semibold text-t1">{review.period}</span><span className="badge badge-blue">{review.status.replace('_', ' ')}</span></div>
      <p className="text-[10px] text-t3">Reviewer: {review.reviewerUserId?.slice(0, 8) ?? 'recorded in audit trail'} · findings {review.findings ? 'recorded' : 'not recorded'}</p>
      {canWrite && review.status === 'pending' && (
        <button type="button" onClick={() => void mutate(() => api.updateAccessReview(review.id, {
          expectedUpdatedAt: review.updatedAt,
          status: 'in_progress',
          startedAt: new Date().toISOString(),
        }))} className="mt-1 text-[10px] font-semibold text-indigo">Begin review</button>
      )}
      {canWrite && review.status === 'in_progress' && (
        <div className="mt-2 space-y-1.5">
          <textarea
            value={attestation}
            onChange={event => setAttestation(event.target.value)}
            placeholder="Record findings, or explicitly attest that no exceptions were found."
            aria-label={`Findings for ${review.period}`}
            className="min-h-20 w-full rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2 py-1.5 text-[11px] text-t1"
          />
          <button type="button" disabled={attestation.trim().length < 10} onClick={() => void mutate(() => api.updateAccessReview(review.id, {
            expectedUpdatedAt: review.updatedAt,
            status: 'completed',
            findings: { attestation: attestation.trim() },
          }))} className="text-[10px] font-semibold text-emerald-v disabled:opacity-40">Complete with recorded findings</button>
        </div>
      )}
      {terminal && review.completedAt && <p className="mt-1 text-[10px] text-t3">Completed {new Date(review.completedAt).toLocaleString()}</p>}
    </div>
  );
}

function WorkflowList({ title, empty, children }: { title: string; empty: string; children: React.ReactNode }) {
  const count = Array.isArray(children) ? children.length : 0;
  return <div className="cc-card p-4"><h3 className="text-sm font-bold text-t1 mb-2">{title}</h3>{count === 0 ? <p className="text-xs text-t3">{empty}</p> : children}</div>;
}

// ===== Policy and retention governance ====================================
function GovernanceSection({ canWrite }: { canWrite: boolean }) {
  const load = useCallback(async () => {
    const [policies, retention] = await Promise.all([api.listPolicies(), api.listRetentionPolicies()]);
    return { policies, retention };
  }, []);
  const { data, loading, error, reload } = useAsync(load);
  const [name, setName] = useState('');
  const [version, setVersion] = useState('1.0');
  const [content, setContent] = useState('');
  const [mutationError, setMutationError] = useState<string | null>(null);
  const mutate = async (operation: () => Promise<unknown>) => {
    setMutationError(null);
    try { await operation(); reload(); }
    catch (caught) { setMutationError(caught instanceof Error ? caught.message : 'Unable to save governance record'); }
  };
  return (
    <div className="space-y-4">
      <Note tone="warn">Retention settings are governance records, not universal deletion automation. Only explicitly documented lifecycle consumers enforce them; active legal holds must block supported destructive paths.</Note>
      {canWrite && (
        <div className="cc-card p-4 grid gap-2 md:grid-cols-[1fr_120px_2fr_auto] items-end">
          <Field label="Policy name"><TextInput value={name} onChange={e => setName(e.target.value)} /></Field>
          <Field label="Version"><TextInput value={version} onChange={e => setVersion(e.target.value)} /></Field>
          <Field label="Policy content"><TextInput value={content} onChange={e => setContent(e.target.value)} /></Field>
          <button type="button" disabled={name.trim().length < 2 || !version.trim() || !content.trim()} onClick={() => void mutate(async () => { await api.createPolicy({ name: name.trim(), version: version.trim(), content: content.trim() }); setName(''); setContent(''); })} className="rounded-lg bg-indigo px-3 py-2 text-xs font-semibold text-white disabled:opacity-40">Create draft</button>
        </div>
      )}
      {mutationError && <p className="text-[11px] text-red-v">{mutationError}</p>}
      <div className="flex justify-end"><RefreshButton onClick={reload} /></div>
      <StateBlock loading={loading} error={error}>
        {data && (
          <div className="space-y-4">
            <div className="cc-card p-4">
              <h3 className="text-sm font-bold text-t1 mb-2">Versioned policies</h3>
              {data.policies.length === 0 ? <p className="text-xs text-t3">No policies recorded.</p> : data.policies.map((policy: CompliancePolicy) => (
                <div key={policy.id} className="flex items-center justify-between gap-3 border-b border-[var(--b0)] py-2 last:border-0">
                  <div><p className="text-xs font-semibold text-t1">{policy.name} · v{policy.version}</p><p className="text-[10px] text-t3">{policy.status} · effective {policy.effectiveAt ? new Date(policy.effectiveAt).toLocaleDateString() : 'not set'}</p></div>
                  {canWrite && ['draft', 'in_review'].includes(policy.status) && <button type="button" onClick={() => {
                    if (window.confirm('Approve this exact policy version with today as its effective date?')) void mutate(() => api.updatePolicy(policy.id, { expectedUpdatedAt: policy.updatedAt, status: 'approved', effectiveAt: new Date().toISOString() }));
                  }} className="rounded-lg border border-[var(--b1)] px-2 py-1 text-[10px] font-semibold text-emerald-v">Approve version</button>}
                </div>
              ))}
            </div>
            <div className="grid gap-3 lg:grid-cols-2">
              {data.retention.map((policy: RetentionPolicy) => <RetentionPolicyRow key={policy.id} policy={policy} canWrite={canWrite} onSaved={reload} />)}
            </div>
          </div>
        )}
      </StateBlock>
    </div>
  );
}

function RetentionPolicyRow({ policy, canWrite, onSaved }: { policy: RetentionPolicy; canWrite: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [days, setDays] = useState(policy.retentionDays);
  const [basis, setBasis] = useState(policy.legalBasis ?? '');
  const [attested, setAttested] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="cc-card p-4 space-y-2">
      <div className="flex items-center justify-between gap-2"><h4 className="text-xs font-bold text-t1">{policy.dataClass.replace(/_/g, ' ')}</h4><span className={`badge ${policy.approvedAt ? 'badge-emerald' : 'badge-amber'}`}>{policy.approvedAt ? 'approved record' : 'provisional'}</span></div>
      {!editing ? <><p className="text-[11px] text-t3">{policy.retentionDays} days · {policy.status}</p><p className="text-[10px] text-t3">{policy.legalBasis ?? 'No legal basis recorded.'}</p>{canWrite && <button type="button" onClick={() => setEditing(true)} className="text-[10px] font-semibold text-indigo">Review policy</button>}</> : (
        <div className="space-y-2">
          <Field label="Retention days"><TextInput type="number" value={days} onChange={e => setDays(Number(e.target.value))} /></Field>
          <Field label="Legal basis"><TextInput value={basis} onChange={e => setBasis(e.target.value)} /></Field>
          <label className="flex items-start gap-2 text-[10px] text-t2"><input type="checkbox" checked={attested} onChange={e => setAttested(e.target.checked)} /> I attest this record reflects the controller-approved policy for this data class.</label>
          {error && <p className="text-[10px] text-red-v">{error}</p>}
          <div className="flex gap-2"><button type="button" disabled={!attested || days < 1 || basis.trim().length < 10} onClick={async () => {
            setError(null);
            try { await api.updateRetentionPolicy(policy.id, { expectedUpdatedAt: policy.updatedAt, retentionDays: days, legalBasis: basis.trim(), status: policy.status, approvalAttestation: true }); setEditing(false); onSaved(); }
            catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to save'); }
          }} className="rounded-lg bg-indigo px-2.5 py-1 text-[10px] font-semibold text-white disabled:opacity-40">Approve record</button><button type="button" onClick={() => setEditing(false)} className="text-[10px] text-t3">Cancel</button></div>
        </div>
      )}
    </div>
  );
}

// ===== Vendors =============================================================
function VendorsSection({ canWrite }: { canWrite: boolean }) {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.listVendors(), []));
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-4">
      <Note>Vendor status reflects the recorded value only — it does not assert that a vendor is approved or has a signed BAA unless the data says so.</Note>
      <div className="flex items-center justify-end gap-2">
        <RefreshButton onClick={reload} />
        {canWrite && <button type="button" onClick={() => setAdding(a => !a)} className="inline-flex items-center gap-1.5 rounded-xl bg-indigo px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"><Plus className="w-3.5 h-3.5" /> New vendor</button>}
      </div>
      {adding && canWrite && <VendorForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
      <StateBlock loading={loading} error={error} empty={(data?.length ?? 0) === 0}>
        <div className="space-y-2">
          {(data ?? []).map((v: Vendor) => (
            <div key={v.id} className="cc-card p-4 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-sm font-semibold text-t1">{v.vendorName}</p>
                  <span className={`badge ${v.baaStatus === 'signed' ? 'badge-emerald' : 'badge-amber'}`}>BAA: {v.baaStatus}</span>
                  <span className="badge badge-blue">{v.riskTier} risk</span>
                  <span className="badge badge-violet">{v.status}</span>
                </div>
                <p className="text-[11px] text-t3 mt-0.5">{v.category ?? 'uncategorized'} · access: {v.dataAccessLevel ?? 'n/a'} · next review: {v.nextReviewAt ? new Date(v.nextReviewAt).toLocaleDateString() : '—'}</p>
              </div>
              {canWrite && <VendorReviewControl vendor={v} onSaved={reload} />}
            </div>
          ))}
        </div>
      </StateBlock>
    </div>
  );
}

function VendorForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [vendorName, setName] = useState('');
  const [category, setCategory] = useState('');
  const [dataAccessLevel, setAccess] = useState('');
  const [baaStatus, setBaa] = useState('unknown');
  const [riskTier, setTier] = useState('medium');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    if (vendorName.trim().length < 2) return;
    setBusy(true); setError(null);
    try { await api.createVendor({ vendorName: vendorName.trim(), category: category.trim() || undefined, dataAccessLevel: dataAccessLevel.trim() || undefined, baaStatus, riskTier }); onSaved(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to create vendor'); }
    finally { setBusy(false); }
  }
  return (
    <div className="cc-card p-5 space-y-3">
      <h3 className="text-sm font-bold text-t1">New vendor</h3>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Vendor name" required><TextInput value={vendorName} onChange={e => setName(e.target.value)} /></Field>
        <Field label="Category"><TextInput value={category} onChange={e => setCategory(e.target.value)} /></Field>
        <Field label="Data access level"><TextInput value={dataAccessLevel} onChange={e => setAccess(e.target.value)} placeholder="none / limited / phi" /></Field>
        <Field label="BAA status"><Select value={baaStatus} onChange={e => setBaa(e.target.value)}>{['unknown', 'not_required', 'pending', 'signed'].map(o => <option key={o}>{o}</option>)}</Select></Field>
        <Field label="Risk tier"><Select value={riskTier} onChange={e => setTier(e.target.value)}>{['low', 'medium', 'high'].map(o => <option key={o}>{o}</option>)}</Select></Field>
      </div>
      {error && <p className="text-[11px] text-red-v">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-xl border border-[var(--b1)] px-3 py-2 text-sm text-t2 hover:bg-[var(--s3)]">Cancel</button>
        <button type="button" disabled={busy} onClick={save} className="rounded-xl bg-indigo px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">{busy ? 'Saving…' : 'Create'}</button>
      </div>
    </div>
  );
}

function VendorReviewControl({ vendor, onSaved }: { vendor: Vendor; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = async (field: 'baaStatus' | 'riskTier' | 'status', value: string) => {
    setBusy(true); setError(null);
    try { await api.updateVendor(vendor.id, { expectedUpdatedAt: vendor.updatedAt, [field]: value }); onSaved(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to update vendor review'); }
    finally { setBusy(false); }
  };
  return (
    <div className="w-36 shrink-0 space-y-1.5">
      <Select aria-label={`BAA status for ${vendor.vendorName}`} value={vendor.baaStatus} disabled={busy} onChange={event => void update('baaStatus', event.target.value)}>
        {['unknown', 'not_required', 'pending', 'signed'].map(value => <option key={value} value={value}>BAA: {value}</option>)}
      </Select>
      <Select aria-label={`Risk tier for ${vendor.vendorName}`} value={vendor.riskTier} disabled={busy} onChange={event => void update('riskTier', event.target.value)}>
        {['low', 'medium', 'high'].map(value => <option key={value} value={value}>{value} risk</option>)}
      </Select>
      <Select aria-label={`Review status for ${vendor.vendorName}`} value={vendor.status} disabled={busy} onChange={event => void update('status', event.target.value)}>
        {['active', 'under_review', 'restricted', 'inactive'].map(value => <option key={value} value={value}>{value.replace('_', ' ')}</option>)}
      </Select>
      {error && <p className="text-[10px] text-red-v">{error}</p>}
    </div>
  );
}

// ===== Incidents ===========================================================
function IncidentsSection({ canWrite }: { canWrite: boolean }) {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.listIncidents(), []));
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end gap-2">
        <RefreshButton onClick={reload} />
        {canWrite && <button type="button" onClick={() => setAdding(a => !a)} className="inline-flex items-center gap-1.5 rounded-xl bg-indigo px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"><Plus className="w-3.5 h-3.5" /> Log incident</button>}
      </div>
      {adding && canWrite && <IncidentForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
      <StateBlock loading={loading} error={error} empty={(data?.length ?? 0) === 0}>
        <div className="space-y-2">
          {(data ?? []).map((i: Incident) => (
            <div key={i.id} className="cc-card p-4 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-sm font-semibold text-t1">{i.title}</p>
                  <span className={`badge ${i.severity === 'high' || i.severity === 'critical' ? 'badge-red' : i.severity === 'medium' ? 'badge-amber' : 'badge-blue'}`}>{i.severity}</span>
                  <span className={`badge ${i.status === 'resolved' ? 'badge-emerald' : 'badge-amber'}`}>{i.status}</span>
                </div>
                <p className="text-[11px] text-t3 mt-0.5">Detected {new Date(i.detectedAt).toLocaleString()}{i.resolvedAt ? ` · resolved ${new Date(i.resolvedAt).toLocaleString()}` : ''}{i.affectedScope ? ` · ${i.affectedScope}` : ''}</p>
                {i.summary && <p className="text-[10px] text-t3 mt-0.5">{i.summary}</p>}
              </div>
              {canWrite && i.status !== 'resolved' && <ResolveIncidentButton incident={i} onSaved={reload} />}
            </div>
          ))}
        </div>
      </StateBlock>
    </div>
  );
}

function ResolveIncidentButton({ incident, onSaved }: { incident: Incident; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <div className="shrink-0 text-right"><button type="button" disabled={busy} onClick={async () => {
    setBusy(true); setError(null);
    try { await api.updateIncident(incident.id, { expectedUpdatedAt: incident.updatedAt, status: 'resolved' }); onSaved(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to resolve incident'); }
    finally { setBusy(false); }
  }} className="rounded-lg border border-[var(--b1)] px-2.5 py-1 text-[11px] font-semibold text-emerald-v hover:bg-[var(--emerald-soft)] disabled:opacity-40">{busy ? 'Saving…' : 'Mark resolved'}</button>{error && <p className="max-w-48 text-[10px] text-red-v">{error}</p>}</div>;
}

function IncidentForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState('low');
  const [summary, setSummary] = useState('');
  const [affectedScope, setScope] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    if (title.trim().length < 2) return;
    setBusy(true); setError(null);
    try { await api.createIncident({ title: title.trim(), severity, summary: summary.trim() || undefined, affectedScope: affectedScope.trim() || undefined }); onSaved(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Unable to create incident'); }
    finally { setBusy(false); }
  }
  return (
    <div className="cc-card p-5 space-y-3">
      <h3 className="text-sm font-bold text-t1">Log incident</h3>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Title" required><TextInput value={title} onChange={e => setTitle(e.target.value)} /></Field>
        <Field label="Severity"><Select value={severity} onChange={e => setSeverity(e.target.value)}>{['low', 'medium', 'high', 'critical'].map(o => <option key={o}>{o}</option>)}</Select></Field>
        <Field label="Affected scope"><TextInput value={affectedScope} onChange={e => setScope(e.target.value)} /></Field>
        <Field label="Summary"><TextInput value={summary} onChange={e => setSummary(e.target.value)} /></Field>
      </div>
      {error && <p className="text-[11px] text-red-v">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-xl border border-[var(--b1)] px-3 py-2 text-sm text-t2 hover:bg-[var(--s3)]">Cancel</button>
        <button type="button" disabled={busy} onClick={save} className="rounded-xl bg-indigo px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">{busy ? 'Saving…' : 'Create'}</button>
      </div>
    </div>
  );
}

// ===== Audit Logs ==========================================================
function AuditLogsSection() {
  const [filters, setFilters] = useState({ action: '', resource: '', from: '', to: '' });
  const [applied, setApplied] = useState({ ...filters, page: '1' });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const { data, loading, error, reload } = useAsync(useCallback(() => api.auditLogs(applied), [applied]));
  const exportQuery = new URLSearchParams(Object.entries(applied).filter(([key, value]) => key !== 'page' && value)).toString();
  return (
    <div className="space-y-4">
      <Note>The audit trail is <strong>append-only</strong> and enforced at the database — entries cannot be edited or deleted, including from this UI.</Note>
      <div className="cc-card p-4 grid gap-2 md:grid-cols-[1fr_1fr_1fr_1fr_auto] items-end">
        <Field label="Action"><TextInput value={filters.action} onChange={e => setFilters(f => ({ ...f, action: e.target.value }))} placeholder="e.g. compliance.evidence.created" /></Field>
        <Field label="Resource"><TextInput value={filters.resource} onChange={e => setFilters(f => ({ ...f, resource: e.target.value }))} /></Field>
        <Field label="From"><TextInput type="date" value={filters.from} onChange={e => setFilters(f => ({ ...f, from: e.target.value }))} /></Field>
        <Field label="To"><TextInput type="date" value={filters.to} onChange={e => setFilters(f => ({ ...f, to: e.target.value }))} /></Field>
        <button type="button" onClick={() => setApplied({ ...filters, page: '1' })} className="rounded-xl bg-indigo px-4 py-2 text-sm font-semibold text-white hover:opacity-90">Apply</button>
      </div>
      <div className="flex items-center justify-end gap-2">
        <button type="button" disabled={exporting} onClick={async () => {
          setExporting(true); setExportError(null);
          try { await downloadCsv(`/v1/compliance/audit-logs/export.csv${exportQuery ? `?${exportQuery}` : ''}`, 'carecommand-audit-export.csv'); }
          catch (caught) { setExportError(caught instanceof Error ? caught.message : 'Export failed'); }
          finally { setExporting(false); }
        }} className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-1.5 text-xs font-semibold text-t2 disabled:opacity-40">
          <Download className="w-3.5 h-3.5" /> {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
        <RefreshButton onClick={reload} />
      </div>
      {exportError && <p className="text-[11px] text-red-v">{exportError}</p>}
      <StateBlock loading={loading} error={error} empty={(data?.items.length ?? 0) === 0}>
        <div className="cc-card divide-y divide-[var(--b0)]">
          {(data?.items ?? []).map(e => (
            <div key={e.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-t1 truncate">{e.action}</p>
                <p className="text-[10px] text-t3 truncate">{e.resource}{e.resourceId ? ` · ${e.resourceId.slice(0, 8)}` : ''} · {e.actor}{e.actorRole ? ` (${e.actorRole})` : ''}{e.ipAddress ? ` · ${e.ipAddress}` : ''}</p>
              </div>
              <span className="text-[10px] text-t3 shrink-0">{new Date(e.occurredAt).toLocaleString()}</span>
            </div>
          ))}
        </div>
        {data && (
          <div className="flex items-center justify-between pt-2">
            <span className="text-[11px] text-t3">Page {data.page} · up to {data.pageSize} events per page</span>
            <div className="flex gap-2">
              <button type="button" disabled={data.page <= 1} onClick={() => setApplied(current => ({ ...current, page: String(data.page - 1) }))} className="rounded-lg border border-[var(--b1)] px-2.5 py-1 text-xs disabled:opacity-40">Previous</button>
              <button type="button" disabled={!data.hasMore} onClick={() => setApplied(current => ({ ...current, page: String(data.page + 1) }))} className="rounded-lg border border-[var(--b1)] px-2.5 py-1 text-xs disabled:opacity-40">Next</button>
            </div>
          </div>
        )}
      </StateBlock>
    </div>
  );
}

// ===== Security Policy =====================================================
function SecurityPolicySection({ canWrite }: { canWrite: boolean }) {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.getSecurityPolicy(), []));
  const [draft, setDraft] = useState<SecurityPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const current = draft ?? data;
  const set = <K extends keyof SecurityPolicy>(key: K, value: SecurityPolicy[K]) => setDraft({ ...(current as SecurityPolicy), [key]: value });

  async function save() {
    if (!draft) return;
    setBusy(true); setSaveError(null);
    try {
      await api.updateSecurityPolicy(draft);
      setDraft(null);
      reload();
    } catch (caught) { setSaveError(caught instanceof Error ? caught.message : 'Unable to update security policy'); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-4">
      <StateBlock loading={loading} error={error}>
        {current && (
          <div className="cc-card p-5 space-y-4">
            {current.requireMfa && <Note tone="info">MFA is enforced. Users without verified TOTP enrollment must complete setup on their next sign-in; enrolled users must pass the MFA challenge.</Note>}
            <div className="grid gap-4 md:grid-cols-2">
              <Toggle checked={current.requireMfa} onChange={v => canWrite && set('requireMfa', v)} label="Require MFA" />
              <Toggle checked={current.failedLoginLockout} onChange={v => canWrite && set('failedLoginLockout', v)} label="Failed-login lockout" />
              <Field label="Password expiry (days, blank = none)"><TextInput type="number" disabled={!canWrite} value={current.passwordExpiryDays ?? ''} onChange={e => set('passwordExpiryDays', e.target.value ? Number(e.target.value) : null)} /></Field>
              <Field label="Session timeout (minutes)"><TextInput type="number" disabled={!canWrite} value={current.sessionTimeoutMinutes} onChange={e => set('sessionTimeoutMinutes', Number(e.target.value))} /></Field>
              <Field label="Data retention (days)"><TextInput type="number" disabled={!canWrite} value={current.dataRetentionDays} onChange={e => set('dataRetentionDays', Number(e.target.value))} /></Field>
              <Field label="Backup frequency"><TextInput disabled={!canWrite} value={current.backupFrequency} onChange={e => set('backupFrequency', e.target.value)} /></Field>
              <Field label="Evidence review frequency"><TextInput disabled={!canWrite} value={current.evidenceReviewFrequency} onChange={e => set('evidenceReviewFrequency', e.target.value)} /></Field>
              <Field label="Allowed IP ranges (comma separated)"><TextInput disabled={!canWrite} value={current.allowedIpRanges.join(', ')} onChange={e => set('allowedIpRanges', e.target.value.split(',').map(s => s.trim()).filter(Boolean))} /></Field>
            </div>
            {!current.allowedIpRangesEnforced && <Note tone="gap">IP ranges are recorded for policy documentation only and are not enforced by authentication yet. Do not rely on this field as an access-control boundary.</Note>}
            {saveError && <p className="text-[11px] text-red-v">{saveError}</p>}
            {canWrite && (
              <div className="flex justify-end gap-2">
                {draft && <button type="button" onClick={() => setDraft(null)} className="rounded-xl border border-[var(--b1)] px-3 py-2 text-sm text-t2 hover:bg-[var(--s3)]">Reset</button>}
                <button type="button" disabled={!draft || busy} onClick={save} className="inline-flex items-center gap-2 rounded-xl bg-indigo px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />} Save policy</button>
              </div>
            )}
            {!canWrite && <p className="text-[11px] text-t3 inline-flex items-center gap-1"><Lock className="w-3 h-3" /> Read-only — auditors cannot change the security policy.</p>}
          </div>
        )}
      </StateBlock>
    </div>
  );
}

// ===== Reports =============================================================
function ReportsSection() {
  return (
    <div className="space-y-4">
      <Note>Reports draw from live data where a system is integrated, and render an explicit gap state (<strong>not integrated / unverified</strong>) where it is not. No system is shown as passing unless the data says so.</Note>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {REPORT_KEYS.map(key => <ReportCard key={key} reportKey={key} />)}
      </div>
    </div>
  );
}

function ReportCard({ reportKey }: { reportKey: ReportKey }) {
  const { data, loading, error, reload } = useAsync(useCallback(() => api.report(reportKey), [reportKey]));
  const report = data as ReportBase | null;
  return (
    <div className="cc-card p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-t1">{REPORT_LABELS[reportKey]}</h3>
        <button type="button" onClick={reload} aria-label="Refresh report" title="Refresh" className="text-t3 hover:text-indigo"><RefreshCw className="w-3.5 h-3.5" /></button>
      </div>
      {loading && <p className="text-[11px] text-t3"><Loader2 className="w-3 h-3 animate-spin inline mr-1" /> Loading…</p>}
      {error && <p className="text-[11px] text-red-v inline-flex items-center gap-1"><X className="w-3 h-3" /> {error}</p>}
      {report && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <IntegrationBadge integrated={report.integrated} status={report.status} />
            {report.integrated === false && <span className="text-[10px] text-t3">gap</span>}
          </div>
          {typeof report.note === 'string' && <p className="text-[11px] text-t3 leading-snug">{report.note}</p>}
          {reportKey === 'mfa' && <p className="text-[11px] text-t3">Adoption: {String((report as { adoptionPct?: number }).adoptionPct ?? 0)}% · {String((report as { totalUsers?: number }).totalUsers ?? 0)} users</p>}
          {reportKey === 'password-policy' && (
            <p className="text-[11px] text-t3">min length {String((report as { minLength?: number }).minLength ?? '—')} · expiry {String((report as { expiryDays?: number | null }).expiryDays ?? 'none')} · lockout {(report as { lockoutEnabled?: boolean }).lockoutEnabled ? 'on' : 'off'}</p>
          )}
          <p className="text-[10px] text-t3">Source: <span className="font-mono">/v1/compliance/reports/{reportKey}</span></p>
        </div>
      )}
    </div>
  );
}
