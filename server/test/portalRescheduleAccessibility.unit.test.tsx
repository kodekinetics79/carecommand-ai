// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const portalMocks = vi.hoisted(() => ({
  appointments: vi.fn(),
  bookingSlots: vi.fn(),
  bookingProviders: vi.fn(),
  requests: vi.fn(),
  bookSlot: vi.fn(),
}));
vi.mock('../../src/lib/portalClient', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/portalClient')>();
  return { ...actual, portalClient: { ...actual.portalClient, ...portalMocks } };
});

import { ClientAppointments, ClientRequests } from '../../src/pages/client/ClientSections';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('portal reschedule accessibility', () => {
  it('announces provider-slot load failures instead of presenting an unexplained empty picker', async () => {
    portalMocks.appointments.mockResolvedValue({ upcoming: [{
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', service: 'Review', status: 'CONFIRMED',
      startsAt: '2026-08-10T09:00:00.000Z', endsAt: '2026-08-10T09:30:00.000Z',
      provider: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', branchTimezone: 'UTC',
      branch: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Pilot clinic' },
      startsAtLocal: { date: '2026-08-10', time: '09:00', dateTime: '2026-08-10T09:00:00', timezone: 'UTC', timezoneLabel: 'UTC' },
      endsAtLocal: { date: '2026-08-10', time: '09:30', dateTime: '2026-08-10T09:30:00', timezone: 'UTC', timezoneLabel: 'UTC' },
    }], past: [] });
    portalMocks.bookingSlots.mockRejectedValue(new Error('Available times are temporarily unavailable.'));

    render(<ClientAppointments />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reschedule' }));
    await waitFor(() => expect(portalMocks.bookingSlots).toHaveBeenCalled());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Available times are temporarily unavailable.');
    expect(screen.queryByText('No open slots on this date')).toBeNull();
    expect((screen.getByRole('combobox', { name: 'Open slots' }) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Confirm new time' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('preserves the booking success receipt while refreshing the now-changed slot list', async () => {
    const startsAt = '2026-08-12T14:00:00.000Z';
    const slot = {
      startsAt,
      endsAt: '2026-08-12T14:30:00.000Z',
      startsAtLocal: { date: '2026-08-12', time: '10:00', dateTime: '2026-08-12T10:00:00', timezone: 'America/New_York', timezoneLabel: 'EDT' },
      endsAtLocal: { date: '2026-08-12', time: '10:30', dateTime: '2026-08-12T10:30:00', timezone: 'America/New_York', timezoneLabel: 'EDT' },
    };
    portalMocks.requests.mockResolvedValue([]);
    portalMocks.bookingProviders.mockResolvedValue([{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Dr Pilot', specialty: 'Primary care' }]);
    portalMocks.bookingSlots
      .mockResolvedValueOnce({ timezone: 'America/New_York', slots: [slot] })
      .mockResolvedValueOnce({ timezone: 'America/New_York', slots: [] });
    portalMocks.bookSlot.mockResolvedValue({ service: 'Annual physical' });

    render(<ClientRequests />);
    await screen.findByRole('option', { name: '10:00 EDT' });
    fireEvent.change(screen.getByPlaceholderText('e.g. Annual physical'), { target: { value: 'Annual physical' } });
    fireEvent.click(screen.getByRole('button', { name: 'Book appointment' }));

    const receipt = await screen.findByRole('status');
    expect(receipt.textContent).toBe('Booked Annual physical for 2026-08-12 10:00 EDT.');
    await waitFor(() => expect(portalMocks.bookingSlots).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('status').textContent).toBe('Booked Annual physical for 2026-08-12 10:00 EDT.');
    expect(screen.getByRole('option', { name: 'No open slots on this date' })).toBeTruthy();
  });

  it('preserves booking success and announces a separate warning when the post-booking slot refresh fails', async () => {
    const slot = {
      startsAt: '2026-08-13T15:00:00.000Z',
      endsAt: '2026-08-13T15:30:00.000Z',
      startsAtLocal: { date: '2026-08-13', time: '11:00', dateTime: '2026-08-13T11:00:00', timezone: 'America/New_York', timezoneLabel: 'EDT' },
      endsAtLocal: { date: '2026-08-13', time: '11:30', dateTime: '2026-08-13T11:30:00', timezone: 'America/New_York', timezoneLabel: 'EDT' },
    };
    portalMocks.requests.mockResolvedValue([]);
    portalMocks.bookingProviders.mockResolvedValue([{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Dr Pilot', specialty: 'Primary care' }]);
    portalMocks.bookingSlots
      .mockResolvedValueOnce({ timezone: 'America/New_York', slots: [slot] })
      .mockRejectedValueOnce(new Error('Availability refresh failed.'));
    portalMocks.bookSlot.mockResolvedValue({ service: 'Follow-up visit' });

    render(<ClientRequests />);
    await screen.findByRole('option', { name: '11:00 EDT' });
    fireEvent.change(screen.getByPlaceholderText('e.g. Annual physical'), { target: { value: 'Follow-up visit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Book appointment' }));

    expect((await screen.findByRole('status')).textContent).toContain('Booked Follow-up visit for 2026-08-13 11:00 EDT.');
    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toContain('Your appointment was booked');
    expect(warning.textContent).toContain('Availability refresh failed.');
    expect(screen.getByRole('status').textContent).toContain('Booked Follow-up visit for 2026-08-13 11:00 EDT.');
    expect(portalMocks.bookSlot).toHaveBeenCalledTimes(1);
  });
});
