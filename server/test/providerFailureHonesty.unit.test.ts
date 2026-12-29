import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPaymentProvider, ProviderOperationError, StripePaymentProvider } from '../modules/revenue-protection';

const request = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  branchId: '33333333-3333-4333-8333-333333333333',
  amount: 45.5,
  reason: 'Synthetic provider failure test',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('provider failure honesty', () => {
  it('never converts a Stripe network failure into a mock success or localhost link', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('synthetic network failure'); }));
    const provider = new StripePaymentProvider('sk_test_synthetic_not_a_real_secret');

    await expect(provider.createPaymentRequest(request)).rejects.toEqual(expect.objectContaining({
      name: 'ProviderOperationError', provider: 'Stripe Payments',
    }));
    await expect(provider.createPaymentLink(request)).rejects.toBeInstanceOf(ProviderOperationError);
  });

  it('never silently substitutes mock payments for an unconfigured selected provider', async () => {
    const provider = createPaymentProvider({ kind: 'none' });
    await expect(provider.createPaymentRequest(request)).rejects.toBeInstanceOf(ProviderOperationError);
  });
});
