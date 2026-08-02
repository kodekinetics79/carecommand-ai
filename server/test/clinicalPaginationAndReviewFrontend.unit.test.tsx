// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadMore = vi.fn(async () => undefined);
const reload = vi.fn(async () => undefined);
const useApiResource = vi.fn();
const apiRequest = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../../src/hooks/useApiResource', () => ({ useApiResource }));
vi.mock('../../src/lib/api', () => ({ apiRequest }));

const { default: Labs } = await import('../../src/pages/Labs');
const { default: Telehealth } = await import('../../src/pages/Telehealth');
const { default: DoctorWorkspace } = await import('../../src/pages/DoctorWorkspace');

afterEach(() => {
  cleanup();
  loadMore.mockClear();
  reload.mockClear();
  useApiResource.mockReset();
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({});
});

describe('clinical cursor and review controls', () => {
  it('announces loading without rendering false empty or zero states', () => {
    useApiResource.mockReturnValue({
      data: [], source: 'offline', loading: true, error: null, metadata: null,
      hasMore: false, loadingMore: false, loadMore, reload,
    });
    const labs = render(<Labs />);
    expect(screen.getByRole('status').textContent).toContain('Loading document and partner-report records');
    expect(screen.queryByText('No live partner reports returned for this clinic.')).toBeNull();
    labs.unmount();

    const telehealth = render(<MemoryRouter><Telehealth /></MemoryRouter>);
    expect(screen.getByRole('status').textContent).toContain('Loading virtual appointment records');
    expect(screen.queryByText(/No virtual appointments are scheduled/)).toBeNull();
    telehealth.unmount();

    render(<DoctorWorkspace />);
    expect(screen.getByRole('status').textContent).toContain('Loading provider appointment records');
    expect(screen.queryByText('No live provider profiles returned.')).toBeNull();
  });

  it('exposes live API failures as accessible alerts on every clinical view', () => {
    useApiResource.mockReturnValue({
      data: [], source: 'offline', loading: false, error: 'Unable to load live data', metadata: null,
      hasMore: false, loadingMore: false, loadMore, reload,
    });
    const labs = render(<Labs />);
    expect(screen.getByRole('alert').textContent).toContain('Partner report data could not be loaded');
    expect(screen.queryByText('No live partner reports returned for this clinic.')).toBeNull();
    labs.unmount();

    const telehealth = render(<MemoryRouter><Telehealth /></MemoryRouter>);
    expect(screen.getByRole('alert').textContent).toContain('Virtual appointment records could not be loaded');
    expect(screen.queryByText(/No virtual appointments are scheduled/)).toBeNull();
    telehealth.unmount();

    render(<DoctorWorkspace />);
    expect(screen.getByRole('alert').textContent).toContain('Provider data could not be loaded');
    expect(screen.queryByText('No live provider profiles returned.')).toBeNull();
  });

  it('offers accessible cursor continuation on every bounded clinical view', () => {
    useApiResource.mockReturnValue({
      data: [], source: 'live', error: null, metadata: { nextCursor: 'next', meta: { totalCount: 125 }, totals: { all: 125 } },
      hasMore: true, loadingMore: false, loadMore, reload,
    });
    const labs = render(<Labs />);
    fireEvent.click(screen.getByRole('button', { name: 'Load more reports' }));
    expect(loadMore).toHaveBeenCalledTimes(1);
    labs.unmount();

    render(<MemoryRouter><Telehealth /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Load more appointments' }));
    expect(loadMore).toHaveBeenCalledTimes(2);
    cleanup();

    render(<DoctorWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Load more providers' }));
    expect(loadMore).toHaveBeenCalledTimes(3);
  });

  it('traps and restores review focus and exposes owner/admin reconciliation evidence', async () => {
    const received = {
      id: 'received', patientId: '', patientName: 'Synthetic Patient', doctorId: '', doctorName: null,
      branchId: 'branch', branchName: 'Clinic', testName: 'Received report', orderedAt: '2026-08-01T00:00:00.000Z',
      status: 'result-received', lab: 'Partner', urgency: 'routine', updatedAt: '2026-08-01T01:00:00.000Z', branchTimezone: 'UTC', reviewEligible: true,
    };
    const quarantined = {
      ...received, id: 'quarantined', testName: 'Legacy report', status: 'legacy-quarantined', urgency: 'unknown',
    };
    useApiResource.mockReturnValue({
      data: [received, quarantined], source: 'live', error: null,
      metadata: { totals: { all: 2, open: 2, urgent: 0, received: 1, reviewed: 0 }, capabilities: { canReview: true, canReconcileLegacy: true } },
      hasMore: false, loadingMore: false, loadMore, reload,
    });
    render(<Labs />);

    const reviewTrigger = screen.getByRole('button', { name: 'Attest review' });
    fireEvent.click(reviewTrigger);
    const reviewDialog = screen.getByRole('dialog', { name: 'Final review attestation' });
    const backdrop = screen.getByTestId('clinical-dialog-backdrop');
    const background = screen.getByText('Documents & Partner Reports').closest('[inert]');
    expect(backdrop.className).toContain('fixed');
    expect(background?.getAttribute('aria-hidden')).toBe('true');
    expect(background?.className).toContain('pointer-events-none');
    expect(reviewDialog.getAttribute('aria-describedby')).toBeTruthy();
    const reviewCheckbox = within(reviewDialog).getByRole('checkbox');
    const cancel = within(reviewDialog).getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(reviewCheckbox);
    cancel.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(reviewCheckbox);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Final review attestation' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(reviewTrigger));

    fireEvent.click(screen.getByRole('button', { name: 'Reconcile legacy evidence' }));
    const reconcileDialog = screen.getByRole('dialog', { name: 'Reconcile quarantined legacy evidence' });
    expect((within(reconcileDialog).getByRole('button', { name: 'Confirm audited reconciliation' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(reconcileDialog).getByLabelText(/checked the original source record/i)).toBeTruthy();
    expect(within(reconcileDialog).getByLabelText('Verified urgency')).toBeTruthy();
    expect(within(reconcileDialog).getByLabelText('Evidence reason')).toBeTruthy();
  });

  it('announces failed review and reconciliation inside the active modal and moves focus to the error', async () => {
    const received = {
      id: 'received', patientId: '', patientName: 'Synthetic Patient', doctorId: '', doctorName: null,
      branchId: 'branch', branchName: 'Clinic', testName: 'Received report', orderedAt: '2026-08-01T00:00:00.000Z',
      status: 'result-received', lab: 'Partner', urgency: 'routine', updatedAt: '2026-08-01T01:00:00.000Z', branchTimezone: 'UTC', reviewEligible: true,
    };
    const quarantined = {
      ...received, id: 'quarantined', testName: 'Legacy report', status: 'legacy-quarantined', urgency: 'unknown',
    };
    useApiResource.mockReturnValue({
      data: [received, quarantined], source: 'live', loading: false, error: null,
      metadata: { totals: { all: 2, open: 2, urgent: 0, received: 1, reviewed: 0 }, capabilities: { canReview: true, canReconcileLegacy: true } },
      hasMore: false, loadingMore: false, loadMore, reload,
    });
    render(<Labs />);

    apiRequest.mockRejectedValueOnce(new Error('Synthetic stale review'));
    fireEvent.click(screen.getByRole('button', { name: 'Attest review' }));
    let dialog = screen.getByRole('dialog', { name: 'Final review attestation' });
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm final review' }));
    const reviewAlert = await within(dialog).findByRole('alert');
    expect(reviewAlert.textContent).toContain('Synthetic stale review');
    await waitFor(() => expect(document.activeElement).toBe(reviewAlert));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Final review attestation' })).toBeNull());

    apiRequest.mockRejectedValueOnce(new Error('Synthetic reconciliation failure'));
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile legacy evidence' }));
    dialog = screen.getByRole('dialog', { name: 'Reconcile quarantined legacy evidence' });
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm audited reconciliation' }));
    const reconcileAlert = await within(dialog).findByRole('alert');
    expect(reconcileAlert.textContent).toContain('Synthetic reconciliation failure');
    await waitFor(() => expect(document.activeElement).toBe(reconcileAlert));
  });
});
