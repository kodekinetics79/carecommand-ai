// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('never touches browser storage and sends cookie credentials plus in-memory CSRF', async () => {
  vi.stubGlobal('localStorage', new Proxy({}, {
    get() { throw new Error('platform credentials must never access browser storage'); },
  }));
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      csrfToken: 'platform-csrf-login',
      user: { id: 'operator-1', email: 'owner@example.test', name: 'Owner', role: 'PLATFORM_OWNER', legacy: false, mfaEnabled: false },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ killSwitch: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
  globalThis.fetch = fetchMock;

  const { platformAdmin } = await import('../../src/lib/platformAdmin');
  await platformAdmin.login('  OWNER@EXAMPLE.TEST ', 'password');
  await platformAdmin.aiKillSwitch('tenant-1', true, 'pilot stop');

  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ email: 'owner@example.test' });
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include' });
  expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ credentials: 'include' });
  expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('X-CSRF-Token')).toBe('platform-csrf-login');
  expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('Authorization')).toBeNull();
});

it('bootstraps CSRF after a reload without exposing the HttpOnly session', async () => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'bootstrapped-csrf' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ loggedOut: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
  globalThis.fetch = fetchMock;

  const { platformAdmin } = await import('../../src/lib/platformAdmin');
  await platformAdmin.logout();

  expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/platform/auth/csrf');
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include' });
  expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('X-CSRF-Token')).toBe('bootstrapped-csrf');
});
