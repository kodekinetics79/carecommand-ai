// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sessionState = vi.hoisted(() => ({
  user: {
    id: 'front-desk-user', tenantId: 'tenant-1', email: 'frontdesk@example.test',
    displayName: 'Front Desk', role: 'FRONT_DESK', branchId: null,
    permissions: ['receptionist:call-artifacts:read', 'receptionist:booking-review'],
  },
}));

vi.mock('../../src/hooks/useSession', () => ({
  useSession: () => ({ user: sessionState.user, loading: false }),
}));

const { receptionistApi } = await import('../../src/lib/receptionist');
const { default: ReceptionistStudio } = await import('../../src/pages/ReceptionistStudio');

const clinic = {
  id: 'clinic-1', name: 'Pilot Clinic', timezone: 'America/New_York', active: true,
  locations: [], _count: { campaigns: 0 },
};
const bookingRequest = {
  id: 'request-1', campaignId: 'campaign-1', callLogId: 'call-1', patientId: null,
  collectedName: 'Jamie Patient', collectedPhone: '+12125550199', collectedEmail: null,
  requestedService: 'Consultation', requestedDateTime: null, missingFields: [],
  status: 'PENDING_REVIEW', outcomeReason: null, bookedAppointmentId: null,
  bookedAppointment: null, createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z',
};

beforeEach(() => {
  vi.spyOn(receptionistApi, 'listClinics').mockResolvedValue([clinic] as never);
  vi.spyOn(receptionistApi, 'overview').mockResolvedValue({
    clinics: 1, activeCampaigns: 0, totalCampaigns: 0, totalCalls: 0, booked: 0,
    bookingRate: 0, appointmentRequests: 1, optOuts: 0, avgDurationSeconds: 0,
  });
  vi.spyOn(receptionistApi, 'listOutboundCampaigns').mockResolvedValue([]);
  vi.spyOn(receptionistApi, 'listBookingRequests').mockResolvedValue([bookingRequest] as never);
  vi.spyOn(receptionistApi, 'listConfirmationDeliveries').mockResolvedValue([]);
  vi.spyOn(receptionistApi, 'outboundControl').mockResolvedValue({ stopped: true, reason: 'Pilot hold', changedAt: '2026-07-31T00:00:00.000Z' });
  vi.spyOn(receptionistApi, 'listCallLogs').mockResolvedValue([]);
  vi.spyOn(receptionistApi, 'listAppointmentRequests').mockResolvedValue([]);
  vi.spyOn(receptionistApi, 'listOptOuts').mockResolvedValue([{ id: 'dnc-1', contactPhone: '+12125550199', contactEmail: null, channel: 'VOICE', reason: 'Requested stop', createdAt: '2026-07-31T00:00:00.000Z' }] as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('rendered receptionist least-privilege navigation', () => {
  it('makes FRONT_DESK booking review reachable without rendering configuration or outbound mutation controls', async () => {
    const configRead = vi.spyOn(receptionistApi, 'listCampaigns');
    const providerStatus = vi.spyOn(receptionistApi, 'retellStatus');
    render(<ReceptionistStudio />);

    expect(await screen.findByText('Jamie Patient')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link canonical appointment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Clinic' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New outbound campaign' })).toBeNull();
    expect(screen.queryByText('Clinic Profile')).toBeNull();
    expect(screen.queryByText('Agent & Campaign')).toBeNull();
    expect(screen.queryByText('RetellAI Export')).toBeNull();
    expect(screen.queryByText('Launch a call')).toBeNull();
    expect(configRead).not.toHaveBeenCalled();
    expect(providerStatus).not.toHaveBeenCalled();
  });

  it('keeps DNC records readable but hides reactivation from FRONT_DESK', async () => {
    render(<ReceptionistStudio />);
    fireEvent.click(await screen.findByRole('button', { name: 'Activity' }));
    fireEvent.click(await screen.findByRole('button', { name: /Do-not-contact/ }));
    expect(await screen.findByText('+12125550199')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Review do-not-contact revocation' })).toBeNull();
  });
});
