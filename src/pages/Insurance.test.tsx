import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequestMock = vi.hoisted(() => vi.fn());

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  return { ...actual, apiRequest: apiRequestMock };
});

import { ApiError } from '../lib/api';
import Insurance from './Insurance';

/**
 * Payer acceptance is published to patients.
 *
 * The accept/not-accepted toggle had no catch at all, so a 403 was a silent
 * no-op: the control snapped back with no explanation for every role that can
 * open this page but cannot write. Acceptance drives the patient-facing
 * "Insurances We Accept" list, so a change that did not save and did not say so
 * becomes a public wrong answer about which insurers this practice takes.
 */

const OVERVIEW = {
  summary: { acceptedPayers: 2, totalPayers: 3, totalPolicies: 9, verifiedPolicies: 6, verifiedPct: 67 },
  payers: [
    { id: 'p1', name: 'Aetna', tradingPartnerServiceId: 'AETNA', sourceProvider: 'stedi', active: true, sortOrder: 0, policyCount: 4 },
    { id: 'p2', name: 'Cigna', tradingPartnerServiceId: 'CIGNA', sourceProvider: 'stedi', active: true, sortOrder: 1, policyCount: 5 },
  ],
};

const renderPage = () => render(<MemoryRouter><Insurance /></MemoryRouter>);

beforeEach(() => apiRequestMock.mockReset());

describe('Insurance payer acceptance', () => {
  it('names the failure when the toggle is refused, instead of silently doing nothing', async () => {
    apiRequestMock.mockImplementation((_path: string, init?: { method?: string }) => {
      if (init?.method === 'PATCH') return (async () => { throw new ApiError(403, 'Forbidden', 'PERMISSION_DENIED'); })();
      return Promise.resolve(OVERVIEW);
    });
    renderPage();

    // "Aetna" appears twice by design: the directory row and the patient-facing
    // "Insurances We Accept" chip.
    await screen.findAllByText('Aetna');
    const toggle = screen.getAllByRole('button').find(b => (b.textContent ?? '').trim() === 'Accepted');
    expect(toggle).toBeTruthy();
    fireEvent.click(toggle!);

    // The operator is told the change did not save, and which payer it was.
    expect(await screen.findByText(/Could not change acceptance for Aetna/i)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was saved/i)).toBeInTheDocument();
  });

  it('does not report the same number twice under two labels', async () => {
    apiRequestMock.mockImplementation(() => Promise.resolve(OVERVIEW));
    renderPage();

    await screen.findByText('Accepted Insurers');
    // 9 policies on file, 6 verified — so the fourth tile must be 3 unverified,
    // not a second copy of 9 under a different name.
    expect(screen.getByText('Unverified Policies')).toBeInTheDocument();
    expect(screen.getAllByText('9')).toHaveLength(1);
    expect(screen.getByText('3')).toBeInTheDocument();
  });
});
