import { apiRequest } from './api';

// ============================================================================
// Opportunity Center service. Structure:
//   Leak        = a detected revenue problem (revenue-leaks)
//   Opportunity = a ranked action to recover value (opportunities)
//   Workflow    = the execution path (status transitions via PATCH)
// Every callable method below is backed by a real endpoint.
// ============================================================================

const num = (v: unknown): number => typeof v === 'string' ? Number(v) || 0 : typeof v === 'number' ? v : 0;

export type ApprovalState = 'pending_approval' | 'not_required';
export type Urgency = 'high' | 'medium' | 'low';
export type Effort = 'high' | 'medium' | 'low';

export interface RevenueLeak {
  id: string; category: string; source: string; evidence: string;
  estimatedValue: number; confidence: number; status: string; workflowStatus: string;
  suggestedAction: string; branch: string;
}

export interface Opportunity {
  id: string; title: string; source: string; category: string; trigger: string;
  expectedRevenue: number; actualRevenue: number; roi: number;
  confidence: number; urgency: Urgency; effort: Effort;
  status: string; approval: ApprovalState; approvalRequired: boolean;
  recommendedAction: string; owner: string; branch: string;
  updatedAt: string;
  steps: string[];
}

const approvalState = (required: boolean): ApprovalState => required ? 'pending_approval' : 'not_required';

function mapOpportunity(o: Record<string, unknown>): Opportunity {
  const category = String(o.category ?? 'revenue');
  const effort = (String(o.effortLevel ?? 'medium') as Effort);
  const approvalRequired = Boolean(o.ownerApprovalRequired);
  const status = String(o.status ?? 'pending');
  const steps = ((o.automationSteps as { steps?: string[] } | null)?.steps) ?? [];
  return {
    id: String(o.id), title: String(o.title ?? 'Opportunity'), source: String(o.source ?? ''),
    category, trigger: String(o.trigger ?? ''), expectedRevenue: num(o.expectedRevenue), actualRevenue: num(o.actualRevenue),
    roi: num(o.roi), confidence: num(o.confidence), urgency: (String(o.urgency ?? 'medium') as Urgency), effort,
    status, approval: approvalState(approvalRequired), approvalRequired,
    recommendedAction: String(o.recommendedAction ?? ''),
    owner: String((o.ownerUser as { displayName?: string } | null)?.displayName ?? 'Unassigned'),
    branch: String((o.branch as { name?: string } | null)?.name ?? ''),
    updatedAt: String(o.updatedAt ?? ''), steps,
  };
}
function mapLeak(l: Record<string, unknown>): RevenueLeak {
  return {
    id: String(l.id), category: String(l.category ?? ''), source: String(l.source ?? ''),
    evidence: String(l.evidence ?? ''), estimatedValue: num(l.estimatedValue), confidence: num(l.confidence),
    status: String(l.status ?? 'open'), workflowStatus: String(l.workflowStatus ?? 'reviewed'),
    suggestedAction: String(l.suggestedAction ?? ''), branch: String((l.branch as { name?: string } | null)?.name ?? ''),
  };
}

export const opportunityService = {
  // [LIVE]
  async listLeaks(): Promise<RevenueLeak[]> {
    const rows = await apiRequest<Array<Record<string, unknown>>>('/v1/revenue-leaks?limit=30');
    return rows.map(mapLeak);
  },
  // [LIVE]
  async listOpportunities(): Promise<Opportunity[]> {
    const rows = await apiRequest<Array<Record<string, unknown>>>('/v1/opportunities?limit=30&status=active');
    return rows.map(mapOpportunity).sort((a, b) => b.expectedRevenue - a.expectedRevenue);
  },
  // [LIVE] Queue-only disposition. This does not execute outreach, approve a
  // campaign, assign a callback, or recognize revenue.
  async setStatus(id: string, status: 'dismissed' | 'deferred', expectedUpdatedAt: string, reason: string): Promise<Opportunity> {
    const row = await apiRequest<Record<string, unknown>>(`/v1/opportunities/${id}`, {
      method: 'PATCH', body: JSON.stringify({ status, expectedUpdatedAt, reason }),
    });
    return mapOpportunity(row);
  },
};
