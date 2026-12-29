import 'dotenv/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/commsProvider', () => ({
  sendMessage: vi.fn(),
}));
vi.mock('../lib/db', () => ({
  db: { tenant: { findUnique: vi.fn() } },
}));

const { sendMessage } = await import('../lib/commsProvider');
const { deliverPortalToken } = await import('../lib/portalDelivery');
const { env } = await import('../config/env');
const { db } = await import('../lib/db');

const input = {
  tenantId: '10000000-0000-4000-8000-000000000001',
  patientId: '10000000-0000-4000-8000-000000000002',
  accountId: '10000000-0000-4000-8000-000000000003',
  token: 'synthetic-test-token',
  email: 'patient@example.test',
  phone: null,
  purpose: 'request-link' as const,
};

describe('portal credential delivery is truthful and fail-closed', () => {
  beforeEach(() => {
    vi.mocked(sendMessage).mockReset();
    Object.assign(env, { PORTAL_TOKEN_OUTBOX_PATH: undefined, PUBLIC_APP_URL: undefined });
    vi.mocked(db.tenant.findUnique).mockReset().mockResolvedValue({ name: 'Harbour Clinic', slug: 'harbour-clinic' } as never);
  });

  const sent = () => {
    const [, , subject, body] = vi.mocked(sendMessage).mock.calls[0];
    return { subject, body };
  };

  it('names the clinic and links straight to its sign-in page', async () => {
    Object.assign(env, { PUBLIC_APP_URL: 'https://app.example.test' });
    vi.mocked(sendMessage).mockResolvedValue({ ok: true, status: 'sent', mode: 'live' });

    await deliverPortalToken(input);

    expect(sent().subject).toBe('Sign in to Harbour Clinic');
    // The code rides in the fragment, which browsers never send to a server.
    expect(sent().body).toContain('https://app.example.test/client/login?clinic=harbour-clinic#token=synthetic-test-token');
    // The mobile app takes the code typed in.
    expect(sent().body).toContain('code: synthetic-test-token');
    expect(`${sent().subject} ${sent().body}`).not.toContain('CareCommand');
  });

  it('sends the code alone when the public app address is not configured', async () => {
    vi.mocked(sendMessage).mockResolvedValue({ ok: true, status: 'sent', mode: 'live' });

    await deliverPortalToken(input);

    expect(sent().subject).toBe('Sign in to Harbour Clinic');
    expect(sent().body).toContain('code: synthetic-test-token');
    expect(sent().body).not.toContain('http');
  });

  it('still delivers the code if the clinic name cannot be read', async () => {
    Object.assign(env, { PUBLIC_APP_URL: 'https://app.example.test' });
    vi.mocked(db.tenant.findUnique).mockRejectedValue(new Error('synthetic database fault'));
    vi.mocked(sendMessage).mockResolvedValue({ ok: true, status: 'sent', mode: 'live' });

    await expect(deliverPortalToken(input)).resolves.toMatchObject({ ok: true });

    expect(sent().subject).toBe('Sign in to your clinic');
    expect(sent().body).toContain('code: synthetic-test-token');
    expect(sent().body).not.toContain('http');
  });

  it('preserves a provider failure instead of claiming the credential was sent', async () => {
    vi.mocked(sendMessage).mockResolvedValue({ ok: false, status: 'setup_required', mode: 'setup_required', failureReason: 'provider_not_configured' });
    await expect(deliverPortalToken(input)).resolves.toEqual(expect.objectContaining({ ok: false, status: 'setup_required', mode: 'setup_required' }));
  });

  it('converts an unexpected provider exception into an explicit failed result', async () => {
    vi.mocked(sendMessage).mockRejectedValue(new Error('synthetic provider fault'));
    await expect(deliverPortalToken(input)).resolves.toEqual({ ok: false, status: 'failed', mode: 'live', failureReason: 'portal_provider_exception' });
  });

  it('refuses delivery when no verified destination exists', async () => {
    await expect(deliverPortalToken({ ...input, email: null, phone: null })).resolves.toEqual(expect.objectContaining({ ok: false, status: 'setup_required', failureReason: 'portal_destination_missing' }));
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
