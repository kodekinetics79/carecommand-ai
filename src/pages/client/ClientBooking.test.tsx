import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientAppointments, ClientRequests } from './ClientSections';

// Drives the real portal client over a stubbed network, so these assert what the
// server is actually asked for.
type Call = { method: string; url: URL; body: Record<string, unknown> | null };
let calls: Call[] = [];
let services: Array<{ id: string; name: string; durationMin: number }> = [];
let slotsReply: { status: number; body: unknown };
const SLOT = { startsAt: '2027-01-11T09:00:00.000Z', endsAt: '2027-01-11T10:00:00.000Z' };

const provider = { id: 'prov-1', name: 'Dr Who', specialty: null, rating: 5, reviewCount: 1, branchName: 'Main', clinicTimezone: 'UTC' };
const appt = {
  id: 'appt-1', service: 'Cleaning', serviceCatalogItemId: 'svc-clean', startsAt: SLOT.startsAt, endsAt: SLOT.endsAt,
  status: 'CONFIRMED', providerProfileId: 'prov-1', providerName: 'Dr Who', branchName: 'Main', clinicTimezone: 'UTC',
};

function reply(method: string, path: string): { status: number; body: unknown } {
  if (path === '/v1/portal/appointment-requests') return { status: 200, body: [] };
  if (path === '/v1/portal/booking/providers') return { status: 200, body: [provider] };
  if (path === '/v1/portal/booking/services') return { status: 200, body: services };
  if (path === '/v1/portal/dashboard') return { status: 200, body: { clinicName: 'Clinic', branchName: 'Main', clinicTimezone: 'UTC' } };
  if (path === '/v1/portal/appointments') return { status: 200, body: { upcoming: [appt], past: [] } };
  if (path.endsWith('/slots')) return slotsReply;
  if (method === 'POST' && path.endsWith('/book')) return { status: 201, body: appt };
  throw new Error(`Unexpected request ${method} ${path}`);
}

beforeEach(() => {
  calls = [];
  services = [{ id: 'svc-check', name: 'Checkup', durationMin: 30 }, { id: 'svc-clean', name: 'Cleaning', durationMin: 60 }];
  slotsReply = { status: 200, body: { slots: [SLOT] } };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://portal.test');
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const { status, body } = reply(method, url.pathname);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const slotCalls = () => calls.filter(call => call.url.pathname.endsWith('/slots'));

describe('booking with a clinic service list', () => {
  it('asks for times for the chosen service and books that service', async () => {
    render(<MemoryRouter><ClientRequests /></MemoryRouter>);

    const picker = await screen.findByLabelText('Service');
    await waitFor(() => expect(slotCalls().at(-1)?.url.searchParams.get('serviceCatalogItemId')).toBe('svc-check'));

    fireEvent.change(picker, { target: { value: 'svc-clean' } });
    await waitFor(() => expect(slotCalls().at(-1)?.url.searchParams.get('serviceCatalogItemId')).toBe('svc-clean'));

    const book = screen.getByRole('button', { name: /Book appointment/ });
    await waitFor(() => expect(book).toBeEnabled());
    fireEvent.click(book);

    await waitFor(() => expect(calls.find(call => call.url.pathname.endsWith('/book'))?.body)
      .toMatchObject({ startsAt: SLOT.startsAt, serviceCatalogItemId: 'svc-clean', reason: 'Cleaning' }));
    expect(screen.queryByLabelText('Reason for visit')).not.toBeInTheDocument();
  });

  it('keeps the free-text reason when the clinic has no service list', async () => {
    services = [];
    render(<MemoryRouter><ClientRequests /></MemoryRouter>);

    fireEvent.change(await screen.findByLabelText('Reason for visit'), { target: { value: 'Annual physical' } });
    const book = screen.getByRole('button', { name: /Book appointment/ });
    await waitFor(() => expect(book).toBeEnabled());
    fireEvent.click(book);

    await waitFor(() => expect(calls.find(call => call.url.pathname.endsWith('/book'))?.body)
      .toMatchObject({ reason: 'Annual physical' }));
    expect(screen.queryByLabelText('Service')).not.toBeInTheDocument();
  });
});

describe('rescheduling', () => {
  it('asks for times for the service and length already on the appointment', async () => {
    render(<MemoryRouter><ClientAppointments /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Reschedule/ }));

    await waitFor(() => expect(slotCalls()).not.toHaveLength(0));
    const query = slotCalls()[0].url.searchParams;
    expect(query.get('serviceCatalogItemId')).toBe('svc-clean');
    expect(query.get('service')).toBe('Cleaning');
    expect(query.get('durationMin')).toBe('60');
  });

  it('says why times are unavailable instead of claiming the day is full', async () => {
    slotsReply = { status: 400, body: { error: 'invalid_service', message: 'Choose a service to see open times.' } };
    render(<MemoryRouter><ClientAppointments /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Reschedule/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('contact your clinic');
    expect(screen.queryByText('No open slots on this date')).not.toBeInTheDocument();
  });
});
