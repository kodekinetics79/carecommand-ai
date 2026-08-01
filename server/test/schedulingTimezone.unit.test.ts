import { describe, expect, it } from 'vitest';
import { clinicLocalDateRange, clinicLocalMinuteToUtc, formatClinicInstant, parseClinicSlot, resolveClinicLocalDateTime, validateIanaTimezone } from '../lib/scheduling';

describe('clinic scheduling timezone conversion', () => {
  it('rejects nonexistent spring-forward wall times', () => {
    expect(clinicLocalMinuteToUtc('2026-03-08', 2 * 60 + 30, 'America/New_York')).toBeNull();
  });

  it('fails closed during a fall-back fold instead of silently choosing an occurrence', () => {
    expect(parseClinicSlot('2026-11-01', '01:30', 'America/New_York')).toBeNull();
    expect(resolveClinicLocalDateTime('2026-11-01', '01:30', 'America/New_York')).toEqual({ kind: 'ambiguous' });
  });

  it('maps a clinic-local date across its UTC boundary', () => {
    expect(parseClinicSlot('2026-07-04', '09:00', 'America/Los_Angeles')?.toISOString()).toBe('2026-07-04T16:00:00.000Z');
  });

  it('rejects invalid IANA timezone identifiers', () => {
    expect(() => validateIanaTimezone('Mars/Olympus')).toThrow(/Invalid branch timezone/);
  });

  it('uses exact 23-hour and 25-hour branch-local day ranges at DST boundaries', () => {
    const spring = clinicLocalDateRange('2026-03-08', 'America/New_York');
    const fall = clinicLocalDateRange('2026-11-01', 'America/New_York');
    expect(spring.end.getTime() - spring.start.getTime()).toBe(23 * 3_600_000);
    expect(fall.end.getTime() - fall.start.getTime()).toBe(25 * 3_600_000);
  });

  it('returns canonical branch-local presentation while retaining the UTC instant', () => {
    expect(formatClinicInstant(new Date('2026-07-04T16:00:00.000Z'), 'America/Los_Angeles')).toMatchObject({
      date: '2026-07-04', time: '09:00', timezone: 'America/Los_Angeles', dateTime: '2026-07-04T09:00:00',
    });
  });
});
