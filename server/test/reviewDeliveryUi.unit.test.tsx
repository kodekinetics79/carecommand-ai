// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', () => ({ apiRequest: apiMock }));
import Reviews from '../../src/pages/Reviews';

afterEach(() => { cleanup(); apiMock.mockReset(); });

const reputation = {
  summary: { unresolvedCases: 0, avgBadReviewRisk: null, avgNpsScore: null, pendingReviewRequests: 0 },
  cases: [],
  reviewRequests: [{
    id: '00000000-0000-4000-8000-000000000010', branchId: 'branch', branch: { name: 'Main' },
    channel: 'SMS', requestType: 'Post visit', status: 'DLQ', message: 'How was your visit?',
    updatedAt: '2026-08-02T08:00:00.000Z',
    deliveryIntent: { id: '00000000-0000-4000-8000-000000000020', state: 'DLQ', attemptCount: 1, maxAttempts: 3,
      nextAttemptAt: '2026-08-02T08:00:00.000Z', updatedAt: '2026-08-02T08:01:00.000Z', lastFailureCode: 'AMBIGUOUS_PROVIDER_OUTCOME' },
  }],
  contracts: { caseFieldsAreStoredRecords: true, requestDeliveryGovernedChannels: ['sms'],
    requestDeliveryUnsupportedChannels: ['email', 'whatsapp', 'push', 'call', 'video'],
    providerSubmissionIsNotDelivery: true, deliveryRequiresAuthenticatedProviderCallback: true, externalPublicationPerformed: false },
};

describe('review delivery reconciliation UI', () => {
  it('renders safe ambiguous-outcome actions and announces successful no-resend disposition', async () => {
    apiMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/v1/reputation?limit=10') return reputation;
      if (url === '/v1/reviews?limit=100' || url === '/v1/branches?limit=100' || url === '/v1/providers/overview?limit=100') return [];
      if (url.endsWith('/disposition') && options?.method === 'POST') return { status: 'FAILED', disposition: 'outcome_unknown' };
      throw new Error(`unexpected request ${url}`);
    });
    render(<MemoryRouter><Reviews /></MemoryRouter>);
    expect(await screen.findByText(/Ambiguous provider outcomes are never resent automatically/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Verified provider outcome/i), { target: { value: 'outcome_unknown' } });
    fireEvent.change(screen.getByLabelText(/Provider evidence reference/i), { target: { value: 'provider:RECEIPT123' } });
    fireEvent.click(screen.getByLabelText(/I checked the provider record/i));
    fireEvent.click(screen.getByRole('button', { name: /Record verified disposition/i }));
    const status = await screen.findByRole('status');
    expect(status.textContent).toMatch(/No resend was authorized/i);
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith(
      '/v1/reviews/requests/delivery-intents/00000000-0000-4000-8000-000000000020/disposition',
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('renders pending email requests as non-actionable and exposes no SMS dispatch control', async () => {
    const emailReputation = {
      ...reputation,
      reviewRequests: [{
        ...reputation.reviewRequests[0],
        id: '00000000-0000-4000-8000-000000000030',
        channel: 'EMAIL',
        status: 'PENDING',
        deliveryIntent: null,
      }],
    };
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/reputation?limit=10') return emailReputation;
      if (url === '/v1/reviews?limit=100' || url === '/v1/branches?limit=100' || url === '/v1/providers/overview?limit=100') return [];
      throw new Error(`unexpected request ${url}`);
    });
    render(<MemoryRouter><Reviews /></MemoryRouter>);
    expect(await screen.findByText(/Email delivery is not yet supported/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Queue SMS review request/i })).toBeNull();
    expect(screen.queryByLabelText(/Delivery action reason/i)).toBeNull();
  });
});
