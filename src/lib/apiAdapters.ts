import type { Appointment, Campaign, Doctor, Integration, InventoryItem, LabOrder, Lead, Opportunity, Patient, RevenueData, RevenueLeak, Review } from '../types';

export interface ApiPatient {
  id: string;
  branchId: string;
  firstName: string;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  dateOfBirth?: string | null;
  lifecycleStage: 'NEW' | 'ACTIVE' | 'AT_RISK' | 'INACTIVE' | 'LOST' | 'RETAINED';
  churnRisk: number;
  lifetimeValue: string;
  outstandingBalance: string;
  tags: string[];
  lastVisitAt?: string | null;
  nextVisitAt?: string | null;
  updatedAt: string;
  appointments?: ApiAppointment[];
  consentEvents?: Array<{ purpose: 'SMS' | 'WHATSAPP' | 'EMAIL' | 'MARKETING'; granted: boolean; occurredAt?: string; source?: string }>;
  _count?: { appointments?: number };
  patientInsurancePolicies?: Array<{
    id: string;
    payerId?: string | null;
    memberId: string;
    groupNumber?: string | null;
    payer?: { name: string } | null;
    verificationStatus: string;
    verifiedAt?: string | null;
    active: boolean;
  }>;
  eligibilityVerifications?: Array<{
    id: string;
    appointmentId?: string | null;
    payerId?: string | null;
    payer?: { name: string } | null;
    policy?: { memberId: string; groupNumber?: string | null } | null;
    coverageStatus: string;
    coverageActive: boolean;
    planName: string;
    copay: string | number | null;
    deductibleRemaining: string | number | null;
    coinsurance: string | number | null;
    eligibilityMessage: string;
    payerReference?: string | null;
    checkedAt: string;
    reviewedAt?: string | null;
    reviewedBy?: string | null;
    source?: string | null;
    expiresAt?: string | null;
    expired?: boolean;
    providerMode: string;
    priorAuthRequired?: boolean | null;
    recommendedAction?: string;
    riskLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
    revenueAtRisk?: number | null;
  }>;
  priorAuthorizations?: Array<{ id: string; status: string; serviceName: string; notes?: string | null; dueAt?: string | null; payer?: { name: string } | null }>;
}

export interface ApiInventoryItem {
  id: string;
  branchId: string;
  name: string;
  category: string;
  currentStock: number;
  unit: string;
  reorderLevel: number;
  expiryDate?: string | null;
  unitCost: string;
  usagePerWeek: number;
  supplier: string;
}

export interface ApiCampaign {
  id: string;
  name: string;
  goal: string;
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'SCHEDULED';
  channels: Array<'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'CALL' | 'VIDEO'>;
  audienceSize: number;
  sent: number;
  opened: number;
  responded: number;
  booked: number;
  revenue: string;
  startsAt?: string | null;
  endsAt?: string | null;
  aiGenerated: boolean;
}

export interface ApiIntegration {
  id: string;
  key: string;
  name: string;
  category: string;
  status: 'CONNECTED' | 'DISCONNECTED' | 'ERROR' | 'COMING_SOON';
  config?: { icon?: string; description?: string } | null;
  lastSyncAt?: string | null;
}

export interface ApiProviderProfile {
  id: string;
  branchId: string;
  specialty: string;
  utilization: number | null;
  appointmentsToday: number;
  appointmentsThisMonth: number;
  rating: string | null;
  reviewCount: number | null;
  scheduledValueThisMonth: string | null;
  repeatVisitRate: number | null;
  followUpRate: number | null;
  branch: { name: string; timezone?: string };
  user: { displayName: string };
  metrics: { asOf: string; timezone: string | null; attribution?: 'appointment_branch' };
  appointmentBranchBreakdown?: Array<{
    branchId: string; branchName: string; timezone: string; localDate: string;
    appointmentsToday: number; appointmentsThisMonth: number; scheduledValueThisMonth: string | null;
  }>;
}

export interface ApiAppointment {
  id: string;
  branchId: string;
  patientId: string;
  patientName?: string | null;
  providerRef?: string | null;
  service: string;
  startsAt: string;
  status: 'CONFIRMED' | 'RISKY' | 'ARRIVED' | 'NO_SHOW' | 'CANCELED' | 'COMPLETED' | 'WAITLIST';
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'CALL' | 'VIDEO';
  value: string;
  noShowRisk: number;
  notes?: string | null;
  branchTimezone?: string;
  branch?: { id: string; name: string; timezone: string };
  startsAtLocal?: { date: string; time: string; dateTime: string; timezone: string; timezoneLabel: string };
  endsAtLocal?: { date: string; time: string; dateTime: string; timezone: string; timezoneLabel: string };
}

export interface ApiLead {
  id: string;
  name: string;
  phone?: string | null;
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'CALL' | 'VIDEO';
  service: string;
  stage: Lead['stage'];
  source: string;
  createdAt: string;
  estimatedValue: string;
}

export interface ApiReview {
  id: string;
  patientId?: string | null;
  branchId?: string | null;
  rating: number;
  text: string;
  platform: string;
  createdAt: string;
  updatedAt: string;
  responded: boolean;
  aiDraftResponse?: string | null;
  responseStatus?: 'unresponded' | 'draft_recorded' | 'external_response_attested' | 'reconciliation_required';
  responseText?: string | null;
  responseEvidenceReference?: string | null;
  responseRecordedAt?: string | null;
  needsReconciliation?: boolean;
  sentiment: string;
}

export interface ApiPartnerReport {
  id: string;
  patientId?: string | null;
  branchId: string;
  providerRef?: string | null;
  reportType: string;
  partner: string;
  orderedAt: string;
  reviewedAt?: string | null;
  updatedAt: string;
  status: string;
  urgency: string;
  summary?: string | null;
  reviewedByUser?: { displayName: string } | null;
  branch?: { name: string; timezone: string } | null;
  patient?: { firstName: string; lastName: string } | null;
  reviewEligible?: boolean;
}

export interface ApiStaffTask {
  id: string;
  title: string;
  branchId?: string | null;
  priority: string;
  dueAt?: string | null;
  status: 'OPEN' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELED';
  branch?: { name: string } | null;
  assignedTo?: { displayName: string } | null;
}

export interface ApiStaffProfile {
  id: string;
  branchId: string;
  roleTitle: string;
  responseTime: string;
  missedCalls: number;
  followUpRate: number;
  bookingConversionRate: number;
  tasksCompleted: number;
  tasksPending: number;
  patientFeedbackScore: string;
  branch: { name: string };
  user: { displayName: string };
}

export interface ApiRevenueSnapshot {
  id: string;
  period: string;
  revenue: string;
  recovered: string;
  lost: string;
  campaigns: string;
}

export interface ApiRevenueLeak {
  id: string;
  branchId: string;
  category: string;
  source: string;
  evidence: string;
  estimatedValue: string;
  confidence: number;
  status: string;
  workflowStatus: string;
  suggestedAction: string;
  createdAt: string;
  branch: { name: string };
  ownerUser?: { displayName: string } | null;
  patient?: { firstName: string; lastName: string } | null;
}

export interface ApiOpportunity {
  id: string;
  branchId: string;
  title: string;
  source: string;
  category: string;
  trigger: string;
  automationSteps: { steps?: string[] } | string[] | string;
  expectedRevenue: string;
  actualRevenue: string;
  roi: string;
  confidence: number;
  effortLevel: string;
  urgency: string;
  status: string;
  ownerApprovalRequired: boolean;
  recommendedAction: string;
  createdAt: string;
  branch: { name: string };
  ownerUser?: { displayName: string } | null;
  patient?: { firstName: string; lastName: string } | null;
}

export interface ApiConversation {
  id: string;
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'CALL' | 'VIDEO';
  status: string;
  intent?: string | null;
  latestMessage: string;
  lastAgentMessage?: string | null;
  lastAgentMessageAt?: string | null;
  estimatedValue: string;
  aiHandled: boolean;
  createdAt: string;
  updatedAt: string;
  patient?: { firstName: string; lastName: string } | null;
  branch?: { name: string } | null;
}

const lifecycleMap = {
  NEW: 'new',
  ACTIVE: 'active',
  AT_RISK: 'at-risk',
  INACTIVE: 'inactive',
  LOST: 'lost',
  RETAINED: 'retained',
} as const;

export function mapPatient(row: ApiPatient): Patient {
  const latestConsent = new Map<string, { granted: boolean; occurredAt: string | null; source: string | null }>();
  row.consentEvents?.forEach(event => {
    if (!latestConsent.has(event.purpose)) latestConsent.set(event.purpose, {
      granted: event.granted,
      occurredAt: event.occurredAt ?? null,
      source: event.source ?? null,
    });
  });
  const fact = (purpose: 'SMS' | 'WHATSAPP' | 'EMAIL' | 'MARKETING') => latestConsent.get(purpose)
    ?? { granted: null, occurredAt: null, source: null };
  return {
    id: row.id,
    name: `${row.firstName} ${row.lastName}`,
    age: row.dateOfBirth ? Math.max(0, Math.floor((Date.now() - new Date(row.dateOfBirth).getTime()) / 31_556_952_000)) : null,
    gender: null,
    branchId: row.branchId,
    assignedDoctorId: null,
    lastVisit: row.lastVisitAt ?? null,
    nextVisit: row.nextVisitAt ?? undefined,
    lifecycleStage: lifecycleMap[row.lifecycleStage],
    churnRisk: row.churnRisk,
    lifetimeValue: Number(row.lifetimeValue),
    consentStatus: {
      sms: fact('SMS').granted ?? false,
      whatsapp: fact('WHATSAPP').granted ?? false,
      email: fact('EMAIL').granted ?? false,
      marketing: fact('MARKETING').granted ?? false,
    },
    consentFacts: { sms: fact('SMS'), whatsapp: fact('WHATSAPP'), email: fact('EMAIL'), marketing: fact('MARKETING') },
    tags: row.tags,
    phone: row.phone ?? '',
    email: row.email ?? '',
    visitCount: row._count?.appointments ?? row.appointments?.length ?? 0,
    outstandingBalance: Number(row.outstandingBalance),
    updatedAt: row.updatedAt,
  };
}

export function mapInventoryItem(row: ApiInventoryItem): InventoryItem {
  const expiring = row.expiryDate && new Date(row.expiryDate) < new Date(Date.now() + 30 * 86400000);
  const status = row.currentStock === 0 ? 'critical' : row.currentStock <= row.reorderLevel ? 'low' : expiring ? 'expiring' : 'ok';
  return {
    ...row,
    expiryDate: row.expiryDate?.slice(0, 10),
    unitCost: Number(row.unitCost),
    status,
  };
}

export function mapCampaign(row: ApiCampaign): Campaign {
  return {
    ...row,
    status: row.status.toLowerCase() as Campaign['status'],
    channels: row.channels.map(channel => channel.toLowerCase() as Campaign['channels'][number]),
    revenue: Number(row.revenue),
    startDate: row.startsAt ?? new Date().toISOString(),
    endDate: row.endsAt ?? undefined,
  };
}

export function mapIntegration(row: ApiIntegration): Integration {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    status: row.status.toLowerCase().replace('_', '-') as Integration['status'],
    icon: row.config?.icon ?? 'Cloud',
    description: row.config?.description ?? `${row.name} operational integration.`,
    lastSync: row.lastSyncAt ? new Date(row.lastSyncAt).toLocaleString() : undefined,
  };
}

export function mapProviderProfile(row: ApiProviderProfile): Doctor {
  return {
    id: row.id,
    name: row.user.displayName,
    specialty: row.specialty,
    branchId: row.branchId,
    utilization: row.utilization,
    appointmentsToday: row.appointmentsToday,
    appointmentsThisMonth: row.appointmentsThisMonth,
    rating: row.rating === null ? null : Number(row.rating),
    reviewCount: row.reviewCount,
    scheduledValueThisMonth: row.scheduledValueThisMonth === null ? null : Number(row.scheduledValueThisMonth),
    repeatVisitRate: row.repeatVisitRate,
    followUpRate: row.followUpRate,
    branchName: row.branch.name,
    metricsAsOf: row.metrics.asOf,
    metricsTimezone: row.metrics.timezone,
  };
}

export function mapAppointment(row: ApiAppointment): Appointment {
  const localDate = row.startsAtLocal?.date ?? row.startsAt.slice(0, 10);
  const localTime = row.startsAtLocal?.time ?? row.startsAt.slice(11, 16);
  return {
    id: row.id,
    patientId: row.patientId,
    // Real patient name from the API (list/detail now include it); fall back only
    // when a row genuinely lacks a linked patient name.
    patientName: row.patientName?.trim() || 'Unknown patient',
    doctorId: row.providerRef ?? '',
    doctorName: row.providerRef ?? 'Assigned provider',
    branchId: row.branchId,
    service: row.service,
    date: localDate,
    time: localTime,
    timezone: row.startsAtLocal?.timezone ?? row.branchTimezone ?? 'UTC',
    timezoneLabel: row.startsAtLocal?.timezoneLabel ?? row.branchTimezone ?? 'UTC',
    startsAt: row.startsAt,
    status: row.status.toLowerCase().replace('_', '-') as Appointment['status'],
    noShowRisk: row.noShowRisk,
    channel: row.channel.toLowerCase() as Appointment['channel'],
    value: Number(row.value),
    notes: row.notes ?? undefined,
  };
}

export function mapLead(row: ApiLead): Lead {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone ?? '',
    channel: row.channel.toLowerCase() as Lead['channel'],
    service: row.service,
    stage: row.stage,
    source: row.source,
    createdAt: row.createdAt,
    branchId: '',
    estimatedValue: Number(row.estimatedValue),
  };
}

export function mapReview(row: ApiReview): Review {
  return {
    id: row.id,
    patientName: 'Reviewer identity unavailable',
    branchId: row.branchId ?? '',
    rating: row.rating,
    text: row.text,
    platform: row.platform.trim() || 'source unavailable',
    date: row.createdAt.slice(0, 10),
    responded: row.responded,
    aiDraftResponse: row.aiDraftResponse ?? undefined,
    responseStatus: row.responseStatus ?? (row.responded ? 'reconciliation_required' : 'unresponded'),
    responseText: row.responseText ?? null,
    responseEvidenceReference: row.responseEvidenceReference ?? null,
    responseRecordedAt: row.responseRecordedAt ?? null,
    needsReconciliation: row.needsReconciliation === true || row.responseStatus === 'reconciliation_required',
    updatedAt: row.updatedAt,
    sentiment: ['positive', 'neutral', 'negative'].includes(row.sentiment) ? row.sentiment as Review['sentiment'] : 'neutral',
  };
}

export function mapPartnerReport(row: ApiPartnerReport): LabOrder {
  return {
    id: row.id,
    patientId: row.patientId ?? '',
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : null,
    doctorId: row.providerRef ?? '',
    doctorName: row.providerRef ?? null,
    branchId: row.branchId,
    branchName: row.branch?.name ?? null,
    testName: row.reportType,
    orderedAt: row.orderedAt,
    status: ['legacy-quarantined', 'ordered', 'sample-collected', 'pending-result', 'result-received', 'doctor-reviewed'].includes(row.status) ? row.status as LabOrder['status'] : 'unknown',
    lab: row.partner,
    urgency: ['routine', 'urgent', 'stat'].includes(row.urgency) ? row.urgency as LabOrder['urgency'] : 'unknown',
    resultSummary: row.summary ?? undefined,
    reviewedAt: row.reviewedAt ?? undefined,
    reviewedBy: row.reviewedByUser?.displayName ?? undefined,
    updatedAt: row.updatedAt,
    branchTimezone: row.branch?.timezone ?? 'UTC',
    reviewEligible: row.reviewEligible === true,
  };
}

export function mapStaffTask(row: ApiStaffTask) {
  const dueAt = row.dueAt ? new Date(row.dueAt) : undefined;
  return {
    id: row.id,
    title: row.title,
    branch: row.branch?.name ?? (row.branchId ? 'Live branch' : 'All'),
    priority: row.priority,
    due: dueAt && dueAt < new Date() ? 'Overdue' : dueAt ? dueAt.toLocaleString() : 'Unscheduled',
    assignee: row.assignedTo?.displayName ?? 'Unassigned',
    status: row.status.toLowerCase() as 'open' | 'in-progress' | 'completed' | 'canceled',
  };
}

export function mapStaffProfile(row: ApiStaffProfile) {
  return {
    id: row.id,
    name: row.user.displayName,
    role: row.roleTitle,
    branchId: row.branchId,
    branch: row.branch.name,
    responseTime: Number(row.responseTime),
    missedCalls: row.missedCalls,
    followUpRate: row.followUpRate,
    bookingConversionRate: row.bookingConversionRate,
    tasksCompleted: row.tasksCompleted,
    tasksPending: row.tasksPending,
    patientFeedbackScore: Number(row.patientFeedbackScore),
  };
}

export function mapRevenueSnapshot(row: ApiRevenueSnapshot): RevenueData & { id: string } {
  return {
    id: row.id,
    month: new Date(row.period).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }),
    periodTs: new Date(row.period).getTime(),
    revenue: Number(row.revenue),
    recovered: Number(row.recovered),
    lost: Number(row.lost),
    campaigns: Number(row.campaigns),
  };
}

export function mapRevenueLeak(row: ApiRevenueLeak): RevenueLeak {
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    category: row.category,
    source: row.source,
    evidence: row.evidence,
    estimatedValue: Number(row.estimatedValue),
    confidence: row.confidence,
    status: row.status,
    workflowStatus: row.workflowStatus,
    suggestedAction: row.suggestedAction,
    ownerName: row.ownerUser?.displayName,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : undefined,
    createdAt: row.createdAt,
  };
}

export function mapOpportunity(row: ApiOpportunity): Opportunity {
  let steps: string[] = [];
  if (Array.isArray(row.automationSteps)) {
    steps = row.automationSteps;
  } else if (row.automationSteps && typeof row.automationSteps === 'object' && 'steps' in row.automationSteps && Array.isArray(row.automationSteps.steps)) {
    steps = row.automationSteps.steps;
  }
  return {
    id: row.id,
    branchId: row.branchId,
    branchName: row.branch.name,
    title: row.title,
    source: row.source,
    category: row.category,
    trigger: row.trigger,
    automationSteps: steps,
    expectedRevenue: Number(row.expectedRevenue),
    actualRevenue: Number(row.actualRevenue),
    roi: Number(row.roi),
    confidence: row.confidence,
    effortLevel: row.effortLevel,
    urgency: row.urgency,
    status: row.status,
    ownerApprovalRequired: row.ownerApprovalRequired,
    recommendedAction: row.recommendedAction,
    ownerName: row.ownerUser?.displayName,
    patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : undefined,
    createdAt: row.createdAt,
  };
}

export interface ApiTelehealthSession {
  id: string;
  patientName: string;
  service: string;
  startsAt: string;
  status: 'CONFIRMED' | 'RISKY' | 'ARRIVED' | 'NO_SHOW' | 'CANCELED' | 'COMPLETED' | 'WAITLIST';
  startsAtLocal: { date: string; time: string; timezone: string; timezoneLabel: string };
  provider: string | null;
  providerSource: 'provider_profile' | 'recorded_label' | 'unassigned';
  branchName: string;
  value: string | null;
  noShowRisk: number;
  intakeComplete: boolean;
  intakeStatus: string;
  capabilities: { videoSession: boolean; waitingRoom: boolean; sessionNotes: boolean; reason: string };
}

export interface TelehealthSession {
  id: string;
  patient: string;
  initials: string;
  service: string;
  date: string;
  time: string;
  status: ApiTelehealthSession['status'];
  provider: string | null;
  value: number | null;
  intakeComplete: boolean;
  intakeStatus: string;
  timezoneLabel: string;
  capabilities: ApiTelehealthSession['capabilities'];
}

export function mapTelehealthSession(row: ApiTelehealthSession): TelehealthSession {
  const initials = row.patientName.split(' ').map(part => part[0]).slice(0, 2).join('').toUpperCase();
  return {
    id: row.id,
    patient: row.patientName,
    initials,
    service: row.service,
    date: row.startsAtLocal.date,
    time: row.startsAtLocal.time,
    status: row.status,
    provider: row.provider,
    value: row.value == null ? null : Number(row.value),
    intakeComplete: row.intakeComplete,
    intakeStatus: row.intakeStatus,
    timezoneLabel: row.startsAtLocal.timezoneLabel,
    capabilities: row.capabilities,
  };
}

export interface ApiAuditEvent {
  id: string;
  action: string;
  resource: string;
  resourceId?: string | null;
  actor: string;
  occurredAt: string;
  metadata?: unknown;
}

export interface AuditLogEntry {
  id: string;
  event: string;
  user: string;
  date: string;
  type: string;
}

const auditTypeMap: Record<string, string> = {
  'patient.consent.recorded': 'consent',
  'patient.consent.revoked': 'optout',
  'conversation.replied': 'access',
  'partnerReport.reviewed': 'approval',
};

export function mapAuditEvent(row: ApiAuditEvent): AuditLogEntry {
  const type = auditTypeMap[row.action]
    ?? (row.action.includes('consent') ? 'consent'
      : row.action.includes('created') ? 'change'
      : row.action.includes('approv') ? 'approval'
      : 'access');
  return {
    id: row.id,
    event: row.action.replace(/[._]/g, ' ').replace(/^\w/, char => char.toUpperCase()),
    user: row.actor,
    date: new Date(row.occurredAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    type,
  };
}

export interface ApiConsentSummary {
  totalPatients: number;
  channels: Array<{ purpose: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'MARKETING'; opted: number; total: number; pct: number }>;
}

export function mapConversation(row: ApiConversation) {
  return {
    id: row.id,
    name: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : row.branch?.name ?? 'Anonymous caller',
    channel: row.channel.toLowerCase(),
    message: row.latestMessage,
    time: new Date(row.updatedAt).toLocaleString(),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    status: row.status,
    aiHandled: row.aiHandled,
    intent: row.intent ?? 'General enquiry',
    lastAgentMessage: row.lastAgentMessage ?? undefined,
    lastAgentMessageAt: row.lastAgentMessageAt ?? undefined,
    suggestedSlot: null,
    value: `$${Number(row.estimatedValue).toLocaleString()}`,
  };
}
