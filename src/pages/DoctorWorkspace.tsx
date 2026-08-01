import { Star, Users, CalendarDays, Printer, Award, LoaderCircle } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import { useApiResource } from '../hooks/useApiResource';
import { mapProviderProfile, type ApiProviderProfile } from '../lib/apiAdapters';
import { formatCurrency } from '../utils/formatters';

export default function DoctorWorkspace() {
  const { data: providerRecords, source, loading, error, metadata, hasMore, loadingMore, loadMore } = useApiResource<ApiProviderProfile, ReturnType<typeof mapProviderProfile>>('/v1/providers/overview?limit=100', [], mapProviderProfile);
  const loadError = error;
  const canRenderData = !loading && (!loadError || source === 'live');
  const values = providerRecords.map(provider => provider.scheduledValueThisMonth).filter((value): value is number => value !== null);
  const totalScheduledValue = values.reduce((sum, value) => sum + value, 0);
  const providersWithScheduledValue = providerRecords.filter((provider): provider is typeof provider & { scheduledValueThisMonth: number } => provider.scheduledValueThisMonth !== null);
  const asOf = providerRecords[0]?.metricsAsOf;
  const totalProviders = ((metadata?.meta as { totalCount?: number } | undefined)?.totalCount) ?? providerRecords.length;

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Provider Appointment Summary"
        subtitle="Appointment-record summary by provider. Capacity, rating, repeat-visit, and follow-up metrics remain unavailable until governed sources are connected."
        badge={loadError ? 'Live Data Error' : `${source === 'live' ? 'Live DB' : 'Loading'} · showing ${providerRecords.length} of ${totalProviders}`}
        badgeColor={loadError ? 'red' : 'emerald'}
        actions={
          <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition">
            <Printer className="w-4 h-4" /> Print current view
          </button>
        }
      />

      {loadError && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Provider data could not be loaded from the live API: {loadError}
        </div>
      )}

      {loading && !loadError && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3 text-sm text-t2">
          <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading provider appointment records…
        </div>
      )}

      {canRenderData && <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Total Providers" value={totalProviders} subtitle="All matching provider profiles" icon={<Users className="w-4 h-4" />} accent="blue" />
        <StatCard title="Appointments Today" value={providerRecords.reduce((sum, provider) => sum + provider.appointmentsToday, 0)} subtitle="Loaded providers · non-canceled" icon={<CalendarDays className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Scheduled Value" value={values.length ? formatCurrency(totalScheduledValue) : 'Unavailable'} subtitle="Loaded providers · not revenue" icon={<CalendarDays className="w-4 h-4" />} accent="violet" />
        <StatCard title="Metric freshness" value={asOf ? `${asOf.slice(11, 16)} UTC` : 'Unavailable'} subtitle="Generated from appointment records" icon={<Star className="w-4 h-4" />} accent="amber" />
      </div>}

      {/* Provider table */}
      {canRenderData && <BentoCard title="Provider Appointment Summary" subtitle="Clinic-local day/month · generated from appointment records">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-[var(--b1)]">
                {['Provider', 'Branch', 'Utilisation', 'Appts Today', 'Scheduled Value', 'Repeat Rate', 'Rating', 'Follow-up Rate'].map(h => (
                  <th key={h} className="text-left py-2 px-3 text-[10px] font-bold uppercase tracking-widest text-t3 whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--b0)]">
              {providerRecords.map((doc) => {
                return (
                  <tr key={doc.id} className="hover:bg-[var(--s3)] transition-colors group">
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-full bg-gradient-to-br from-blue-400 to-violet-500 flex items-center justify-center text-white text-[10px] font-bold shrink-0">
                          {doc.name.split(' ').slice(-1)[0][0]}
                        </div>
                        <div>
                          <p className="text-xs font-bold text-t1 group-hover:text-indigo transition-colors">{doc.name}</p>
                          <p className="text-[10px] text-t3">{doc.specialty}</p>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-xs text-t3 whitespace-nowrap">{doc.branchName}</td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2">
                        <div className="w-16">
                          {doc.utilization !== null && <ProgressBar value={doc.utilization} size="xs" />}
                        </div>
                        <span className="text-xs font-bold text-t2">{doc.utilization === null ? 'Unavailable' : `${doc.utilization}%`}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-xs font-semibold text-t1">{doc.appointmentsToday}</td>
                    <td className="py-3 px-3 text-xs font-bold text-t1">{doc.scheduledValueThisMonth === null ? 'Unavailable or redacted' : formatCurrency(doc.scheduledValueThisMonth)}</td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-1.5">
                        {doc.repeatVisitRate !== null && <div className="w-12"><ProgressBar value={doc.repeatVisitRate} size="xs" /></div>}
                        <span className="text-xs font-semibold text-t2">{doc.repeatVisitRate === null ? 'Unavailable' : `${doc.repeatVisitRate}%`}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-1">
                        {doc.rating !== null && <Star className="w-3 h-3 text-amber-400 fill-amber-400" />}
                        <span className="text-xs font-bold text-t1">{doc.rating ?? 'Unavailable'}</span>
                        {doc.reviewCount !== null && <span className="text-[10px] text-t3">({doc.reviewCount})</span>}
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <span className="badge badge-blue">{doc.followUpRate === null ? 'Unavailable' : `${doc.followUpRate}%`}</span>
                    </td>
                  </tr>
                );
              })}
              {providerRecords.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-6 px-3 text-center text-xs text-t3">No live provider profiles returned.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {hasMore && (
          <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="mt-4 w-full rounded-xl border border-[var(--b1)] px-4 py-2 text-xs font-bold text-indigo hover:bg-[var(--s3)] disabled:opacity-50">
            {loadingMore ? 'Loading more providers…' : 'Load more providers'}
          </button>
        )}
      </BentoCard>}

      {/* Top performers */}
      {canRenderData && <div className="grid gap-4 lg:grid-cols-2">
        <BentoCard title="Scheduled Appointment Value" subtitle="Ordering is not a clinical or productivity ranking" headerRight={<Award className="w-4 h-4 text-amber-500" />}>
          <div className="space-y-3">
            {[...providersWithScheduledValue].sort((a, b) => b.scheduledValueThisMonth - a.scheduledValueThisMonth).slice(0, 5).map((doc, i) => (
              <div key={doc.id} className="flex items-center gap-3">
                <span className={`w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 ${
                  i === 0 ? 'badge badge-amber' : i === 1 ? 'badge badge-blue' : i === 2 ? 'badge badge-amber' : 'badge badge-blue'
                }`}>{i + 1}</span>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold text-t1">{doc.name}</p>
                  <p className="text-[10px] text-t3">{doc.specialty}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs font-bold text-t1">{formatCurrency(doc.scheduledValueThisMonth)}</p>
                  <p className="text-[10px] text-t3">{doc.appointmentsThisMonth} appts</p>
                </div>
              </div>
            ))}
            {values.length === 0 && <p className="text-sm text-t3 text-center py-4">Scheduled value is unavailable or restricted.</p>}
          </div>
        </BentoCard>

        <BentoCard title="Follow-Up Metrics" subtitle="No governed provider attribution source is connected">
          <p className="text-sm text-t3 py-4">Follow-up, repeat-visit, and provider-rating comparisons are unavailable. No campaign has been created or launched from this view.</p>
        </BentoCard>
      </div>}
    </div>
  );
}
