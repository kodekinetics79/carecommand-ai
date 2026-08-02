// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const signIn = vi.hoisted(() => vi.fn());
const mfaSetupWithToken = vi.hoisted(() => vi.fn());
const mfaVerifyWithToken = vi.hoisted(() => vi.fn());
const requestLink = vi.hoisted(() => vi.fn());
const signup = vi.hoisted(() => vi.fn());
const verifyPortal = vi.hoisted(() => vi.fn());
const setPortalToken = vi.hoisted(() => vi.fn());
const getPortalToken = vi.hoisted(() => vi.fn());

vi.mock('../../src/hooks/useSession', () => ({
  useSession: () => ({ signIn }),
}));
vi.mock('../../src/lib/session', () => ({
  mfaSetupWithToken,
  mfaVerifyWithToken,
  requestPasswordReset: vi.fn(),
  confirmPasswordReset: vi.fn(),
}));
vi.mock('../../src/lib/portalClient', () => ({
  portalClient: { requestLink, signup, verify: verifyPortal, me: vi.fn(), logout: vi.fn() },
  setPortalToken,
  getPortalToken,
}));

import Login from '../../src/pages/Login';
import ClientLogin from '../../src/pages/client/ClientLogin';
import ClientLayout from '../../src/pages/client/ClientLayout';

beforeEach(() => {
  window.localStorage.clear();
  signIn.mockReset();
  mfaSetupWithToken.mockReset();
  mfaVerifyWithToken.mockReset();
  requestLink.mockReset();
  signup.mockReset();
  verifyPortal.mockReset();
  setPortalToken.mockReset();
  getPortalToken.mockReset();
});

afterEach(cleanup);

function renderStaffLogin() {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/login', state: { from: '/scheduling' } }]}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/scheduling" element={<p>Scheduling destination</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function enterStaffCredentials(password = 'SyntheticOnly!2026') {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: ' Synthetic.User.1@Example.Test ' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('rendered staff sign-in contract', () => {
  it('normalizes the documented synthetic identity and returns to the protected destination', async () => {
    signIn.mockResolvedValue({
      kind: 'session',
      user: { id: 'user-1', email: 'synthetic.user.1@example.test' },
    });
    renderStaffLogin();

    await enterStaffCredentials();

    await waitFor(() => expect(signIn).toHaveBeenCalledWith(
      'synthetic.user.1@example.test',
      'SyntheticOnly!2026',
      undefined,
    ));
    expect(await screen.findByText('Scheduling destination')).toBeTruthy();
  });

  it('shows a generic credential failure without navigating', async () => {
    signIn.mockRejectedValue(new Error('Invalid credentials or account temporarily unavailable.'));
    renderStaffLogin();

    await enterStaffCredentials('WrongSyntheticPassword!');

    expect((await screen.findByRole('alert')).textContent).toContain('Invalid credentials or account temporarily unavailable.');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('asks for a workspace only after the API reports an ambiguous valid identity', async () => {
    signIn
      .mockResolvedValueOnce({ kind: 'tenant_required', message: 'This email is linked to more than one workspace. Enter your clinic workspace identifier.' })
      .mockResolvedValueOnce({ kind: 'session', user: { id: 'user-1' } });
    renderStaffLogin();

    await enterStaffCredentials();
    const workspace = await screen.findByLabelText('Clinic workspace');
    fireEvent.change(workspace, { target: { value: ' Syn-Functional-1 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(signIn).toHaveBeenLastCalledWith(
      'synthetic.user.1@example.test',
      'SyntheticOnly!2026',
      'syn-functional-1',
    ));
    expect(await screen.findByText('Scheduling destination')).toBeTruthy();
  });

  it('renders required MFA enrollment and does not issue a session before verification', async () => {
    signIn.mockResolvedValue({ kind: 'mfa_setup_required', mfaToken: 'mfa-setup-token' });
    mfaSetupWithToken.mockResolvedValue({ secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/test', enabled: false });
    renderStaffLogin();

    await enterStaffCredentials();

    expect(await screen.findByText('Set up your authenticator')).toBeTruthy();
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
    expect(screen.getByLabelText('Verification code')).toBeTruthy();
    expect(mfaVerifyWithToken).not.toHaveBeenCalled();
  });
});

describe('rendered patient portal sign-in contract', () => {
  it('has no hidden legacy clinic and normalizes the explicitly entered slug and email', async () => {
    requestLink.mockResolvedValue({ message: 'If an account exists for that clinic, a sign-in link has been sent.', devToken: 'dev-one-time-code' });
    render(<MemoryRouter><ClientLogin /></MemoryRouter>);

    const clinic = screen.getByLabelText(/^Clinic/);
    expect((clinic as HTMLInputElement).value).toBe('');
    fireEvent.change(clinic, { target: { value: ' Syn-Functional-1 ' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: ' Synthetic.Patient.1@Example.Test ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }));

    await waitFor(() => expect(requestLink).toHaveBeenCalledWith('syn-functional-1', 'synthetic.patient.1@example.test'));
    expect((await screen.findByLabelText('Sign-in code') as HTMLInputElement).value).toBe('dev-one-time-code');
  });

  it('returns to a protected patient deep link after verification', async () => {
    verifyPortal.mockResolvedValue({ token: 'portal-memory-token' });
    render(
      <MemoryRouter initialEntries={[{ pathname: '/client/login', state: { from: '/client/insurance?tab=coverage#card' } }]}>
        <Routes>
          <Route path="/client/login" element={<ClientLogin />} />
          <Route path="/client/insurance" element={<p>Insurance destination</p>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText(/^Clinic/), { target: { value: 'syn-functional-1' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'patient@example.test' } });
    requestLink.mockResolvedValue({ message: 'sent', devToken: 'one-time-code' });
    fireEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }));
    await screen.findByLabelText('Sign-in code');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Insurance destination')).toBeTruthy();
  });

  it('carries the current protected destination into login state', async () => {
    getPortalToken.mockReturnValue(null);
    render(
      <MemoryRouter initialEntries={['/client/insurance?tab=coverage#card']}>
        <Routes>
          <Route path="/client/login" element={<LoginStateProbe />} />
          <Route path="/client/*" element={<ClientLayout />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('/client/insurance?tab=coverage#card')).toBeTruthy();
  });

  it('rejects a non-portal return destination after verification', async () => {
    requestLink.mockResolvedValue({ message: 'sent', devToken: 'one-time-code' });
    verifyPortal.mockResolvedValue({ token: 'portal-memory-token' });
    render(
      <MemoryRouter initialEntries={[{ pathname: '/client/login', state: { from: 'https://attacker.example/steal' } }]}>
        <Routes>
          <Route path="/client/login" element={<ClientLogin />} />
          <Route path="/client" element={<p>Safe portal home</p>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText(/^Clinic/), { target: { value: 'syn-functional-1' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'patient@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }));
    await screen.findByLabelText('Sign-in code');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Safe portal home')).toBeTruthy();
  });
});

function LoginStateProbe() {
  const location = useLocation();
  return <p>{String((location.state as { from?: unknown } | null)?.from ?? '')}</p>;
}
