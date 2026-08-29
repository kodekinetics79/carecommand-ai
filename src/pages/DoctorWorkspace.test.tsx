import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequestMock = vi.hoisted(() => vi.fn());

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  return { ...actual, apiRequest: apiRequestMock };
});

import { ApiError } from '../lib/api';
import DoctorWorkspace from './DoctorWorkspace';

/**
 * The defect this screen was built out of.
 *
 * All eight ProviderProfile metric columns had no writer anywhere in the
 * product, so every one held its `@default(0)`. The page did not show those
 * zeros as blanks — it turned them into published judgements about named
 * clinicians: a red "0%" follow-up badge on every row, a "Follow-Up
 * Opportunities" panel whose `followUpRate < 80` filter matched all of them,
 * and a gold #1 "Top Performer" medal awarded on $0 of revenue to whichever row
 * Postgres returned first.
 *
 * These tests hold the replacement rule: an unmeasured metric renders as an em
 * dash carrying its reason, never as a number and never as a grade.
 */

const REASONS = {
  rating: 'Reviews are recorded per branch, not per clinician — this system cannot attribute a review to an individual provider.',
  followUpRate: 'No completed appointment of this provider has had its full 90-day follow-up window elapse yet.',
  utilization: 'This provider has no active availability on record, so there is no capacity to measure against.',
};

/** A clinician the system genuinely cannot measure — the common case on a new tenant. */
const unmeasured = (id: string, name: string) => ({
  id, branchId: 'branch-1', specialty: 'Dermatology',
  branch: { name: 'Harness Downtown' },
  user: { displayName: name },
  metrics: {
    providerProfileId: id, timezone: 'America/New_York',
    appointmentsToday: 0, appointmentsThisMonth: 0,
    utilization: null, rating: null, reviewCount: null,
    revenueThisMonth: null, repeatVisitRate: null, followUpRate: null,
    unavailable: REASONS,
  },
});

const measured = (id: string, name: string, amount: number) => ({
  id, branchId: 'branch-1', specialty: 'Dermatology',
  branch: { name: 'Harness Downtown' },
  user: { displayName: name },
  metrics: {
    providerProfileId: id, timezone: 'America/New_York',
    appointmentsToday: 2, appointmentsThisMonth: 4,
    utilization: 0.24, rating: null, reviewCount: null,
    revenueThisMonth: [{ currency: 'USD', amount }],
    repeatVisitRate: 0.5, followUpRate: null,
    unavailable: { rating: REASONS.rating, reviewCount: REASONS.rating, followUpRate: REASONS.followUpRate },
  },
});

function renderPage() {
  return render(<MemoryRouter><DoctorWorkspace /></MemoryRouter>);
}

function respondWith(rows: unknown[]) {
  apiRequestMock.mockImplementation((path: string) => (
    path.startsWith('/v1/providers') ? Promise.resolve({ data: rows }) : Promise.resolve({})
  ));
}

beforeEach(() => {
  apiRequestMock.mockReset();
});

describe('DoctorWorkspace with clinicians it cannot measure', () => {
  beforeEach(() => respondWith([unmeasured('p1', 'Dr Ada Harness'), unmeasured('p2', 'Dr Ben Cole')]));

  it('names the clinicians without grading them', async () => {
    renderPage();
    expect((await screen.findAllByText('Dr Ada Harness')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Dr Ben Cole').length).toBeGreaterThan(0);
  });

  it('prints no percentage for an unmeasured rate', async () => {
    renderPage();
    await screen.findAllByText('Dr Ada Harness');
    // The old build rendered "0%" here, in red, for every clinician alive.
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
  });

  it('gives the reason a metric is missing, in words', async () => {
    renderPage();
    await screen.findAllByText('Dr Ada Harness');
    expect(screen.getAllByText(REASONS.followUpRate).length).toBeGreaterThan(0);
    expect(screen.getAllByText(REASONS.rating).length).toBeGreaterThan(0);
  });

  it('ranks nobody when nobody has a recorded payment', async () => {
    renderPage();
    await screen.findAllByText('Dr Ada Harness');
    expect(screen.getByText(/nothing to rank/i)).toBeInTheDocument();
    // No medal may be awarded on an unmeasured figure.
    expect(screen.queryByText(/top performer/i)).not.toBeInTheDocument();
  });

  it('refuses to average an unmeasurable metric into a headline zero', async () => {
    renderPage();
    await screen.findAllByText('Dr Ada Harness');
    expect(screen.getByText('No clinician has recorded availability')).toBeInTheDocument();
    expect(screen.getByText('Reviews are recorded per clinic, not per clinician')).toBeInTheDocument();
  });
});

describe('DoctorWorkspace ranking', () => {
  it('ranks only clinicians with a measured figure and says who was left out', async () => {
    respondWith([
      measured('p1', 'Dr Ada Harness', 440),
      unmeasured('p2', 'Dr Ben Cole'),
      unmeasured('p3', 'Dr Cara Diaz'),
    ]);
    renderPage();

    // The name appears twice by design: once in the table, once in the ranking.
    await screen.findAllByText('Dr Ada Harness');
    expect(screen.getAllByText('$440').length).toBeGreaterThan(0);
    expect(screen.getByText(/2 of 3 clinicians are not ranked/i)).toBeInTheDocument();
  });
});

describe('DoctorWorkspace before and without an answer', () => {
  it('prints nothing about the roster while the request is in flight', async () => {
    apiRequestMock.mockImplementation(() => new Promise(() => {}));
    renderPage();

    await screen.findByText('Provider Productivity');
    expect(screen.queryByText(/no clinicians on file/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/nothing to rank/i)).not.toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
  });

  it('names the failure and offers a retry rather than an empty roster', async () => {
    apiRequestMock.mockImplementation(() => Promise.reject(new ApiError(500, 'Internal Server Error', 'INTERNAL_SERVER_ERROR')));
    renderPage();

    // Two panels own this resource — the header action and the body — so the
    // failure is named in both places rather than once.
    expect((await screen.findAllByText(/Provider records could not be loaded/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/no clinicians on file/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /try again/i }).length).toBeGreaterThan(0);
  });

  it('claims an empty roster only after the server said it was empty', async () => {
    respondWith([]);
    renderPage();
    expect(await screen.findByText(/No clinicians on file/i)).toBeInTheDocument();
  });
});
