import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClientLayout from './ClientLayout';
import { portalClient, setPortalToken } from '../../lib/portalClient';

// After a page refresh nothing is left in memory; only the session cookie is.
type Call = { path: string; method: string; headers: Headers; credentials: RequestCredentials | undefined };
let calls: Call[] = [];
let signedIn = true;

beforeEach(() => {
  calls = [];
  signedIn = true;
  setPortalToken(null);
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const path = new URL(input, 'http://portal.test').pathname;
    calls.push({ path, method: init?.method ?? 'GET', headers: new Headers(init?.headers), credentials: init?.credentials });
    if (!signedIn) return new Response('{}', { status: 401 });
    const body = path === '/v1/portal/auth/me'
      ? { displayName: 'Pat Roe', email: null, clinicName: 'Harbour Clinic', clinicSlug: 'harbour-clinic', csrfToken: 'csrf-from-me' }
      : { id: 'request-1', status: 'PENDING_REVIEW', deduped: false };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); setPortalToken(null); });

function SignInPage() {
  return <p>Sign-in page {useLocation().search}</p>;
}

function open() {
  render(
    <MemoryRouter initialEntries={['/client']}>
      <Routes>
        <Route path="/client" element={<ClientLayout />}>
          <Route index element={<button type="button" onClick={() => void portalClient.createRequest({ service: 'Checkup' })}>Make a change</button>} />
        </Route>
        <Route path="/client/login" element={<SignInPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('patient portal after a page refresh', () => {
  it('stays signed in using the session cookie', async () => {
    open();

    expect(await screen.findByText('Harbour Clinic')).toBeInTheDocument();
    expect(screen.queryByText('Sign-in page')).not.toBeInTheDocument();
    expect(calls[0]).toMatchObject({ path: '/v1/portal/auth/me', credentials: 'include' });
    expect(calls[0].headers.get('Authorization')).toBeNull();
  });

  it('sends the session\'s CSRF token with a change', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Make a change' }));

    await waitFor(() => expect(calls.find(call => call.method === 'POST')).toBeDefined());
    const change = calls.find(call => call.method === 'POST')!;
    expect(change.headers.get('X-CSRF-Token')).toBe('csrf-from-me');
    expect(change.credentials).toBe('include');
  });

  it('returns to the same clinic\'s sign-in page after signing out', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('Sign-in page ?clinic=harbour-clinic')).toBeInTheDocument();
  });

  it('goes to sign-in when there is no session', async () => {
    signedIn = false;
    open();
    expect(await screen.findByText('Sign-in page')).toBeInTheDocument();
  });
});
