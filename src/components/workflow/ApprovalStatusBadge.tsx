import { Clock3, Minus } from 'lucide-react';
import type { ApprovalState } from '../../lib/opportunityService';

// This badge reflects only the stored ownerApprovalRequired flag. It does not
// infer that another campaign, communication, or clinical workflow was approved.
const MAP: Record<ApprovalState, { label: string; cls: string; icon: typeof Clock3 }> = {
  flag_present: { label: 'Stored ownerApprovalRequired: true', cls: 'badge-amber', icon: Clock3 },
  flag_absent: { label: 'Stored ownerApprovalRequired: false', cls: 'badge-blue', icon: Minus },
};

export default function ApprovalStatusBadge({ state }: { state: ApprovalState }) {
  const m = MAP[state];
  const Icon = m.icon;
  return <span className={`badge ${m.cls}`}><Icon className="w-3 h-3" aria-hidden="true" /> {m.label}</span>;
}
