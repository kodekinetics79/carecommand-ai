// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const serviceMocks = vi.hoisted(() => ({
  getSummary: vi.fn(),
  getBranchHealth: vi.fn(),
  getProviderUtilization: vi.fn(),
  getCampaignROI: vi.fn(),
  getPriorityActions: vi.fn(),
}));

vi.mock('../../src/lib/dashboardService', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/lib/dashboardService')>();
  return { ...original, dashboardService: serviceMocks };
});

vi.mock('../../src/hooks/useApiResource', () => ({
  useApiResource: () => ({
    data: [], loading: false, error: 'Unable to load live data', source: 'offline',
    metadata: null, loadingMore: false, hasMore: false, loadMore: vi.fn(), reload: vi.fn(),
  }),
}));

import Dashboard from '../../src/pages/Dashboard';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('dashboard per-source failure propagation', () => {
  it('shows branch, provider, campaign, and revenue panels as unavailable rather than empty', async () => {
    serviceMocks.getSummary.mockResolvedValueOnce({
      generatedAt: '2026-08-01T12:00:00.000Z', scope: 'tenant', todayDefinition: 'clinic_local_by_active_branch',
      networkRevenue: null, revenueRecovered: null, activeCustomers: 0, todaysAppointments: 0,
      riskOrNoShowAppointments: 0, aiHandledCallRecords: 0, unreadCallRecords: 0,
      recordedOpportunityEstimate: null, openOpportunityApprovalFlags: null,
      capabilities: { revenueVisible: false, opportunityEstimateVisible: false, opportunityApprovalFlagsVisible: false },
    });
    serviceMocks.getBranchHealth.mockRejectedValueOnce(new Error('branch offline'));
    serviceMocks.getProviderUtilization.mockRejectedValueOnce(new Error('provider offline'));
    serviceMocks.getCampaignROI.mockRejectedValueOnce(new Error('campaign offline'));
    serviceMocks.getPriorityActions.mockResolvedValueOnce({ actions: [], sourceErrors: [] });

    render(<MemoryRouter><Dashboard /></MemoryRouter>);

    expect(await screen.findByText(/Branch metrics are unavailable; an empty branch panel is not inferred/i)).toBeTruthy();
    expect(screen.getByText(/Provider metrics are unavailable; an empty provider panel is not inferred/i)).toBeTruthy();
    expect(screen.getByText(/Campaign metrics are unavailable; an empty campaign panel is not inferred/i)).toBeTruthy();
    expect(screen.getByText(/Revenue chart unavailable: Unable to load live data/i)).toBeTruthy();
  });

  it('propagates failed priority sources into the rendered rail instead of an empty-state claim', async () => {
    serviceMocks.getSummary.mockResolvedValueOnce({
      generatedAt: '2026-08-01T12:00:00.000Z', scope: 'tenant', todayDefinition: 'clinic_local_by_active_branch',
      networkRevenue: null, revenueRecovered: null, activeCustomers: 0, todaysAppointments: 0,
      riskOrNoShowAppointments: 0, aiHandledCallRecords: 0, unreadCallRecords: 0,
      recordedOpportunityEstimate: null, openOpportunityApprovalFlags: null,
      capabilities: { revenueVisible: false, opportunityEstimateVisible: false, opportunityApprovalFlagsVisible: false },
    });
    serviceMocks.getBranchHealth.mockResolvedValueOnce([]);
    serviceMocks.getProviderUtilization.mockResolvedValueOnce([]);
    serviceMocks.getCampaignROI.mockResolvedValueOnce([]);
    serviceMocks.getPriorityActions.mockResolvedValueOnce({
      actions: [], sourceErrors: ['Opportunity source unavailable', 'Revenue-leak source unavailable'],
    });

    render(<MemoryRouter><Dashboard /></MemoryRouter>);
    expect(await screen.findByText(/Priority queue source unavailable: Opportunity source unavailable · Revenue-leak source unavailable/i)).toBeTruthy();
    expect(screen.queryByText('No open priorities here')).toBeNull();
  });
});
