// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
const sessionMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', () => ({ apiRequest: apiMock }));
vi.mock('../../src/hooks/useSession', () => ({ useSession: sessionMock }));

import Integrations from '../../src/pages/Integrations';

const configuredUnverified = {
  key: 'retell', name: 'Retell AI Voice', category: 'AI Voice', description: 'Voice configuration readiness',
  supportedWorkflows: ['Outbound calling'], mode: 'live', modeLabel: 'Live Configured', configured: true,
  credentialPresent: true, providerContacted: false, verified: false, operational: false, health: 'degraded',
  lastSyncAt: null, missingEnvVars: [], riskLevel: 'medium', action: 'Check configuration', integrationId: null,
  providerConnectionId: null, databaseStatus: null,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('integration readiness frontend truth', () => {
  it('keeps configured, contacted, verified, and operational states distinct and uses configuration-check language', async () => {
    sessionMock.mockReturnValue({ user: { role: 'MANAGER' } });
    apiMock.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/v1/integrations/status') return [configuredUnverified];
      if (path === '/v1/integrations/retell/test' && options?.method === 'POST') return {
        ...configuredUnverified, message: 'Configuration checked; this endpoint did not contact the provider.', supportedWorkflows: [],
      };
      throw new Error(`unexpected ${path}`);
    });
    render(<MemoryRouter><Integrations /></MemoryRouter>);

    expect(await screen.findByText('Retell AI Voice')).toBeTruthy();
    expect(screen.getByText('Credential requirements met').parentElement?.textContent).toContain('1');
    expect(screen.getByText('Fresh verified provider contact').parentElement?.textContent).toContain('0');
    expect(screen.getByText('Provider contacted').parentElement?.textContent).toContain('No');
    expect(screen.getByText('Verified').parentElement?.textContent).toContain('No');
    expect(screen.queryByText(/Healthy connections|Live Active|health checks are passing/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Check configuration' }));
    expect(await screen.findByText(/did not contact the provider/i)).toBeTruthy();
    expect(apiMock).toHaveBeenCalledWith('/v1/integrations/retell/test', { method: 'POST' });
  });

  it('shows unavailable values and retry on source failure instead of a healthy empty state', async () => {
    sessionMock.mockReturnValue({ user: { role: 'OWNER' } });
    apiMock.mockRejectedValue(new Error('offline'));
    render(<MemoryRouter><Integrations /></MemoryRouter>);
    expect((await screen.findByRole('alert')).textContent).toMatch(/zero providers and healthy state are not inferred/i);
    expect(screen.getAllByText('—')).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
  });

  it('removes configured-only connection success wording from Settings and keeps Control Plane probe labels dynamic', () => {
    const settings = readFileSync(join(process.cwd(), 'src/pages/Settings.tsx'), 'utf8');
    expect(settings).not.toContain('Configured & live');
    expect(settings).not.toContain('Never synced');
    expect(settings).not.toContain('Test connection');
    expect(settings).toContain('Check configuration');
    const controlPlane = readFileSync(join(process.cwd(), 'src/pages/ControlPlane.tsx'), 'utf8');
    expect(controlPlane).toContain("row.key === 'stripe' && row.configured ? 'Test live connection' : 'Check configuration'");
    expect(controlPlane).toContain('Contacted:');
    expect(controlPlane).toContain('Operational:');
    expect(controlPlane).toContain('!loading && !error');
    expect(controlPlane).toContain('integrationActionMessage');
    expect(controlPlane).toContain('integrationActionError');
    expect(controlPlane).toContain('role="status"');
    expect(controlPlane).toContain('role="alert"');
    expect(controlPlane).toContain("error ? 'Data unavailable'");
  });
});
