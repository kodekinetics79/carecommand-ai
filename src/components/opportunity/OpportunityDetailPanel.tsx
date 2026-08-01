import { formatRecordedAmount } from '../../utils/recordedAmounts';
import ConfidenceBadge from '../workflow/ConfidenceBadge';
import ApprovalStatusBadge from '../workflow/ApprovalStatusBadge';
import type { Opportunity } from '../../lib/opportunityService';

export default function OpportunityDetailPanel({ opportunity }: { opportunity: Opportunity }) {
  const o = opportunity;
  return (
    <div className="space-y-4">
      <p className="text-[13px] text-t2 leading-relaxed">{o.recommendedAction || o.trigger}</p>

      <div className="grid grid-cols-2 gap-2.5">
        <Field label="Expected amount (currency not stored)" value={formatRecordedAmount(o.expectedRevenue)} strong />
        <Field label="ROI" value={`${o.roi}×`} />
        <FieldNode label="Confidence"><ConfidenceBadge value={o.confidence} size="xs" /></FieldNode>
        <FieldNode label="Stored owner approval flag"><ApprovalStatusBadge state={o.approval} /></FieldNode>
        <Field label="Owner" value={o.owner} />
        <Field label="Category" value={o.category.replace(/-/g, ' ')} />
        <Field label="Urgency (stored)" value={o.urgency} />
        <Field label="Effort (stored)" value={o.effort} />
      </div>

      {o.steps.length > 0 && (
        <div>
          <p className="text-[10px] uppercase tracking-wide text-t3 mb-1.5">Stored suggested steps · not executed from this panel</p>
          <ol className="flex flex-wrap items-center gap-1.5">
            {o.steps.map((s, i) => (
              <li key={i} className="inline-flex items-center gap-1.5">
                <span className="rounded-md bg-[var(--s3)] px-2 py-1 text-[11px] font-medium text-t2 capitalize">{s}</span>
                {i < o.steps.length - 1 && <span className="text-t3">→</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function Field({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2">
      <p className="text-[10px] uppercase tracking-wide text-t3">{label}</p>
      <p className={`${strong ? 'text-sm font-bold text-emerald-v' : 'text-[13px] font-semibold text-t1'} truncate`}>{value}</p>
    </div>
  );
}
function FieldNode({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2">
      <p className="text-[10px] uppercase tracking-wide text-t3 mb-1">{label}</p>
      {children}
    </div>
  );
}
