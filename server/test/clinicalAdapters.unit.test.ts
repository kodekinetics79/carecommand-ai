import { describe, expect, it } from 'vitest';
import { mapPartnerReport, mapProviderProfile, mapTelehealthSession } from '../../src/lib/apiAdapters';

describe('clinical UI adapters preserve API truth', () => {
  it('uses server-provided clinic time and preserves appointment/intake/capability states', () => {
    const row = mapTelehealthSession({
      id: 'visit-1', patientName: 'Synthetic Person', service: 'Virtual visit',
      startsAt: '2026-08-01T04:30:00.000Z',
      startsAtLocal: { date: '2026-07-31', time: '21:30', timezone: 'America/Los_Angeles', timezoneLabel: 'PDT' },
      status: 'WAITLIST', provider: null, providerSource: 'unassigned', branchName: 'West',
      value: null, noShowRisk: 0, intakeComplete: false, intakeStatus: 'not_started',
      capabilities: { videoSession: false, waitingRoom: false, sessionNotes: false, reason: 'Not configured' },
    });
    expect(row).toMatchObject({
      date: '2026-07-31', time: '21:30', timezoneLabel: 'PDT', status: 'WAITLIST',
      provider: null, intakeComplete: false, intakeStatus: 'not_started',
      capabilities: { videoSession: false, waitingRoom: false, sessionNotes: false },
    });
  });

  it('does not invent patient, provider, status, or urgency for partner report metadata', () => {
    const row = mapPartnerReport({
      id: 'report-1', branchId: 'branch-1', reportType: 'Partner document', partner: 'Synthetic partner',
      orderedAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:01:00.000Z',
      status: 'legacy-unmapped', urgency: 'legacy-unmapped',
      branch: { name: 'Branch', timezone: 'America/New_York' },
    });
    expect(row).toMatchObject({
      patientName: null, doctorName: null, status: 'unknown', urgency: 'unknown',
      updatedAt: '2026-08-01T00:01:00.000Z', branchTimezone: 'America/New_York', reviewEligible: false,
    });
  });

  it('keeps unavailable provider metrics null while retaining measured appointment provenance', () => {
    const row = mapProviderProfile({
      id: 'provider-1', branchId: 'branch-1', specialty: 'Primary Care',
      utilization: null, appointmentsToday: 2, appointmentsThisMonth: 4, rating: null,
      reviewCount: null, scheduledValueThisMonth: null, repeatVisitRate: null, followUpRate: null,
      branch: { name: 'Clinic', timezone: 'UTC' }, user: { displayName: 'Dr Synthetic' },
      metrics: { asOf: '2026-08-01T12:00:00.000Z', timezone: 'UTC' },
    });
    expect(row).toMatchObject({
      appointmentsToday: 2, appointmentsThisMonth: 4, scheduledValueThisMonth: null,
      utilization: null, rating: null, branchName: 'Clinic', metricsTimezone: 'UTC',
    });
  });
});
