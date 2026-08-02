import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  provider: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../config/env', () => ({ env: {
  JOB_ENVELOPE_SECRET: 'j'.repeat(32), JWT_REFRESH_SECRET: 'r'.repeat(32),
} }));
vi.mock('../lib/campaigns', () => ({
  canonicalCampaignDestination: (value: string) => value.trim().toLowerCase(),
}));
vi.mock('../lib/commsProvider', () => ({
  sendAuthorizedReviewRequestAttempt: mocks.provider,
}));
vi.mock('../lib/reviewDeliveryDb', () => ({
  runWithReviewWorkerContext: async (_tenantId: string, callback: (tx: { $queryRaw: typeof mocks.query }) => Promise<unknown>) =>
    callback({ $queryRaw: mocks.query }),
}));

import { processReviewRequestDeliveryIntent } from '../lib/reviewRequestDelivery';

describe('review request SMS-only worker boundary', () => {
  beforeEach(() => {
    mocks.provider.mockReset();
    mocks.query.mockReset();
  });

  it('dead-letters a retained email intent before attempt creation or provider I/O', async () => {
    mocks.query
      .mockResolvedValueOnce([{
        id: 'intent', tenantId: 'tenant', patientId: 'patient', channel: 'email', provider: 'email_http',
        destinationHash: 'a'.repeat(64), contentHash: 'b'.repeat(64), attemptCount: 0,
        message: 'Please review', phone: null, email: 'patient@example.test',
      }])
      .mockResolvedValueOnce([{ app_dead_letter_review_request_preflight: 'intent' }]);
    await expect(processReviewRequestDeliveryIntent('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'))
      .resolves.toBe('stale_or_suppressed');
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.provider).not.toHaveBeenCalled();
  });
});
