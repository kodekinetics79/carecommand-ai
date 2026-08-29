import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { TrendingUp, DollarSign, ShieldCheck, Megaphone, AlertCircle, Zap, BarChart3 } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import ResourceSection from '../components/ui/ResourceSection';
import { useResource } from '../hooks/useResource';
import { apiRequest } from '../lib/api';
import { formatMoneyIn } from '../utils/formatters';

/**
 * Revenue.
 *
 * Everything on this page comes from /v1/revenue/*, which derives its figures at
 * read time from payment transactions, appointments and campaign attributions.
 *
 * What was removed and why:
 *
 *  - The snapshot half. The headline figure, the trend, the waterfall and the
 *    six-month table all read RevenueSnapshot, a table with no writer anywhere
 *    in the product — 5,957 tenants in the development database and not one row
 *    ever written. Those panels could not be filled by any code path.
 *
 *  - The waterfall. It added recorded revenue, a campaign-attributed field, an
 *    "other associated value" field and a lost-opportunity field into a single
 *    "calculated total". Those are four measurements of four different things:
 *    cash received, credit for an outcome that is usually ALSO inside the cash,
 *    and list value that was never money. Their sum is not a quantity.
 *
 *  - "Branch Revenue Mix", which summed ProviderProfile.revenueThisMonth — a
 *    column nothing writes — so it was an empty chart under a "$0 total" label
 *    presented as a loaded figure. A branch selector that re-queries the server
 *    replaces it: same question, answered with data that exists.
 *
 *  - The "Revenue Action Plan" card, an invented scenario badged "Illustrative
 *    example". A product whose whole claim is that it does not fabricate figures
 *    cannot ship a fabricated one as its closing call to action.
 */

interface BranchOption { id: string; name: string }

interface Money { currency: string; amount: number }

interface RevenueSummary {
  paymentsDueToday: number;
  copaysExpected: number;
  depositsCollected: number;
  unpaidBalances: number;
  failedPayments: number;
  revenueProtected: number;
  revenueAtRisk: number;
  timezone: string;
  /** Null when the tenant records more than one currency. */
  currency: string | null;
  mixedCurrency: boolean;
}

interface TrendPoint {
  periodStart: string;
  label: string;
  collected: Money[];
  campaignAttributed: Money[];
  bookedValue: Money[];
  lostValue: Money[];
}

interface RevenueTrend {
  timezone: string;
  months: number;
  points: TrendPoint[];
}

interface ServiceRow {
  service: string;
  appointments: number;
  value: number;
  currency: string | null;
}

interface ValueByService {
  from: string;
  to: string;
  timezone: string;
  truncated: boolean;
  rows: ServiceRow[];
}

/** Total of one per-currency bucket list. Only safe when the list is single-currency. */
function total(money: Money[]): number {
  return money.reduce((sum, m) => sum + m.amount, 0);
}

function primaryCurrency(money: Money[]): string {
  return money[0]?.currency ?? 'USD';
}

/**
 * The trend chart.
 *
 * `collected` is plotted on its own. bookedValue and lostValue are schedule list
 * value, not money, so they are offered as separate opt-in series rather than
 * stacked onto the cash line where they would read as one total.
 */
const SERIES = [
  { key: 'collected' as const, label: 'Collected', color: '#4F46E5', swatch: 'bg-[var(--indigo)]' },
  { key: 'bookedValue' as const, label: 'Booked value', color: '#059669', swatch: 'bg-[var(--emerald)]' },
  { key: 'lostValue' as const, label: 'Lost to no-show / cancellation', color: '#DC2626', swatch: 'bg-[var(--red)]' },
];

function TrendChart({ trend }: { trend: RevenueTrend }) {
  // A single line cannot represent two currencies. Rather than adding them and
  // labelling the sum with whichever bucket came back first, say so and stop.
  const mixed = trend.points.some(p => p.collected.length > 1 || p.bookedValue.length > 1 || p.lostValue.length > 1);
  if (mixed) {
    return (
      <p className="py-6 text-xs text-t3">
        This clinic records payments in more than one currency, so a single trend line would add amounts that cannot be added.
        Filter to one clinic to chart it.
      </p>
    );
  }
  const rows = trend.points.map(p => ({
    label: p.label,
    collected: total(p.collected),
    bookedValue: total(p.bookedValue),
    lostValue: total(p.lostValue),
    currency: primaryCurrency(p.collected),
  }));
  const last = rows[rows.length - 1];
  const currency = last?.currency ?? 'USD';

  return (
    <div>
      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 mb-1.5">
        {SERIES.map(s => (
          <span key={s.key} className="inline-flex items-center gap-1.5 text-[11px] text-t2">
            <span className={`w-2.5 h-2.5 rounded-[3px] ${s.swatch}`} aria-hidden="true" />
            {s.label} <strong className="font-bold text-t1">{last ? formatMoneyIn(currency, last[s.key]) : '—'}</strong>
          </span>
        ))}
      </div>
      <ResponsiveContainer width="100%" height={240}>
        <AreaChart data={rows} margin={{ top: 6, right: 12, left: -4, bottom: 0 }}>
          <CartesianGrid stroke="#EEF1F6" vertical={false} />
          <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#9CA3AF' }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fontSize: 11, fill: '#9CA3AF' }} width={64} axisLine={false} tickLine={false} tickFormatter={v => formatMoneyIn(currency, Number(v))} />
          <Tooltip
            contentStyle={{ borderRadius: 12, border: '1px solid var(--b1)', fontSize: 12 }}
            // recharts types the value as possibly absent. A missing point is
            // not a zero-dollar point, so it renders as a dash — the same rule
            // the rest of the page follows: no zero-valued fallback anywhere.
            formatter={(value, name) => {
              const label = SERIES.find(s => s.key === name)?.label ?? String(name);
              return [typeof value === 'number' && Number.isFinite(value) ? formatMoneyIn(currency, value) : '—', label];
            }}
          />
          {SERIES.map(s => (
            <Area key={s.key} type="monotone" dataKey={s.key} stroke={s.color} fill={s.color} fillOpacity={0.08} strokeWidth={2} />
          ))}
        </AreaChart>
      </ResponsiveContainer>
      <p className="mt-2 text-[11px] text-t3">
        Collected is money received. Booked value and lost value are appointment list value, not cash — they are three
        separate measurements and are never added together. Months are bounded in {trend.timezone}.
      </p>
    </div>
  );
}

export default function Revenue() {
  const navigate = useNavigate();
  const [branchId, setBranchId] = useState<string>('');

  const query = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';

  const branches = useResource<BranchOption[]>(
    useCallback(async (signal: AbortSignal) => {
      const res = await apiRequest<{ data?: BranchOption[] } | BranchOption[]>('/v1/branches?limit=100', { signal });
      return Array.isArray(res) ? res : res.data ?? [];
    }, []),
  );

  const summary = useResource<RevenueSummary>(
    useCallback((signal: AbortSignal) => apiRequest<RevenueSummary>(`/v1/revenue/summary${query}`, { signal }), [query]),
  );

  const trend = useResource<RevenueTrend>(
    useCallback((signal: AbortSignal) => apiRequest<RevenueTrend>(`/v1/revenue/trend?months=6${branchId ? `&branchId=${encodeURIComponent(branchId)}` : ''}`, { signal }), [branchId]),
  );

  const services = useResource<ValueByService>(
    useCallback((signal: AbortSignal) => apiRequest<ValueByService>(`/v1/revenue/by-service${query}`, { signal }), [query]),
  );

  const trendRows = trend.state.status === 'ready' ? trend.state.data.points : [];
  const exportable = trendRows.length > 0;

  const branchName = useMemo(() => {
    if (!branchId || branches.state.status !== 'ready') return 'All clinics';
    return branches.state.data.find(b => b.id === branchId)?.name ?? 'Selected clinic';
  }, [branchId, branches.state]);

  function exportReport() {
    const header = ['Month', 'Currency', 'Collected', 'Campaign-attributed', 'Booked value', 'Lost value'];
    const lines = trendRows.map(p => [
      p.periodStart,
      primaryCurrency(p.collected),
      total(p.collected),
      total(p.campaignAttributed),
      total(p.bookedValue),
      total(p.lostValue),
    ].join(','));
    const csv = [header.join(','), ...lines].join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `revenue-${branchName.replace(/\W+/g, '-').toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Revenue"
        subtitle="Money collected, money still owed, and the schedule value behind it — derived from recorded transactions and appointments."
        actions={
          <div className="flex gap-2">
            <button
              type="button"
              onClick={exportReport}
              disabled={!exportable}
              title={exportable ? undefined : 'The revenue trend has not loaded yet'}
              className="inline-flex items-center gap-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-2 text-sm font-semibold text-t1 hover:bg-[var(--s3)] transition disabled:cursor-not-allowed disabled:opacity-50"
            >
              <BarChart3 className="w-4 h-4" /> Export CSV
            </button>
            <button
              type="button"
              onClick={() => navigate('/revenue-protection')}
              className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition"
            >
              <Zap className="w-4 h-4" /> Revenue protection
            </button>
          </div>
        }
      />

      {/* Branch scope. The server answers per branch, so the selector re-queries
          rather than filtering a page client-side. */}
      <div className="flex items-center gap-3 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3">
        <label htmlFor="revenue-branch" className="text-xs font-semibold text-t2">Clinic</label>
        <ResourceSection label="Clinics" state={branches.state} onRetry={branches.reload} compact loading={<span className="text-xs text-t3">Loading clinics…</span>}>
          {options => (
            <select
              id="revenue-branch"
              value={branchId}
              onChange={e => setBranchId(e.target.value)}
              className="rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-1.5 text-sm text-t1"
            >
              <option value="">All clinics</option>
              {options.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
        </ResourceSection>
      </div>

      {/* KPI strip — one request, one state. No tile can print a numeral until
          the response that carries it has arrived. */}
      <ResourceSection label="Revenue totals" state={summary.state} onRetry={summary.reload} lines={2} compact>
        {s => {
          // Format in the currency the SERVER recorded, never a hardcoded one.
          // When a tenant records several, a single scalar cannot honestly carry
          // them, so the figure is shown unformatted and the mix is declared.
          const money = (value: number) => (s.currency ? formatMoneyIn(s.currency, value) : value.toLocaleString());
          const note = (text: string) => (s.mixedCurrency ? `${text} · mixed currencies` : text);
          return (
            <div className="space-y-2">
              {s.mixedCurrency && (
                <p role="alert" className="text-[11px] text-amber-v">
                  This clinic records payments in more than one currency. These totals add those amounts together, so read them as a count of money moved, not as a single sum.
                </p>
              )}
              <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 xl:grid-cols-6">
                <StatCard title="Collected" value={money(s.revenueProtected)} subtitle={note('Transactions plus manual deposits')} icon={<ShieldCheck className="w-4 h-4" />} accent="emerald" />
                <StatCard title="Open balances" value={money(s.unpaidBalances)} subtitle={note('Payment requests still owed')} icon={<Megaphone className="w-4 h-4" />} accent="cyan" />
                <StatCard title="Deposits collected" value={money(s.depositsCollected)} subtitle={note('Checkout and staff records')} icon={<DollarSign className="w-4 h-4" />} accent="violet" />
                <StatCard title="Due today" value={s.paymentsDueToday} subtitle={`Requests due in ${s.timezone}`} icon={<TrendingUp className="w-4 h-4" />} accent="blue" />
                <StatCard title="Failed payments" value={s.failedPayments} subtitle="Need follow-up" icon={<AlertCircle className="w-4 h-4" />} accent="amber" />
                <StatCard title="In open alerts" value={money(s.revenueAtRisk)} subtitle={note('Recorded protection-alert values')} icon={<AlertCircle className="w-4 h-4" />} accent="red" />
              </div>
            </div>
          );
        }}
      </ResourceSection>

      <BentoCard title="Revenue trend" subtitle={`Last six months · ${branchName}`}>
        <ResourceSection
          label="Revenue trend"
          state={trend.state}
          onRetry={trend.reload}
          isEmpty={t => t.points.length === 0}
          empty={{
            title: 'No months to chart yet',
            description: 'The trend loaded successfully and this clinic has no recorded activity in the last six months.',
          }}
        >
          {t => <TrendChart trend={t} />}
        </ResourceSection>
      </BentoCard>

      <BentoCard
        title="Booked value by service"
        subtitle="Completed and arrived appointments in the current month"
      >
        <ResourceSection
          label="Service mix"
          state={services.state}
          onRetry={services.reload}
          isEmpty={v => v.rows.length === 0}
          empty={{
            title: 'No completed appointments this month',
            description: 'The service breakdown loaded successfully and no completed or arrived appointment carries a value this month.',
          }}
        >
          {v => {
            const sum = v.rows.reduce((acc, r) => acc + r.value, 0);
            return (
              <div className="space-y-3">
                {v.rows.map(row => {
                  const share = sum > 0 ? Math.round((row.value / sum) * 100) : 0;
                  return (
                    <div key={row.service}>
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <p className="text-xs font-semibold text-t1 truncate">{row.service}</p>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[10px] text-t3">{row.appointments} appts · {share}%</span>
                          <span className="text-xs font-bold text-t1">{row.currency ? formatMoneyIn(row.currency, row.value) : row.value.toLocaleString()}</span>
                        </div>
                      </div>
                      {/* Share of total, not a health score — a single flat colour,
                          because a red bar for "38% of the mix" would read as a
                          warning about a service line that is doing nothing wrong. */}
                      <ProgressBar value={share} color="blue" />
                    </div>
                  );
                })}
                {v.truncated && (
                  <p className="text-[11px] text-t3">Showing the largest service lines only; the list was truncated.</p>
                )}
                <p className="text-[11px] text-t3">
                  This is what was on the schedule, not what was collected. Compare it with the collected line above rather than substituting one for the other.
                </p>
              </div>
            );
          }}
        </ResourceSection>
      </BentoCard>
    </div>
  );
}
