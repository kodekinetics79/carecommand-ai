// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', () => ({ apiRequest: apiMock }));

import Campaigner from '../../src/pages/Campaigner';
import type { Campaign, ProviderReadiness } from '../../src/lib/crm';

afterEach(() => {
  cleanup();
  apiMock.mockReset();
  vi.restoreAllMocks();
});

const readiness = (ready = true): ProviderReadiness => ({
  smsConfigured: ready,
  emailConfigured: false,
  voiceConfigured: false,
  providerMode: {
    sms: ready ? 'live_supported' : 'unconfigured',
    email: 'unconfigured', voice: 'unconfigured', whatsapp: 'unconfigured',
  },
  missingEnvKeys: ready ? [] : ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'],
  supportedChannels: ready ? ['sms'] : [],
  unsupportedChannels: ready ? ['email', 'voice', 'whatsapp'] : ['sms', 'email', 'voice', 'whatsapp'],
  schedulerEnforced: true,
  liveSendingSupported: ready,
  permissions: { canCreateCampaign: true, canEditDrafts: true, canAuthorizeCampaigns: true },
});

const campaign = (overrides: Partial<Campaign> = {}): Campaign => ({
  id: 'campaign-1',
  name: 'August outreach',
  campaignType: 'inactive_patient_reactivation',
  audienceType: 'inactive_patients',
  channel: 'sms',
  status: 'APPROVAL_REQUIRED',
  requiresApproval: true,
  approvedByUserId: null,
  approvedAt: null,
  messageSubject: 'Come back',
  messageTemplate: 'Hi {{firstName}}, contact {{clinicName}} to schedule. Reply STOP to opt out.',
  draftSource: 'rule_based',
  audienceSize: 2,
  contentRevision: 2,
  approvedRevision: null,
  approvalCurrent: false,
  scheduledAt: null,
  createdAt: '2026-07-31T12:00:00.000Z',
  allowedActions: ['edit', 'generate_draft', 'approve', 'cancel'],
  deepLinkTarget: 'campaign/campaign-1',
  requiresApprovalPending: true,
  ...overrides,
});

const audience = {
  audienceType: 'inactive_patients' as const,
  channel: 'sms' as const,
  total: 4,
  eligible: 2,
  suppressed: 1,
  missingContact: 1,
  sample: [{ name: 'Jane Patient', reason: 'No recent visit', destinationMasked: '+1******0199' }],
};

function renderPage(initialState?: Record<string, string>) {
  return render(<MemoryRouter initialEntries={[{ pathname: '/campaigner', state: initialState }]}><Campaigner /></MemoryRouter>);
}

describe('governed Campaigner frontend', () => {
  it('labels only SMS executable and renders no fabricated KPI or channel preview controls', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [];
      if (url === '/v1/crm/provider-status') return readiness();
      throw new Error(`unexpected request ${url}`);
    });

    renderPage({ title: 'Possible growth opportunity', branchName: 'North', recommendedAction: 'Review outreach' });

    expect(await screen.findByText('SMS only')).toBeTruthy();
    expect(screen.getByText(/Non-authoritative ClinicRadar context/)).toBeTruthy();
    expect(screen.getByText(/does not select recipients, grant consent, approve content, or authorize launch/i)).toBeTruthy();
    expect(screen.queryByText('19.4%')).toBeNull();
    expect(screen.queryByText('Estimated Campaign ROI')).toBeNull();
    expect(screen.queryByRole('tab', { name: /WhatsApp|Email|Push/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Launch Campaign Now/i })).toBeNull();
    expect(screen.getByText('Unavailable')).toBeTruthy();
  });

  it('performs create, draft generation, audience preview, and detail read without premature approval or launch', async () => {
    const calls: string[] = [];
    apiMock.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/v1/crm/provider-status') return readiness();
      if (url === '/v1/crm/campaigns' && !init) return calls.length <= 2 ? [] : [campaign()];
      if (url === '/v1/crm/campaigns' && init?.method === 'POST') return campaign({ messageTemplate: null, contentRevision: 1 });
      if (url === '/v1/crm/campaigns/campaign-1/draft') return {
        campaignId: 'campaign-1', contentRevision: 2, subject: 'Come back', body: campaign().messageTemplate,
        channel: 'sms', draftSource: 'rule_based', requiresApproval: true, warnings: [], sourceSummary: 'Rule template',
      };
      if (url === '/v1/crm/campaigns/campaign-1') return campaign();
      if (url === '/v1/crm/audiences/inactive_patients/preview?channel=sms') return audience;
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText('No campaigns match this server-backed filter.');
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'August outreach' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and generate draft' }));

    expect(await screen.findByText(/Draft generated\. Review the current content/i)).toBeTruthy();
    const createIndex = calls.indexOf('POST /v1/crm/campaigns');
    const draftIndex = calls.indexOf('POST /v1/crm/campaigns/campaign-1/draft');
    const previewIndex = calls.indexOf('GET /v1/crm/audiences/inactive_patients/preview?channel=sms');
    expect(createIndex).toBeGreaterThan(-1);
    expect(draftIndex).toBeGreaterThan(createIndex);
    expect(previewIndex).toBeGreaterThan(draftIndex);
    expect(calls.some(call => call.includes('/approve'))).toBe(false);
    expect(calls.some(call => call.includes('/launch'))).toBe(false);
    expect(screen.queryByRole('button', { name: 'Launch SMS campaign' })).toBeNull();
    expect(screen.getByText('Deterministic rule-based draft')).toBeTruthy();
    expect(screen.getByText('Eligible recipient 1 · +1******0199')).toBeTruthy();
    expect(screen.queryByText('Jane Patient')).toBeNull();
    expect(screen.queryByText('No recent visit')).toBeNull();
  });

  it('uses allowedActions and requires a current approval before the separate launch call', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    let current = campaign();
    apiMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/v1/crm/provider-status') return readiness();
      if (url === '/v1/crm/campaigns' && !init) return [current];
      if (url === '/v1/crm/campaigns/campaign-1') return { ...current, deliveryCounts: {} };
      if (url.includes('/audiences/')) return audience;
      if (url === '/v1/crm/campaigns/campaign-1/approve') {
        current = campaign({
          status: 'SCHEDULED', approvedByUserId: 'reviewer-1', approvedAt: '2026-07-31T13:00:00.000Z',
          approvedRevision: 2, approvalCurrent: true, requiresApprovalPending: false,
          allowedActions: ['launch', 'cancel'],
        });
        return current;
      }
      if (url === '/v1/crm/campaigns/campaign-1/launch') {
        current = campaign({ status: 'ACTIVE', approvedRevision: 2, approvalCurrent: true, allowedActions: ['pause', 'cancel'] });
        return {
          campaignId: current.id, status: 'ACTIVE', setupRequired: false,
          summary: { total: 2, sent: 0, suppressed: 1, skipped: 0, setupRequired: 0, pending: 1, failed: 0 },
          provider: { channel: 'sms', configured: true, setupRequired: false, missing: [], mode: 'live_supported' },
        };
      }
      throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`);
    });

    renderPage();
    await screen.findByText('August outreach');
    fireEvent.click(screen.getByRole('button', { name: 'Review campaign' }));
    expect(await screen.findByRole('button', { name: 'Approve current revision' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Launch SMS campaign' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Approve current revision' }));
    expect(await screen.findByText(/Launch remains a separate operator action/i)).toBeTruthy();
    const launch = await screen.findByRole('button', { name: 'Launch SMS campaign' });
    expect((launch as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(launch);

    expect(await screen.findByText('Launch receipt')).toBeTruthy();
    expect(screen.getByText(/not delivery or conversion estimates/i)).toBeTruthy();
    expect(apiMock).toHaveBeenCalledWith('/v1/crm/campaigns/campaign-1/approve', { method: 'POST' });
    expect(apiMock).toHaveBeenCalledWith('/v1/crm/campaigns/campaign-1/launch', { method: 'POST', body: JSON.stringify({}) });
    expect(confirm.mock.calls[0]?.[0]).toMatch(/August outreach[\s\S]*Audience preview: 4 candidates; 2 eligible; 1 suppressed; 1 missing contact[\s\S]*Approved revision: 2[\s\S]*Provider mode: live_supported/);
  });

  it('blocks launch when provider setup is required even when the server advertises launch as an allowed action', async () => {
    const scheduled = campaign({ status: 'SCHEDULED', approvedRevision: 2, approvalCurrent: true, allowedActions: ['launch', 'cancel'] });
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [scheduled];
      if (url === '/v1/crm/provider-status') return readiness(false);
      if (url === '/v1/crm/campaigns/campaign-1') return scheduled;
      if (url.includes('/audiences/')) return audience;
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText('August outreach');
    fireEvent.click(screen.getByRole('button', { name: 'Review campaign' }));
    const launch = await screen.findByRole('button', { name: 'Launch SMS campaign' });
    expect((launch as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Launch blocked: SMS setup required/i)).toBeTruthy();
    fireEvent.click(launch);
    expect(apiMock.mock.calls.some(([url]) => String(url).endsWith('/launch'))).toBe(false);
  });

  it('renders legacy unsupported channels truthfully and never enables their launch action', async () => {
    const legacyEmail = campaign({ channel: 'email', status: 'SCHEDULED', approvedRevision: 2, approvalCurrent: true, allowedActions: ['launch', 'cancel'] });
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [legacyEmail];
      if (url === '/v1/crm/provider-status') return readiness(true);
      if (url === '/v1/crm/campaigns/campaign-1') return legacyEmail;
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText(/EMAIL · inactive patients/i);
    fireEvent.click(screen.getByRole('button', { name: 'Review campaign' }));
    const launch = await screen.findByRole('button', { name: 'Launch unavailable' });
    expect((launch as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/EMAIL is unsupported for governed campaign launch/i)).toBeTruthy();
    fireEvent.click(launch);
    expect(apiMock.mock.calls.some(([url]) => String(url).endsWith('/launch'))).toBe(false);
  });

  it('restores controls after an error and re-reads authoritative state', async () => {
    let createAttempts = 0;
    apiMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/v1/crm/campaigns' && init?.method === 'POST') {
        createAttempts += 1;
        throw new Error('Injected create failure');
      }
      if (url === '/v1/crm/campaigns') return [];
      if (url === '/v1/crm/provider-status') return readiness();
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText('No campaigns match this server-backed filter.');
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Safe retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and generate draft' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Injected create failure');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Create and generate draft' }) as HTMLButtonElement).disabled).toBe(false));
    expect(createAttempts).toBe(1);
    expect(apiMock.mock.calls.filter(([url]) => url === '/v1/crm/campaigns' ).length).toBeGreaterThan(1);
  });

  it('fails closed and restores pending state when provider readiness changes during launch', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const scheduled = campaign({ status: 'SCHEDULED', approvedRevision: 2, approvalCurrent: true, allowedActions: ['launch', 'cancel'] });
    let providerReady = true;
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [scheduled];
      if (url === '/v1/crm/provider-status') return readiness(providerReady);
      if (url === '/v1/crm/campaigns/campaign-1') return scheduled;
      if (url.includes('/audiences/')) return audience;
      if (url === '/v1/crm/campaigns/campaign-1/launch') {
        providerReady = false;
        throw new Error('SMS provider setup is now required');
      }
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText('August outreach');
    fireEvent.click(screen.getByRole('button', { name: 'Review campaign' }));
    const launch = await screen.findByRole('button', { name: 'Launch SMS campaign' });
    fireEvent.click(launch);

    expect((await screen.findByRole('alert')).textContent).toContain('SMS provider setup is now required');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Launch SMS campaign' }) as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByText(/Launch blocked: SMS setup required/i)).toBeTruthy();
    expect(screen.queryByText('Launch receipt')).toBeNull();
  });

  it('binds preview evidence to the selected campaign and never renders a prior campaign sample during failure', async () => {
    const first = campaign({ id: 'campaign-1', name: 'First campaign' });
    const second = campaign({ id: 'campaign-2', name: 'Second campaign', audienceType: 'review_request' });
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [first, second];
      if (url === '/v1/crm/provider-status') return readiness();
      if (url === '/v1/crm/campaigns/campaign-1') return first;
      if (url === '/v1/crm/campaigns/campaign-2') return second;
      if (url === '/v1/crm/audiences/inactive_patients/preview?channel=sms') return audience;
      if (url === '/v1/crm/audiences/review_request/preview?channel=sms') throw new Error('Second preview unavailable');
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText('First campaign');
    fireEvent.click(screen.getAllByRole('button', { name: 'Review campaign' })[0]);
    expect(await screen.findByText('Eligible recipient 1 · +1******0199')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Review campaign' })[1]);
    expect(screen.queryByText('Eligible recipient 1 · +1******0199')).toBeNull();
    expect((await screen.findByRole('alert')).textContent).toContain('Second preview unavailable');
    expect(screen.queryByText('Eligible recipient 1 · +1******0199')).toBeNull();
    expect(screen.getByText(/Audience evidence is unavailable until a governed preview succeeds/i)).toBeTruthy();
  });

  it('uses server creation capability and keeps read-only roles fail-closed', async () => {
    const readOnly = { ...readiness(), permissions: { canCreateCampaign: false, canEditDrafts: false, canAuthorizeCampaigns: false } };
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [];
      if (url === '/v1/crm/provider-status') return readOnly;
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    expect(await screen.findByText(/read-only campaign access/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Create and generate draft' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Create and generate draft' }));
    expect(apiMock.mock.calls.some(([url, init]) => url === '/v1/crm/campaigns' && init?.method === 'POST')).toBe(false);
  });

  it('requires confirmation for FAILED cancellation, honors rejection, and executes only after acceptance', async () => {
    let current = campaign({ status: 'FAILED', allowedActions: ['cancel'] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [current];
      if (url === '/v1/crm/provider-status') return readiness();
      if (url === '/v1/crm/campaigns/campaign-1') return current;
      if (url.includes('/audiences/')) return audience;
      if (url === '/v1/crm/campaigns/campaign-1/cancel') {
        current = campaign({ status: 'CANCELLED', allowedActions: [] });
        return current;
      }
      throw new Error(`unexpected request ${url}`);
    });

    renderPage();
    await screen.findByText('August outreach');
    fireEvent.click(screen.getByRole('button', { name: 'Review campaign' }));
    const cancel = await screen.findByRole('button', { name: 'Cancel campaign' });
    fireEvent.click(cancel);
    expect(apiMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false);
    expect((cancel as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(cancel);
    await waitFor(() => expect(apiMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(true));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/Cancel campaign “August outreach”[\s\S]*Audience preview: 4 candidates; 2 eligible; 1 suppressed; 1 missing contact[\s\S]*Approved revision: none[\s\S]*Provider mode: live_supported[\s\S]*terminal/);
    expect(await screen.findByText(/Campaign cancel completed/i)).toBeTruthy();
  });

  it('provides semantic keyboard radios with a visible focus-within treatment', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/crm/campaigns') return [];
      if (url === '/v1/crm/provider-status') return readiness();
      throw new Error(`unexpected request ${url}`);
    });
    renderPage();
    await screen.findByText('No campaigns match this server-backed filter.');
    const reviewGoal = screen.getByRole('radio', { name: /Request a review/i });
    reviewGoal.focus();
    expect(document.activeElement).toBe(reviewGoal);
    expect(reviewGoal.closest('label')?.className).toContain('focus-within:ring-2');
    fireEvent.keyDown(reviewGoal, { key: ' ', code: 'Space' });
    fireEvent.click(reviewGoal);
    expect((reviewGoal as HTMLInputElement).checked).toBe(true);
  });

  it('contains no legacy campaign endpoint, direct status patch, or fabricated legacy KPI literals', () => {
    const source = readFileSync(join(process.cwd(), 'src/pages/Campaigner.tsx'), 'utf8');
    expect(source).not.toMatch(/["'`]\/v1\/campaigns/);
    expect(source).not.toMatch(/method:\s*["'`]PATCH["'`][\s\S]{0,120}status/);
    expect(source).not.toContain('19.4%');
    expect(source).not.toContain('Estimated Campaign ROI');
    expect(source).not.toContain('formatCurrency(');
    expect(source).not.toContain('messagePreviews');
  });
});
