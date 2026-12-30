import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMock = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useSession', () => ({ useSession: sessionMock }));
vi.mock('../../hooks/useEntitlements', () => ({ useEntitlements: () => null }));
vi.mock('../../hooks/useFrontDeskPoll', () => ({ useFrontDeskPoll: () => ({ state: 'loading', data: null }) }));
vi.mock('../../hooks/useApiResource', () => ({
  useApiResource: () => ({ data: [], source: 'live', error: null, reload: async () => undefined }),
}));

import { ROUTES } from '../../lib/access';
import type { SessionUser } from '../../lib/session';
import { formatCurrency, formatNumber } from '../../utils/formatters';
import Labs from '../../pages/Labs';
import DoctorWorkspace from '../../pages/DoctorWorkspace';
import CommandDeck from '../dashboard/CommandDeck';
import type { DashboardSummary } from '../../lib/dashboardService';
import CommandPalette from '../ui/CommandPalette';
import BackButton from './BackButton';
import Sidebar from './Sidebar';
import Topbar from './Topbar';

const UNFINISHED = ['/opportunities', '/clinic-radar', '/benchmarking', '/autopilot', '/revenue', '/ai-receptionist', '/telehealth'];
const CONNECTED_CARE = ['/monitoring', '/alert-thresholds', '/devices', '/enrollments', '/rpm-readiness', '/sync-logs'];

const everyGrant = Object.values(ROUTES).flatMap(route => ('permission' in route ? [route.permission].flat() : []));
const OWNER = {
  id: 'u1', email: 'owner@clinic.test', displayName: 'Avery Owner', role: 'OWNER',
  tenant: { id: 't1', name: 'Clinic', slug: 'clinic' }, active: true, effectivePermissions: everyGrant,
} as unknown as SessionUser;

beforeEach(() => {
  sessionMock.mockReturnValue({ user: OWNER, loading: false, signOut: vi.fn() });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function sidebarHrefs(): string[] {
  const { container } = render(<MemoryRouter><Sidebar /></MemoryRouter>);
  return [...container.querySelectorAll('nav a[href]')].map(link => link.getAttribute('href')!);
}

describe('navigation offers only finished screens', () => {
  it('hides unfinished screens and, by default, Connected Care', () => {
    const hrefs = sidebarHrefs();
    expect(hrefs).toContain('/front-desk');
    for (const path of [...UNFINISHED, ...CONNECTED_CARE]) expect(hrefs, path).not.toContain(path);
  });

  it('offers Connected Care when the deployment turns it on', () => {
    vi.stubEnv('VITE_CONNECTED_CARE_ENABLED', 'true');
    const hrefs = sidebarHrefs();
    expect(hrefs).toContain('/monitoring');
    expect(hrefs).toContain('/sync-logs');
    expect(hrefs).not.toContain('/opportunities');
  });

  it('offers no command that opens a hidden screen', () => {
    render(<MemoryRouter><CommandPalette isOpen onClose={() => undefined} user={OWNER} /></MemoryRouter>);
    for (const label of ['Open revenue report', 'View branch signals', 'Open ClinicRadar', 'Open CareFlow Autopilot']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  it('sends the missed-call command to the Work Queue', () => {
    function Where() { return <p data-testid="where">{useLocation().pathname}</p>; }
    render(
      <MemoryRouter>
        <CommandPalette isOpen onClose={() => undefined} user={OWNER} />
        <Where />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('Review missed calls'));
    expect(screen.getByTestId('where')).toHaveTextContent('/front-desk');
  });

  it('backs out of Receptionist Studio to the Work Queue on a fresh load', () => {
    render(
      <MemoryRouter initialEntries={['/receptionist-studio']}>
        <Routes>
          <Route path="/receptionist-studio" element={<BackButton />} />
          <Route path="/front-desk" element={<p>work queue</p>} />
          <Route path="*" element={<p>elsewhere</p>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /go back/i }));
    expect(screen.getByText('work queue')).toBeInTheDocument();
  });
});

describe('no currency or language picker', () => {
  it('has no language switcher in the top bar', () => {
    render(<MemoryRouter><Topbar /></MemoryRouter>);
    expect(screen.queryByRole('combobox', { name: 'Language' })).not.toBeInTheDocument();
  });

  it('ignores a currency or language saved by the old pickers', () => {
    const saved: Record<string, string> = { cc_currency: 'GBP', cc_language: 'de' };
    vi.stubGlobal('localStorage', { getItem: (key: string) => saved[key] ?? null });
    expect(formatCurrency(1200)).toBe('$1,200');
    expect(formatNumber(1200)).toBe('1,200');
  });
});

describe('screen names say what the screen does', () => {
  it('calls the partner-report tracker Partner Reports', () => {
    render(<MemoryRouter><Labs /></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1, name: 'Partner Reports' })).toBeInTheDocument();
  });

  it('uses one name, Provider Productivity, in the menu and on the page', () => {
    expect(sidebarHrefs()).toContain('/doctor-workspace');
    expect(screen.getByRole('link', { name: 'Provider Productivity' })).toBeInTheDocument();
    render(<MemoryRouter><DoctorWorkspace /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: 'Provider Productivity' })).toBeInTheDocument();
  });
});

describe('revenue that was never recorded', () => {
  it('reads "No data yet", not zero', () => {
    const summary: DashboardSummary = {
      generatedAt: new Date().toISOString(), networkRevenue: null, revenueRecovered: null,
      activeCustomers: 0, todaysAppointments: 0, noShowRisk: 0, callsRecovered: 0,
      missedCalls: 0, activeOpportunities: 1, pendingApprovals: 0,
    };
    render(<CommandDeck summary={summary} spark={[]} onNavigate={() => undefined} />);
    expect(screen.getByRole('button', { name: /network revenue this month: no data yet/i })).toHaveTextContent('No data yet');
    expect(screen.queryByText(/\$0\b/)).not.toBeInTheDocument();
  });
});
