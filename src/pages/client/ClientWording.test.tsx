import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { portalClient } from '../../lib/portalClient';
import ClientLayout from './ClientLayout';
import { ClientDashboard, ClientPayments, ClientPreferences } from './ClientSections';

vi.mock('../../lib/portalClient', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/portalClient')>();
  return { ...actual, portalClient: { ...actual.portalClient, me: vi.fn(), dashboard: vi.fn(), payments: vi.fn(), estimates: vi.fn(), preferences: vi.fn(), consents: vi.fn() } };
});

// Words that describe how the product is built, not what the patient can do.
const INTERNAL = /clinic-defined|clinic-managed access|clinic managed|available actions|action set|the clinic decides|configured for your account|versioned|disclosure workflow|live authority|purpose-specific/i;

const page = (element: React.ReactElement) => render(<MemoryRouter>{element}</MemoryRouter>);

beforeEach(() => {
  vi.mocked(portalClient.me).mockResolvedValue({ displayName: 'Pat Roe', email: null, clinicName: 'Bright Smile', clinicSlug: 'bright-smile' });
  vi.mocked(portalClient.dashboard).mockResolvedValue({ displayName: 'Pat Roe', clinicName: 'Bright Smile', branchName: 'Downtown', clinicTimezone: 'UTC', cards: {}, allowedActions: ['request_appointment'], deepLinkTargets: { requests: '/client/requests' } } as never);
  vi.mocked(portalClient.payments).mockResolvedValue([]);
  vi.mocked(portalClient.estimates).mockResolvedValue([]);
  vi.mocked(portalClient.preferences).mockResolvedValue({ emailAuthorizationStatus: 'opted_in', smsAuthorizationStatus: 'unknown', whatsappAuthorizationStatus: 'unknown', marketingAuthorizationStatus: 'opted_out', voiceOptedOut: false } as never);
  vi.mocked(portalClient.consents).mockResolvedValue([{ purpose: 'EMAIL', granted: true, at: '2026-01-01T00:00:00.000Z' }]);
});

describe('patient-facing wording', () => {
  it('frames every screen without access-control talk', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/client']}>
        <Routes><Route path="/client" element={<ClientLayout />}><Route index element={<ClientDashboard />} /></Route></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Request an appointment')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(INTERNAL);
    expect(container.textContent).toContain('Bright Smile · Downtown');
  });

  it('explains the missing payment policy in plain words', async () => {
    const { container } = page(<ClientPayments />);
    expect(await screen.findByText(/has not added its payment policy/i)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(INTERNAL);
  });

  it('explains preferences in plain words and still promises only opt-outs', async () => {
    const { container } = page(<ClientPreferences />);
    expect(await screen.findByText(/You can only turn messages off here/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing on this page gives or restores permission to call you/)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(INTERNAL);
  });
});
