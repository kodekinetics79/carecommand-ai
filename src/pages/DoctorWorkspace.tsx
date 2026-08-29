import { useNavigate } from 'react-router';
import { Star, Users, CalendarDays, Award, HelpCircle, Download } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import ResourceSection from '../components/ui/ResourceSection';
import { useResource } from '../hooks/useResource';
import { fetchList, mapProviderProfile, type ApiProviderProfile } from '../lib/apiAdapters';
import { formatMoneyIn } from '../utils/formatters';
import type { Doctor, ProviderMoney } from '../types';

/**
 * Provider Productivity.
 *
 * Every figure here is derived at read time from appointments, availability and
 * payments. The eight ProviderProfile columns this page used to read had no
 * writer anywhere in the product, so each one held its column default and the
 * page turned a permanent 0 into a published verdict about a named clinician:
 * a red 0% follow-up badge on every row, a "Follow-Up Opportunities" list that
 * matched all of them, and a #1 Top Performer medal awarded on $0 of revenue to
 * whichever row Postgres happened to return first.
 *
 * The rule that replaces it: a metric that could not be measured renders as an
 * em dash carrying its reason, never as a number and never as a judgement. A
 * ranking is drawn only over clinicians who have a measured figure, and it says
 * how many were left out.
 */

const loadProviders = async (signal: AbortSignal): Promise<Doctor[]> =>
  (await fetchList<ApiProviderProfile>('/v1/providers/overview?limit=100', signal)).map(mapProviderProfile);

/** Sums per-currency money without ever adding across currency codes. */
function sumByCurrency(rows: Doctor[]): ProviderMoney[] {
  const totals = new Map<string, number>();
  for (const row of rows) {
    for (const money of row.revenueThisMonth ?? []) {
      totals.set(money.currency, (totals.get(money.currency) ?? 0) + money.amount);
    }
  }
  return [...totals.entries()].map(([currency, amount]) => ({ currency, amount }));
}

function formatMoneyList(money: ProviderMoney[] | null): string | null {
  if (money === null) return null;
  if (money.length === 0) return formatMoneyIn('USD', 0);
  return money.map(m => formatMoneyIn(m.currency, m.amount)).join(' + ');
}

/** The only place a metric becomes text. Null renders as an em dash carrying its reason. */
function Metric({ value, reason, suffix = '' }: { value: number | string | null; reason?: string; suffix?: string }) {
  if (value === null) {
    return (
      <span className="inline-flex items-center gap-1 text-t3" title={reason ?? 'Not measured.'}>
        <span className="text-xs font-semibold" aria-hidden>—</span>
        <HelpCircle className="w-3 h-3" aria-hidden />
        <span className="sr-only">{reason ?? 'Not measured.'}</span>
      </span>
    );
  }
  return <span className="text-xs font-bold text-t1 tabular-nums">{value}{suffix}</span>;
}

/** Mean over only the clinicians who have the metric; null when none do. */
function measuredMean(rows: Doctor[], pick: (d: Doctor) => number | null): { value: number | null; measured: number } {
  const values = rows.map(pick).filter((v): v is number => v !== null);
  if (values.length === 0) return { value: null, measured: 0 };
  return { value: Math.round(values.reduce((s, v) => s + v, 0) / values.length), measured: values.length };
}

export default function DoctorWorkspace() {
  const navigate = useNavigate();
  const { state, reload } = useResource<Doctor[]>(loadProviders);

  function exportCsv(rows: Doctor[]) {
    const header = ['Provider', 'Specialty', 'Utilisation %', 'Appts today', 'Appts this month', 'Revenue this month', 'Repeat rate %', 'Rating', 'Reviews', 'Follow-up rate %'];
    // An unmeasured metric exports as an empty cell, never as 0 — a spreadsheet
    // cannot carry the tooltip that explains the difference.
    const cell = (v: number | string | null) => (v === null ? '' : String(v));
    const lines = rows.map(d => [
      d.name, d.specialty, cell(d.utilization), cell(d.appointmentsToday), cell(d.appointmentsThisMonth),
      cell(formatMoneyList(d.revenueThisMonth)), cell(d.repeatVisitRate), cell(d.rating), cell(d.reviewCount), cell(d.followUpRate),
    ].map(f => `"${String(f).replace(/"/g, '""')}"`).join(','));
    const csv = [header.join(','), ...lines].join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `provider-productivity-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Provider Productivity"
        subtitle="Utilisation, appointment volume and repeat-visit rates, derived from recorded appointments and payments."
        actions={
          <ResourceSection label="Provider records" state={state} loading={<span className="text-xs text-t3">Loading…</span>} compact>
            {rows => (
              <button
                type="button"
                onClick={() => exportCsv(rows)}
                disabled={rows.length === 0}
                className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="w-4 h-4" /> Export productivity CSV
              </button>
            )}
          </ResourceSection>
        }
      />

      <ResourceSection
        label="Provider records"
        state={state}
        onRetry={reload}
        lines={4}
        empty={{
          icon: <Users className="w-5 h-5" />,
          title: 'No clinicians on file',
          description: 'The provider roster loaded successfully and returned no records. Onboard a clinician to see productivity here.',
          cta: { label: 'Go to Staff', onClick: () => navigate('/staff') },
        }}
      >
        {rows => {
          const utilisation = measuredMean(rows, d => d.utilization);
          const rating = measuredMean(rows, d => d.rating);
          const revenue = sumByCurrency(rows);
          const withRevenue = rows.filter(d => d.revenueThisMonth !== null);
          const moneySum = (m: ProviderMoney[] | null) => (m ?? []).reduce((s, x) => s + x.amount, 0);
          const ranked = [...withRevenue].sort((a, b) => moneySum(b.revenueThisMonth) - moneySum(a.revenueThisMonth));
          const withFollowUp = rows.filter(d => d.followUpRate !== null);

          return (
            <div className="space-y-6">
              <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
                <StatCard
                  title="Clinicians"
                  value={rows.length}
                  subtitle="On the roster"
                  icon={<Users className="w-4 h-4" />}
                  accent="blue"
                />
                <StatCard
                  title="Avg Utilisation"
                  value={utilisation.value === null ? '—' : `${utilisation.value}%`}
                  subtitle={utilisation.value === null
                    ? 'No clinician has recorded availability'
                    : `Mean of ${utilisation.measured} of ${rows.length} clinicians`}
                  icon={<CalendarDays className="w-4 h-4" />}
                  accent="emerald"
                />
                <StatCard
                  title="Revenue This Month"
                  value={revenue.length === 0 ? formatMoneyIn('USD', 0) : revenue.map(m => formatMoneyIn(m.currency, m.amount)).join(' + ')}
                  subtitle="Payments received against these clinicians' appointments"
                  icon={<CalendarDays className="w-4 h-4" />}
                  accent="violet"
                />
                <StatCard
                  title="Avg Rating"
                  value={rating.value === null ? '—' : rating.value.toFixed(1)}
                  subtitle={rating.value === null ? 'Reviews are recorded per clinic, not per clinician' : 'Patient reviews'}
                  icon={<Star className="w-4 h-4" />}
                  accent="amber"
                />
              </div>

              <BentoCard title="Provider Performance" subtitle="Derived from recorded appointments, availability and payments">
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <caption className="sr-only">
                      Clinician productivity. An em dash means the figure could not be measured; each such cell states the reason.
                    </caption>
                    <thead>
                      <tr className="border-b border-[var(--b1)]">
                        {['Provider', 'Utilisation', 'Appts Today', 'Appts This Month', 'Revenue', 'Repeat Rate', 'Rating', 'Follow-up Rate'].map(h => (
                          <th key={h} scope="col" className="text-left py-2 px-3 text-[10px] font-bold uppercase tracking-widest text-t3 whitespace-nowrap">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--b0)]">
                      {rows.map(doc => (
                        <tr key={doc.id} className="hover:bg-[var(--s3)] transition-colors">
                          <th scope="row" className="py-3 px-3 text-left font-normal">
                            <div className="flex items-center gap-2.5">
                              <div className="w-8 h-8 rounded-full bg-gradient-to-br from-blue-400 to-violet-500 flex items-center justify-center text-white text-[10px] font-bold shrink-0" aria-hidden>
                                {doc.name.trim().split(/\s+/).slice(-1)[0]?.[0] ?? '?'}
                              </div>
                              <div>
                                <p className="text-xs font-bold text-t1">{doc.name}</p>
                                <p className="text-[10px] text-t3">{doc.specialty}</p>
                              </div>
                            </div>
                          </th>
                          <td className="py-3 px-3">
                            {doc.utilization === null
                              ? <Metric value={null} reason={doc.unavailable.utilization} />
                              : (
                                <div className="flex items-center gap-2">
                                  <div className="w-16"><ProgressBar value={doc.utilization} /></div>
                                  <span className="text-xs font-bold text-t1 tabular-nums">{doc.utilization}%</span>
                                </div>
                              )}
                          </td>
                          <td className="py-3 px-3"><Metric value={doc.appointmentsToday} reason={doc.unavailable.appointmentsToday} /></td>
                          <td className="py-3 px-3"><Metric value={doc.appointmentsThisMonth} reason={doc.unavailable.appointmentsThisMonth} /></td>
                          <td className="py-3 px-3"><Metric value={formatMoneyList(doc.revenueThisMonth)} reason={doc.unavailable.revenueThisMonth} /></td>
                          <td className="py-3 px-3"><Metric value={doc.repeatVisitRate} reason={doc.unavailable.repeatVisitRate} suffix="%" /></td>
                          <td className="py-3 px-3">
                            {doc.rating === null
                              ? <Metric value={null} reason={doc.unavailable.rating} />
                              : (
                                <div className="flex items-center gap-1">
                                  <Star className="w-3 h-3 text-amber-400 fill-amber-400" aria-hidden />
                                  <span className="text-xs font-bold text-t1">{doc.rating.toFixed(1)}</span>
                                  {doc.reviewCount !== null && <span className="text-[10px] text-t3">({doc.reviewCount})</span>}
                                </div>
                              )}
                          </td>
                          {/* No colour verdict. A follow-up rate is a fact about a
                              90-day window, not a grade, and it is null until that
                              window has actually closed. */}
                          <td className="py-3 px-3"><Metric value={doc.followUpRate} reason={doc.unavailable.followUpRate} suffix="%" /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </BentoCard>

              <div className="grid gap-4 lg:grid-cols-2">
                <BentoCard
                  title="Revenue by clinician"
                  subtitle="Only clinicians with recorded payments this month"
                  headerRight={<Award className="w-4 h-4 text-amber-500" aria-hidden />}
                >
                  {ranked.length === 0 ? (
                    <p className="text-sm text-t3 py-4">
                      No clinician has a payment recorded against their appointments this month, so there is nothing to rank.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {ranked.slice(0, 5).map((doc, i) => (
                        <div key={doc.id} className="flex items-center gap-3">
                          <span className="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 badge badge-blue">{i + 1}</span>
                          <div className="flex-1 min-w-0">
                            <p className="text-xs font-bold text-t1 truncate">{doc.name}</p>
                            <p className="text-[10px] text-t3">{doc.specialty}</p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-xs font-bold text-t1">{formatMoneyList(doc.revenueThisMonth)}</p>
                            {doc.appointmentsThisMonth !== null && <p className="text-[10px] text-t3">{doc.appointmentsThisMonth} appts</p>}
                          </div>
                        </div>
                      ))}
                      {rows.length > withRevenue.length && (
                        <p className="text-[11px] text-t3 pt-1">
                          {rows.length - withRevenue.length} of {rows.length} clinicians are not ranked because no payment has been recorded against their appointments.
                        </p>
                      )}
                    </div>
                  )}
                </BentoCard>

                <BentoCard title="Follow-up rate" subtitle="Share of completed visits followed by another booking within 90 days">
                  {withFollowUp.length === 0 ? (
                    <p className="text-sm text-t3 py-4">
                      No clinician has a completed appointment whose 90-day follow-up window has closed yet, so this cannot be measured.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {[...withFollowUp].sort((a, b) => (a.followUpRate ?? 0) - (b.followUpRate ?? 0)).map(doc => (
                        <div key={doc.id} className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-t1 truncate">{doc.name}</p>
                            {doc.repeatVisitRate !== null && <p className="text-[10px] text-t3">{doc.repeatVisitRate}% repeat rate</p>}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <div className="w-20"><ProgressBar value={doc.followUpRate ?? 0} /></div>
                            <span className="text-xs font-bold text-t1 tabular-nums">{doc.followUpRate}%</span>
                          </div>
                        </div>
                      ))}
                      {rows.length > withFollowUp.length && (
                        <p className="text-[11px] text-t3 pt-1">
                          {rows.length - withFollowUp.length} of {rows.length} clinicians are not shown: their follow-up window has not closed yet.
                        </p>
                      )}
                    </div>
                  )}
                </BentoCard>
              </div>
            </div>
          );
        }}
      </ResourceSection>
    </div>
  );
}
