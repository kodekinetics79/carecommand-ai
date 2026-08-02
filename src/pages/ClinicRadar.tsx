import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { AlertCircle, BarChart3, Radar, ShieldCheck, Sparkles, TrendingUp, Zap, ArrowRight, LoaderCircle } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import RiskBadge from '../components/ui/RiskBadge';
import BentoCard from '../components/ui/BentoCard';
import type { AlertCategory, AlertSeverity } from '../types';
import { apiRequest } from '../lib/api';
import { useApiResource } from '../hooks/useApiResource';

interface ApiBranchOption { id: string; name: string }

const identityBranch = (row: ApiBranchOption) => row;

interface ApiCompetitorRadar {
  id: string;
  name: string;
  distanceKm: string;
  googleRating: string | null;
  reviewVolume: number;
  complaintThemes: string[];
  activeOffers: string[];
  localRankTrend: string;
  weaknessSummary: string;
  opportunityAlert: string;
  marketOpeningRecommendation: string;
  branchId: string;
  createdAt: string;
  updatedAt: string;
  branch: { name: string };
  insights: Array<{ theme: string; complaintCount: number; summary: string }>;
}

interface ApiReputationCase {
  id: string;
  branchId: string;
  branch: { name: string };
  patient?: { firstName: string; lastName: string } | null;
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
}

interface ReputationResponse {
  summary: {
    unresolvedCases: number;
    avgBadReviewRisk: number;
    avgNpsScore: number;
    pendingReviewRequests: number;
  };
  cases: ApiReputationCase[];
  reviewRequests: Array<{ id: string }>;
}

type SignalRow = {
  id: string;
  category: AlertCategory;
  severity: AlertSeverity;
  title: string;
  description: string;
  action: string;
  branchId?: string;
  branchName?: string;
  createdAt: string;
  provenance: 'reputation_case' | 'competitor_record';
};

const categories: { id: AlertCategory | 'all'; label: string }[] = [
  { id: 'all', label: 'All Records' },
  { id: 'operations', label: 'Competitor Records' },
  { id: 'reputation', label: 'Reputation' },
];

const severityOrder: Record<AlertSeverity, number> = { high: 0, medium: 1, low: 2 };

const categoryColor: Record<AlertCategory, { bg: string; text: string; dot: string }> = {
  revenue:    { bg: 'bg-[var(--emerald-soft)]', text: 'text-emerald-v', dot: 'bg-emerald-500' },
  retention:  { bg: 'bg-[var(--blue-soft)]',    text: 'text-blue-v',    dot: 'bg-blue-500' },
  operations: { bg: 'bg-[var(--violet-soft)]',  text: 'text-violet-v',  dot: 'bg-violet-500' },
  reputation: { bg: 'bg-[var(--amber-soft)]',   text: 'text-amber-v',   dot: 'bg-amber-500' },
  staff:      { bg: 'bg-[var(--blue-soft)]',    text: 'text-cyan-v',    dot: 'bg-cyan-500' },
  inventory:  { bg: 'bg-[var(--amber-soft)]',   text: 'text-amber-v',   dot: 'bg-orange-500' },
};

const severityConfig: Record<AlertSeverity, { border: string; glow: string }> = {
  high:   { border: 'border-l-red-500',   glow: 'shadow-red-500/5' },
  medium: { border: 'border-l-amber-500', glow: 'shadow-amber-500/5' },
  low:    { border: 'border-l-[var(--b2)]', glow: '' },
};

function severityFromRisk(value: number): AlertSeverity {
  if (value >= 80) return 'high';
  if (value >= 55) return 'medium';
  return 'low';
}

function storedRating(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 5 ? parsed : null;
}

export default function ClinicRadar() {
  const navigate = useNavigate();
  const { data: branchOptions, loading: branchLoading, error: branchError } = useApiResource<ApiBranchOption, ApiBranchOption>('/v1/branches?limit=100', [], identityBranch);
  const [reputation, setReputation] = useState<ReputationResponse | null>(null);
  const [reputationError, setReputationError] = useState<string | null>(null);
  const [reputationLoading, setReputationLoading] = useState(true);
  const [activeCategory, setActiveCategory] = useState<AlertCategory | 'all'>('all');
  const [activeTab, setActiveTab] = useState<'opportunity' | 'risk'>('opportunity');
  const [selectedBranchId, setSelectedBranchId] = useState<'all' | string>('all');
  const [competitors, setCompetitors] = useState<ApiCompetitorRadar[]>([]);
  const [competitorLoading, setCompetitorLoading] = useState(true);
  const [competitorError, setCompetitorError] = useState<string | null>(null);
  const [reloadIndex, setReloadIndex] = useState(0);

  useEffect(() => {
    let active = true;
    const branchQuery = selectedBranchId === 'all' ? '' : `&branchId=${encodeURIComponent(selectedBranchId)}`;
    void Promise.allSettled([
      apiRequest<ReputationResponse>(`/v1/reputation?limit=10${branchQuery}`),
      apiRequest<ApiCompetitorRadar[]>(`/v1/competitors/radar?limit=10${branchQuery}`),
    ]).then(([reputationResult, competitorResult]) => {
      if (!active) return;
      if (reputationResult.status === 'fulfilled') {
        setReputation(reputationResult.value);
        setReputationError(null);
      }
      else setReputationError(reputationResult.reason instanceof Error ? reputationResult.reason.message : 'Unable to load reputation records');
      if (competitorResult.status === 'fulfilled') {
        setCompetitors(competitorResult.value);
        setCompetitorError(null);
      }
      else setCompetitorError(competitorResult.reason instanceof Error ? competitorResult.reason.message : 'Unable to load competitor records');
      setReputationLoading(false);
      setCompetitorLoading(false);
    });
    return () => {
      active = false;
    };
  }, [reloadIndex, selectedBranchId]);

  const signals = useMemo<SignalRow[]>(() => {
    const reputationSignals = (reputation?.cases ?? []).map(caseRow => ({
      id: caseRow.id,
      category: 'reputation' as const,
      severity: severityFromRisk(caseRow.badReviewRisk),
      title: `${caseRow.branch.name}: ${caseRow.workflowStatus}`,
      description: caseRow.unresolvedComplaint,
      action: caseRow.recoveryWorkflow,
      branchId: caseRow.branchId,
      branchName: caseRow.branch.name,
      createdAt: caseRow.createdAt,
      provenance: 'reputation_case' as const,
    }));

    const competitorSignals = competitors.map(competitor => {
      const rating = storedRating(competitor.googleRating);
      const severity: AlertSeverity = competitor.reviewVolume > 350 || (rating !== null && rating <= 4.2)
        ? 'high'
        : rating !== null && rating <= 4.5
          ? 'medium'
          : 'low';
      return {
        id: competitor.id,
        category: 'operations' as const,
        severity,
        title: `${competitor.name} near ${competitor.branch.name}`,
        description: `${competitor.reviewVolume} stored reviews, ${rating === null ? 'rating unavailable (rating provenance absent)' : `${rating.toFixed(1)} stored rating (source provenance not recorded)`}${competitor.complaintThemes.length ? `, themes: ${competitor.complaintThemes.join(' · ')}` : ''}.`,
        action: competitor.marketOpeningRecommendation,
        branchId: competitor.branchId,
        branchName: competitor.branch.name,
        createdAt: competitor.createdAt,
        provenance: 'competitor_record' as const,
      };
    });

    return [...reputationSignals, ...competitorSignals];
  }, [competitors, reputation]);

  const visibleSignals = useMemo(() => selectedBranchId === 'all'
    ? signals
    : signals.filter(signal => signal.branchId === selectedBranchId), [selectedBranchId, signals]);

  const filtered = useMemo(() => {
    let list = activeCategory === 'all' ? visibleSignals : visibleSignals.filter(a => a.category === activeCategory);
    if (activeTab === 'risk') list = list.filter(a => a.severity === 'high' || a.severity === 'medium');
    return [...list].sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  }, [activeCategory, activeTab, visibleSignals]);

  const selectedBranchName = selectedBranchId === 'all' ? 'All clinics' : branchOptions.find(branch => branch.id === selectedBranchId)?.name ?? 'All clinics';
  const visibleCompetitors = selectedBranchId === 'all'
    ? competitors
    : competitors.filter(competitor => competitor.branchId === selectedBranchId);
  const highCount = visibleSignals.filter(signal => signal.severity === 'high').length;
  const medCount = visibleSignals.filter(signal => signal.severity === 'medium').length;
  const sourceErrors = [
    reputationError ? `Reputation records: ${reputationError}` : null,
    competitorError ? `Competitor records: ${competitorError}` : null,
    branchError ? `Clinic list: ${branchError}` : null,
  ].filter((value): value is string => value !== null);
  const loading = reputationLoading || competitorLoading || branchLoading;
  const hasStoredData = reputation !== null || competitors.length > 0;
  const timeline = [...visibleSignals].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const visibleBranchOptions = selectedBranchId === 'all' ? branchOptions : branchOptions.filter(branch => branch.id === selectedBranchId);

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="ClinicRadar"
        subtitle="Stored reputation and competitor records with transparent rule-based prioritization. This page does not estimate revenue, confidence, or branch health."
        badge={sourceErrors.length ? 'Partial / Data Error' : loading ? 'Loading stored records' : `${visibleSignals.length} Derived Records`}
        badgeColor={sourceErrors.length ? 'red' : 'blue'}
        actions={
          <button
            type="button"
            onClick={() => {
              setReputationLoading(true);
              setCompetitorLoading(true);
              setReputationError(null);
              setCompetitorError(null);
              setReloadIndex(current => current + 1);
            }}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-xl bg-[var(--s3)] px-4 py-2 text-sm font-semibold text-t1 hover:bg-[var(--s3)] border border-[var(--b1)] transition"
          >
            <Radar className="w-4 h-4" /> {loading ? 'Refreshing…' : 'Refresh stored data'}
          </button>
        }
      />

      {sourceErrors.length > 0 && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          ClinicRadar could not load every source. {sourceErrors.join(' · ')}
        </div>
      )}

      {loading && !hasStoredData && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3 text-sm text-t2">
          <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading stored reputation and competitor records…
        </div>
      )}

      {/* Summary KPI strip */}
      {hasStoredData && <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <div className="bg-[var(--s2)] rounded-2xl border border-[var(--b1)] p-4">
          <p className="text-[10px] font-bold uppercase tracking-widest text-t3 mb-2">Visible Records</p>
          <p className="text-2xl font-bold text-t1 tabular-nums">{visibleSignals.length}</p>
          <p className="text-xs text-t3 mt-0.5">Derived from loaded sources</p>
        </div>
        <div className="bg-[var(--red-soft)] rounded-2xl border border-[var(--b1)] p-4">
          <p className="text-[10px] font-bold uppercase tracking-widest text-red-v mb-2">High Priority</p>
          <p className="text-2xl font-bold text-red-v tabular-nums">{highCount}</p>
          <p className="text-xs text-red-v/70 mt-0.5">Risk ≥80; rating ≤4.2; or reviews &gt;350</p>
        </div>
        <div className="bg-[var(--amber-soft)] rounded-2xl border border-[var(--b1)] p-4">
          <p className="text-[10px] font-bold uppercase tracking-widest text-amber-v mb-2">Medium Priority</p>
          <p className="text-2xl font-bold text-amber-v tabular-nums">{medCount}</p>
          <p className="text-xs text-amber-v/70 mt-0.5">Risk ≥55 or rating ≤4.5</p>
        </div>
        <div className="bg-[var(--violet-soft)] rounded-2xl border border-[var(--b1)] p-4">
              <p className="text-[10px] font-bold uppercase tracking-widest text-violet-v mb-2">Value Evidence</p>
              <p className="text-lg font-bold text-violet-v tabular-nums">Unavailable</p>
              <p className="text-xs text-violet-v/70 mt-0.5">No source-backed estimate</p>
            </div>
          </div>}

      {branchOptions.length > 0 && <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-3">
        <p className="text-xs font-semibold text-t2">Clinic</p>
        <select
          aria-label="Clinic"
          value={selectedBranchId}
          onChange={e => {
            setReputation(null);
            setCompetitors([]);
            setReputationLoading(true);
            setCompetitorLoading(true);
            setReputationError(null);
            setCompetitorError(null);
            setSelectedBranchId(e.target.value);
          }}
          className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-xs text-t1 outline-none"
        >
          <option value="all">All clinics</option>
          {branchOptions.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
        </select>
        <p className="text-xs text-t3">Showing signals for {selectedBranchName}.</p>
      </div>}

      {!loading && !hasStoredData && sourceErrors.length === 0 && (
        <div className="rounded-2xl border border-dashed border-[var(--b1)] bg-[var(--s2)] px-4 py-6 text-center text-sm text-t3">No stored reputation, competitor, or clinic records are available.</div>
      )}

      {hasStoredData && <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        {/* Main alert board */}
        <div className="space-y-4">

          {/* Filters */}
          <div className="cc-card p-4">
            <div className="flex items-center justify-between gap-3 mb-4">
              <div className="flex items-center gap-2 flex-wrap">
                {categories.map(cat => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setActiveCategory(cat.id)}
                    className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all ${
                      activeCategory === cat.id
                        ? 'bg-[var(--indigo)] text-white'
                        : 'bg-[var(--s3)] text-t2 hover:bg-[var(--s3)] hover:text-t1'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 bg-[var(--s3)] p-1 rounded-xl shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveTab('opportunity')}
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition-all ${activeTab === 'opportunity' ? 'bg-[var(--s2)] text-t1' : 'text-t3'}`}
                >
                  All Priorities
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('risk')}
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition-all ${activeTab === 'risk' ? 'bg-[var(--s2)] text-t1' : 'text-t3'}`}
                >
                  Risks
                </button>
              </div>
            </div>

            <div className="space-y-3">
              {filtered.length === 0 && <p className="py-4 text-center text-xs text-t3">No loaded records match these filters.</p>}
              {filtered.map((alert) => {
                const cat = categoryColor[alert.category];
                const sev = severityConfig[alert.severity];
                return (
                  <div key={alert.id} className={`rounded-2xl border border-[var(--b1)] border-l-2 p-4 hover:bg-[var(--s3)] transition-all ${sev.border} ${sev.glow}`}>
                    <div className="flex items-start gap-3">
                      <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${cat.bg}`}>
                        <span className={`w-2.5 h-2.5 rounded-full ${cat.dot}`} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-3 mb-1">
                          <p className="text-sm font-bold text-t1 leading-tight">{alert.title}</p>
                          <div className="flex items-center gap-2 shrink-0">
                            <RiskBadge level={alert.severity} size="sm" />
                          </div>
                        </div>

                        <div className="flex items-center gap-2 mb-2">
                          <span className={`text-[10px] font-bold uppercase tracking-widest px-2 py-0.5 rounded-full ${cat.bg} ${cat.text}`}>
                            {alert.category}
                          </span>
                          {alert.branchId && (
                            <span className="text-[10px] text-t3">·</span>
                          )}
                        </div>

                        <p className="text-xs text-t3 leading-relaxed mb-3">{alert.description}</p>

                        <div className="flex items-center justify-between gap-3">
                          <p className="text-[10px] text-t3">Rule-based priority · source: {alert.provenance.replace('_', ' ')}</p>
                          <div className="flex items-center gap-2">
                          <button type="button" onClick={() => navigate(
                            alert.category === 'reputation' ? '/reviews' :
                            alert.category === 'staff' ? '/staff' :
                            alert.category === 'inventory' ? '/inventory' :
                            '/campaigner',
                            alert.category === 'revenue' || alert.category === 'retention'
                              ? { state: { title: alert.title, branchName: alert.branchId ? branchOptions.find(branch => branch.id === alert.branchId)?.name : undefined, recommendedAction: alert.action } }
                              : undefined,
                          )} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--indigo)] text-white text-xs font-semibold hover:opacity-90 transition-colors">
                              <Zap className="w-3 h-3" /> Open workflow
                            </button>
                          </div>
                        </div>

                        <div className="mt-3 p-2.5 rounded-xl bg-[var(--s3)] border border-[var(--b1)]">
                          <p className="text-[11px] font-semibold text-t2">
                            <span className="text-t3 mr-1">
                              {alert.provenance === 'competitor_record'
                                ? 'Stored source suggestion — verify before use:'
                                : 'Stored workflow field:'}
                            </span>
                            {alert.action}
                          </p>
                          {alert.provenance === 'competitor_record' && (
                            <p className="mt-1 text-[10px] text-t3">Source provenance is not verified on this screen.</p>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right sidebar */}
        <div className="space-y-4">
          {/* Branch heatmap */}
          <BentoCard title="Nearby Competitors" subtitle="Stored ratings, review counts, and complaint themes" headerRight={
            <span className={`badge ${competitorLoading ? 'badge-blue' : 'badge-emerald'}`}>{competitorLoading ? 'Loading' : 'Stored records'}</span>
          }>
            <div className="space-y-3">
              {!competitorLoading && competitorError && (
                <p className="text-xs text-red-700">Competitor records are unavailable; an empty stored result is not inferred.</p>
              )}
              {!competitorLoading && !competitorError && visibleCompetitors.length === 0 && (
                <p className="text-xs text-t3">No stored competitor rows returned for the selected clinic.</p>
              )}
              {visibleCompetitors.map((competitor) => (
                <div key={competitor.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-t1">{competitor.name}</p>
                      <p className="text-[10px] text-t3 mt-0.5">{competitor.branch.name} · {competitor.distanceKm} km away</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-sm font-bold text-t1">{storedRating(competitor.googleRating)?.toFixed(1) ?? 'Unavailable'}</p>
                      <p className="text-[10px] text-t3">{competitor.reviewVolume} reviews · rating source not recorded</p>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {competitor.activeOffers.slice(0, 2).map(offer => (
                      <span key={offer} className="badge badge-blue">{offer}</span>
                    ))}
                  </div>
                  <p className="text-xs text-t2 mt-2"><span className="font-semibold">Stored source summary — unverified:</span> {competitor.weaknessSummary}</p>
                  <p className="text-[11px] text-amber-v mt-2"><span className="font-semibold">Stored source alert — unverified:</span> {competitor.opportunityAlert}</p>
                  <p className="text-[11px] text-t3 mt-1">Weak themes: {competitor.complaintThemes.join(' · ')}</p>
                  <p className="text-[11px] text-indigo mt-2 font-semibold">Stored source suggestion — verify before use: {competitor.marketOpeningRecommendation}</p>
                  <p className="text-[10px] text-t3 mt-1">Source provenance is not verified on this screen.</p>
                  <p className="text-[10px] text-t3 mt-1">Stored {new Date(competitor.createdAt).toLocaleDateString()}</p>
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Records by Clinic" subtitle="Counts only; not a health or performance score" headerRight={<BarChart3 className="w-4 h-4 text-t3" />}>
            <div className="space-y-3">
              {visibleBranchOptions.map((branch) => {
                const signalCount = signals.filter(signal => signal.branchId === branch.id || signal.branchName === branch.name).length;
                return (
                <div key={branch.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-t2 truncate">{branch.name}</p>
                    <span className="badge badge-blue">{signalCount}</span>
                  </div>
                  <p className="mt-1 text-[11px] text-t3">Loaded reputation cases and competitor records</p>
                </div>
              );})}
            </div>
          </BentoCard>

          {/* Signal timeline */}
          <BentoCard title="Signal Timeline" subtitle="Recent detections">
            <div className="space-y-3">
              {timeline.slice(0, 6).map((alert, i) => (
                <div key={alert.id} className="flex items-start gap-3">
                  <div className="flex flex-col items-center gap-1">
                    <div className={`w-2 h-2 rounded-full mt-1 shrink-0 ${
                      alert.severity === 'high' ? 'bg-red-500' :
                      alert.severity === 'medium' ? 'bg-amber-500' : 'bg-[var(--b2)]'
                    }`} />
                    {i < 5 && <div className="w-px h-6 bg-[var(--b1)]" />}
                  </div>
                  <div className="flex-1 min-w-0 pb-1">
                    <p className="text-xs font-semibold text-t1 leading-tight">{alert.title.split(':')[0]}</p>
                    <p className="text-[10px] text-t3 mt-0.5">
                      {new Date(alert.createdAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} ·{' '}
                      {new Date(alert.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

          {/* Guardrails */}
          <BentoCard title="Workflow Boundaries" subtitle="What this screen does and does not do">
            <div className="space-y-2.5">
              {[
                'This screen does not diagnose, send outreach, or launch campaigns.',
                'Campaign links open a separate governed workflow; they do not authorize execution.',
                'Priority is a documented UI rule, not model confidence or clinical risk.',
                'Stored competitor content and provenance require operator verification.',
              ].map((text, i) => (
                <div key={i} className="flex items-center gap-2.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                  <p className="text-xs text-t2">{text}</p>
                </div>
              ))}
            </div>
            <div className="mt-3 p-3 rounded-xl bg-[var(--s2)] border border-[var(--b1)]">
              <div className="flex items-center gap-2">
                <TrendingUp className="w-3.5 h-3.5 text-emerald-v shrink-0" />
                <p className="text-xs font-semibold text-t2">No compliance, safety, or violation status is inferred by this page.</p>
              </div>
            </div>
          </BentoCard>

          {/* Quick actions */}
          <BentoCard title="Quick Actions" subtitle="Common commands">
            <div className="space-y-2">
              {[
                { label: 'Review campaign workspace', icon: <Sparkles className="w-3.5 h-3.5" />, action: () => navigate('/campaigner') },
                { label: 'Review scheduling records', icon: <AlertCircle className="w-3.5 h-3.5" />, action: () => navigate('/scheduling') },
                { label: 'Review receptionist queue', icon: <TrendingUp className="w-3.5 h-3.5" />, action: () => navigate('/ai-receptionist') },
              ].map((a) => (
                <button key={a.label} type="button" onClick={a.action} className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl border border-[var(--b1)] hover:border-[var(--b2)] hover:bg-[var(--s3)] transition-all text-left group">
                  <div className="text-t3 group-hover:text-indigo transition-colors">{a.icon}</div>
                  <span className="text-xs font-semibold text-t2 group-hover:text-t1 transition-colors flex-1">{a.label}</span>
                  <ArrowRight className="w-3.5 h-3.5 text-t3 group-hover:text-indigo transition-all" />
                </button>
              ))}
            </div>
          </BentoCard>
        </div>
      </div>}
    </div>
  );
}
