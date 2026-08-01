import { Clock3, Minus } from 'lucide-react';
import type { ApprovalState } from '../../lib/opportunityService';

// This badge reflects only the stored ownerApprovalRequired flag. It does not
// infer that another campaign, communication, or clinical workflow was approved.
const MAP: Record<ApprovalState, { label: string; cls: string; icon: typeof Clock3 }> = {
  pending_approval: { label: 'Approval flag present', cls: 'badge-amber', icon: Clock3 },
  not_required: { label: 'No approval flag', cls: 'badge-blue', icon: Minus },
};

export default function ApprovalStatusBadge({ state }: { state: ApprovalState }) {
  const m = MAP[state];
  const Icon = m.icon;
  return <span className={`badge ${m.cls}`}><Icon className="w-3 h-3" aria-hidden="true" /> {m.label}</span>;
}
