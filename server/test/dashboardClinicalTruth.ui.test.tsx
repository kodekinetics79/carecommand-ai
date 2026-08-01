import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ProviderUtilizationPanel from '../../src/components/dashboard/ProviderUtilizationPanel';
import BranchHealthCard from '../../src/components/dashboard/BranchHealthCard';

describe('dashboard unavailable metric rendering', () => {
  it('does not render zero, underutilized, at-risk, or currency claims for unavailable inputs', () => {
    const providerMarkup = renderToStaticMarkup(createElement(ProviderUtilizationPanel, { providers: [{
      id: 'provider-1', name: 'Dr Truth', specialty: 'Primary Care', branch: 'Clinic',
      utilization: null, appointmentsToday: 0, scheduledValueThisMonth: null, rating: null, band: null,
    }] }));
    expect(providerMarkup).toContain('utilization is unavailable');
    expect(providerMarkup).not.toMatch(/0%|Underutilized/i);
    const branchMarkup = renderToStaticMarkup(createElement(BranchHealthCard, { branch: {
      id: 'branch-1', name: 'Clinic', location: 'Synthetic', healthScore: null, utilization: null,
      appointmentsToday: 0, providers: 0, scheduledValueThisMonth: null, avgRating: null,
      missedCalls: null, noShowRisk: null, revenueLeakage: null, staffLoad: null,
    }, onOpen: () => undefined }));
    expect(branchMarkup).toContain('Health unavailable');
    expect(branchMarkup).not.toMatch(/At risk|\$0/);
  });
});
