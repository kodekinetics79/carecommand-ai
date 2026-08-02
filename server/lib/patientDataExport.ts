import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client';
import type { TenantTxClient } from './tenantContext';

export const PATIENT_DATA_EXPORT_SCHEMA_VERSION = '2026-08-01.5';
export const PATIENT_DATA_EXPORT_CHUNK_SIZE = 250;
export const PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN = 2_000;
export const PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS = 20_000;
export const PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES = 8 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

export interface PatientDataExportDomainManifest {
  key: string;
  status: 'complete' | 'unavailable';
  total: number | null;
  exported: number;
  truncated: false;
  unavailable: boolean;
  redactedValues: number;
  unavailableReason?: string;
}

export interface PatientDataExportBlocked {
  kind: 'blocked';
  exportType: 'patient_data_access';
  schemaVersion: typeof PATIENT_DATA_EXPORT_SCHEMA_VERSION;
  code: 'patient_export_requires_secure_async_delivery' | 'patient_export_attribution_conflict';
  message: string;
  domain: string;
  observedAtLeast: number;
  maximumInlineRecordsPerDomain: number;
  maximumInlineTotalRecords: number;
  maximumInlineSerializedBytes: number;
  observedBytes?: number;
  storageAvailable: false;
  deliveryAvailable: false;
}

export interface PatientDataExportBuildInput {
  tenantId: string;
  branchId?: string;
  patientId: string;
  actorUserId: string;
  requestId?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface PatientDataExportHooks {
  /** Internal deterministic concurrency probe; never populated by an HTTP request. */
  afterDomain?: (domain: string) => Promise<void>;
}

export interface PatientDataExportDomainDefinition<T extends JsonRecord = JsonRecord> {
  key: string;
  fetch: (cursor: string | undefined, take: number) => Promise<T[]>;
  cursor: (row: T) => string;
}

function blockedInlineExport(
  domain: string,
  observedAtLeast: number,
  options: { code?: PatientDataExportBlocked['code']; observedBytes?: number } = {},
): PatientDataExportBlocked {
  const code = options.code ?? 'patient_export_requires_secure_async_delivery';
  return {
    kind: 'blocked',
    exportType: 'patient_data_access',
    schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
    code,
    message: code === 'patient_export_attribution_conflict'
      ? 'The export was not generated because independently linked records disagree about patient ownership. Correct the attribution under supervised review; no partial export was returned.'
      : 'The inline export was not generated because a row, aggregate, or serialized-size safety limit was exceeded. Configure an approved encrypted artifact store and authenticated delivery workflow; no partial export was returned.',
    domain,
    observedAtLeast,
    maximumInlineRecordsPerDomain: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN,
    maximumInlineTotalRecords: PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS,
    maximumInlineSerializedBytes: PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES,
    ...(options.observedBytes === undefined ? {} : { observedBytes: options.observedBytes }),
    storageAvailable: false,
    deliveryAvailable: false,
  };
}

const SECURITY_KEYS = new Set([
  'authorization', 'cookie', 'correlationnoncehash', 'credential', 'credentials',
  'destinationhash', 'encryptedconfig', 'idempotencykey', 'ipaddress', 'ipaddresshash',
  'password', 'passwordhash', 'paymenturl', 'publictoken', 'publictokenhash',
  'rawpayload', 'rawresponse', 'recordingurl', 'requestid', 'secret',
  'signature', 'storagekey', 'token', 'tokenhash', 'useragent', 'useragenthash',
]);

function isSecurityKey(key: string): boolean {
  const normalized = key.replace(/[_-]/g, '').toLowerCase();
  return SECURITY_KEYS.has(normalized)
    || normalized.endsWith('apikey')
    || normalized.endsWith('accesstoken')
    || normalized.endsWith('refreshtoken')
    || normalized.endsWith('clientsecret');
}

function redactInternalSecurityMetadata(value: unknown): { value: unknown; redactedValues: number } {
  if (value instanceof Date) return { value: value.toISOString(), redactedValues: 0 };
  if (Array.isArray(value)) {
    let redactedValues = 0;
    const rows = value.map(item => {
      const redacted = redactInternalSecurityMetadata(item);
      redactedValues += redacted.redactedValues;
      return redacted.value;
    });
    return { value: rows, redactedValues };
  }
  if (value && typeof value === 'object') {
    let redactedValues = 0;
    const output: JsonRecord = {};
    for (const [key, item] of Object.entries(value)) {
      if (isSecurityKey(key)) {
        output[key] = '[REDACTED_INTERNAL_SECURITY_METADATA]';
        redactedValues += 1;
        continue;
      }
      const redacted = redactInternalSecurityMetadata(item);
      output[key] = redacted.value;
      redactedValues += redacted.redactedValues;
    }
    return { value: output, redactedValues };
  }
  return { value, redactedValues: 0 };
}

function stableJson(value: unknown): string {
  const jsonSafe = JSON.parse(JSON.stringify(value)) as unknown;
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item as JsonRecord)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, visit(child)]));
    }
    return item;
  };
  return JSON.stringify(visit(jsonSafe));
}

export function patientExportInlineLimitExceeded(totalRecords: number, serializedBytes: number): boolean {
  return totalRecords > PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS
    || serializedBytes > PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES;
}

export async function collectPatientExportDomain<T extends JsonRecord>(definition: PatientDataExportDomainDefinition<T>): Promise<T[] | PatientDataExportBlocked> {
  const rows: T[] = [];
  let cursor: string | undefined;
  while (true) {
    const remaining = PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 - rows.length;
    const page = await definition.fetch(cursor, Math.min(PATIENT_DATA_EXPORT_CHUNK_SIZE, remaining));
    rows.push(...page);
    if (rows.length > PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN) {
      return blockedInlineExport(definition.key, rows.length);
    }
    if (page.length < Math.min(PATIENT_DATA_EXPORT_CHUNK_SIZE, remaining)) return rows;
    cursor = definition.cursor(page.at(-1)!);
  }
}

const UNAVAILABLE_DOMAINS: Array<{ key: string; reason: string }> = [
  { key: 'receptionistAppointmentRequests', reason: 'Legacy receptionist requests have no stable patient foreign key; matching contact text would risk disclosing another person.' },
  { key: 'receptionistOptOuts', reason: 'Legacy opt-outs are contact-address scoped and have no stable patient foreign key; DNC controls remain preserved.' },
  { key: 'campaignInboundEvents', reason: 'Inbound events retain only hashed destinations/senders and cannot be safely attributed to one patient.' },
  { key: 'campaignDestinationSuppressions', reason: 'Destination suppressions are hash scoped and cannot be safely attributed to one patient; suppression remains preserved.' },
  { key: 'portalAccessRequests', reason: 'Unresolved access requests intentionally have no patient foreign key because zero or multiple records may match.' },
  { key: 'patientPortalTokens', reason: 'Portal authentication tokens are security credentials and are intentionally excluded; account lifecycle metadata is exported separately.' },
  { key: 'deviceProviderSyncLogs', reason: 'Provider sync envelopes have no stable patient foreign key and may contain credentials or data for multiple people.' },
  { key: 'integrationRunLogs', reason: 'Integration summaries have no stable patient foreign key and may aggregate multiple people.' },
  { key: 'intakeDocumentBinaryObjects', reason: 'The repository stores document metadata only. No approved object-storage retrieval and delivery implementation is configured.' },
  { key: 'receptionistRecordingBinaryArtifacts', reason: 'Provider recording URLs are bearer/security metadata and binary retrieval is not implemented. Transcript summaries and lifecycle evidence are exported when linked.' },
  { key: 'receptionistOutboundProviderSubmissions', reason: 'This internal append-only submission marker intentionally has no app-runtime table read privilege; supervised reconciliation uses restricted security-definer functions.' },
  { key: 'staffTasks', reason: 'Staff task metadata has no typed patient foreign key. Generic JSON searching is deliberately forbidden because it can misattribute another person.' },
  { key: 'autopilotApprovals', reason: 'Approval payloads are polymorphic JSON without a typed patient link and can include unrelated subjects or internal decision evidence.' },
  { key: 'sharedDeviceMetadata', reason: 'Clinic devices can be shared by multiple patients. Only patient-attributed readings/enrollments are automatic; shared device history requires review.' },
  { key: 'aiUsageLogs', reason: 'AI usage logs have no enforced patient foreign key; recommendation references alone do not prove that a log contains only this patient.' },
  { key: 'aiEvaluations', reason: 'AI evaluation subject identifiers are polymorphic and have no enforced patient foreign key; automatic attribution could disclose another subject.' },
  { key: 'receptionistCallLogs', reason: 'A call can be independently linked to targets, provider intents, appointments, and requests for different people. Automatic transcript/call attribution is blocked until one enforced subject binding exists.' },
  { key: 'receptionistRecordingConsentEvents', reason: 'Call-scoped recording consent inherits the call log multi-subject ambiguity and requires supervised review.' },
  { key: 'receptionistArtifactLifecycleEvents', reason: 'Call artifact lifecycle evidence inherits the call log multi-subject ambiguity and requires supervised review.' },
  { key: 'receptionistCallLegalHolds', reason: 'Legal-hold metadata inherits the call log multi-subject ambiguity and must remain preserved for supervised review.' },
  { key: 'intakeReopenedFromOnlyRevisions', reason: 'A revision linked only through reopenedFromPacketId is not automatically attributed because the legacy revision relation does not enforce subject agreement.' },
  { key: 'reputationCases', reason: 'Legacy reviewId is an unenforced scalar pointer that can disagree with patientId; automatic attribution is disabled pending an ownership constraint.' },
  { key: 'callDerivedAppointmentRequests', reason: 'Appointment requests with callLogId inherit a call log that may have independent target, provider-intent, appointment, and request subjects. They fail the automatic export closed until one enforced call-subject binding exists.' },
];

function auditData(input: PatientDataExportBuildInput, action: string, metadata: Prisma.InputJsonObject): Prisma.AuditEventCreateInput {
  return {
    tenant: { connect: { id: input.tenantId } },
    actorUser: { connect: { id: input.actorUserId } },
    action,
    resource: 'patient',
    resourceId: input.patientId,
    requestId: input.requestId,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    metadata,
  };
}

export async function buildPatientDataExport(tx: TenantTxClient, input: PatientDataExportBuildInput, hooks: PatientDataExportHooks = {}) {
  const patient = await tx.patient.findFirst({
    where: { id: input.patientId, tenantId: input.tenantId, ...(input.branchId ? { branchId: input.branchId } : {}) },
  });
  if (!patient) return null;
  const exportedPatient = redactInternalSecurityMetadata(patient);
  let boundedWorkRecords = 1;
  let boundedWorkBytes = Buffer.byteLength(stableJson(exportedPatient.value), 'utf8');

  const exportId = randomUUID();
  await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.requested', {
    exportId,
    schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
  }) });

  const snapshotRows = await tx.$queryRaw<Array<{ snapshotAt: Date }>>`SELECT transaction_timestamp() AS "snapshotAt"`;
  const snapshotAt = snapshotRows[0]!.snapshotAt;
  const page = (cursor: string | undefined, take: number) => ({
    orderBy: { id: 'asc' as const },
    take,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const patientWhere = { tenantId: input.tenantId, patientId: input.patientId };
  const branchScope = input.branchId ? { branchId: input.branchId } : {};
  const branchPatientWhere = { ...patientWhere, ...branchScope };
  // Interactive Prisma transactions share one physical PostgreSQL client, so
  // issue each query serially instead of creating concurrent promises on it.
  const appointmentAnchors = await tx.appointment.findMany({ where: branchPatientWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  const leadAnchors = await tx.lead.findMany({ where: patientWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  const readingAnchors = await tx.deviceReading.findMany({ where: branchPatientWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  const oversizedAnchor = [
    ['appointments', appointmentAnchors.length],
    ['leads', leadAnchors.length],
    ['deviceReadings', readingAnchors.length],
  ].find(([, count]) => Number(count) > PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN);
  if (oversizedAnchor) {
    const blocked = blockedInlineExport(String(oversizedAnchor[0]), Number(oversizedAnchor[1]));
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', {
      exportId,
      schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
      reason: blocked.code,
      domain: blocked.domain,
      observedAtLeast: blocked.observedAtLeast,
    }) });
    return blocked;
  }
  const appointmentIds = appointmentAnchors.map(row => row.id);
  const leadIds = leadAnchors.map(row => row.id);
  const readingIds = readingAnchors.map(row => row.id);
  const appointmentRequestOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
      ...(appointmentIds.length ? [{ bookedAppointmentId: { in: appointmentIds } }] : []),
    ],
  } satisfies Prisma.AppointmentRequestWhereInput;
  const appointmentRequestWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      appointmentRequestOwnership,
      { callLogId: null },
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ leadId: null }, ...(leadIds.length ? [{ leadId: { in: leadIds } }] : [])] },
      { OR: [{ bookedAppointmentId: null }, ...(appointmentIds.length ? [{ bookedAppointmentId: { in: appointmentIds } }] : [])] },
    ],
  } satisfies Prisma.AppointmentRequestWhereInput;
  const appointmentRequestAnchors = await tx.appointmentRequest.findMany({ where: appointmentRequestWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  if (appointmentRequestAnchors.length > PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN) {
    const blocked = blockedInlineExport('appointmentRequests', appointmentRequestAnchors.length);
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', { exportId, schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION, reason: blocked.code, domain: blocked.domain, observedAtLeast: blocked.observedAtLeast }) });
    return blocked;
  }
  const appointmentRequestIds = appointmentRequestAnchors.map(row => row.id);
  const paymentRequestOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : []),
    ],
  } satisfies Prisma.PaymentRequestWhereInput;
  const paymentRequestWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      paymentRequestOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
    ],
  } satisfies Prisma.PaymentRequestWhereInput;
  const paymentRequestAnchors = await tx.paymentRequest.findMany({ where: paymentRequestWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  if (paymentRequestAnchors.length > PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN) {
    const blocked = blockedInlineExport('paymentRequests', paymentRequestAnchors.length);
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', { exportId, schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION, reason: blocked.code, domain: blocked.domain, observedAtLeast: blocked.observedAtLeast }) });
    return blocked;
  }
  const paymentRequestIds = paymentRequestAnchors.map(row => row.id);
  const readingAlertOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(readingIds.length ? [{ readingId: { in: readingIds } }] : []),
    ],
  } satisfies Prisma.ReadingAlertWhereInput;
  const readingAlertWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      readingAlertOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ readingId: null }, ...(readingIds.length ? [{ readingId: { in: readingIds } }] : [])] },
    ],
  } satisfies Prisma.ReadingAlertWhereInput;
  const alertAnchors = await tx.readingAlert.findMany({ where: readingAlertWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  if (alertAnchors.length > PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN) {
    const blocked = blockedInlineExport('readingAlerts', alertAnchors.length);
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', { exportId, schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION, reason: blocked.code, domain: blocked.domain, observedAtLeast: blocked.observedAtLeast }) });
    return blocked;
  }
  const alertIds = alertAnchors.map(row => row.id);

  const intakePacketOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
      ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : []),
      ...(appointmentRequestIds.length ? [{ appointmentRequestId: { in: appointmentRequestIds } }] : []),
    ],
  } satisfies Prisma.PatientIntakePacketWhereInput;
  const intakePacketWhere = {
    tenantId: input.tenantId,
    AND: [
      intakePacketOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ leadId: null }, ...(leadIds.length ? [{ leadId: { in: leadIds } }] : [])] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
      { OR: [{ appointmentRequestId: null }, ...(appointmentRequestIds.length ? [{ appointmentRequestId: { in: appointmentRequestIds } }] : [])] },
    ],
  } satisfies Prisma.PatientIntakePacketWhereInput;
  const intakePacketAnchors = await tx.patientIntakePacket.findMany({ where: intakePacketWhere, select: { id: true }, orderBy: { id: 'asc' }, take: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1 });
  if (intakePacketAnchors.length > PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN) {
    const blocked = blockedInlineExport('intakePackets', intakePacketAnchors.length);
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', { exportId, schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION, reason: blocked.code, domain: blocked.domain, observedAtLeast: blocked.observedAtLeast }) });
    return blocked;
  }
  const intakePacketIds = intakePacketAnchors.map(row => row.id);
  const anchorRows = [
    appointmentAnchors, leadAnchors, readingAnchors, appointmentRequestAnchors,
    paymentRequestAnchors, alertAnchors, intakePacketAnchors,
  ];
  boundedWorkRecords += anchorRows.reduce((total, rows) => total + rows.length, 0);
  boundedWorkBytes += Buffer.byteLength(stableJson(anchorRows), 'utf8');
  if (patientExportInlineLimitExceeded(boundedWorkRecords, boundedWorkBytes)) {
    const blocked = blockedInlineExport('attributionAnchors', boundedWorkRecords, { observedBytes: boundedWorkBytes });
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', {
      exportId,
      schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
      reason: blocked.code,
      domain: blocked.domain,
      observedAtLeast: blocked.observedAtLeast,
      observedBytes: blocked.observedBytes,
    }) });
    return blocked;
  }
  const patientConsentOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
      ...(intakePacketIds.length ? [{ packetId: { in: intakePacketIds } }] : []),
    ],
  } satisfies Prisma.PatientConsentRecordWhereInput;
  const patientConsentWhere = {
    tenantId: input.tenantId,
    AND: [
      patientConsentOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ leadId: null }, ...(leadIds.length ? [{ leadId: { in: leadIds } }] : [])] },
      { OR: [{ packetId: null }, ...(intakePacketIds.length ? [{ packetId: { in: intakePacketIds } }] : [])] },
    ],
  } satisfies Prisma.PatientConsentRecordWhereInput;

  const directOrLeadOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
    ],
  };
  const directOrLeadWhere = {
    tenantId: input.tenantId,
    AND: [
      directOrLeadOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ leadId: null }, ...(leadIds.length ? [{ leadId: { in: leadIds } }] : [])] },
    ],
  };
  const receptionistOutboundIntentOwnership = {
    OR: [
      { patientId: input.patientId },
      ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
      { target: { is: directOrLeadWhere } },
    ],
  } satisfies Prisma.ReceptionistOutboundProviderIntentWhereInput;
  const receptionistOutboundIntentWhere = {
    tenantId: input.tenantId,
    AND: [
      receptionistOutboundIntentOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ leadId: null }, ...(leadIds.length ? [{ leadId: { in: leadIds } }] : [])] },
      { OR: [{ targetId: null }, { target: { is: directOrLeadWhere } }] },
    ],
  } satisfies Prisma.ReceptionistOutboundProviderIntentWhereInput;
  const priorAuthorizationOwnership = {
    OR: [{ patientId: input.patientId }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])],
  } satisfies Prisma.PriorAuthorizationWhereInput;
  const priorAuthorizationWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      priorAuthorizationOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
    ],
  } satisfies Prisma.PriorAuthorizationWhereInput;
  const paymentTransactionOwnership = {
    OR: [{ patientId: input.patientId }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : []), ...(paymentRequestIds.length ? [{ paymentRequestId: { in: paymentRequestIds } }] : [])],
  } satisfies Prisma.PaymentTransactionWhereInput;
  const paymentTransactionWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      paymentTransactionOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
      { OR: [{ paymentRequestId: null }, ...(paymentRequestIds.length ? [{ paymentRequestId: { in: paymentRequestIds } }] : [])] },
    ],
  } satisfies Prisma.PaymentTransactionWhereInput;
  const depositRequirementOwnership = {
    OR: [{ patientId: input.patientId }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : []), ...(paymentRequestIds.length ? [{ paymentRequestId: { in: paymentRequestIds } }] : [])],
  } satisfies Prisma.DepositRequirementWhereInput;
  const depositRequirementWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      depositRequirementOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
      { OR: [{ paymentRequestId: null }, ...(paymentRequestIds.length ? [{ paymentRequestId: { in: paymentRequestIds } }] : [])] },
    ],
  } satisfies Prisma.DepositRequirementWhereInput;
  const revenueAlertOwnership = {
    OR: [{ patientId: input.patientId }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])],
  } satisfies Prisma.RevenueProtectionAlertWhereInput;
  const revenueAlertWhere = {
    tenantId: input.tenantId,
    ...branchScope,
    AND: [
      revenueAlertOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
    ],
  } satisfies Prisma.RevenueProtectionAlertWhereInput;
  const notificationOwnership = {
    OR: [{ patientId: input.patientId }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : []), ...(alertIds.length ? [{ alertId: { in: alertIds } }] : [])],
  } satisfies Prisma.NotificationEventWhereInput;
  const notificationWhere = {
    tenantId: input.tenantId,
    AND: [
      notificationOwnership,
      { OR: [{ patientId: null }, { patientId: input.patientId }] },
      { OR: [{ appointmentId: null }, ...(appointmentIds.length ? [{ appointmentId: { in: appointmentIds } }] : [])] },
      { OR: [{ alertId: null }, ...(alertIds.length ? [{ alertId: { in: alertIds } }] : [])] },
    ],
  } satisfies Prisma.NotificationEventWhereInput;
  const eligibilityWhere = {
    ...branchPatientWhere,
    AND: [
      { OR: [{ appointmentId: null }, { appointment: { is: branchPatientWhere } }] },
      { OR: [{ policyId: null }, { policy: { is: branchPatientWhere } }] },
    ],
  } satisfies Prisma.EligibilityVerificationWhereInput;
  const responsibilityWhere = {
    ...branchPatientWhere,
    AND: [
      { OR: [{ appointmentId: null }, { appointment: { is: branchPatientWhere } }] },
      { OR: [{ eligibilityVerificationId: null }, { eligibilityVerification: { is: eligibilityWhere } }] },
    ],
  } satisfies Prisma.PatientResponsibilityEstimateWhereInput;

  // Independent scalar links in these legacy models are not protected by one
  // composite patient-ownership constraint. If any row is linked both to this
  // patient and to another patient, fail the entire export instead of choosing
  // one side of an ambiguous OR and risking a cross-subject disclosure.
  const conflictDomains = [
    'appointmentRequests', 'paymentRequests', 'intakePackets', 'patientConsentRecords',
    'readingAlerts', 'priorAuthorizations', 'paymentTransactions', 'depositRequirements',
    'revenueProtectionAlerts', 'notificationEvents', 'eligibilityVerifications',
    'patientResponsibilityEstimates', 'communicationConsents',
    'receptionistVoiceConsentEvents', 'receptionistCallTargets',
    'receptionistOutboundProviderIntents', 'campaignSuppressions', 'campaignDeliveries',
    'campaignProviderIntents', 'campaignConsentEvidenceEvents',
  ] as const;
  const conflictRows = [
    await tx.appointmentRequest.findFirst({
      where: { tenantId: input.tenantId, ...branchScope, AND: [appointmentRequestOwnership, { NOT: appointmentRequestWhere }] },
      select: { id: true },
    }),
    await tx.paymentRequest.findFirst({
      where: { tenantId: input.tenantId, ...branchScope, AND: [paymentRequestOwnership, { NOT: paymentRequestWhere }] },
      select: { id: true },
    }),
    await tx.patientIntakePacket.findFirst({
      where: { tenantId: input.tenantId, AND: [intakePacketOwnership, { NOT: intakePacketWhere }] },
      select: { id: true },
    }),
    await tx.patientConsentRecord.findFirst({
      where: { tenantId: input.tenantId, AND: [patientConsentOwnership, { NOT: patientConsentWhere }] },
      select: { id: true },
    }),
    await tx.readingAlert.findFirst({ where: { tenantId: input.tenantId, ...branchScope, AND: [readingAlertOwnership, { NOT: readingAlertWhere }] }, select: { id: true } }),
    await tx.priorAuthorization.findFirst({ where: { tenantId: input.tenantId, ...branchScope, AND: [priorAuthorizationOwnership, { NOT: priorAuthorizationWhere }] }, select: { id: true } }),
    await tx.paymentTransaction.findFirst({ where: { tenantId: input.tenantId, ...branchScope, AND: [paymentTransactionOwnership, { NOT: paymentTransactionWhere }] }, select: { id: true } }),
    await tx.depositRequirement.findFirst({ where: { tenantId: input.tenantId, ...branchScope, AND: [depositRequirementOwnership, { NOT: depositRequirementWhere }] }, select: { id: true } }),
    await tx.revenueProtectionAlert.findFirst({ where: { tenantId: input.tenantId, ...branchScope, AND: [revenueAlertOwnership, { NOT: revenueAlertWhere }] }, select: { id: true } }),
    await tx.notificationEvent.findFirst({ where: { tenantId: input.tenantId, AND: [notificationOwnership, { NOT: notificationWhere }] }, select: { id: true } }),
    await tx.eligibilityVerification.findFirst({ where: { ...branchPatientWhere, NOT: eligibilityWhere }, select: { id: true } }),
    await tx.patientResponsibilityEstimate.findFirst({ where: { ...branchPatientWhere, NOT: responsibilityWhere }, select: { id: true } }),
    await tx.communicationConsent.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
    await tx.receptionistVoiceConsentEvent.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
    await tx.receptionistCallTarget.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
    await tx.receptionistOutboundProviderIntent.findFirst({ where: { tenantId: input.tenantId, AND: [receptionistOutboundIntentOwnership, { NOT: receptionistOutboundIntentWhere }] }, select: { id: true } }),
    await tx.campaignSuppression.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
    await tx.campaignDelivery.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
    await tx.campaignProviderIntent.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
    await tx.campaignConsentEvidenceEvent.findFirst({ where: { tenantId: input.tenantId, AND: [directOrLeadOwnership, { NOT: directOrLeadWhere }] }, select: { id: true } }),
  ];
  const attributionConflictIndex = conflictRows.findIndex(Boolean);
  const attributionConflict = attributionConflictIndex < 0 ? undefined : conflictDomains[attributionConflictIndex];
  if (attributionConflict) {
    const blocked = blockedInlineExport(attributionConflict, 1, { code: 'patient_export_attribution_conflict' });
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', { exportId, schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION, reason: blocked.code, domain: blocked.domain, observedAtLeast: blocked.observedAtLeast }) });
    return blocked;
  }

  const domains: PatientDataExportDomainDefinition[] = [
    { key: 'appointments', fetch: (cursor, take) => tx.appointment.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'appointmentRequests', fetch: (cursor, take) => tx.appointmentRequest.findMany({ where: appointmentRequestWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'consentEvents', fetch: (cursor, take) => tx.consentEvent.findMany({ where: patientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'communicationConsents', fetch: (cursor, take) => tx.communicationConsent.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientConsentRecords', fetch: (cursor, take) => tx.patientConsentRecord.findMany({ where: patientConsentWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientInsurancePolicies', fetch: (cursor, take) => tx.patientInsurancePolicy.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'eligibilityVerifications', fetch: (cursor, take) => tx.eligibilityVerification.findMany({ where: eligibilityWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'benefitSnapshots', fetch: (cursor, take) => tx.benefitSnapshot.findMany({ where: { tenantId: input.tenantId, ...branchScope, verification: { patientId: input.patientId, ...branchScope } }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'priorAuthorizations', fetch: (cursor, take) => tx.priorAuthorization.findMany({ where: priorAuthorizationWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientResponsibilityEstimates', fetch: (cursor, take) => tx.patientResponsibilityEstimate.findMany({ where: responsibilityWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'paymentRequests', fetch: (cursor, take) => tx.paymentRequest.findMany({ where: paymentRequestWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'paymentTransactions', fetch: (cursor, take) => tx.paymentTransaction.findMany({ where: paymentTransactionWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'depositRequirements', fetch: (cursor, take) => tx.depositRequirement.findMany({ where: depositRequirementWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'revenueProtectionAlerts', fetch: (cursor, take) => tx.revenueProtectionAlert.findMany({ where: revenueAlertWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'intakePackets', fetch: (cursor, take) => tx.patientIntakePacket.findMany({ where: intakePacketWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'intakeSections', fetch: (cursor, take) => tx.patientIntakeSection.findMany({ where: { tenantId: input.tenantId, packetId: { in: intakePacketIds } }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'intakeDocuments', fetch: (cursor, take) => tx.patientIntakeDocument.findMany({ where: { tenantId: input.tenantId, packetId: { in: intakePacketIds } }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'leads', fetch: (cursor, take) => tx.lead.findMany({ where: patientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'reviews', fetch: (cursor, take) => tx.review.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'reviewRequests', fetch: (cursor, take) => tx.reviewRequest.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'reviewRequestDeliveryIntents', fetch: (cursor, take) => tx.reviewRequestDeliveryIntent.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'reviewRequestDeliveryCallbackEvents', fetch: (cursor, take) => tx.reviewRequestDeliveryCallbackEvent.findMany({ where: { tenantId: input.tenantId, intent: branchPatientWhere }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'reviewRequestDeliveryDispositions', fetch: (cursor, take) => tx.reviewRequestDeliveryDisposition.findMany({
      where: { tenantId: input.tenantId, intent: branchPatientWhere },
      select: { id: true, intentId: true, version: true, disposition: true, reasonCode: true,
        attestationVersion: true, evidenceReference: true, createdAt: true },
      ...page(cursor, take),
    }), cursor: row => String(row.id) },
    { key: 'partnerReports', fetch: (cursor, take) => tx.partnerReport.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'conversations', fetch: (cursor, take) => tx.conversation.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'revenueLeaks', fetch: (cursor, take) => tx.revenueLeak.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'opportunities', fetch: (cursor, take) => tx.opportunity.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'receptionistVoiceConsentEvents', fetch: (cursor, take) => tx.receptionistVoiceConsentEvent.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'receptionistCallTargets', fetch: (cursor, take) => tx.receptionistCallTarget.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'receptionistOutboundProviderIntents', fetch: (cursor, take) => tx.receptionistOutboundProviderIntent.findMany({ where: receptionistOutboundIntentWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'campaignSuppressions', fetch: (cursor, take) => tx.campaignSuppression.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'campaignDeliveries', fetch: (cursor, take) => tx.campaignDelivery.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'campaignDeliveryCallbackEvents', fetch: (cursor, take) => tx.campaignDeliveryCallbackEvent.findMany({ where: { tenantId: input.tenantId, campaignDelivery: directOrLeadWhere }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'campaignProviderIntents', fetch: (cursor, take) => tx.campaignProviderIntent.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'campaignConsentEvidenceEvents', fetch: (cursor, take) => tx.campaignConsentEvidenceEvent.findMany({ where: directOrLeadWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientPortalAccounts', fetch: (cursor, take) => tx.patientPortalAccount.findMany({ where: patientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'monitoringRules', fetch: (cursor, take) => tx.monitoringRule.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'deviceReadings', fetch: (cursor, take) => tx.deviceReading.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'readingAlerts', fetch: (cursor, take) => tx.readingAlert.findMany({ where: readingAlertWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'notificationEvents', fetch: (cursor, take) => tx.notificationEvent.findMany({ where: notificationWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'notificationDeliveryAttempts', fetch: (cursor, take) => tx.notificationDeliveryAttempt.findMany({ where: { tenantId: input.tenantId, notificationEvent: notificationWhere }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'morningBriefingSignals', fetch: (cursor, take) => tx.morningBriefingSignal.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientDeviceEnrollments', fetch: (cursor, take) => tx.patientDeviceEnrollment.findMany({ where: branchPatientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientConsents', fetch: (cursor, take) => tx.patientConsent.findMany({ where: patientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'rpmBillingReadiness', fetch: (cursor, take) => tx.rPMBillingReadiness.findMany({ where: patientWhere, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'businessEvents', fetch: (cursor, take) => tx.businessEvent.findMany({ where: { tenantId: input.tenantId, entityType: { equals: 'patient', mode: 'insensitive' }, entityId: input.patientId }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'operationalSignals', fetch: (cursor, take) => tx.operationalSignal.findMany({ where: { tenantId: input.tenantId, entityType: { equals: 'patient', mode: 'insensitive' }, entityId: input.patientId }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'aiRecommendations', fetch: (cursor, take) => tx.aIRecommendation.findMany({ where: { tenantId: input.tenantId, signal: { entityType: { equals: 'patient', mode: 'insensitive' }, entityId: input.patientId } }, ...page(cursor, take) }), cursor: row => String(row.id) },
    { key: 'patientAuditEvents', fetch: (cursor, take) => tx.auditEvent.findMany({ where: { tenantId: input.tenantId, resource: 'patient', resourceId: input.patientId }, select: { id: true, action: true, resource: true, resourceId: true, metadata: true, occurredAt: true }, ...page(cursor, take) }), cursor: row => String(row.id) },
  ];

  const records: Record<string, unknown[]> = {};
  const manifest: PatientDataExportDomainManifest[] = [];
  let totalRecords = 0;
  let redactedValues = exportedPatient.redactedValues;
  for (const definition of domains) {
    const collected = await collectPatientExportDomain(definition);
    if (!Array.isArray(collected)) {
      await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', {
        exportId,
        schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
        reason: collected.code,
        domain: collected.domain,
        observedAtLeast: collected.observedAtLeast,
      }) });
      return collected;
    }
    const redacted = redactInternalSecurityMetadata(collected);
    const nextTotalRecords = totalRecords + collected.length;
    const nextBoundedWorkRecords = boundedWorkRecords + collected.length;
    const nextBoundedWorkBytes = boundedWorkBytes + Buffer.byteLength(stableJson(redacted.value), 'utf8');
    if (patientExportInlineLimitExceeded(nextBoundedWorkRecords, nextBoundedWorkBytes)) {
      const blocked = blockedInlineExport(definition.key, nextBoundedWorkRecords, { observedBytes: nextBoundedWorkBytes });
      await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', {
        exportId,
        schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
        reason: blocked.code,
        domain: blocked.domain,
        observedAtLeast: blocked.observedAtLeast,
        observedBytes: blocked.observedBytes,
      }) });
      return blocked;
    }
    records[definition.key] = redacted.value as unknown[];
    totalRecords = nextTotalRecords;
    boundedWorkRecords = nextBoundedWorkRecords;
    boundedWorkBytes = nextBoundedWorkBytes;
    redactedValues += redacted.redactedValues;
    manifest.push({
      key: definition.key,
      status: 'complete',
      total: collected.length,
      exported: collected.length,
      truncated: false,
      unavailable: false,
      redactedValues: redacted.redactedValues,
    });
    await hooks.afterDomain?.(definition.key);
  }
  for (const unavailable of UNAVAILABLE_DOMAINS) manifest.push({
    key: unavailable.key,
    status: 'unavailable',
    total: null,
    exported: 0,
    truncated: false,
    unavailable: true,
    redactedValues: 0,
    unavailableReason: unavailable.reason,
  });

  manifest.unshift({
    key: 'patient',
    status: 'complete',
    total: 1,
    exported: 1,
    truncated: false,
    unavailable: false,
    redactedValues: exportedPatient.redactedValues,
  });
  const payload = {
    exportType: 'patient_data_access' as const,
    schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
    exportId,
    regulatoryContext: 'Technical patient access export; controller privacy/HIM validation and applicable-law response handling remain required.',
    generatedAt: new Date().toISOString(),
    snapshot: { isolationLevel: 'REPEATABLE_READ', snapshotAt: snapshotAt.toISOString() },
    scope: {
      mode: input.branchId ? 'assigned_branch' : 'tenant',
      branchId: input.branchId ?? null,
      patientHomeBranchId: patient.branchId,
      patientId: input.patientId,
    },
    generatedBy: 'authorized_staff',
    delivery: {
      method: 'authenticated_inline_response',
      storageArtifactCreated: false,
      recipientDeliveryConfirmed: false,
      expiresAt: null,
      note: 'No patient-facing artifact store or confirmed delivery lifecycle is implemented by this endpoint.',
    },
    completeness: {
      complete: UNAVAILABLE_DOMAINS.length === 0,
      silentlyTruncated: false,
      completeDomains: domains.length + 1,
      unavailableDomains: UNAVAILABLE_DOMAINS.length,
      totalExportedRecords: totalRecords,
      boundedWorkRecords,
      redactedSecurityValues: redactedValues,
      maximumInlineRecordsPerDomain: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN,
      maximumInlineTotalRecords: PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS,
      maximumInlineSerializedBytes: PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES,
    },
    patient: exportedPatient.value,
    records,
    // Truthful compatibility projection: unlike the legacy route these values
    // are complete totals from the snapshot, never capped array lengths.
    counts: Object.fromEntries(manifest.filter(item => item.status === 'complete').map(item => [item.key, item.total])),
    manifest,
  };
  const canonicalPayload = stableJson(payload);
  const serializedPayloadBytes = Buffer.byteLength(canonicalPayload, 'utf8');
  if (patientExportInlineLimitExceeded(boundedWorkRecords, serializedPayloadBytes)) {
    const blocked = blockedInlineExport('completePayload', boundedWorkRecords, { observedBytes: serializedPayloadBytes });
    await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generation_blocked', {
      exportId,
      schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
      reason: blocked.code,
      domain: blocked.domain,
      observedAtLeast: blocked.observedAtLeast,
      observedBytes: blocked.observedBytes,
    }) });
    return blocked;
  }
  const sha256 = createHash('sha256').update(canonicalPayload).digest('hex');
  const auditMetadata: Prisma.InputJsonObject = {
    exportId,
    schemaVersion: PATIENT_DATA_EXPORT_SCHEMA_VERSION,
    sha256,
    completeDomains: domains.length + 1,
    unavailableDomains: UNAVAILABLE_DOMAINS.length,
    totalExportedRecords: totalRecords,
    deliveryMethod: 'authenticated_inline_response',
    deliveryConfirmed: false,
  };
  await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.generated', auditMetadata) });
  // The builder cannot prove that Fastify/socket delivery completed. Record
  // response preparation only; a future transport hook may add a distinct,
  // confirmed delivery/download receipt.
  await tx.auditEvent.create({ data: auditData(input, 'patient.data_export.response_prepared', auditMetadata) });

  return {
    kind: 'complete' as const,
    ...payload,
    integrity: { algorithm: 'sha256', canonicalization: 'carecommand-sorted-json-v1; export payload excluding integrity', sha256 },
  };
}
