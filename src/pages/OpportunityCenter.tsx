import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { CircleDollarSign, AlertTriangle, Target, Gauge, TrendingUp, Sparkles } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import BentoCard from '../components/ui/BentoCard';
import OpportunityMetricCard from '../components/opportunity/OpportunityMetricCard';
import RevenueLeakCard from '../components/opportunity/RevenueLeakCard';
import OpportunityRankingPanel from '../components/opportunity/OpportunityRankingPanel';
import OpportunityActionDrawer from '../components/opportunity/OpportunityActionDrawer';
import EmptyStatePremium from '../components/ui/EmptyStatePremium';
import { formatRecordedAmount } from '../utils/recordedAmounts';
import { opportunityService, type RevenueLeak, type Opportunity } from '../lib/opportunityService';

export default function OpportunityCenter() {
  const navigate = useNavigate();
  const [leaks, setLeaks] = useState<RevenueLeak[]>([]);
  const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
  const [loading, setLoading] = useState(true);
  const [sourceErrors, setSourceErrors] = useState<string[]>([]);
  const [loadedSources, setLoadedSources] = useState(0);
  const [selectedLeak, setSelectedLeak] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<Opportunity | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      const [leakResult, opportunityResult] = await Promise.allSettled([opportunityService.listLeaks(), opportunityService.listOpportunities()]);
      if (!active) return;
      if (leakResult.status === 'fulfilled') setLeaks(leakResult.value);
      if (opportunityResult.status === 'fulfilled') setOpportunities(opportunityResult.value);
      setLoadedSources(Number(leakResult.status === 'fulfilled') + Number(opportunityResult.status === 'fulfilled'));
      setSourceErrors([
        leakResult.status === 'rejected' ? 'Revenue-leak source unavailable' : null,
        opportunityResult.status === 'rejected' ? 'Opportunity source unavailable' : null,
      ].filter((value): value is string => value !== null));
      setLoading(false);
    })();
    return () => { active = false; };
  }, []);

  const metrics = useMemo(() => {
    const leakEstimate = leaks.reduce((s, l) => s + l.estimatedValue, 0);
    const confidences = opportunities.map(o => o.confidence).filter(value => Number.isFinite(value));
    const confidenceRecords = confidences.length;
    const storedApprovalFlags = opportunities.filter(o => o.approval === 'flag_present').length;
    return { leakEstimate, confidenceRecords, openLeaks: leaks.filter(l => l.status === 'open').length, ranked: opportunities.length, storedApprovalFlags };
  }, [leaks, opportunities]);

  // Reduce duplication: selecting a leak filters the ranked actions to its category.
  const leakCategory = selectedLeak ? leaks.find(l => l.id === selectedLeak)?.category : null;
  const rankedShown = leakCategory ? opportunities.filter(o => o.category === leakCategory) : opportunities;
  const leakSourceAvailable = !sourceErrors.includes('Revenue-leak source unavailable');
  const opportunitySourceAvailable = !sourceErrors.includes('Opportunity source unavailable');

  const onChanged = (updated: Opportunity) => {
    setOpportunities(prev => prev.filter(o => o.id !== updated.id));
    setDrawer(null);
  };

  return (
    <div className="space-y-6 pb-8 animate-fade-up">
      <PageHeader
        title="Revenue Recovery Engine"
        subtitle="Detected leaks → ranked recovery actions → governed execution"
        actions={
          <button type="button" onClick={() => navigate('/revenue-protection')} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white shadow-lg shadow-[rgba(99,102,241,0.25)] hover:opacity-90 transition">
            <TrendingUp className="w-4 h-4" /> Revenue Protection
          </button>
        }
      />

      {sourceErrors.length > 0 && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Revenue Recovery Engine loaded partially: {sourceErrors.join(' · ')}
        </div>
      )}

      {/* Command metrics */}
      {loadedSources === 2 && <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
        <OpportunityMetricCard primary label="Leak estimate sum" value={metrics.leakEstimate} format={formatRecordedAmount} subtitle="Loaded leak estimates; source currency is not stored" icon={<CircleDollarSign className="w-4 h-4" />} accent="emerald" />
        <OpportunityMetricCard label="Detected leaks" value={metrics.openLeaks} subtitle="Open problems" icon={<AlertTriangle className="w-4 h-4" />} accent="amber" />
        <OpportunityMetricCard label="Ranked opportunities" value={metrics.ranked} subtitle={`${metrics.storedApprovalFlags} records have stored ownerApprovalRequired=true; workflow state not inferred`} icon={<Target className="w-4 h-4" />} accent="violet" />
        <OpportunityMetricCard label="Confidence records" value={metrics.confidenceRecords} subtitle="Opportunities with a recorded value" icon={<Gauge className="w-4 h-4" />} accent="cyan" />
      </div>}

      <div className="grid gap-4 xl:grid-cols-[400px_1fr] items-start">
        {/* LEFT — Detected leaks (the problem) */}
        <BentoCard title="Recorded Revenue Leaks" subtitle="Stored estimates and evidence"
          headerRight={selectedLeak ? <button type="button" onClick={() => setSelectedLeak(null)} className="text-[11px] font-semibold text-indigo hover:opacity-80">Clear filter</button> : <span className="badge badge-amber">{metrics.openLeaks} open</span>}>
          {loading ? (
            <div className="space-y-2.5">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton-line h-24 rounded-xl" />)}</div>
          ) : !leakSourceAvailable ? (
            <p className="rounded-xl border border-dashed border-[var(--b1)] p-4 text-center text-xs text-t3">Revenue-leak records are unavailable; an empty result is not inferred.</p>
          ) : leaks.length === 0 ? (
            <EmptyStatePremium icon={<AlertTriangle className="w-5 h-5" />} title="No open revenue-leak records" description="The API returned no open records for the current scope." />
          ) : (
            <div className="space-y-2.5">
              {leaks.map(l => <RevenueLeakCard key={l.id} leak={l} selected={selectedLeak === l.id} onSelect={() => setSelectedLeak(selectedLeak === l.id ? null : l.id)} />)}
            </div>
          )}
        </BentoCard>

        {/* RIGHT — Ranked recovery actions (opportunity → workflow) */}
        <div className="sticky-rail">
          <BentoCard title="Ranked Recovery Actions" subtitle={leakCategory ? `Filtered to: ${leakCategory.replace(/-/g, ' ')}` : 'Ordered by recorded expected revenue'}
            headerRight={<span className="inline-flex items-center gap-1 text-[11px] font-bold text-violet-v"><Sparkles className="w-3.5 h-3.5" /> Recorded inputs</span>}>
            {opportunitySourceAvailable ? <OpportunityRankingPanel
              opportunities={rankedShown}
              loading={loading}
              selectedId={drawer?.id ?? null}
              onOpen={setDrawer}
              onCreate={() => navigate('/campaigner')}
            /> : <p className="rounded-xl border border-dashed border-[var(--b1)] p-4 text-center text-xs text-t3">Opportunity records are unavailable; an empty result is not inferred.</p>}
          </BentoCard>
        </div>
      </div>

      {drawer && (
        <OpportunityActionDrawer
          opportunity={drawer}
          onClose={() => setDrawer(null)}
          onChanged={onChanged}
          onNavigate={(r) => { setDrawer(null); navigate(r); }}
        />
      )}
    </div>
  );
}
