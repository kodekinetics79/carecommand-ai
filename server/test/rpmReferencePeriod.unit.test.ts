import { describe, expect, it } from 'vitest';
import { rpmPeriodBounds } from '../lib/connectedCare/rpmEvidence';

describe('RPM UTC reference periods', () => {
  it.each([
    ['month start', '2026-08-01T00:00:00.000Z', '2026-08', '2026-08-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'],
    ['month end', '2026-08-31T23:59:59.999Z', '2026-08', '2026-08-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'],
    ['leap day', '2028-02-29T12:30:00.000Z', '2028-02', '2028-02-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z'],
    ['US spring DST', '2026-03-08T07:30:00.000Z', '2026-03', '2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'],
    ['US fall DST', '2026-11-01T06:30:00.000Z', '2026-11', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'],
  ])('uses stable UTC boundaries at %s', (_label, instant, key, start, end) => {
    const period = rpmPeriodBounds(new Date(instant));
    expect(period).toMatchObject({ key, timeZone: 'UTC' });
    expect(period.start.toISOString()).toBe(start);
    expect(period.end.toISOString()).toBe(end);
    expect(period.asOf.toISOString()).toBe(instant);
  });

  it('rejects invalid reference clocks instead of silently producing invalid evidence', () => {
    expect(() => rpmPeriodBounds(new Date('not-a-date'))).toThrow('valid Date');
  });
});
