import { describe, expect, it } from 'vitest';
import { mapAppointment, type ApiAppointment } from '../../src/lib/apiAdapters';

describe('scheduling frontend timezone presentation', () => {
  it('uses server-issued branch-local fields without interpreting the instant in the browser timezone', () => {
    const row: ApiAppointment = {
      id: 'appointment-1', branchId: 'branch-1', patientId: 'patient-1', patientName: 'Ada Lovelace',
      service: 'Review', startsAt: '2026-07-05T06:30:00.000Z', status: 'CONFIRMED', channel: 'EMAIL',
      value: '0', noShowRisk: 0, branchTimezone: 'America/Los_Angeles',
      startsAtLocal: {
        date: '2026-07-04', time: '23:30', dateTime: '2026-07-04T23:30:00',
        timezone: 'America/Los_Angeles', timezoneLabel: 'PDT',
      },
    };
    expect(mapAppointment(row)).toMatchObject({
      date: '2026-07-04', time: '23:30', timezone: 'America/Los_Angeles', timezoneLabel: 'PDT',
      startsAt: '2026-07-05T06:30:00.000Z',
    });
  });
});
