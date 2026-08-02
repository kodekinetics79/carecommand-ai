// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  const competitor = (name = 'Recovered Competitor') => ({
    id: `competitor-${name}`, name, distanceKm: '1.2', googleRating: '4.4', reviewVolume: 20,
    complaintThemes: [], activeOffers: [], localRankTrend: 'stored', weaknessSummary: 'Stored weakness',
    opportunityAlert: 'Stored alert', marketOpeningRecommendation: 'Verify', branchId: 'branch-1',
    createdAt: '2026-07-30T12:00:00.000Z', updatedAt: '2026-07-30T12:00:00.000Z',
    branch: { name: 'North Clinic' }, insights: [],
  });
  const emptyReputation = { summary: { unresolvedCases: 0, avgBadReviewRisk: 0, avgNpsScore: 0, pendingReviewRequests: 0 }, cases: [], reviewRequests: [] };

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
    expect(source).toContain('Source provenance is not verified on this screen.');
    expect(source).toContain('does not estimate revenue, confidence, or branch health');
    const advisory = readFileSync(join(process.cwd(), 'server/modules/advisory/service.ts'), 'utf8');
    expect(advisory).toContain("rating unavailable (source provenance not recorded)");
    expect(advisory).not.toContain('Number(topCompetitor.googleRating).toFixed(1)} rating across');
  });

  it('labels provenance-unverified competitor suggestions as stored source content without causal opening or recommendation claims', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/branches?limit=100') return { data: [{ id: 'branch-1', name: 'North Clinic' }] };
      if (url === '/v1/reputation?limit=10') return emptyReputation;
      if (url === '/v1/competitors/radar?limit=10') return [competitor('Unverified Competitor')];
      throw new Error(`unexpected request ${url}`);
    });

    render(<MemoryRouter><ClinicRadar /></MemoryRouter>);

    expect((await screen.findAllByText(/Stored source suggestion — verify before use:/i)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Source provenance is not verified on this screen\./i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Local openings/i)).toBeNull();
    expect(screen.queryByText(/^Recommended:/i)).toBeNull();

    const source = readFileSync(join(process.cwd(), 'src/pages/ClinicRadar.tsx'), 'utf8');
    expect(source).not.toContain('Local openings');
    expect(source).not.toContain('Recommended:');
    expect(source).not.toContain('Review scheduling opportunities');
    expect(source).toContain('Stored source suggestion — verify before use:');
  });

  it('renders competitor-source failure as unavailable and never as a stored-empty result', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/branches?limit=100') return { data: [{ id: 'branch-1', name: 'North Clinic' }] };
      if (url === '/v1/reputation?limit=10') return { summary: { unresolvedCases: 0, avgBadReviewRisk: 0, avgNpsScore: 0, pendingReviewRequests: 0 }, cases: [], reviewRequests: [] };
      if (url === '/v1/competitors/radar?limit=10') throw new Error('competitor source offline');
      throw new Error(`unexpected request ${url}`);
    });
    render(<MemoryRouter><ClinicRadar /></MemoryRouter>);
    expect(await screen.findByText(/Competitor records are unavailable; an empty stored result is not inferred/i)).toBeTruthy();
    expect(screen.queryByText(/No stored competitor rows returned/i)).toBeNull();
  });

  it('clears a stale competitor failure after a successful retry', async () => {
    let competitorCalls = 0;
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/branches?limit=100') return { data: [{ id: 'branch-1', name: 'North Clinic' }] };
      if (url === '/v1/reputation?limit=10') return emptyReputation;
      if (url === '/v1/competitors/radar?limit=10') {
        competitorCalls += 1;
        if (competitorCalls === 1) throw new Error('competitor source offline');
        return [competitor()];
      }
      throw new Error(`unexpected request ${url}`);
    });

    render(<MemoryRouter><ClinicRadar /></MemoryRouter>);
    expect(await screen.findByText(/Competitor records are unavailable; an empty stored result is not inferred/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Refresh stored data/i }));

    expect((await screen.findAllByText('Recovered Competitor near North Clinic')).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.queryByText(/Partial \/ Data Error/i)).toBeNull();
    expect(screen.queryByText(/Competitor records are unavailable/i)).toBeNull();
  });

  it('clears stale source errors when a branch change succeeds', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/branches?limit=100') return { data: [{ id: 'branch-1', name: 'North Clinic' }] };
      if (url === '/v1/reputation?limit=10' || url === '/v1/reputation?limit=10&branchId=branch-1') return emptyReputation;
      if (url === '/v1/competitors/radar?limit=10') throw new Error('all-clinic competitor source offline');
      if (url === '/v1/competitors/radar?limit=10&branchId=branch-1') return [competitor('Scoped Competitor')];
      throw new Error(`unexpected request ${url}`);
    });

    render(<MemoryRouter><ClinicRadar /></MemoryRouter>);
    expect((await screen.findByRole('alert')).textContent).toMatch(/all-clinic competitor source offline/i);
    fireEvent.change(screen.getByLabelText('Clinic'), { target: { value: 'branch-1' } });

    expect((await screen.findAllByText('Scoped Competitor near North Clinic')).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.queryByText(/Partial \/ Data Error/i)).toBeNull();
  });

  it('does not prioritize a missing/default rating and scopes counts, groups, and timeline when a clinic is selected', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/branches?limit=100') return { data: [
        { id: 'branch-1', name: 'North Clinic' },
        { id: 'branch-2', name: 'South Clinic' },
      ] };
      if (url.startsWith('/v1/reputation?')) return { summary: { unresolvedCases: 0, avgBadReviewRisk: 0, avgNpsScore: 0, pendingReviewRequests: 0 }, cases: [], reviewRequests: [] };
      if (url === '/v1/competitors/radar?limit=10') return [
        { id: 'missing-rating', name: 'Missing Rating', distanceKm: '1.0', googleRating: null, reviewVolume: 0, complaintThemes: [], activeOffers: [], localRankTrend: '', weaknessSummary: '', opportunityAlert: '', marketOpeningRecommendation: 'Verify', branchId: 'branch-1', createdAt: '2026-07-30T12:00:00.000Z', updatedAt: '2026-07-30T12:00:00.000Z', branch: { name: 'North Clinic' }, insights: [] },
        { id: 'south-high', name: 'South High', distanceKm: '1.0', googleRating: '4.0', reviewVolume: 10, complaintThemes: [], activeOffers: [], localRankTrend: '', weaknessSummary: '', opportunityAlert: '', marketOpeningRecommendation: 'Verify', branchId: 'branch-2', createdAt: '2026-07-30T13:00:00.000Z', updatedAt: '2026-07-30T13:00:00.000Z', branch: { name: 'South Clinic' }, insights: [] },
      ];
      if (url === '/v1/competitors/radar?limit=10&branchId=branch-1') return [
        { id: 'missing-rating', name: 'Missing Rating', distanceKm: '1.0', googleRating: null, reviewVolume: 0, complaintThemes: [], activeOffers: [], localRankTrend: '', weaknessSummary: '', opportunityAlert: '', marketOpeningRecommendation: 'Verify', branchId: 'branch-1', createdAt: '2026-07-30T12:00:00.000Z', updatedAt: '2026-07-30T12:00:00.000Z', branch: { name: 'North Clinic' }, insights: [] },
      ];
      throw new Error(`unexpected request ${url}`);
    });

    render(<MemoryRouter><ClinicRadar /></MemoryRouter>);
    await screen.findAllByText('Missing Rating near North Clinic');
    fireEvent.change(screen.getByLabelText('Clinic'), { target: { value: 'branch-1' } });

    await waitFor(() => expect(apiMock).toHaveBeenCalledWith('/v1/competitors/radar?limit=10&branchId=branch-1'));
    await waitFor(() => expect(screen.getByText('High Priority').parentElement?.textContent).toContain('0'));
    expect(screen.getByText('Visible Records').parentElement?.textContent).toContain('1');
    expect(screen.queryByText('South High near South Clinic')).toBeNull();
    expect(screen.queryByText('South Clinic', { selector: 'p' })).toBeNull();
    expect(screen.getAllByText(/rating unavailable \(rating provenance absent\)/i).length).toBeGreaterThan(0);
  });
});
