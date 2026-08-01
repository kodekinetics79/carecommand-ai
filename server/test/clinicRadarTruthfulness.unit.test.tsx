// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', () => ({ apiRequest: apiMock }));

import ClinicRadar from '../../src/pages/ClinicRadar';

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe('ClinicRadar source truth and partial failures', () => {
  it('keeps successful stored competitor records visible when reputation fails', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/branches?limit=100') return { data: [{ id: 'branch-1', name: 'North Clinic' }] };
      if (url === '/v1/reputation?limit=10') throw new Error('reputation offline');
      if (url === '/v1/competitors/radar?limit=10') return [{
        id: 'competitor-1', name: 'Actual Competitor', distanceKm: '2.1', googleRating: '4.1', reviewVolume: 52,
        complaintThemes: ['wait time'], activeOffers: [], localRankTrend: 'stored', weaknessSummary: 'Stored weakness',
        opportunityAlert: 'Stored alert', marketOpeningRecommendation: 'Verify before acting', branchId: 'branch-1',
        createdAt: '2026-07-30T12:00:00.000Z', updatedAt: '2026-07-30T12:00:00.000Z',
        branch: { name: 'North Clinic' }, insights: [],
      }];
      throw new Error(`unexpected request ${url}`);
    });

    render(<MemoryRouter><ClinicRadar /></MemoryRouter>);

    expect((await screen.findAllByText('Actual Competitor near North Clinic')).length).toBeGreaterThan(0);
    expect(screen.getByRole('alert').textContent).toMatch(/Reputation records: reputation offline/);
    expect(screen.getByText(/source: competitor record/i)).toBeTruthy();
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(3));
    expect(screen.queryByText(/All guardrails operational|No violations|84%|Westside/i)).toBeNull();
  });

  it('contains no legacy fabricated value, timestamp, confidence, health, or compliance literals', () => {
    const source = readFileSync(join(process.cwd(), 'src/pages/ClinicRadar.tsx'), 'utf8');
    for (const legacy of ['risk * 45', 'reviewVolume * 18', '84%', 'All guardrails operational', 'No violations detected', 'Westside']) {
      expect(source).not.toContain(legacy);
    }
    expect(source).toContain('source provenance is not verified on this screen');
    expect(source).toContain('does not estimate revenue, confidence, or branch health');
  });
});
