import type { Page, Route } from '@playwright/test';

// Answers the patient portal API in the browser, so portal screens can be
// checked without a seeded clinic.
export const CLINIC = 'Bright Smile Dental and Orthodontics';
const ME = { displayName: 'Priyadarshini Venkataraman', email: 'pat@example.test', clinicName: CLINIC, clinicSlug: 'bright-smile', csrfToken: 'x' };
const DASHBOARD = {
  displayName: ME.displayName,
  clinicName: CLINIC,
  branchName: 'Downtown',
  clinicTimezone: 'UTC',
  cards: {
    nextAppointment: { state: 'scheduled', service: 'Comprehensive cleaning and periodontal assessment', startsAt: '2030-01-07T10:00:00.000Z' },
    appointmentRequests: { state: 'completed' },
    intake: { state: 'completed' },
    insurance: { state: 'action_required' },
    payment: { state: 'completed' },
    estimate: { state: 'unavailable' },
  },
  allowedActions: ['request_appointment', 'continue_intake', 'update_insurance', 'view_payments'],
  deepLinkTargets: { appointments: '/client/appointments', requests: '/client/requests', intake: '/client/intake', insurance: '/client/insurance', payments: '/client/payments', profile: '/client/profile', preferences: '/client/preferences' },
};

// One row for each list, so the sections show content and not only empty states.
const APPOINTMENT = {
  id: 'a1', service: 'Comprehensive cleaning', serviceCatalogItemId: null, startsAt: '2030-01-07T10:00:00.000Z', endsAt: '2030-01-07T10:30:00.000Z',
  status: 'CONFIRMED', providerProfileId: null, providerName: 'Dr Sam Okafor', branchName: 'Downtown', clinicTimezone: 'UTC',
};
const SECTIONS: Record<string, unknown> = {
  '/appointments': { upcoming: [APPOINTMENT], past: [] },
  '/appointment-requests': [{ id: 'r1', service: 'Check-up', requestedDateTime: '2030-02-01T09:00:00.000Z', status: 'pending', createdAt: '2029-12-01T09:00:00.000Z', branchName: 'Downtown', clinicTimezone: 'UTC' }],
  '/intake': [{ id: 'i1', status: 'in_progress', label: 'New patient forms', readinessScore: 40, createdAt: '2029-12-01T09:00:00.000Z' }],
  '/insurance': [{ id: 'n1', planName: 'Example Health PPO', memberId: 'MEMBER-001', groupNumber: null, subscriberName: null, status: 'pending_review' }],
  '/payments': [{ id: 'p1', amount: 75, currency: 'USD', status: 'pending', reason: 'Appointment deposit', payLink: null, payLinkUnavailable: true, dueAt: null }],
  '/preferences': {
    sms: true, email: true, whatsapp: false, marketing: false, voice: false, voiceOptedOut: false,
    smsAuthorizationStatus: 'opted_in', emailAuthorizationStatus: 'opted_in', whatsappAuthorizationStatus: 'not_recorded',
    marketingAuthorizationStatus: 'not_recorded', voiceAuthorizationStatus: 'not_recorded',
  },
};

export async function answerPortalApi(page: Page) {
  await page.route('**/v1/portal/**', async (route: Route) => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': request.headers().origin ?? new URL(page.url()).origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type, authorization, x-csrf-token',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = new URL(request.url()).pathname;
    const body = path.endsWith('/auth/me') ? ME
      : path.endsWith('/dashboard') ? DASHBOARD
      : path.endsWith('/profile') ? { firstName: 'Priyadarshini', lastName: 'Venkataraman', email: ME.email, phone: '' }
      : SECTIONS[path.replace('/v1/portal', '')] ?? [];
    return route.fulfill({ status: 200, headers, json: body });
  });
}
