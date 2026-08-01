// Patient/Client Portal API client. The short-lived portal bearer is held only
// in memory, separately from the staff session. It is never persisted in web
// storage, so a reload requires a fresh magic-link verification.
const API = (import.meta.env.VITE_API_URL as string | undefined) ?? (import.meta.env.PROD ? '' : 'http://localhost:3001');
let portalTokenMemory: string | null = null;

export class PortalApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  constructor(status: number, message: string, code?: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'PortalApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getPortalToken(): string | null { return portalTokenMemory; }
export function setPortalToken(token: string | null) { portalTokenMemory = token; }

async function pf<T>(path: string, init?: RequestInit & { auth?: boolean }): Promise<T> {
  const token = getPortalToken();
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      ...(init?.body != null ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.auth !== false && token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (res.status === 401) { setPortalToken(null); throw new Error('Your session has ended. Please sign in again.'); }
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const details = body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
    const message = typeof details?.message === 'string' ? details.message
      : typeof details?.error === 'string' ? details.error : `Request failed (${res.status})`;
    const code = typeof details?.error === 'string' ? details.error : undefined;
    throw new PortalApiError(res.status, message, code, details);
  }
  return body as T;
}

// ---- types (patient-safe) --------------------------------------------------
export interface PortalDashboard {
  displayName: string; clinicName: string; branchName: string | null;
  cards: Record<string, { state: string; amount?: number; currency?: string; count?: number; service?: string; startsAt?: string; startsAtLocal?: ClinicLocalInstant; branchTimezone?: string; detail?: string }>;
  paymentPolicyAcknowledged: boolean; allowedActions: string[]; deepLinkTargets: Record<string, string>;
}
export interface ClinicLocalInstant { date: string; time: string; dateTime: string; timezone: string; timezoneLabel: string }
export interface PortalAppt {
  id: string; service: string; startsAt: string; endsAt: string; status: string; provider: string | null;
  startsAtLocal: ClinicLocalInstant; endsAtLocal: ClinicLocalInstant; branchTimezone: string; branch: { id: string; name: string };
}
export interface PortalRequest { id: string; service: string | null; requestedDateTime: string | null; status: string; createdAt: string }
export interface PortalBookingProvider { id: string; name: string; specialty: string | null; rating: number; reviewCount: number }
export interface PortalBookingSlot {
  startsAt: string; endsAt: string;
  startsAtLocal: ClinicLocalInstant;
  endsAtLocal: ClinicLocalInstant;
}
export interface PortalBookingSlotsResponse { providerId: string; branchId: string; branchName: string; timezone: string; date: string; slots: PortalBookingSlot[] }
export interface PortalIntake { id: string; status: string; label: string; readinessScore: number; createdAt: string }
export interface PortalIntakeSection {
  sectionType: string;
  status: string;
  prompt: string;
  acknowledgement: { id: string; version: string; text: string } | null;
  data: Record<string, unknown> | null;
  required: boolean;
  configurationError: string | null;
  gapDisposition: string | null;
}
export interface PortalIntakePacket {
  clinicName: string; status: string; expiresAt: string | null; readinessScore: number;
  appointment: { service: string; startsAt: string } | null;
  objectStorageEnabled: boolean; editable: boolean; finalMessage: string | null; sections: PortalIntakeSection[];
}
export interface PortalInsurance {
  id: string; planName: string; memberId: string; groupNumber: string | null; subscriberName: string | null; status: string;
  coverageOrder: number; effectiveFrom: string; effectiveTo: string | null; updatedAt: string;
}
export interface PortalInsuranceMutation {
  planName: string; memberId: string; groupNumber?: string; subscriberName?: string;
  operation: 'add_primary' | 'add_secondary' | 'replace'; coverageOrder: number;
  effectiveFrom?: string; effectiveTo?: string | null; replacePolicyId?: string; expectedUpdatedAt?: string;
}
export interface PortalPayment { id: string; amount: number; currency: string; status: string; reason: string; payLink: string | null; payLinkUnavailable: boolean; dueAt: string | null }
export interface PortalEstimate { id: string; estimatedPatientResponsibility: number; recommendedCollectAmount: number; acknowledged: boolean; createdAt: string; disclaimer: string }
export interface PortalPreferences { sms: boolean; email: boolean; whatsapp: boolean; voice: boolean; marketing: boolean }
export interface PortalDocument {
  id: string; packetId: string; documentType: string; fileName: string | null; mimeType: string | null;
  fileSize: number | null; status: string; recordedAt: string; downloadUrl: null;
}
export interface PortalDocumentsResponse {
  capability: { uploadAvailable: false; downloadAvailable: false; reason: string };
  items: PortalDocument[];
}
export interface PortalResultsResponse { capability: { available: false; reason: string }; items: never[] }
export interface PortalNotification { id: string; channel: string; status: string; title: string; createdAt: string; sentAt: string | null; deliveredAt: string | null }

export const portalClient = {
  requestLink: (clinicSlug: string, email: string) => pf<{ status: string; message: string; devToken?: string; devNote?: string }>('/v1/portal/auth/request-link', { method: 'POST', auth: false, body: JSON.stringify({ clinicSlug, email }) }),
  signup: (clinicSlug: string, email: string) => pf<{ status: string; message: string; devToken?: string; devNote?: string }>('/v1/portal/auth/signup', { method: 'POST', auth: false, body: JSON.stringify({ clinicSlug, email }) }),
  verify: (token: string) => pf<{ token: string; displayName: string }>('/v1/portal/auth/verify', { method: 'POST', auth: false, body: JSON.stringify({ token }) }),
  me: () => pf<{ displayName: string; email: string | null; clinicName: string }>('/v1/portal/auth/me'),
  logout: async () => {
    try { return await pf<{ loggedOut: boolean }>('/v1/portal/auth/logout', { method: 'POST' }); }
    finally { setPortalToken(null); }
  },

  dashboard: () => pf<PortalDashboard>('/v1/portal/dashboard'),
  appointments: () => pf<{ upcoming: PortalAppt[]; past: PortalAppt[] }>('/v1/portal/appointments'),
  cancelAppointment: (id: string, reason?: string) => pf<{ id: string; status: string; deduped?: boolean; deposit?: { needsManualRefund: boolean } }>(`/v1/portal/appointments/${id}/cancel`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) }),
  rescheduleAppointment: (id: string, body: { localDate: string; localTime: string; timezone: string; durationMin?: number }) => pf<PortalAppt | { status: 'PENDING_REVIEW'; reviewRequest: { id: string; status: string; deduped: boolean }; message: string }>(`/v1/portal/appointments/${id}/reschedule`, { method: 'POST', body: JSON.stringify(body) }),
  bookingProviders: () => pf<PortalBookingProvider[]>('/v1/portal/booking/providers'),
  bookingSlots: (providerId: string, date: string) => pf<PortalBookingSlotsResponse>(`/v1/portal/booking/providers/${providerId}/slots?date=${encodeURIComponent(date)}`),
  bookSlot: (providerId: string, body: { localDate: string; localTime: string; timezone: string; durationMin?: number; reason: string; channel?: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'CALL' | 'VIDEO' }) =>
    pf<PortalAppt>(`/v1/portal/booking/providers/${providerId}/book`, { method: 'POST', body: JSON.stringify(body) }),
  requests: () => pf<PortalRequest[]>('/v1/portal/appointment-requests'),
  createRequest: (body: { service: string; requestedDateTime?: string; notes?: string }) => pf<{ id: string; status: string; deduped: boolean }>('/v1/portal/appointment-requests', { method: 'POST', body: JSON.stringify(body) }),
  intake: () => pf<PortalIntake[]>('/v1/portal/intake'),
  intakePacket: (packetId: string) => pf<PortalIntakePacket>(`/v1/portal/intake/${packetId}`),
  submitIntakeSection: (packetId: string, sectionType: string, data: Record<string, unknown>) => pf<PortalIntakePacket>(`/v1/portal/intake/${packetId}/sections`, { method: 'POST', body: JSON.stringify({ sectionType, data }) }),
  submitIntakePacket: (packetId: string) => pf<{ alreadySubmitted?: boolean }>(`/v1/portal/intake/${packetId}/submit`, { method: 'POST' }),
  documents: () => pf<PortalDocumentsResponse>('/v1/portal/documents'),
  results: () => pf<PortalResultsResponse>('/v1/portal/results'),
  notifications: () => pf<PortalNotification[]>('/v1/portal/notifications'),
  insurance: () => pf<PortalInsurance[]>('/v1/portal/insurance'),
  saveInsurance: (body: PortalInsuranceMutation) => pf<{ id: string; status: string }>('/v1/portal/insurance', { method: 'POST', body: JSON.stringify(body) }),
  payments: () => pf<PortalPayment[]>('/v1/portal/payments'),
  estimates: () => pf<PortalEstimate[]>('/v1/portal/estimates'),
  acknowledgeEstimate: (id: string) => pf<{ acknowledged: boolean }>(`/v1/portal/estimates/${id}/acknowledge`, { method: 'POST' }),
  acknowledgePaymentPolicy: () => pf<{ acknowledged: boolean }>('/v1/portal/payment-policy/acknowledge', { method: 'POST' }),
  profile: () => pf<{ firstName: string; lastName: string; email: string; phone: string; updatedAt: string }>('/v1/portal/profile'),
  saveProfile: (body: { email?: string; phone?: string; expectedUpdatedAt: string }) => pf<{ ok: boolean }>('/v1/portal/profile', { method: 'PATCH', body: JSON.stringify(body) }),
  preferences: () => pf<PortalPreferences>('/v1/portal/preferences'),
  savePreferences: (body: Partial<PortalPreferences> & { expected?: Partial<PortalPreferences> }) => pf<{ ok: boolean; deduped: boolean }>('/v1/portal/preferences', { method: 'PATCH', body: JSON.stringify(body) }),
  consents: () => pf<Array<{ purpose: string; granted: boolean; at: string }>>('/v1/portal/consents'),
};

// Patient-safe state → label + tone (no color-only).
export const STATE_META: Record<string, { label: string; badge: string }> = {
  action_required: { label: 'Action required', badge: 'badge-amber' },
  pending_review: { label: 'Pending review', badge: 'badge-blue' },
  scheduled: { label: 'Scheduled', badge: 'badge-blue' },
  completed: { label: 'Up to date', badge: 'badge-emerald' },
  needs_update: { label: 'Needs update', badge: 'badge-amber' },
  payment_required: { label: 'Payment due', badge: 'badge-red' },
  unavailable: { label: 'Not available', badge: 'badge-blue' },
  on_file: { label: 'On file', badge: 'badge-emerald' },
  verified_recently: { label: 'Verified recently', badge: 'badge-emerald' },
  unable_to_verify: { label: 'Clinic review needed', badge: 'badge-amber' },
  expired: { label: 'Expired', badge: 'badge-red' },
};
