import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const apiRequest = vi.fn();
vi.mock('../../src/lib/api', () => ({ apiRequest }));
const { dashboardService } = await import('../../src/lib/dashboardService');

beforeEach(() => apiRequest.mockReset());

describe('dashboard clinical metric truth', () => {
  it('preserves unavailable provider metrics without inventing zero or a capacity band', async () => {
    apiRequest.mockResolvedValueOnce({ data: [{
      id: 'provider-1', specialty: 'Primary Care', branch: { name: 'Clinic' }, user: { displayName: 'Dr Truth' },
      utilization: null, appointmentsToday: 0, scheduledValueThisMonth: null, rating: null,
    }] });
    await expect(dashboardService.getProviderUtilization()).resolves.toEqual([expect.objectContaining({
      utilization: null, band: null, scheduledValueThisMonth: null, rating: null,
    })]);
  });

  it('loads all cursor pages and keeps branch health/value unavailable when inputs are unavailable', async () => {
    apiRequest
      .mockResolvedValueOnce({ data: [{ id: 'branch-1', name: 'Clinic', location: 'Synthetic' }] })
      .mockResolvedValueOnce({ data: [{ id: 'provider-1', branchId: 'branch-1', utilization: null, rating: null, scheduledValueThisMonth: null, appointmentsToday: 2, appointmentBranchBreakdown: [{ branchId: 'branch-1', appointmentsToday: 2, scheduledValueThisMonth: null }] }], nextCursor: 'provider-1' })
      .mockResolvedValueOnce({ data: [{ id: 'provider-2', branchId: 'branch-1', utilization: null, rating: null, scheduledValueThisMonth: null, appointmentsToday: 3, appointmentBranchBreakdown: [{ branchId: 'branch-1', appointmentsToday: 3, scheduledValueThisMonth: null }] }] });
    const result = await dashboardService.getBranchHealth();
    expect(result).toEqual([expect.objectContaining({
      providers: 2, appointmentsToday: 5, utilization: null, avgRating: null,
      healthScore: null, scheduledValueThisMonth: null,
    })]);
    expect(apiRequest).toHaveBeenCalledWith('/v1/providers/overview?limit=100&cursor=provider-1');
  });

  it('uses only stored urgency and confidence for priority actions', async () => {
    apiRequest
      .mockResolvedValueOnce([{
        id: 'opportunity-1', title: 'Review record', category: 'payments',
        priority: 99, estimatedValue: '125.50', confidence: 0,
      }])
      .mockResolvedValueOnce([{
        id: 'leak-1', source: 'no-show', urgency: 'high', estimatedValue: '50.00',
      }]);

    const result = await dashboardService.getPriorityActions();

    expect(result.sourceErrors).toEqual([]);
    expect(result.actions).toEqual([
      expect.objectContaining({ id: 'opp-opportunity-1', severity: null, confidence: 0, revenueImpact: 125.5 }),
      expect.objectContaining({ id: 'leak-leak-1', severity: 'high', confidence: null, revenueImpact: 50 }),
    ]);
  });

  it('preserves a successful priority source and names the failed source', async () => {
    apiRequest
      .mockRejectedValueOnce(new Error('opportunity unavailable'))
      .mockResolvedValueOnce([{ id: 'leak-1', source: 'insurance', evidence: 'Stored evidence', estimatedValue: 10 }]);

    const result = await dashboardService.getPriorityActions();

    expect(result.actions).toEqual([expect.objectContaining({ id: 'leak-leak-1', title: 'insurance' })]);
    expect(result.sourceErrors).toEqual(['Opportunity source unavailable']);
  });

  it('uses authoritative campaign lifecycle instead of inferring launch authority from zero results', async () => {
    apiRequest.mockResolvedValueOnce([
      { id: 'scheduled', name: 'Scheduled zero', status: 'SCHEDULED', audienceSize: 0, booked: 0, revenue: 0 },
      { id: 'completed', name: 'Completed zero', status: 'COMPLETED', audienceSize: 0, booked: 0, revenue: 0 },
      { id: 'approval', name: 'Needs approval', status: 'APPROVAL_REQUIRED', audienceSize: 0, booked: 0, revenue: 0 },
    ]);

    await expect(dashboardService.getCampaignROI()).resolves.toEqual([
      expect.objectContaining({ id: 'scheduled', nextAction: 'Review scheduled campaign' }),
      expect.objectContaining({ id: 'completed', nextAction: 'Review completed campaign' }),
      expect.objectContaining({ id: 'approval', nextAction: 'Review approval requirements' }),
    ]);
  });

  it('does not relabel currency-less analytics values with a display currency', () => {
    const paths = [
      'src/components/charts/RevenueChart.tsx',
      'src/components/dashboard/CommandDeck.tsx',
      'src/components/dashboard/PriorityActionRail.tsx',
      'src/components/opportunity/OpportunityDetailPanel.tsx',
      'src/components/opportunity/OpportunityRankingPanel.tsx',
      'src/components/opportunity/RevenueLeakCard.tsx',
      'src/pages/OpportunityCenter.tsx',
    ];
    for (const path of paths) {
      const source = readFileSync(join(process.cwd(), path), 'utf8');
      expect(source, path).not.toContain('formatCurrency(');
      expect(source, path).toContain('formatRecordedAmount');
    }
    const dashboard = readFileSync(join(process.cwd(), 'src/pages/Dashboard.tsx'), 'utf8');
    expect(dashboard).not.toMatch(/Display currency|CURRENCIES|setCurrency/);
    const formatter = readFileSync(join(process.cwd(), 'src/utils/recordedAmounts.ts'), 'utf8');
    expect(formatter).toContain('currency unspecified');
    expect(formatter).toMatch(/formatRecordedAmountCompact[\s\S]*currency unspecified/);
  });

  it('does not invent dashboard queue severity or label stale snapshots as this month', () => {
    const source = readFileSync(join(process.cwd(), 'src/components/dashboard/CommandDeck.tsx'), 'utf8');
    expect(source).toContain('revenueSnapshotPeriod');
    expect(source).toContain('risk/no-show appointment records');
    expect(source).not.toMatch(/riskFrom|Queue load|this month|High[^-]|Elevated/);
  });

  it('renders each failed dashboard source as unavailable instead of an empty panel', () => {
    const dashboard = readFileSync(join(process.cwd(), 'src/pages/Dashboard.tsx'), 'utf8');
    expect(dashboard).toContain('Branch metrics are unavailable; an empty branch panel is not inferred.');
    expect(dashboard).toContain('Provider metrics are unavailable; an empty provider panel is not inferred.');
    expect(dashboard).toContain('Campaign metrics are unavailable; an empty campaign panel is not inferred.');
    expect(dashboard).toContain('error={snapshotsError}');
    const chart = readFileSync(join(process.cwd(), 'src/components/charts/RevenueChart.tsx'), 'utf8');
    expect(chart).toContain('Revenue chart unavailable:');
  });

  it('requests only active opportunities for dashboard ranking', async () => {
    apiRequest.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await dashboardService.getPriorityActions();
    expect(apiRequest).toHaveBeenNthCalledWith(1, '/v1/opportunities?status=active');
  });

});
