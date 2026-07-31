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

const playbook = {
  id: 'playbook-1', key: 'staff-task', name: 'Staff task review', description: 'Create reviewed work', status: 'LIVE' as const,
  config: { action: 'Propose an internal task', runs: 12, outcomeValue: 4500, monthlyHoursSaved: 8, successRate: 75, guardrailBlocks: 3 },
};

const supported = {
  id: 'approval-supported', title: 'Create follow-up task', reason: 'Patient needs staff review',
  payload: { scope: 'Front desk', value: 'High priority' }, confidence: 92, status: 'PENDING' as const,
  reviewedAt: null, playbook: { key: 'staff-task', name: 'Staff task review' }, executionCapability: capability(true),
};

const unsupported = {
  id: 'approval-unsupported', title: 'Send a recall message', reason: 'No provider is configured',
  payload: { scope: 'Recall', value: '1 patient' }, confidence: 88, status: 'PENDING' as const,
  reviewedAt: null, playbook: { key: 'recall', name: 'Recall' }, executionCapability: capability(false),
};

function mockReads() {
  apiMock.mockImplementation(async (url: string) => {
    if (url === '/v1/autopilot/playbooks') return [playbook];
    if (url.endsWith('status=PENDING')) return [supported, unsupported];
    if (url.endsWith('status=EXECUTED')) return [{
      ...supported, id: 'approval-executed', status: 'EXECUTED', reviewedAt: '2026-07-31T12:00:00.000Z',
      payload: { execution: { state: 'executed', actionType: 'CREATE_STAFF_TASK', resource: 'staffTask', resourceId: 'task-1' } },
    }];
    if (url.endsWith('status=APPROVED') || url.endsWith('status=FAILED')) return [];
    if (url === '/v1/autopilot/approvals/approval-supported/approve') return { ...supported, status: 'APPROVED' };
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
    expect(await screen.findByText('Queued; execution is not yet confirmed')).toBeTruthy();
    expect(apiMock).not.toHaveBeenCalledWith('/v1/autopilot/approvals/approval-unsupported/approve', expect.anything());
  });
});
