import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClientLogin from './ClientLogin';
import { setPortalToken } from '../../lib/portalClient';

let calls: Array<{ path: string; body: Record<string, unknown> }> = [];
let verifyStatus = 200;

beforeEach(() => {
  calls = [];
  verifyStatus = 200;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const path = new URL(input, 'http://portal.test').pathname;
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} });
    const reply = path.endsWith('/verify')
      ? verifyStatus === 200 ? { token: 'session', displayName: 'Pat' } : { message: 'This link has expired. Request a new one.' }
      : { status: 'ok', message: 'If an account exists for that clinic, a sign-in link has been sent.' };
    const status = path.endsWith('/verify') ? verifyStatus : 200;
    return new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); setPortalToken(null); });

function Address() {
  const { search, hash } = useLocation();
  return <output data-testid="address">{search}{hash}</output>;
}

function open(url: string) {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/client/login" element={<><ClientLogin /><Address /></>} />
        <Route path="/client" element={<p>Portal home</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('patient sign-in', () => {
  it('does not ask for the clinic when the link names it', async () => {
    open('/client/login?clinic=harbour-clinic');

    expect(screen.queryByLabelText(/Clinic/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'pat@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }));

    await waitFor(() => expect(calls[0]).toMatchObject({ path: '/v1/portal/auth/request-link', body: { clinicSlug: 'harbour-clinic', email: 'pat@example.test' } }));
  });

  it('signs in with one tap from the emailed link, and not before', async () => {
    open('/client/login?clinic=harbour-clinic#token=emailed-token-value');

    const button = await screen.findByRole('button', { name: 'Sign in' });
    // A mail scanner that opens the link must not use up the code.
    expect(calls).toHaveLength(0);
    // And the code does not stay in the address bar.
    expect(screen.getByTestId('address')).toHaveTextContent(/^\?clinic=harbour-clinic$/);

    fireEvent.click(button);

    expect(await screen.findByText('Portal home')).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ path: '/v1/portal/auth/verify', body: { token: 'emailed-token-value' } });
  });

  it('offers a new link when the emailed one has expired', async () => {
    verifyStatus = 401;
    open('/client/login?clinic=harbour-clinic#token=emailed-token-value');

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send a new link' }));

    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('asks for the clinic in plain words when the link does not name it', () => {
    open('/client/login');

    expect(screen.getByLabelText(/Clinic/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/slug|pilot|provision/i);
    expect(document.body.innerHTML).not.toMatch(/clinic-slug/);
  });
});
