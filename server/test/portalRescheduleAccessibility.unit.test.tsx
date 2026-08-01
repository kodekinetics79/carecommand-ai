// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const portalMocks = vi.hoisted(() => ({ appointments: vi.fn(), bookingSlots: vi.fn() }));
vi.mock('../../src/lib/portalClient', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/portalClient')>();
  return { ...actual, portalClient: { ...actual.portalClient, ...portalMocks } };
});

import { ClientAppointments } from '../../src/pages/client/ClientSections';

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
});
