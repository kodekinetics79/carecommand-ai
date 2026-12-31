import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequestMock = vi.hoisted(() => vi.fn());
const sessionState = vi.hoisted(() => ({ role: 'OWNER' }));

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  return { ...actual, apiRequest: apiRequestMock };
});

vi.mock('../hooks/useSession', () => ({
  useSession: () => ({ user: { role: sessionState.role }, loading: false, isAuthenticated: true, signOut: vi.fn() }),
}));

import ComplianceCenter from './ComplianceCenter';

const DASHBOARD = {
  generatedAt: '2026-09-01T18:00:00.000Z',
  readinessAvailable: true,
  controlCount: 16,
  eligibleControlCount: 15,
  evidenceLinkedControlCount: 9,
  overallReadinessScore: 63,
  frameworks: [],
  soc2ReadinessPct: 58,
  hipaaAlignmentPct: 61,
  internalBaselinePct: 69,
  openRisks: 2,
  notImplementedControls: 3,
  missingEvidenceCount: 6,
  expiringEvidenceCount: 1,
  recentAuditEvents: [],
  securityIncidents: { total: 0, open: 0, resolved: 0 },
  backupStatus: { integrated: false, status: 'unverified', lastRunAt: null },
  mfaStatus: { integrated: true, enforced: false, adoptionPct: 40, note: 'TOTP MFA is available but not enforced by policy.' },
};

function renderPage(path = '/compliance') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/compliance/:section?" element={<ComplianceCenter />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  sessionState.role = 'OWNER';
  apiRequestMock.mockReset();
  apiRequestMock.mockResolvedValue(DASHBOARD);
});

describe('Compliance Readiness overview', () => {
  it('shows evidence provenance and action-required states without claiming certification', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Recorded evidence, not a compliance certificate.' })).toBeInTheDocument();
    expect(screen.getByText('15 eligible controls')).toBeInTheDocument();
    expect(screen.getByText('9 of 15')).toBeInTheDocument();
    expect(screen.getByText('Action required')).toBeInTheDocument();
    expect(screen.getByText('Unverified')).toBeInTheDocument();
    expect(screen.getByText('63%')).toBeInTheDocument();
    expect(screen.getByText(/does not replace a legal review, external audit/i)).toBeInTheDocument();
  });

  it('renders missing control evidence as not assessed instead of a misleading zero score', async () => {
    apiRequestMock.mockResolvedValue({
      ...DASHBOARD,
      readinessAvailable: false,
      controlCount: 0,
      eligibleControlCount: 0,
      evidenceLinkedControlCount: 0,
      overallReadinessScore: 0,
      soc2ReadinessPct: 0,
      hipaaAlignmentPct: 0,
      internalBaselinePct: 0,
    });
    renderPage();

    expect(await screen.findByText('Readiness is not assessed.')).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.getByText('No eligible control baseline is recorded for this tenant. Percentages stay hidden until controls exist.')).toBeInTheDocument();
  });

  it('keeps auditors read-only while preserving the same evidence view', async () => {
    sessionState.role = 'AUDITOR';
    renderPage();

    expect(await screen.findByText('Read only')).toBeInTheDocument();
    expect(screen.getByText('15 eligible controls')).toBeInTheDocument();
  });

  it('shows the overview, not a shareable snapshot, at the retired proof address', async () => {
    renderPage('/compliance/proof');

    expect(await screen.findByRole('heading', { name: 'Compliance Readiness Center' })).toBeInTheDocument();
    expect(screen.queryByText(/pilot/i)).not.toBeInTheDocument();
    expect(apiRequestMock).not.toHaveBeenCalledWith('/v1/compliance/buyer-proof');
  });
});
