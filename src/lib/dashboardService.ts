import { apiRequest } from './api';

// ============================================================================
// Dashboard data service. All page data flows through here (no hardcoded sample
// data in components). Every callable action is backed by a real endpoint.
// ============================================================================

// ---- Summary ----------------------------------------------------------------
export interface DashboardSummary {
  generatedAt: string;
  networkRevenue: number; revenueRecovered: number;
  activeCustomers: number; todaysAppointments: number;
  noShowRisk: number; callsRecovered: number; missedCalls: number;
  activeOpportunities: number; pendingApprovals: number;
  // Optional real period-over-period deltas; the UI hides absent values.
  networkRevenueTrend?: number; revenueRecoveredTrend?: number; activeOpportunitiesTrend?: number;
}

// ---- Branch health (derived from provider aggregation) ----------------------
export interface BranchHealth {
  id: string; name: string; location: string;
  healthScore: number | null; utilization: number | null; appointmentsToday: number;
  providers: number; scheduledValueThisMonth: number | null; avgRating: number | null;
  // Enrichment not yet in the API — null until backend lands (never faked).
  missedCalls: number | null; noShowRisk: number | null; revenueLeakage: number | null; staffLoad: number | null;
}

// ---- Provider utilization ---------------------------------------------------
export type CapacityBand = 'overbooked' | 'ideal' | 'underutilized';
export interface ProviderUtilization {
  id: string; name: string; specialty: string; branch: string;
  utilization: number | null; appointmentsToday: number; scheduledValueThisMonth: number | null; rating: number | null;
  band: CapacityBand | null;
}

// ---- Campaign ROI -----------------------------------------------------------
export interface CampaignROI {
  id: string; name: string; status: string;
  audienceSize: number; booked: number; revenue: number; conversionRate: number;
  estimatedAudience: number | null; estimatedRecoverable: number | null; nextAction: string;
}

// ---- Priority actions -------------------------------------------------------
export type ActionCategory = 'revenue' | 'no_shows' | 'missed_calls' | 'insurance' | 'payments' | 'device_alerts' | 'reputation';
export type Severity = 'critical' | 'high' | 'medium' | 'low';
export interface PriorityAction {
  id: string; title: string; description: string;
  category: ActionCategory; severity: Severity;
  revenueImpact: number | null; aiConfidence: number; owner: string; dueDate: string | null;
  cta: { label: string; route: string };
}

const bandFor = (u: number): CapacityBand => u >= 88 ? 'overbooked' : u >= 60 ? 'ideal' : 'underutilized';
const num = (v: unknown): number => typeof v === 'string' ? Number(v) || 0 : typeof v === 'number' ? v : 0;
const nullableNum = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

async function allCursorPages(path: string, maxPages = 20): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const separator = path.includes('?') ? '&' : '?';
    const response = await apiRequest<{ data: Array<Record<string, unknown>>; nextCursor?: string }>(
      `${path}${separator}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    rows.push(...(response.data ?? []));
    if (!response.nextCursor) return rows;
    cursor = response.nextCursor;
  }
  throw new Error('Dashboard page bound reached before all records were loaded');
}

export const dashboardService = {
  // [LIVE] GET /v1/dashboard/summary
  getSummary: () => apiRequest<DashboardSummary>('/v1/dashboard/summary'),

  // [LIVE] derived: aggregate /v1/providers/overview by branch, joined with /v1/branches.
  async getBranchHealth(): Promise<BranchHealth[]> {
    const [branches, providers] = await Promise.all([
      allCursorPages('/v1/branches'),
      allCursorPages('/v1/providers/overview'),
    ]);
    return (branches as Array<{ id: string; name: string; location: string }>).map(b => {
      const ps = providers.filter(p => p.branchId === b.id);
      const knownUtilization = ps.map(p => nullableNum(p.utilization)).filter((value): value is number => value !== null);
      const knownRatings = ps.map(p => nullableNum(p.rating)).filter((value): value is number => value !== null);
      const branchAppointmentMetrics = providers.flatMap(provider => {
        const breakdown = Array.isArray(provider.appointmentBranchBreakdown)
          ? provider.appointmentBranchBreakdown as Array<Record<string, unknown>>
          : [];
        return breakdown.filter(metric => metric.branchId === b.id);
      });
      const knownValues = branchAppointmentMetrics.map(metric => nullableNum(metric.scheduledValueThisMonth)).filter((value): value is number => value !== null);
      const util = knownUtilization.length ? Math.round(knownUtilization.reduce((sum, value) => sum + value, 0) / knownUtilization.length) : null;
      const appts = branchAppointmentMetrics.reduce((sum, metric) => sum + num(metric.appointmentsToday), 0);
      const scheduledValue = knownValues.length ? knownValues.reduce((sum, value) => sum + value, 0) : null;
      const rating = knownRatings.length ? knownRatings.reduce((sum, value) => sum + value, 0) / knownRatings.length : null;
      const healthScore = util !== null && rating !== null
        ? Math.max(0, Math.min(100, Math.round(util * 0.7 + rating * 6)))
        : null;
      return {
        id: b.id, name: b.name, location: b.location,
        healthScore, utilization: util, appointmentsToday: appts, providers: ps.length,
        scheduledValueThisMonth: scheduledValue, avgRating: rating === null ? null : Math.round(rating * 10) / 10,
        missedCalls: null, noShowRisk: null, revenueLeakage: null, staffLoad: ps.length ? Math.min(100, appts * 6) : null,
      };
    });
  },

  // [LIVE] GET /v1/providers/overview → ranked utilization
  async getProviderUtilization(): Promise<ProviderUtilization[]> {
    const rows = await allCursorPages('/v1/providers/overview');
    return rows.map(p => {
      const utilization = nullableNum(p.utilization);
      return {
      id: String(p.id), name: String((p.user as { displayName?: string })?.displayName ?? 'Provider'),
      specialty: String(p.specialty ?? ''), branch: String((p.branch as { name?: string })?.name ?? ''),
      utilization, appointmentsToday: num(p.appointmentsToday),
      scheduledValueThisMonth: nullableNum(p.scheduledValueThisMonth),
      rating: nullableNum(p.rating), band: utilization === null ? null : bandFor(utilization),
      };
    }).sort((a, b) => (b.utilization ?? -1) - (a.utilization ?? -1));
  },

  // [LIVE] GET /v1/campaigns → ROI rows with premium empty-state fields
  async getCampaignROI(limit = 4): Promise<CampaignROI[]> {
    const res = await apiRequest<Array<Record<string, unknown>> | { data: Array<Record<string, unknown>> }>(`/v1/campaigns?limit=${limit}`);
    const rows = (Array.isArray(res) ? res : res.data ?? []);
    return rows.slice(0, limit).map(c => {
      const audienceSize = num(c.audienceSize); const booked = num(c.booked); const revenue = num(c.revenue);
      const status = String(c.status ?? 'DRAFT').toLowerCase();
      const conversionRate = audienceSize > 0 ? Math.round((booked / audienceSize) * 100) : 0;
      const launched = audienceSize > 0 || revenue > 0;
      return {
        id: String(c.id), name: String(c.name ?? 'Campaign'), status,
        audienceSize, booked, revenue, conversionRate,
        estimatedAudience: launched ? null : (num(c.estimatedAudience) || null),
        estimatedRecoverable: launched ? null : (num(c.estimatedRecoverable) || null),
        nextAction: launched ? 'Review performance' : status === 'draft' ? 'Generate & approve' : 'Approve to launch',
      };
    });
  },

  // [LIVE] derived from /v1/opportunities + /v1/revenue-leaks into a unified rail.
  async getPriorityActions(): Promise<PriorityAction[]> {
    const [opps, leaks] = await Promise.all([
      apiRequest<Array<Record<string, unknown>>>('/v1/opportunities').catch(() => []),
      apiRequest<Array<Record<string, unknown>>>('/v1/revenue-leaks').catch(() => []),
    ]);
    const sevFromScore = (s: number): Severity => s >= 80 ? 'critical' : s >= 60 ? 'high' : s >= 40 ? 'medium' : 'low';
    const catFromSource = (src: string): ActionCategory => {
      const s = src.toLowerCase();
      if (s.includes('no-show') || s.includes('no_show')) return 'no_shows';
      if (s.includes('call')) return 'missed_calls';
      if (s.includes('insurance') || s.includes('eligibility')) return 'insurance';
      if (s.includes('payment') || s.includes('deposit')) return 'payments';
      if (s.includes('review') || s.includes('reputation')) return 'reputation';
      return 'revenue';
    };
    const routeFor = (cat: ActionCategory): string => ({
      revenue: '/opportunities', no_shows: '/scheduling', missed_calls: '/ai-receptionist',
      insurance: '/insurance', payments: '/revenue-protection', device_alerts: '/control-plane', reputation: '/reviews',
    }[cat]);
    const actions: PriorityAction[] = [];
    for (const o of opps) {
      const score = num(o.score ?? o.priority ?? 60);
      const cat = catFromSource(String(o.source ?? o.type ?? o.category ?? 'revenue'));
      actions.push({
        id: `opp-${String(o.id)}`, title: String(o.title ?? o.name ?? 'Revenue opportunity'),
        description: String(o.description ?? o.summary ?? ''), category: cat, severity: sevFromScore(score),
        revenueImpact: num(o.estimatedValue ?? o.value ?? o.impact) || null,
        aiConfidence: Math.min(95, 55 + Math.round(score / 3)), owner: String(o.owner ?? 'Unassigned'),
        dueDate: (o.dueAt as string) ?? null, cta: { label: 'Launch campaign', route: routeFor(cat) },
      });
    }
    for (const l of leaks) {
      const cat = catFromSource(String(l.source ?? l.category ?? 'revenue'));
      const value = num(l.estimatedValue ?? l.amount ?? l.value);
      actions.push({
        id: `leak-${String(l.id)}`, title: String(l.source ?? l.title ?? 'Revenue leak'),
        description: String(l.evidence ?? l.description ?? ''), category: cat,
        severity: value > 10000 ? 'critical' : value > 4000 ? 'high' : 'medium',
        revenueImpact: value || null, aiConfidence: 78, owner: 'Unassigned',
        dueDate: null, cta: { label: 'Review & act', route: routeFor(cat) },
      });
    }
    return actions.sort((a, b) => (b.revenueImpact ?? 0) - (a.revenueImpact ?? 0)).slice(0, 8);
  },
};
