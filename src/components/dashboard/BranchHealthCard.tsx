import { ArrowUpRight, CircleCheck, CircleAlert, TriangleAlert } from 'lucide-react';
import HealthRing, { type RingTone } from './HealthRing';
import { formatMoneyIn } from '../../utils/formatters';
import type { BranchHealth } from '../../lib/dashboardService';

function tier(score: number): { tone: RingTone; label: string; chip: string; icon: typeof CircleCheck } {
  if (score >= 75) return { tone: 'emerald', label: 'Planning range', chip: 'badge-emerald', icon: CircleCheck };
  if (score >= 55) return { tone: 'amber', label: 'Review', chip: 'badge-amber', icon: CircleAlert };
  return { tone: 'red', label: 'Priority review', chip: 'badge-red', icon: TriangleAlert };
}

export default function BranchHealthCard({ branch, onOpen }: { branch: BranchHealth; onOpen: (b: BranchHealth) => void }) {
  // A branch whose inputs were never measured has no score. Passing null through
  // `tier()` would have graded it "Priority review" — a red verdict earned by
  // missing data rather than by anything the clinic did.
  const scored = branch.healthScore !== null;
  // RingTone is emerald | amber | red — every value is a verdict. An unscored
  // branch is entitled to none of them, so it gets no ring rather than a
  // colour it did not earn.
  const t = scored
    ? tier(branch.healthScore as number)
    : { tone: null, label: 'Not scored', chip: 'badge-blue', icon: CircleAlert };
  const TierIcon = t.icon;
  return (
    <div
      role="button" tabIndex={0}
      onClick={() => onOpen(branch)}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(branch); } }}
      aria-label={`Open ${branch.name} command center — ${scored ? `unvalidated capacity planning index ${branch.healthScore}, ` : ''}${t.label}`}
      className="hover-lift group cursor-pointer rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--indigo)] focus-visible:outline-offset-2"
    >
      <div className="flex items-center gap-3.5">
        <div className="shrink-0">
          {scored && t.tone
            ? <HealthRing value={branch.healthScore as number} tone={t.tone} />
            : <div className="w-14 h-14 rounded-full border-2 border-dashed border-[var(--b2)] flex items-center justify-center text-[10px] text-t3" title="This clinic has no measured utilisation or rating yet, so no planning index can be calculated.">—</div>}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[13.5px] font-bold text-t1 leading-tight truncate">{branch.name}</p>
            <span className={`badge ${t.chip} shrink-0`}>
              <TierIcon className="w-3 h-3" aria-hidden="true" /> {t.label}
            </span>
          </div>
          <p className="text-[11px] text-t3 mt-0.5 truncate">{branch.location}</p>
          <div className="flex items-center gap-x-3 gap-y-1 flex-wrap mt-1.5 text-[11px] text-t2">
            <span><strong className="text-t1 font-bold">{branch.utilization === null ? '—' : `${branch.utilization}%`}</strong> utilised</span>
            <span><strong className="text-t1 font-bold">{branch.appointmentsToday ?? '—'}</strong> today</span>
            <span><strong className="text-t1 font-bold">{branch.providers}</strong> providers</span>
            <span><strong className="text-t1 font-bold">{branch.monthlyRevenue === null ? '—' : branch.monthlyRevenue.map(m => formatMoneyIn(m.currency, m.amount)).join(' + ')}</strong> / mo</span>
          </div>
        </div>
        <ArrowUpRight className="w-4 h-4 text-t3 opacity-0 group-hover:opacity-100 transition shrink-0" aria-hidden="true" />
      </div>
    </div>
  );
}
