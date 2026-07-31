import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/session', () => ({
  clearSession: vi.fn(),
  getAccessToken: vi.fn(() => 'synthetic-access-token'),
  refreshSession: vi.fn(),
  setAccessTokenOnly: vi.fn(),
}));

const { ApiError, apiRequest, setupRequiredGuidance } = await import('../../src/lib/api');

afterEach(() => vi.restoreAllMocks());

describe('shared API structured setup-required errors', () => {
  it('preserves HTTP status, response status code, body, and actionable guidance', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      status: 'setup_required',
      setupRequired: true,
      provider: 'stedi',
      missing: ['STEDI_API_KEY', 'STEDI_PROVIDER_NPI'],
      message: 'Configure Stedi before running real checks.',
    }), { status: 409, headers: { 'Content-Type': 'application/json' } }));

    const promise = apiRequest('/v1/revenue-protection/eligibility/check', { method: 'POST', body: '{}' });
    const error = await promise.catch(value => value) as unknown;

    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error('Expected an ApiError');
    expect(error).toMatchObject({ status: 409, code: 'setup_required' });
    expect(error.details).toMatchObject({ provider: 'stedi', setupRequired: true });
    expect(setupRequiredGuidance(error)).toBe('Configure stedi (STEDI_API_KEY, STEDI_PROVIDER_NPI) before running a real eligibility check.');
  });
});
