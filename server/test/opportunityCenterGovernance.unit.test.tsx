// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const opportunityMocks = vi.hoisted(() => ({
  listLeaks: vi.fn(),
  listOpportunities: vi.fn(),
  setStatus: vi.fn(),
}));
vi.mock('../../src/lib/opportunityService', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/lib/opportunityService')>();
  return { ...original, opportunityService: opportunityMocks };
});

import OpportunityCenter from '../../src/pages/OpportunityCenter';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('opportunity center governance and partial source truth', () => {
  it('does not render a failed leak source as zero while preserving opportunity records', async () => {
    opportunityMocks.listLeaks.mockRejectedValueOnce(new Error('leaks offline'));
    opportunityMocks.listOpportunities.mockResolvedValueOnce([{
      id: 'opportunity-1', title: 'Stored opportunity', source: 'stored', category: 'scheduling', trigger: 'stored trigger',
      expectedRevenue: 75, actualRevenue: 0, roi: 0, confidence: 0, urgency: 'medium', effort: 'low',
      status: 'open', approval: 'flag_absent', approvalRequired: false, recommendedAction: 'Review scheduling',
      owner: 'Unassigned', branch: 'North', updatedAt: '2026-07-30T12:00:00.000Z', steps: [],
    }]);

    render(<MemoryRouter><OpportunityCenter /></MemoryRouter>);

    expect(await screen.findByText('Stored opportunity')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/Revenue-leak source unavailable/);
    expect(screen.getByText(/empty result is not inferred/)).toBeTruthy();
    expect(screen.queryByText('Leak estimate sum')).toBeNull();
  });

  it('contains no fake workflow execution mutations or category-derived compliance claims', () => {
    const service = readFileSync(join(process.cwd(), 'src/lib/opportunityService.ts'), 'utf8');
    const drawer = readFileSync(join(process.cwd(), 'src/components/opportunity/OpportunityActionDrawer.tsx'), 'utf8');
    const detail = readFileSync(join(process.cwd(), 'src/components/opportunity/OpportunityDetailPanel.tsx'), 'utf8');
    expect(service).not.toMatch(/approve_campaign|assign_callback|send_front_desk|ownerApprovalRequired:\s*false/);
    expect(drawer).not.toMatch(/Approve Campaign|Assign Callback Queue|Send to Front Desk/);
    expect(detail).not.toMatch(/Compliance risk|Patient impact|Cost to execute|Automation.*Eligible/);
    expect(drawer).toContain('does not create, approve, or send outreach');
    expect(drawer).toContain('This removes the opportunity from the active queue without promising an automatic return.');
    expect(drawer).not.toMatch(/Snooze opportunity|hides the opportunity temporarily/);
    expect(service).toContain('expectedUpdatedAt');
    expect(service).toContain('status=active');
    const center = readFileSync(join(process.cwd(), 'src/pages/OpportunityCenter.tsx'), 'utf8');
    expect(center).toContain('stored ownerApprovalRequired=true; workflow state not inferred');
    expect(center).not.toMatch(/need approval|pendingApproval/);
  });
});
