import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mapAppointment, type ApiAppointment } from '../../src/lib/apiAdapters';
import { clinicCivilDateOptions, civilDateInTimezone } from '../../src/lib/clinicTime';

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

  it('computes Today and Tomorrow from an explicit clinic zone at a UTC date boundary', () => {
    const instant = new Date('2030-01-01T01:30:00.000Z');
    expect(civilDateInTimezone(instant, 'America/Los_Angeles')).toBe('2029-12-31');
    expect(clinicCivilDateOptions(instant, 'America/Los_Angeles')).toEqual([
      { value: '2029-12-31', label: 'Today' },
      { value: '2030-01-01', label: 'Tomorrow' },
      { value: '2030-01-02', label: '2030-01-02' },
    ]);
    expect(clinicCivilDateOptions(instant, null)[0]).toEqual({ value: '2030-01-01', label: '2030-01-01' });
  });

  it('keeps portal and insurance appointment rendering server-canonical and preserves modal accessibility contracts', () => {
    const portalSource = readFileSync(new URL('../../src/pages/client/ClientSections.tsx', import.meta.url), 'utf8');
    const revenueSource = readFileSync(new URL('../../src/pages/RevenueProtection.tsx', import.meta.url), 'utf8');
    const schedulingSource = readFileSync(new URL('../../src/pages/Scheduling.tsx', import.meta.url), 'utf8');
    expect(portalSource).not.toMatch(/new Date\((?:appt|a)\.startsAt\)\.toLocale/);
    expect(portalSource).toContain('startsAtLocal.timezoneLabel');
    expect(revenueSource).not.toContain('new Date(row.appointmentTime).toLocale');
    expect(revenueSource).toContain('row.appointmentTimeLocal.timezoneLabel');
    expect(schedulingSource).toContain('aria-pressed={active}');
    expect(schedulingSource).toContain('sibling.inert = true');
    expect(schedulingSource).toContain('opener?.focus()');
    expect(schedulingSource).toContain('aria-label="Service"');
  });
});
