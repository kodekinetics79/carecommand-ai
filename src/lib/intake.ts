import { apiRequest } from './api';

// --- Types -----------------------------------------------------------------

export interface IntakePacket {
  intakePacketId: string;
  appointmentId: string | null;
  appointmentRequestId: string | null;
  patientId: string | null;
  leadId: string | null;
  status: string;
  source: string;
  readinessScore: number;
  revision: number;
  reopenedFromPacketId: string | null;
  updatedAt: string;
  submittedAt: string | null;
  reviewedAt: string | null;
  tokenExpiresAt: string | null;
  createdAt: string;
  sections: Array<{ sectionType: string; status: string }>;
  unresolvedRequiredSections: string[];
  approvalRequiresOverride: boolean;
  secureLinkReissueRequired: boolean;
  publicStatusLinkLost: boolean;
  allowedActions: string[];
  deepLinkTarget: string;
  setupRequired: boolean;
  created?: boolean;
  publicToken?: string | null;
  publicUrl?: string | null;
}

export interface IntakePacketDetail extends IntakePacket {
  documents: Array<{ documentType: string; status: string; fileName: string | null }>;
  consentRecords: Array<{ consentType: string; status: string; acceptedAt: string | null }>;
}

export interface PublicIntakeSection {
  sectionType: string;
  status: string;
  prompt: string;
  acknowledgement: { id: string; version: string; text: string } | null;
  /** Canonical, patient-safe values previously saved for this section. */
  data: Record<string, unknown> | null;
  required: boolean;
  configurationError: string | null;
  gapDisposition: string | null;
}

export interface PublicIntakeView {
  clinicName?: string;
  status: string;
  expiresAt?: string | null;
  readinessScore?: number;
  appointment?: { service: string; startsAt: string } | null;
  objectStorageEnabled?: boolean;
  editable: boolean;
  finalMessage: string | null;
  sections?: PublicIntakeSection[];
}

export type IntakeReviewAction = 'approve' | 'needs_review' | 'reject';
export type IntakeReviewOverrideReasonCode = 'clinical_judgment' | 'patient_unable' | 'not_applicable' | 'operational_exception';
export type IntakeGapDisposition = 'waived_by_staff' | 'deferred_to_visit' | 'not_applicable';

/**
 * Structured staff decision evidence. The server remains authoritative and
 * must persist/audit this object; the UI never treats a local selection as an
 * approval receipt.
 */
export interface IntakeReviewOverride {
  reasonCode: IntakeReviewOverrideReasonCode;
  reason: string;
  gaps: Array<{ sectionType: string; disposition: IntakeGapDisposition; reason: string }>;
}

export const INTAKE_STATUS_META: Record<string, { label: string; badge: string }> = {
  draft: { label: 'Draft', badge: 'badge-blue' },
  sent: { label: 'Sent', badge: 'badge-violet' },
  in_progress: { label: 'In progress', badge: 'badge-amber' },
  submitted: { label: 'Submitted', badge: 'badge-blue' },
  needs_review: { label: 'Needs review', badge: 'badge-amber' },
  approved: { label: 'Approved', badge: 'badge-emerald' },
  rejected: { label: 'Rejected', badge: 'badge-red' },
  expired: { label: 'Expired', badge: 'badge-red' },
  cancelled: { label: 'Cancelled', badge: 'badge-red' },
};

export const SECTION_LABEL: Record<string, string> = {
  demographics: 'Demographics', communication_consent: 'Communication consent', insurance: 'Insurance',
  insurance_card: 'Insurance card', photo_id: 'Photo ID', payment_policy: 'Payment policy',
  estimate_acknowledgement: 'Estimate acknowledgement', consent_forms: 'Consent forms',
  pre_visit_checklist: 'Pre-visit checklist', custom: 'Additional',
};

const base = '/v1/intake';

export const intakeApi = {
  createPacket: (body: { appointmentId?: string; appointmentRequestId?: string; patientId?: string; leadId?: string; source?: string; force?: boolean }) =>
    apiRequest<IntakePacket>(`${base}/packets`, { method: 'POST', body: JSON.stringify(body) }),
  listPackets: (status?: string) => apiRequest<IntakePacket[]>(`${base}/packets${status ? `?status=${status}` : ''}`),
  queue: () => apiRequest<IntakePacket[]>(`${base}/queue`),
  getPacket: (id: string) => apiRequest<IntakePacketDetail>(`${base}/packets/${id}`),
  review: (id: string, action: IntakeReviewAction, expectedUpdatedAt: string, override?: IntakeReviewOverride) => apiRequest<IntakePacket>(`${base}/packets/${id}/review`, { method: 'PATCH', body: JSON.stringify({ action, expectedUpdatedAt, ...(override ? { override } : {}) }) }),
  reopen: (id: string) => apiRequest<IntakePacket>(`${base}/packets/${id}/reopen`, { method: 'POST' }),
  resend: (id: string) => apiRequest<{ resent: boolean; publicToken: string; publicUrl: string }>(`${base}/packets/${id}/resend`, { method: 'POST' }),
  forAppointment: (appointmentId: string) => apiRequest<IntakePacket | { exists: false }>(`${base}/appointment/${appointmentId}`),

  // Public (token) — no auth.
  publicGet: (token: string) => apiRequest<PublicIntakeView>(`${base}/public/${token}`),
  publicSubmitSection: (token: string, sectionType: string, data: Record<string, unknown>) =>
    apiRequest<PublicIntakeView>(`${base}/public/${token}/sections`, { method: 'POST', body: JSON.stringify({ sectionType, data }) }),
  publicSubmit: (token: string) => apiRequest<{ submitted: boolean; status: string; alreadySubmitted: boolean; message: string }>(`${base}/public/${token}/submit`, { method: 'POST' }),
};
