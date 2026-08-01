import { beforeEach, describe, expect, it, vi } from 'vitest';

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

});
