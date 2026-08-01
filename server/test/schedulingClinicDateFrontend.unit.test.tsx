// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useClinicCalendarDate } from '../../src/lib/clinicTime';

afterEach(() => {
  vi.useRealTimers();
});

describe('Scheduling clinic civil-date clock', () => {
  it('synchronizes an untouched date when the authoritative sole-branch zone loads', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T07:59:59.000Z'));
    const { result, rerender } = renderHook(
      ({ timezone }: { timezone: string | null }) => useClinicCalendarDate(timezone),
      { initialProps: { timezone: null } },
    );

    expect(result.current.selectedDate).toBe('2030-01-01');
    rerender({ timezone: 'America/Los_Angeles' });
    expect(result.current.selectedDate).toBe('2029-12-31');
    expect(result.current.dateOptions[0]).toEqual({ value: '2029-12-31', label: 'Today' });
  });

  it('rolls untouched Today at clinic midnight but preserves an explicit operator choice', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T07:59:59.000Z'));
    const untouched = renderHook(() => useClinicCalendarDate('America/Los_Angeles'));
    const chosen = renderHook(() => useClinicCalendarDate('America/Los_Angeles'));

    expect(untouched.result.current.selectedDate).toBe('2029-12-31');
    act(() => chosen.result.current.chooseDate('2030-01-05'));

    act(() => vi.advanceTimersByTime(1_001));

    expect(untouched.result.current.selectedDate).toBe('2030-01-01');
    expect(untouched.result.current.dateOptions[0]).toEqual({ value: '2030-01-01', label: 'Today' });
    expect(chosen.result.current.selectedDate).toBe('2030-01-05');
  });
});
