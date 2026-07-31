// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/lib/api';
import { platformAdmin, type AiUsageView, type PlatformActiveCancellation } from '../../src/lib/platformAdmin';
import {
  receptionistApi,
  type CallTarget,
  type OutboundCampaign,
  type OutboundReconciliationEvidence,
  type OutboundTargetCandidate,
  type RetellStatus,
} from '../../src/lib/receptionist';
import { AiTab } from '../../src/pages/PlatformConsole';
import { CampaignDetail } from '../../src/pages/ReceptionistStudio';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const usage = (killSwitch: boolean): AiUsageView => ({
  aiCreditsUsed: 4,
  aiCreditsLimit: 100,
  receptionistMinutes: 12,
  campaignGenerations: 2,
  reportGenerations: 1,
  modelTier: 'standard',
  overageAllowed: false,
  killSwitch,
});

const receipt: PlatformActiveCancellation = {
  activeCalls: 3,
  requested: 2,
  confirmed: 1,
  failed: 1,
  unconfirmed: 0,
  unboundIntentsQuarantined: 1,
  preIntentReservationsCancelled: 2,
  reconciliationRequired: 2,
  signalRecorded: 1,
  reviewRecorded: 1,
  auditRecorded: true,
  businessEventRecorded: false,
};

describe('rendered platform AI safety interactions', () => {
  it('exits the spinner after GET 503, exposes only idempotent enable, and restores known controls on retry', async () => {
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockRejectedValueOnce(new Error('Request failed (503)'))
      .mockResolvedValueOnce(usage(false));

    render(<AiTab tid="tenant-1" canManage />);

    expect(await screen.findByText('Critical: AI safety status is unknown')).toBeTruthy();
    expect(screen.queryByLabelText('Loading AI safety status')).toBeNull();
    expect(screen.getByRole('button', { name: 'Enable kill switch' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disable kill switch' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
    expect(await screen.findByText('AI credits used')).toBeTruthy();
    expect(screen.getByText('Emergency AI kill switch')).toBeTruthy();
  });

  it('allows an unknown-state stop only as enable=true and preserves its full cancellation receipt', async () => {
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockRejectedValueOnce(new Error('Request failed (503)'))
      .mockResolvedValueOnce(usage(true));
    const kill = vi.spyOn(platformAdmin, 'aiKillSwitch').mockResolvedValue({ killSwitch: true, activeCancellation: receipt });

    render(<AiTab tid="tenant-2" canManage />);
    await screen.findByText('Critical: AI safety status is unknown');
    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Pilot safety stop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));

    await waitFor(() => expect(kill).toHaveBeenCalledWith('tenant-2', true, 'Pilot safety stop'));
    expect(await screen.findByText('Outbound provider cancellation receipt')).toBeTruthy();
    expect(screen.getByText(/pre-submission reservations cancelled 2/i)).toBeTruthy();
    expect(screen.getByText(/business event degraded/i)).toBeTruthy();
  });

  it('rereads status after a rejected POST and renders the blocked-new-work/unknown-receipt warning', async () => {
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockResolvedValueOnce(usage(false))
      .mockResolvedValueOnce(usage(true))
      .mockResolvedValue(usage(true));
    vi.spyOn(platformAdmin, 'aiKillSwitch').mockRejectedValue(new Error('network response lost'));

    render(<AiTab tid="tenant-3" canManage />);
    await screen.findByText('Emergency AI kill switch');
    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Urgent safety stop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));

    expect(await screen.findByText('Kill-switch response requires operator review')).toBeTruthy();
    expect(screen.getByText(/fresh status read confirms new AI work is blocked, but the active-provider cancellation receipt is unknown/i)).toBeTruthy();
    expect(screen.getByText(/review the platform audit trail, and reconcile every active receptionist call/i)).toBeTruthy();
    expect(screen.queryByText('Outbound provider cancellation receipt')).toBeNull();
    expect(screen.getByRole('button', { name: 'Enable kill switch' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disable kill switch' })).toBeNull();
  });

  it('removes a prior receipt before a later POST-loss ambiguity is rendered', async () => {
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockResolvedValueOnce(usage(false))
      .mockResolvedValueOnce(usage(true))
      .mockResolvedValue(usage(true));
    vi.spyOn(platformAdmin, 'aiKillSwitch')
      .mockResolvedValueOnce({ killSwitch: true, activeCancellation: receipt })
      .mockRejectedValueOnce(new Error('disable response lost'));

    render(<AiTab tid="tenant-prior-receipt" canManage />);
    await screen.findByText('Emergency AI kill switch');
    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'First safety stop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));
    expect(await screen.findByText('Outbound provider cancellation receipt')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Disable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Attempted clear' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disable kill switch' }));

    expect(await screen.findByText('Kill-switch response requires operator review')).toBeTruthy();
    expect(screen.queryByText('Outbound provider cancellation receipt')).toBeNull();
    expect(screen.getByText(/active-provider cancellation receipt is unknown/i)).toBeTruthy();
  });

  it('changes an ON ambiguity to stop-not-confirmed when Retry status reads OFF', async () => {
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockResolvedValueOnce(usage(false))
      .mockResolvedValueOnce(usage(true))
      .mockResolvedValueOnce(usage(false));
    vi.spyOn(platformAdmin, 'aiKillSwitch').mockRejectedValue(new Error('enable response lost'));

    render(<AiTab tid="tenant-retry-off" canManage />);
    await screen.findByText('Emergency AI kill switch');
    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Safety stop attempt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));
    expect(await screen.findByText('AI kill switch is ON; cancellation receipt unknown')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
    expect(await screen.findByText('Emergency AI stop is not confirmed')).toBeTruthy();
    expect(screen.getByText(/fresh status read confirms the emergency stop is not active/i)).toBeTruthy();
    expect(screen.queryByText('AI kill switch is ON; cancellation receipt unknown')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disable kill switch' })).toBeNull();
  });

  it('clears ambiguity only when a successful idempotent enable returns a new receipt', async () => {
    const newReceipt = { ...receipt, activeCalls: 9, requested: 9, confirmed: 9, failed: 0, reconciliationRequired: 0 };
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockResolvedValueOnce(usage(false))
      .mockResolvedValueOnce(usage(true))
      .mockResolvedValueOnce(usage(true))
      .mockResolvedValueOnce(usage(false));
    const kill = vi.spyOn(platformAdmin, 'aiKillSwitch')
      .mockRejectedValueOnce(new Error('first response lost'))
      .mockResolvedValueOnce({ killSwitch: true, activeCancellation: newReceipt })
      .mockResolvedValueOnce({ killSwitch: false });

    render(<AiTab tid="tenant-idempotent-retry" canManage />);
    await screen.findByText('Emergency AI kill switch');
    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'First stop attempt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));
    expect(await screen.findByText('Kill-switch response requires operator review')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Idempotent stop retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));

    expect(await screen.findByText('Outbound provider cancellation receipt')).toBeTruthy();
    expect(screen.getByText(/Active 9; requested 9; confirmed 9/i)).toBeTruthy();
    expect(screen.queryByText('Kill-switch response requires operator review')).toBeNull();
    expect(screen.getByRole('button', { name: 'Disable kill switch' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Disable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Reviewed safe resume' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disable kill switch' }));
    await waitFor(() => expect(kill).toHaveBeenNthCalledWith(3, 'tenant-idempotent-retry', false, 'Reviewed safe resume'));
  });

  it('remounts tenant-scoped state so tenant A evidence never renders for tenant B', async () => {
    let resolveTenantB!: (value: AiUsageView) => void;
    const tenantBPending = new Promise<AiUsageView>(resolve => { resolveTenantB = resolve; });
    vi.spyOn(platformAdmin, 'getAiUsage')
      .mockResolvedValueOnce(usage(false))
      .mockResolvedValueOnce(usage(true))
      .mockImplementationOnce(() => tenantBPending);
    vi.spyOn(platformAdmin, 'aiKillSwitch').mockResolvedValueOnce({ killSwitch: true, activeCancellation: receipt });

    const view = render(<AiTab key="tenant-A" tid="tenant-A" canManage />);
    await screen.findByText('Emergency AI kill switch');
    fireEvent.click(screen.getByRole('button', { name: 'Enable kill switch' }));
    fireEvent.change(screen.getByPlaceholderText('Reason (required, audited)…'), { target: { value: 'Tenant A safety stop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable kill switch' }));
    expect(await screen.findByText('Outbound provider cancellation receipt')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disable kill switch' })).toBeTruthy();

    view.rerender(<AiTab key="tenant-B" tid="tenant-B" canManage />);
    expect(screen.getByLabelText('Loading AI safety status')).toBeTruthy();
    expect(screen.queryByText('Outbound provider cancellation receipt')).toBeNull();
    expect(screen.queryByText('Kill-switch response requires operator review')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disable kill switch' })).toBeNull();

    resolveTenantB(usage(false));
    expect(await screen.findByText('Emergency AI kill switch')).toBeTruthy();
    expect(screen.queryByText('Outbound provider cancellation receipt')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disable kill switch' })).toBeNull();
  });
});

const campaign: OutboundCampaign = {
  id: 'campaign-1', clinicId: 'clinic-1', agentId: null, receptionistCampaignId: null,
  name: 'Pilot follow-up', script: 'Call the patient.', purpose: 'CARE_COORDINATION',
  legalBasis: 'TREATMENT_OPERATIONS', policyVersion: 'policy-v1', authorityApprovedAt: null,
  authorityApprovedById: null, authorityFingerprint: null, requiredFields: ['firstName', 'phone'],
  customQuestions: [], consentText: null, humanHandoffInstruction: null,
  bookingMode: 'APPOINTMENT_REQUEST_ONLY', defaultBranchId: null, defaultService: null,
  quietHoursStart: '21:00', quietHoursEnd: '08:00', maxRetryAttempts: 1, status: 'DRAFT',
  createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z',
};

const target: CallTarget = {
  id: 'target-1', campaignId: campaign.id, patientId: 'patient-1', leadId: null,
  firstName: 'Jamie', lastName: 'Patient', phone: '+12125550199', email: null,
  status: 'PENDING', attempts: 0, lastCallLogId: null, lastOutcome: null,
  createdAt: '2026-07-31T00:00:00.000Z',
};

const reconciliation: OutboundReconciliationEvidence = {
  localCallLogId: 'call-log-1', providerCallId: null, targetId: target.id,
  triggerSources: ['UNBOUND_PROVIDER_INTENT'], signalIds: [], signalStatuses: [],
  reviewTaskIds: [], reviewTaskStatuses: [], createdAt: '2026-07-31T00:00:00.000Z',
};

const status: RetellStatus = {
  configured: true, mock: false, missing: [], readyAgents: 1, adhocTestCallsAllowed: true, checklist: [],
};

function mockCampaignReads(options: { reconciliations?: OutboundReconciliationEvidence[]; candidate?: OutboundTargetCandidate } = {}) {
  vi.spyOn(receptionistApi, 'listTargets').mockResolvedValue([target]);
  vi.spyOn(receptionistApi, 'listOutboundCallLogs').mockResolvedValue([]);
  vi.spyOn(receptionistApi, 'listOutboundReconciliations').mockResolvedValue(options.reconciliations ?? []);
  return vi.spyOn(receptionistApi, 'listOutboundTargetCandidates').mockResolvedValue(options.candidate ? [options.candidate] : []);
}

describe('rendered receptionist permission and reconciliation controls', () => {
  it('preserves read/reconciliation evidence but renders zero outbound mutation controls without receptionist:manage', async () => {
    const candidates = mockCampaignReads({ reconciliations: [reconciliation] });

    render(<CampaignDetail campaign={campaign} status={status} outboundStopped={false} canManage={false} canResolveReconciliation={false} onChanged={() => {}} />);

    expect(await screen.findByText('Jamie Patient')).toBeTruthy();
    expect(screen.getByText(/Critical reconciliation required/i)).toBeTruthy();
    expect(screen.getByText(/Only an OWNER or ADMIN/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve & run' })).toBeNull();
    expect(screen.queryByText('Launch a call')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Call' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(candidates).not.toHaveBeenCalled();
  });

  it('renders manage controls and surfaces an activationBlocker from provider-evidence resolution', async () => {
    mockCampaignReads({
      reconciliations: [reconciliation],
      candidate: {
        type: 'patient', id: 'patient-1', name: 'Jamie Patient', phone: target.phone,
        voiceAuthorizationReady: true, voiceAuthorizationReason: 'treatment_operations',
      },
    });
    vi.spyOn(window, 'prompt').mockReturnValue('Reviewed provider evidence');
    vi.spyOn(receptionistApi, 'resolveOutboundReconciliation').mockRejectedValue(new ApiError(409, 'Blocked', 'conflict', {
      status: 'blocked', reason: 'provider_submission_unconfirmed', activationBlocker: 'terminal_provider_evidence_required',
    }));

    render(<CampaignDetail campaign={campaign} status={status} outboundStopped={false} canManage canResolveReconciliation onChanged={() => {}} />);

    expect(await screen.findByRole('button', { name: 'Approve & run' })).toBeTruthy();
    expect(screen.getByText('Launch a call')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Call' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verify provider evidence & resolve' }));
    expect(await screen.findByText(/Activation blocker: terminal provider evidence required/i)).toBeTruthy();
  });
});
