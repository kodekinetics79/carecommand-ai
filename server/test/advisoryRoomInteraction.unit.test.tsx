// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdvisorResponse, AdvisorType, AdvisoryBriefResponse } from '../../src/types';

const advisoryMocks = vi.hoisted(() => ({
  ask: vi.fn(),
  brief: vi.fn(),
}));

vi.mock('../../src/lib/advisory', () => ({
  askAdvisory: advisoryMocks.ask,
  fetchAdvisoryBrief: advisoryMocks.brief,
  getAdvisorDisplay: (advisorType: AdvisorType) => ({
    revenue: 'Revenue Advisor',
    growth: 'Growth Advisor',
    'front-desk': 'Front Desk Coach',
    competitor: 'Competitor Analyst',
    operations: 'Operations Advisor',
  })[advisorType],
  getAdvisorSampleQuestions: (advisorType: AdvisorType) => [`${advisorType} sample question`],
}));

vi.mock('../../src/hooks/useApiResource', () => ({
  useApiResource: () => ({
    data: [
      { id: 'clinic-a', name: 'Clinic A', location: 'Synthetic' },
      { id: 'clinic-b', name: 'Clinic B', location: 'Synthetic' },
    ],
    loading: false,
    error: null,
  }),
}));

import AdvisoryRoom from '../../src/pages/AdvisoryRoom';

const advisorTypes: AdvisorType[] = ['revenue', 'growth', 'front-desk', 'competitor', 'operations'];

function answer(advisorType: AdvisorType, marker: string, clinicId: string | null = null): AdvisorResponse {
  return {
    advisorType,
    answer: `${marker} answer`,
    answerSource: 'rule-based',
    methodology: 'Deterministic stored-record summary.',
    summary: `${marker} summary`,
    diagnosis: `${marker} diagnosis`,
    recommendedAction: `${marker} recommendation`,
    expectedImpact: null,
    confidence: null,
    evidence: [`${marker} evidence`],
    recommendations: [`${marker} recommendation`],
    actions: [],
    clinicId,
    generatedAt: '2026-08-01T12:00:00.000Z',
  };
}

function brief(marker: string, clinicId: string | null = null): AdvisoryBriefResponse {
  return {
    generatedAt: '2026-08-01T12:00:00.000Z',
    clinicId,
    clinicName: clinicId ? marker : 'All clinics',
    advisors: advisorTypes.map(advisorType => answer(advisorType, `${marker} ${advisorType}`, clinicId)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function renderRoom() {
  render(<MemoryRouter initialEntries={['/advisory']}><AdvisoryRoom /></MemoryRouter>);
  await screen.findByText('Initial revenue answer');
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Advisory Room request ordering and retry truth', () => {
  it('keeps only the newest advisor response when an older request resolves later', async () => {
    advisoryMocks.brief.mockResolvedValue(brief('Initial'));
    const older = deferred<AdvisorResponse>();
    const newer = deferred<AdvisorResponse>();
    advisoryMocks.ask.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await renderRoom();

    fireEvent.click(screen.getByRole('button', { name: /Revenue Advisor/i }));
    fireEvent.click(screen.getByRole('button', { name: /Growth Advisor/i }));
    const oldSignal = advisoryMocks.ask.mock.calls[0]?.[3] as AbortSignal;
    expect(oldSignal.aborted).toBe(true);

    await act(async () => newer.resolve(answer('growth', 'Newest growth')));
    expect(await screen.findByText('Newest growth answer')).toBeTruthy();
    await act(async () => older.resolve(answer('revenue', 'Stale revenue')));

    expect(screen.getByText('Newest growth answer')).toBeTruthy();
    expect(screen.queryByText('Stale revenue answer')).toBeNull();
  });

  it('ignores an older advisor failure after a newer advisor succeeds', async () => {
    advisoryMocks.brief.mockResolvedValue(brief('Initial'));
    const older = deferred<AdvisorResponse>();
    advisoryMocks.ask
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(answer('growth', 'Newest growth'));
    await renderRoom();

    fireEvent.click(screen.getByRole('button', { name: /Revenue Advisor/i }));
    fireEvent.click(screen.getByRole('button', { name: /Growth Advisor/i }));
    expect(await screen.findByText('Newest growth answer')).toBeTruthy();
    await act(async () => older.reject(new Error('Stale advisor failure')));

    expect(screen.getByText('Newest growth answer')).toBeTruthy();
    expect(screen.queryByText('Stale advisor failure')).toBeNull();
  });

  it('does not let an older brief overwrite an explicit answer submitted while it was loading', async () => {
    const pendingBrief = deferred<AdvisoryBriefResponse>();
    advisoryMocks.brief.mockReturnValueOnce(pendingBrief.promise);
    advisoryMocks.ask.mockResolvedValueOnce(answer('revenue', 'Explicit newer ask'));
    render(<MemoryRouter initialEntries={['/advisory']}><AdvisoryRoom /></MemoryRouter>);

    await waitFor(() => expect(advisoryMocks.brief).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Ask Advisor' }));
    await waitFor(() => expect(advisoryMocks.ask).toHaveBeenCalledTimes(1));
    expect((advisoryMocks.ask.mock.calls[0]?.[3] as AbortSignal).aborted).toBe(false);
    expect(await screen.findByText('Explicit newer ask answer')).toBeTruthy();
    // The initial brief is still unresolved. A newer answer owns the visible
    // panel and must not remain hidden behind that older loading skeleton.
    expect(advisoryMocks.brief).toHaveBeenCalledTimes(1);
    await act(async () => pendingBrief.resolve(brief('Older brief')));

    expect(await screen.findByText('Explicit newer ask answer')).toBeTruthy();
    expect(screen.queryByText('Older brief revenue answer')).toBeNull();
  });

  it('does not surface an older brief failure after an explicit answer succeeds', async () => {
    const pendingBrief = deferred<AdvisoryBriefResponse>();
    advisoryMocks.brief.mockReturnValueOnce(pendingBrief.promise);
    advisoryMocks.ask.mockResolvedValueOnce(answer('revenue', 'Explicit newer ask'));
    render(<MemoryRouter initialEntries={['/advisory']}><AdvisoryRoom /></MemoryRouter>);

    await waitFor(() => expect(advisoryMocks.brief).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Ask Advisor' }));
    await waitFor(() => expect(advisoryMocks.ask).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    await act(async () => pendingBrief.reject(new Error('Stale brief failure')));

    expect(await screen.findByText('Explicit newer ask answer')).toBeTruthy();
    expect(screen.queryByText('Stale brief failure')).toBeNull();
  });

  it('clears a failed ask on retry and does not retain the stale error after success', async () => {
    advisoryMocks.brief.mockResolvedValue(brief('Initial'));
    advisoryMocks.ask
      .mockRejectedValueOnce(new Error('Temporary advisory failure'))
      .mockResolvedValueOnce(answer('revenue', 'Recovered retry'));
    await renderRoom();

    fireEvent.click(screen.getByRole('button', { name: 'Ask Advisor' }));
    expect(await screen.findByText('Temporary advisory failure')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ask Advisor' }));

    expect(await screen.findByText('Recovered retry answer')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Temporary advisory failure')).toBeNull());
  });

  it('invalidates an in-flight all-clinic answer before a clinic-scoped brief is displayed', async () => {
    advisoryMocks.brief
      .mockResolvedValueOnce(brief('Initial'))
      .mockResolvedValueOnce(brief('Clinic B scoped', 'clinic-b'));
    const staleAllClinic = deferred<AdvisorResponse>();
    advisoryMocks.ask.mockReturnValueOnce(staleAllClinic.promise);
    await renderRoom();

    fireEvent.click(screen.getByRole('button', { name: 'Ask Advisor' }));
    fireEvent.change(screen.getByLabelText('Clinic scope'), { target: { value: 'clinic-b' } });
    const oldSignal = advisoryMocks.ask.mock.calls[0]?.[3] as AbortSignal;
    expect(oldSignal.aborted).toBe(true);
    expect(screen.queryByText('Initial revenue answer')).toBeNull();
    expect(await screen.findByText('Clinic B scoped revenue answer')).toBeTruthy();

    await act(async () => staleAllClinic.resolve(answer('revenue', 'Stale all-clinic')));
    expect(screen.getByText('Clinic B scoped revenue answer')).toBeTruthy();
    expect(screen.queryByText('Stale all-clinic answer')).toBeNull();
  });

  it('quarantines the prior-clinic answer while the replacement brief is pending and after it fails', async () => {
    const clinicB = deferred<AdvisoryBriefResponse>();
    advisoryMocks.brief
      .mockResolvedValueOnce(brief('Initial'))
      .mockResolvedValueOnce(brief('Clinic A scoped', 'clinic-a'))
      .mockReturnValueOnce(clinicB.promise);
    await renderRoom();

    fireEvent.change(screen.getByLabelText('Clinic scope'), { target: { value: 'clinic-a' } });
    expect(await screen.findByText('Clinic A scoped revenue answer')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Clinic scope'), { target: { value: 'clinic-b' } });

    expect(screen.queryByText('Clinic A scoped revenue answer')).toBeNull();
    await act(async () => clinicB.reject(new Error('Clinic B brief unavailable')));
    expect(await screen.findByText('Clinic B brief unavailable')).toBeTruthy();
    expect(screen.queryByText('Clinic A scoped revenue answer')).toBeNull();
  });
});
