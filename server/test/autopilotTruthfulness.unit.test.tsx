// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', () => ({ apiRequest: apiMock }));

import Autopilot from '../../src/pages/Autopilot';

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

const capability = (executable: boolean) => ({
  executable,
  actionType: executable ? 'CREATE_STAFF_TASK' as const : null,
  mode: executable ? 'allowlisted_internal_action' as const : 'manual_review_only' as const,
  reason: executable ? null : 'This playbook has no production action handler and requires manual handling.',
});

const dispatch = (
  state: 'not_approved' | 'pending_dispatch' | 'queued' | 'dispatch_failed' | 'executed' | 'failed' = 'not_approved',
  available = true,
) => ({
  state,
  capability: available
    ? { available: true, mode: 'background_queue' as const, reason: null }
    : {
        available: false,
        mode: 'manual_retry_required' as const,
        reason: 'Background execution is disabled. The approved action is retained for later dispatch.',
      },
  canRetry: state === 'pending_dispatch' || state === 'queued' || state === 'dispatch_failed' ? available : false,
});

const playbook = {
  id: 'playbook-1', key: 'staff-task', name: 'Staff task review', description: 'Create reviewed work', status: 'LIVE' as const,
  config: { action: 'Propose an internal task', runs: 12, outcomeValue: 4500, monthlyHoursSaved: 8, successRate: 75, guardrailBlocks: 3 },
};

const supported = {
  id: 'approval-supported', title: 'Create follow-up task', reason: 'Patient needs staff review',
  payload: { scope: 'Front desk', value: 'High priority' }, confidence: 92, status: 'PENDING' as const,
  reviewedAt: null, playbook: { key: 'staff-task', name: 'Staff task review' }, executionCapability: capability(true), dispatch: dispatch(),
};

const unsupported = {
  id: 'approval-unsupported', title: 'Send a recall message', reason: 'No provider is configured',
  payload: { scope: 'Recall', value: '1 patient' }, confidence: 88, status: 'PENDING' as const,
  reviewedAt: null, playbook: { key: 'recall', name: 'Recall' }, executionCapability: capability(false), dispatch: dispatch(),
};

function mockReads(options?: {
  approveFailsAfterCommit?: boolean;
  initialApproved?: boolean;
  initialDispatchState?: 'pending_dispatch' | 'queued' | 'dispatch_failed';
  dispatchAvailable?: boolean;
}) {
  let approved = options?.initialApproved ?? false;
  let dispatchState: 'pending_dispatch' | 'queued' | 'dispatch_failed' = options?.initialDispatchState ?? 'pending_dispatch';
  const dispatchAvailable = options?.dispatchAvailable ?? true;
  apiMock.mockImplementation(async (url: string) => {
    if (url === '/v1/autopilot/playbooks') return [playbook];
    if (url.endsWith('status=PENDING')) return approved ? [unsupported] : [supported, unsupported];
    if (url.endsWith('status=EXECUTED')) return [{
      ...supported, id: 'approval-executed', status: 'EXECUTED', reviewedAt: '2026-07-31T12:00:00.000Z',
      payload: { execution: { state: 'executed', actionType: 'CREATE_STAFF_TASK', resource: 'staffTask', resourceId: 'task-1' } },
      dispatch: dispatch('executed'),
    }];
    if (url.endsWith('status=APPROVED')) return approved ? [{
      ...supported,
      status: 'APPROVED',
      reviewedAt: '2026-07-31T12:10:00.000Z',
      dispatch: dispatch(dispatchState, dispatchAvailable),
    }] : [];
    if (url.endsWith('status=FAILED')) return [];
    if (url === '/v1/autopilot/approvals/approval-supported/approve') {
      approved = true;
      if (options?.approveFailsAfterCommit) throw new Error('Response interrupted after approval');
      dispatchState = 'queued';
      return { ...supported, status: 'APPROVED', dispatch: dispatch('queued') };
    }
    if (url === '/v1/autopilot/approvals/approval-supported/dispatch') {
      dispatchState = 'queued';
      return { ...supported, status: 'APPROVED', dispatch: dispatch('queued') };
    }
    throw new Error(`unexpected request ${url}`);
  });
}

describe('rendered Autopilot truthfulness and execution controls', () => {
  it('labels the surface supervised, removes fake pause/live claims, and distinguishes estimates', async () => {
    mockReads();
    render(<MemoryRouter><Autopilot /></MemoryRouter>);

    expect(await screen.findByText('Supervised advisory')).toBeTruthy();
    expect(screen.getByText(/configured playbooks report.*estimated opportunity/i)).toBeTruthy();
    expect(screen.getByText('Estimated Opportunity')).toBeTruthy();
    expect(screen.getByText('Configured estimate, not recovery')).toBeTruthy();
    expect(screen.getByText('Execution Evidence')).toBeTruthy();
    expect(screen.getByText('Executed')).toBeTruthy();
    expect(screen.queryByText('Live Autopilot')).toBeNull();
    expect(screen.queryByText('Closed-loop growth engine')).toBeNull();
    expect(screen.queryByRole('button', { name: /Pause Autopilot|Resume Autopilot/i })).toBeNull();
  });

  it('disables unsupported approval and calls the API only for the allowlisted action', async () => {
    mockReads();
    render(<MemoryRouter><Autopilot /></MemoryRouter>);
    await screen.findByText('Send a recall message');

    const approveButtons = screen.getAllByRole('button', { name: 'Approve allowlisted action' });
    expect(approveButtons).toHaveLength(2);
    expect(approveButtons.filter(button => (button as HTMLButtonElement).disabled)).toHaveLength(1);
    fireEvent.click(approveButtons.find(button => !(button as HTMLButtonElement).disabled)!);

    await waitFor(() => expect(apiMock).toHaveBeenCalledWith('/v1/autopilot/approvals/approval-supported/approve', { method: 'POST' }));
    expect(await screen.findByText('Queued')).toBeTruthy();
    expect(apiMock).not.toHaveBeenCalledWith('/v1/autopilot/approvals/approval-unsupported/approve', expect.anything());
  });

  it('refetches after an ambiguous approve response and offers idempotent retry for pending dispatch', async () => {
    mockReads({ approveFailsAfterCommit: true });
    render(<MemoryRouter><Autopilot /></MemoryRouter>);
    await screen.findAllByText('Create follow-up task');

    const approve = screen.getAllByRole('button', { name: 'Approve allowlisted action' })
      .find(button => !(button as HTMLButtonElement).disabled)!;
    fireEvent.click(approve);

    expect(await screen.findByText('Approved · Pending dispatch')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/response interrupted/i);
    fireEvent.click(screen.getByRole('button', { name: /Retry dispatch/i }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith('/v1/autopilot/approvals/approval-supported/dispatch', { method: 'POST' }));
    expect(await screen.findByText('Queued')).toBeTruthy();
  });

  it('shows queue-disabled approval as pending dispatch without a queued claim or retry control', async () => {
    mockReads({ initialApproved: true, dispatchAvailable: false });
    render(<MemoryRouter><Autopilot /></MemoryRouter>);

    expect(await screen.findByText('Approved · Pending dispatch')).toBeTruthy();
    expect(screen.getByText(/background execution is disabled/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Retry dispatch/i })).toBeNull();
    expect(screen.queryByText('Queued')).toBeNull();
  });

  it('renders a reconciled terminal dispatch failure as retry required, never queued', async () => {
    mockReads({ initialApproved: true, initialDispatchState: 'dispatch_failed' });
    render(<MemoryRouter><Autopilot /></MemoryRouter>);

    expect(await screen.findByText('Retry required')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Retry dispatch/i })).toBeTruthy();
    expect(screen.queryByText('Queued')).toBeNull();
  });

  it('suppresses KPI and empty-state claims when source data fails to load', async () => {
    apiMock.mockRejectedValue(new Error('Injected read failure'));
    render(<MemoryRouter><Autopilot /></MemoryRouter>);

    expect(await screen.findByText('Data unavailable')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/no execution state, KPI value, or empty-state claim/i);
    expect(screen.queryByText('Estimated Opportunity')).toBeNull();
    expect(screen.queryByText('No playbooks configured.')).toBeNull();
    expect(screen.queryByText('No decisions awaiting approval.')).toBeNull();
  });

  it('keeps branch-safe approvals usable when tenant-wide playbook configuration is forbidden', async () => {
    mockReads();
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/v1/autopilot/playbooks') throw new Error('Forbidden');
      if (url.endsWith('status=PENDING')) return [supported];
      if (url.endsWith('status=EXECUTED') || url.endsWith('status=APPROVED') || url.endsWith('status=FAILED')) return [];
      throw new Error(`unexpected request ${url}`);
    });
    render(<MemoryRouter><Autopilot /></MemoryRouter>);

    expect(await screen.findByText('Create follow-up task')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/playbook configuration and KPI estimates/i);
    expect(screen.getByText(/unavailable for this branch-scoped view/i)).toBeTruthy();
    expect(screen.queryByText('Estimated Opportunity')).toBeNull();
    expect(screen.queryByText('No playbooks configured.')).toBeNull();
  });
});
