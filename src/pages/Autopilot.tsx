import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Activity, AlertTriangle, ArrowRight, Bot, CheckCircle2, Clock3,
  DollarSign, FileCheck2, Loader2, RefreshCw, ShieldCheck, Sparkles, Users,
  WandSparkles, Zap,
} from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import { apiRequest } from '../lib/api';
import { formatCurrency } from '../utils/formatters';

type ApiApprovalStatus = 'PENDING' | 'APPROVED' | 'DISMISSED' | 'EXECUTED' | 'FAILED';

interface PlaybookConfig {
  autonomyLevel?: number; icon?: string; trigger?: string; action?: string;
  runs?: number; successRate?: number; outcomeValue?: number; outcomeLabel?: string;
  monthlyHoursSaved?: number; guardrailBlocks?: number;
}
interface ApiPlaybook {
  id: string; key: string; name: string; description: string;
  status: 'LIVE' | 'DRAFT' | 'PAUSED'; config: PlaybookConfig;
}
interface ApiApproval {
  id: string; title: string; reason: string;
  payload: { scope?: string; value?: string; kind?: string; execution?: { state?: string; actionType?: string; resource?: string; resourceId?: string; code?: string } };
  confidence: number; status: ApiApprovalStatus; reviewedAt?: string | null;
  playbook?: { key: string; name: string } | null;
  executionCapability: {
    executable: boolean;
    actionType: 'CREATE_STAFF_TASK' | null;
    mode: 'allowlisted_internal_action' | 'manual_review_only';
    reason: string | null;
  };
  dispatch: {
    state: 'not_approved' | 'pending_dispatch' | 'queued' | 'dispatch_failed' | 'executed' | 'failed' | 'not_applicable';
    capability: { available: boolean; mode: 'background_queue' | 'manual_retry_required'; reason: string | null };
    canRetry: boolean;
  };
}

const ICONS: Record<string, React.ElementType> = {
  clock: Clock3, activity: Activity, users: Users, wand: WandSparkles,
};
const iconFor = (key?: string) => ICONS[key ?? ''] ?? Bot;

function fmtTime(iso?: string | null) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function Autopilot() {
  const navigate = useNavigate();
  const [playbooks, setPlaybooks] = useState<ApiPlaybook[]>([]);
  const [approvals, setApprovals] = useState<ApiApproval[]>([]);
  const [trail, setTrail] = useState<ApiApproval[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadWarning, setLoadWarning] = useState<string | null>(null);
  const [sourceAvailability, setSourceAvailability] = useState({ playbooks: false, pending: false, trail: false });
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const results = await Promise.allSettled([
        apiRequest<ApiPlaybook[]>('/v1/autopilot/playbooks'),
        apiRequest<ApiApproval[]>('/v1/autopilot/approvals?status=PENDING'),
        apiRequest<ApiApproval[]>('/v1/autopilot/approvals?status=EXECUTED'),
        apiRequest<ApiApproval[]>('/v1/autopilot/approvals?status=APPROVED'),
        apiRequest<ApiApproval[]>('/v1/autopilot/approvals?status=FAILED'),
      ]);
      const [playbookResult, pendingResult, executedResult, approvedResult, failedResult] = results;
      const successfulSources = results.filter(result => result.status === 'fulfilled').length;
      if (successfulSources === 0) throw new Error('Autopilot review data could not be loaded.');
      const pb = playbookResult.status === 'fulfilled' ? playbookResult.value : [];
      const pending = pendingResult.status === 'fulfilled' ? pendingResult.value : [];
      const executed = executedResult.status === 'fulfilled' ? executedResult.value : [];
      const approved = approvedResult.status === 'fulfilled' ? approvedResult.value : [];
      const failed = failedResult.status === 'fulfilled' ? failedResult.value : [];
      const unavailable = [
        playbookResult.status === 'rejected' ? 'playbook configuration and KPI estimates' : null,
        pendingResult.status === 'rejected' ? 'pending approvals' : null,
        executedResult.status === 'rejected' || approvedResult.status === 'rejected' || failedResult.status === 'rejected'
          ? 'execution history'
          : null,
      ].filter((value): value is string => value !== null);
      setPlaybooks(pb);
      setApprovals(pending);
      setTrail([...executed, ...approved, ...failed].sort((a, b) => (b.reviewedAt ?? '').localeCompare(a.reviewedAt ?? '')).slice(0, 6));
      setSelectedId(current => current || pb[0]?.id || '');
      setSourceAvailability({
        playbooks: playbookResult.status === 'fulfilled',
        pending: pendingResult.status === 'fulfilled',
        trail: executedResult.status === 'fulfilled' && approvedResult.status === 'fulfilled' && failedResult.status === 'fulfilled',
      });
      setLoadError(null);
      setLoadWarning(unavailable.length > 0 ? `Unavailable for this account or request: ${unavailable.join(', ')}.` : null);
      return true;
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Autopilot review data could not be loaded.');
      setLoadWarning(null);
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => { void loadData(); }, 0);
    return () => window.clearTimeout(initialLoad);
  }, [loadData]);

  const kpis = useMemo(() => {
    const sum = (f: (c: PlaybookConfig) => number) => playbooks.reduce((s, p) => s + (f(p.config) || 0), 0);
    return {
      valueRecovered: sum(c => c.outcomeValue ?? 0),
      agentActions: sum(c => c.runs ?? 0),
      hoursSaved: sum(c => c.monthlyHoursSaved ?? 0),
      guardrailBlocks: sum(c => c.guardrailBlocks ?? 0),
      enabled: playbooks.filter(p => p.status === 'LIVE').length,
    };
  }, [playbooks]);

  const pendingCount = approvals.filter(a => a.status === 'PENDING').length;
  const selected = playbooks.find(p => p.id === selectedId) ?? null;

  const updateApproval = async (id: string, decision: 'approve' | 'dismiss') => {
    setActionError(null);
    setActionBusy(id);
    try {
      await apiRequest(`/v1/autopilot/approvals/${id}/${decision}`, { method: 'POST' });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The review decision was not recorded.');
    } finally {
      await loadData();
      setActionBusy(null);
    }
  };

  const retryDispatch = async (id: string) => {
    setActionError(null);
    setActionBusy(id);
    try {
      await apiRequest(`/v1/autopilot/approvals/${id}/dispatch`, { method: 'POST' });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Dispatch could not be confirmed; the approved action remains available for retry.');
    } finally {
      await loadData();
      setActionBusy(null);
    }
  };

  if (loading) return <div className="cc-card p-12 text-center"><Loader2 className="inline w-6 h-6 animate-spin text-indigo" /></div>;

  if (loadError) return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="CareFlow Autopilot"
        subtitle="Supervised AI review with human approval and narrowly allowlisted internal actions."
        badge="Data unavailable"
        badgeColor="red"
      />
      <div role="alert" className="rounded-xl border border-red-v/40 bg-[var(--red-soft)] p-3 text-xs font-semibold text-red-v">
        {loadError} No execution state, KPI value, or empty-state claim is inferred from missing data.
      </div>
    </div>
  );

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="CareFlow Autopilot"
        subtitle="Supervised AI review with human approval and narrowly allowlisted internal actions."
        badge="Supervised advisory"
        badgeColor="blue"
      />

      {loadWarning && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-[var(--amber-soft)] p-3 text-xs font-semibold text-amber-v">
          {loadWarning} Values and empty states from unavailable sources are hidden.
        </div>
      )}

      {sourceAvailability.playbooks && <div className="autopilot-hero">
        <div className="relative grid gap-6 lg:grid-cols-[1fr_auto] lg:items-center">
          <div>
            <div className="mb-2 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-indigo" />
              <p className="text-xs font-bold uppercase tracking-widest text-indigo">Governed action review</p>
            </div>
            <h2 className="max-w-3xl text-xl font-bold leading-snug text-t1">
              Configured playbooks report {formatCurrency(kpis.valueRecovered)} in estimated opportunity across {kpis.agentActions} reported runs.
            </h2>
            <p className="mt-2 max-w-3xl text-sm leading-relaxed text-t2">
              These are playbook-supplied estimates, not verified recovery. Every executable action requires human approval and a production allowlisted handler with durable evidence.
            </p>
          </div>
          <div className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-5 py-4">
            <p className="text-[10px] font-bold uppercase tracking-widest text-indigo">Execution model</p>
            <p className="mt-1 text-lg font-bold text-t1">Human approved</p>
            <p className="text-xs text-t3">Unsupported actions stay manual</p>
          </div>
        </div>
      </div>}

      {sourceAvailability.playbooks && <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Estimated Opportunity" value={formatCurrency(kpis.valueRecovered)} subtitle="Configured estimate, not recovery" icon={<DollarSign className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Reported Runs" value={String(kpis.agentActions)} subtitle={`Playbook telemetry across ${playbooks.length}`} icon={<Bot className="w-4 h-4" />} accent="violet" />
        <StatCard title="Estimated Time" value={`${kpis.hoursSaved}h`} subtitle="Configured monthly estimate" icon={<Clock3 className="w-4 h-4" />} accent="blue" />
        <StatCard title="Reported Guardrails" value={String(kpis.guardrailBlocks)} subtitle="Playbook-supplied count" icon={<ShieldCheck className="w-4 h-4" />} accent="amber" />
      </div>}

      <div className="grid gap-4 xl:grid-cols-[1fr_390px]">
        <div className="space-y-4">
          {sourceAvailability.playbooks ? <BentoCard
            title="Configured Playbooks"
            subtitle="Advisory workflows and reported metrics"
            headerRight={<span className="badge badge-blue">{kpis.enabled} enabled for review</span>}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              {playbooks.map(pb => {
                const Icon = iconFor(pb.config.icon);
                const isSelected = pb.id === selectedId;
                const outcome = pb.config.outcomeValue ? formatCurrency(pb.config.outcomeValue) : (pb.config.outcomeLabel ?? '—');
                return (
                  <button
                    key={pb.id}
                    type="button"
                    onClick={() => setSelectedId(pb.id)}
                    className={`text-left rounded-2xl border p-4 transition-all ${
                      isSelected ? 'border-[var(--indigo)] bg-[var(--indigo-soft)] shadow-sm' : 'border-[var(--b1)] hover:border-[var(--b2)] hover:bg-[var(--s3)]'
                    }`}
                  >
                    <div className="mb-3 flex items-start justify-between gap-3">
                      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--s3)] text-indigo"><Icon className="w-4 h-4" /></div>
                      <span className="badge badge-blue">{pb.status === 'LIVE' ? 'review enabled' : pb.status.toLowerCase()}</span>
                    </div>
                    <p className="text-sm font-bold text-t1">{pb.name}</p>
                    <p className="mt-1 text-[11px] leading-relaxed text-t3">{pb.config.action ?? pb.description}</p>
                    <div className="mt-3 grid grid-cols-3 gap-2 border-t border-[var(--b1)] pt-3">
                      <div><p className="text-xs font-bold text-t1">{outcome}</p><p className="text-[10px] text-t3">Estimate</p></div>
                      <div><p className="text-xs font-bold text-t1">{pb.config.runs ?? 0}</p><p className="text-[10px] text-t3">Reported runs</p></div>
                      <div><p className="text-xs font-bold text-t1">{pb.config.successRate ?? 0}%</p><p className="text-[10px] text-t3">Reported rate</p></div>
                    </div>
                  </button>
                );
              })}
              {playbooks.length === 0 && <p className="text-xs text-t3 py-4">No playbooks configured.</p>}
            </div>
          </BentoCard> : (
            <BentoCard title="Configured Playbooks" subtitle="Tenant-wide governance configuration">
              <p className="text-xs text-t3 py-4">Playbook configuration and its KPI estimates are unavailable for this branch-scoped view.</p>
            </BentoCard>
          )}

          {selected && (
            <BentoCard title="Explainable Decision Trace" subtitle="Why the selected agent takes action" headerRight={<FileCheck2 className="w-4 h-4 text-indigo" />}>
              <div className="space-y-3">
                {[
                  { label: '1 · Detect', text: selected.config.trigger ?? selected.description, icon: Activity, color: 'text-blue-v bg-[var(--blue-soft)]' },
                  { label: '2 · Validate', text: 'Validate the allowlisted action schema, tenant branch or assignee references, and current approval state.', icon: ShieldCheck, color: 'text-emerald-v bg-[var(--emerald-soft)]' },
                  { label: '3 · Human review', text: 'An authorized staff member decides whether to approve or dismiss the proposed operational action.', icon: Sparkles, color: 'text-violet-v bg-[var(--violet-soft)]' },
                  { label: '4 · Approve, execute, or handle manually', text: 'A human reviews the proposal. Only allowlisted internal handlers can execute; every other action remains manual and must never be presented as executed.', icon: Zap, color: 'text-amber-v bg-[var(--amber-soft)]' },
                ].map(step => {
                  const Icon = step.icon;
                  return (
                    <div key={step.label} className="flex items-start gap-3 rounded-xl border border-[var(--b1)] p-3">
                      <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${step.color}`}><Icon className="w-4 h-4" /></div>
                      <div>
                        <p className="text-xs font-bold text-t1">{step.label}</p>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-t3">{step.text}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </BentoCard>
          )}
        </div>

        <div className="space-y-4">
          <BentoCard
            title="Approval Inbox"
            subtitle="Higher-impact decisions need you"
            headerRight={<span className="badge badge-amber">{pendingCount} pending</span>}
          >
            <div className="space-y-3">
              {approvals.map(item => (
                <div key={item.id} className="rounded-xl border border-[var(--b1)] p-3.5">
                  <div className="mb-1.5 flex items-start justify-between gap-2">
                    <p className="text-xs font-bold leading-tight text-t1">{item.title}</p>
                    {item.payload.value && <span className="badge badge-emerald shrink-0">{item.payload.value}</span>}
                  </div>
                  <p className="text-[11px] leading-relaxed text-t3">{item.reason}</p>
                  <div className="mt-2 flex items-center justify-between gap-2 text-[10px]">
                    <span className="font-semibold text-t2">{item.payload.scope ?? item.playbook?.name ?? 'Governed agent action'}</span>
                    <span className="font-bold text-violet-v">{item.confidence}% confidence</span>
                  </div>
                  <div className="mt-2"><ProgressBar value={item.confidence} color="violet" size="xs" /></div>
                  <p className={`mt-2 text-[10px] font-semibold ${item.executionCapability.executable ? 'text-emerald-v' : 'text-amber-v'}`}>
                    {item.executionCapability.executable
                      ? 'Allowlisted action: create one internal staff task after approval.'
                      : item.executionCapability.reason ?? 'Manual handling required; no executable handler is configured.'}
                  </p>
                  {item.status === 'PENDING' ? (
                    <div className="mt-3 flex gap-2">
                      <button type="button" disabled={!item.executionCapability.executable || actionBusy === item.id} title={item.executionCapability.reason ?? 'Approve allowlisted action'} onClick={() => void updateApproval(item.id, 'approve')} className="flex-1 rounded-lg bg-[var(--indigo)] px-2 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">Approve allowlisted action</button>
                      <button type="button" disabled={actionBusy === item.id} onClick={() => void updateApproval(item.id, 'dismiss')} className="rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[11px] font-semibold text-t3 hover:bg-[var(--s3)] disabled:opacity-40">Dismiss</button>
                    </div>
                  ) : (
                    <p className={`mt-3 flex items-center gap-1 text-[11px] font-bold ${item.status === 'APPROVED' ? 'text-emerald-v' : 'text-t3'}`}>
                      <CheckCircle2 className="w-3.5 h-3.5" /> {item.status === 'APPROVED' ? 'Queued; execution is not yet confirmed' : 'Dismissed'}
                    </p>
                  )}
                </div>
              ))}
              {actionError && <p role="alert" className="text-xs font-semibold text-red-v">{actionError}</p>}
              {sourceAvailability.pending && approvals.length === 0 && <p className="text-xs text-t3 py-3">No decisions awaiting approval.</p>}
              {!sourceAvailability.pending && <p className="text-xs text-t3 py-3">Pending approvals are unavailable.</p>}
            </div>
          </BentoCard>

          <BentoCard title="Execution Evidence" subtitle="Executed, queued, and failed states stay distinct" headerRight={<Activity className="w-4 h-4 text-indigo" />}>
            <div className="space-y-3">
              {trail.map(item => {
                const kind = item.status === 'EXECUTED' ? 'success' : item.status === 'FAILED' || item.dispatch.state === 'dispatch_failed' ? 'guardrail' : item.dispatch.state === 'queued' ? 'queued' : 'pending';
                const stateLabel = item.status === 'EXECUTED' ? 'Executed'
                  : item.status === 'FAILED' ? 'Failed safely'
                    : item.dispatch.state === 'dispatch_failed' ? 'Retry required'
                    : item.dispatch.state === 'queued' ? 'Queued'
                      : 'Approved · Pending dispatch';
                return (
                  <div key={item.id} className="flex items-start gap-2.5 rounded-lg border border-[var(--b1)] p-2.5">
                    <div className={`mt-1 h-2 w-2 shrink-0 rounded-full ${kind === 'success' ? 'bg-[var(--emerald)]' : kind === 'guardrail' ? 'bg-[var(--amber)]' : 'bg-[var(--indigo)]'}`} />
                    <div className="min-w-0 flex-1">
                      <p className="text-[11px] font-semibold leading-tight text-t1">{item.title}</p>
                      <p className="mt-0.5 text-[10px] text-t3">{fmtTime(item.reviewedAt)} · {item.playbook?.name ?? 'Autopilot'}</p>
                      {item.status === 'APPROVED' && !item.dispatch.capability.available && (
                        <p className="mt-1 text-[10px] text-amber-v">{item.dispatch.capability.reason}</p>
                      )}
                      {item.status === 'APPROVED' && item.dispatch.canRetry && (
                        <button type="button" disabled={actionBusy === item.id} onClick={() => void retryDispatch(item.id)} className="mt-1.5 inline-flex items-center gap-1 text-[10px] font-bold text-indigo disabled:opacity-40">
                          <RefreshCw className="h-3 w-3" /> Retry dispatch
                        </button>
                      )}
                    </div>
                    <span className={`text-[10px] font-bold shrink-0 ${kind === 'success' ? 'text-emerald-v' : kind === 'guardrail' || kind === 'pending' ? 'text-amber-v' : 'text-indigo'}`}>{stateLabel}</span>
                  </div>
                );
              })}
              {sourceAvailability.trail && trail.length === 0 && <p className="text-xs text-t3 py-2">No reviewed execution records yet.</p>}
              {!sourceAvailability.trail && trail.length === 0 && <p className="text-xs text-t3 py-2">Execution history is unavailable.</p>}
            </div>
            <button type="button" onClick={() => navigate('/control-plane')} className="mt-4 flex w-full items-center justify-center gap-1 rounded-xl border border-dashed border-[var(--b2)] py-2 text-xs font-semibold text-indigo hover:bg-[var(--s3)]">
              View full audit log <ArrowRight className="w-3 h-3" />
            </button>
          </BentoCard>

          <div className="rounded-2xl border border-[var(--amber-soft)] bg-[var(--amber-soft)] p-4">
            <div className="mb-1.5 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-v" />
              <p className="text-xs font-bold text-amber-v">Safe by design</p>
            </div>
            <p className="text-[11px] leading-relaxed text-t2">
              Clinical advice, diagnosis, treatment changes, and consent exceptions always remain outside Autopilot.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
