import type { FastifyRequest } from 'fastify';
import { Prisma } from '../../generated/prisma/client';
import { env } from '../../config/env';
import { audit } from '../audit';
import { acquireReceptionistCallLifecycleLock } from './callLifecycleLock';

export const BOOKING_REQUEST_LOCK_TIMEOUT_MS = 1_500;

type BookingRequestLockTestStage = 'evidence_read_before_lock' | 'evidence_locked';
let bookingRequestLockTestHook: ((stage: BookingRequestLockTestStage) => Promise<void>) | null = null;

/** Deterministic interleaving support for integration tests only. */
export function setBookingRequestLockTestHookForTests(
  hook: ((stage: BookingRequestLockTestStage) => Promise<void>) | null,
) {
  if (env.NODE_ENV === 'production') throw new Error('booking request lock test hooks are disabled in production');
  bookingRequestLockTestHook = hook;
}

export const bookingRequestBranchEvidenceInclude = {
  patient: { select: { id: true, branchId: true } },
  bookedAppointment: {
    select: {
      id: true,
      branchId: true,
      patientId: true,
      providerProfileId: true,
      receptionistCallLogId: true,
      patient: { select: { id: true, branchId: true } },
      service: true,
      startsAt: true,
      branch: { select: { timezone: true, name: true, location: true } },
      providerProfile: {
        select: {
          id: true,
          branchId: true,
          user: { select: { displayName: true } },
        },
      },
    },
  },
  callLog: {
    select: {
      id: true,
      retellCallId: true,
      campaign: { select: { id: true, clinicId: true, eligibleLocationIds: true } },
      outboundCampaign: { select: { id: true, defaultBranchId: true } },
      target: {
        select: {
          id: true,
          patientId: true,
          patient: { select: { id: true, branchId: true } },
        },
      },
      appointments: {
        select: {
          id: true,
          branchId: true,
          patientId: true,
          providerProfileId: true,
          patient: { select: { id: true, branchId: true } },
          providerProfile: { select: { id: true, branchId: true } },
        },
      },
    },
  },
} satisfies Prisma.AppointmentRequestInclude;

type BookingRequestBranchEvidenceBase = Prisma.AppointmentRequestGetPayload<{
  include: typeof bookingRequestBranchEvidenceInclude;
}>;

export type BookingRequestBranchEvidence = BookingRequestBranchEvidenceBase & {
  requestOutboundCampaign: { id: string; defaultBranchId: string | null } | null;
};

export type BookingRequestBranchResolution =
  | { ok: true; branchId: string; source: 'canonical_binding' | 'single_campaign_location' }
  | { ok: false; reason: 'missing_branch' | 'ambiguous_branch' | 'campaign_location_mismatch' };

export type BookingRequestAccessReason =
  | 'missing_branch'
  | 'ambiguous_branch'
  | 'campaign_location_mismatch'
  | 'request_not_found'
  | 'branch_access_denied'
  | 'appointment_unavailable'
  | 'appointment_branch_mismatch'
  | 'appointment_evidence_mismatch'
  | 'patient_identity_mismatch'
  | 'source_call_mismatch';

export class BookingRequestAccessError extends Error {
  constructor(readonly reason: BookingRequestAccessReason) {
    super('booking_request_unavailable');
    this.name = 'BookingRequestAccessError';
  }
}

export function denyBookingRequestAccess(reason: BookingRequestAccessReason): never {
  throw new BookingRequestAccessError(reason);
}

export function isBookingRequestAccessError(error: unknown): error is BookingRequestAccessError {
  return error instanceof BookingRequestAccessError;
}

export function isBookingRequestLockTimeout(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string; meta?: { code?: string; message?: string } };
  return candidate.code === '55P03'
    || candidate.meta?.code === '55P03'
    || /lock timeout|canceling statement due to lock timeout/i.test(`${candidate.message ?? ''} ${candidate.meta?.message ?? ''}`);
}

export async function normalizeBookingRequestMutationError(
  request: FastifyRequest,
  requestId: string,
  error: unknown,
): Promise<never> {
  if (isBookingRequestAccessError(error)) {
    await audit(request, {
      action: 'receptionist.appointmentRequest.accessDenied',
      resource: 'appointmentRequest',
      resourceId: requestId,
      metadata: { reasonCode: error.reason },
    });
    throw request.server.httpErrors.notFound('Booking request unavailable');
  }
  if (isBookingRequestLockTimeout(error)) {
    await audit(request, {
      action: 'receptionist.appointmentRequest.lockTimedOut',
      resource: 'appointmentRequest',
      resourceId: requestId,
      metadata: { reasonCode: 'bounded_lock_timeout', retryable: true },
    });
    throw request.server.httpErrors.conflict('Booking request operation is temporarily unavailable; retry.');
  }
  throw error;
}

async function attachRequestCampaign(
  tx: Prisma.TransactionClient,
  tenantId: string,
  row: BookingRequestBranchEvidenceBase,
): Promise<BookingRequestBranchEvidence> {
  const requestOutboundCampaign = row.campaignId
    ? await tx.receptionistOutboundCampaign.findFirst({
      where: { id: row.campaignId, tenantId },
      select: { id: true, defaultBranchId: true },
    })
    : null;
  return { ...row, requestOutboundCampaign };
}

/**
 * Resolve a staff-review request to one canonical branch. A branch value is
 * authority only when every durable exact binding agrees. Campaign locations
 * are an allow-list: a single location may supply otherwise-missing context,
 * while a multi-location campaign never chooses a branch on the user's behalf.
 */
export async function resolveBookingRequestBranch(
  tx: Prisma.TransactionClient,
  tenantId: string,
  row: BookingRequestBranchEvidence,
): Promise<BookingRequestBranchResolution> {
  const exact = new Set<string>();
  const add = (value: string | null | undefined) => { if (value) exact.add(value); };

  add(row.branchId);
  add(row.patient?.branchId);
  add(row.bookedAppointment?.branchId);
  add(row.bookedAppointment?.patient.branchId);
  add(row.bookedAppointment?.providerProfile?.branchId);
  add(row.requestOutboundCampaign?.defaultBranchId);
  add(row.callLog?.outboundCampaign?.defaultBranchId);
  add(row.callLog?.target?.patient?.branchId);
  for (const appointment of row.callLog?.appointments ?? []) {
    add(appointment.branchId);
    add(appointment.patient.branchId);
    add(appointment.providerProfile?.branchId);
  }

  if (exact.size > 1) return { ok: false, reason: 'ambiguous_branch' };

  const eligibleLocationIds = [...new Set(row.callLog?.campaign?.eligibleLocationIds ?? [])];
  let campaignBranches = new Set<string>();
  if (eligibleLocationIds.length) {
    const locations = await tx.receptionistLocation.findMany({
      where: {
        tenantId,
        id: { in: eligibleLocationIds },
        ...(row.callLog?.campaign?.clinicId ? { clinicId: row.callLog.campaign.clinicId } : {}),
      },
      select: { id: true, branchId: true },
    });
    if (locations.length !== eligibleLocationIds.length || locations.some(location => !location.branchId)) {
      return { ok: false, reason: 'campaign_location_mismatch' };
    }
    campaignBranches = new Set(locations.map(location => location.branchId!));
  }

  const [canonical] = exact;
  if (canonical) {
    if (campaignBranches.size && !campaignBranches.has(canonical)) {
      return { ok: false, reason: 'campaign_location_mismatch' };
    }
    return { ok: true, branchId: canonical, source: 'canonical_binding' };
  }
  if (campaignBranches.size === 1) {
    return { ok: true, branchId: [...campaignBranches][0], source: 'single_campaign_location' };
  }
  return { ok: false, reason: campaignBranches.size > 1 ? 'ambiguous_branch' : 'missing_branch' };
}

export function assertBookingRequestBranchAccess(
  request: FastifyRequest,
  resolution: BookingRequestBranchResolution,
): string {
  if (!resolution.ok) denyBookingRequestAccess(resolution.reason);
  if (request.auth.branchId && request.auth.branchId !== resolution.branchId) {
    denyBookingRequestAccess('branch_access_denied');
  }
  return resolution.branchId;
}

export function bookingRequestEvidenceSummary(row: BookingRequestBranchEvidence) {
  return {
    storedBranchPresent: Boolean(row.branchId),
    requestPatientPresent: Boolean(row.patientId),
    bookedAppointmentPresent: Boolean(row.bookedAppointmentId),
    sourceCallPresent: Boolean(row.callLogId),
    sourceCampaignPresent: Boolean(row.callLog?.campaign),
    outboundCampaignPresent: Boolean(row.requestOutboundCampaign ?? row.callLog?.outboundCampaign),
    targetPatientPresent: Boolean(row.callLog?.target?.patientId),
    sourceAppointmentCount: row.callLog?.appointments.length ?? 0,
    eligibleLocationCount: new Set(row.callLog?.campaign?.eligibleLocationIds ?? []).size,
  };
}

function sorted(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort();
}

async function lockOne(
  tx: Prisma.TransactionClient,
  table: 'ReceptionistCallLog' | 'ReceptionistCampaign' | 'ReceptionistOutboundCampaign'
    | 'ReceptionistCallTarget' | 'Appointment' | 'ProviderProfile' | 'ReceptionistLocation'
    | 'Patient' | 'Branch',
  tenantId: string,
  id: string,
  mode: 'SHARE' | 'UPDATE' = 'SHARE',
) {
  await tx.$queryRawUnsafe(
    `SELECT id FROM "${table}" WHERE "tenantId" = $1::uuid AND id = $2::uuid FOR ${mode}`,
    tenantId,
    id,
  );
}

async function lockEvidenceRows(
  tx: Prisma.TransactionClient,
  tenantId: string,
  row: BookingRequestBranchEvidence,
  selectedAppointmentId?: string,
) {
  // This order is global for this workflow. IDs are sorted inside each table so
  // two requests sharing evidence cannot form an inverse row-lock cycle.
  const calls = sorted([row.callLogId]);
  const campaigns = sorted([row.callLog?.campaign?.id]);
  const outboundCampaigns = sorted([row.campaignId, row.callLog?.outboundCampaign?.id]);
  const targets = sorted([row.callLog?.target?.id]);
  const appointments = sorted([
    row.bookedAppointmentId,
    selectedAppointmentId,
    ...(row.callLog?.appointments.map(appointment => appointment.id) ?? []),
  ]);
  const providers = sorted([
    row.bookedAppointment?.providerProfileId,
    ...(row.callLog?.appointments.map(appointment => appointment.providerProfileId) ?? []),
  ]);
  const locations = sorted(row.callLog?.campaign?.eligibleLocationIds ?? []);
  const patients = sorted([
    row.patientId,
    row.bookedAppointment?.patientId,
    row.callLog?.target?.patientId,
    ...(row.callLog?.appointments.map(appointment => appointment.patientId) ?? []),
  ]);
  const branches = sorted([
    row.branchId,
    row.patient?.branchId,
    row.bookedAppointment?.branchId,
    row.bookedAppointment?.patient.branchId,
    row.bookedAppointment?.providerProfile?.branchId,
    row.requestOutboundCampaign?.defaultBranchId,
    row.callLog?.outboundCampaign?.defaultBranchId,
    row.callLog?.target?.patient?.branchId,
    ...(row.callLog?.appointments.flatMap(appointment => [
      appointment.branchId,
      appointment.patient.branchId,
      appointment.providerProfile?.branchId,
    ]) ?? []),
  ]);

  const groups = [
    ['ReceptionistCallLog', calls],
    ['ReceptionistCampaign', campaigns],
    ['ReceptionistOutboundCampaign', outboundCampaigns],
    ['ReceptionistCallTarget', targets],
    ['Appointment', appointments],
    ['ProviderProfile', providers],
    ['ReceptionistLocation', locations],
    ['Patient', patients],
    ['Branch', branches],
  ] as const;
  for (const [table, ids] of groups) {
    for (const id of ids) {
      await lockOne(
        tx,
        table,
        tenantId,
        id,
        table === 'ReceptionistCallLog' || (table === 'Appointment' && id === selectedAppointmentId) ? 'UPDATE' : 'SHARE',
      );
    }
  }
}

function evidenceFingerprint(row: BookingRequestBranchEvidence): string {
  return JSON.stringify({
    request: [row.branchId, row.patientId, row.bookedAppointmentId, row.callLogId, row.campaignId],
    patient: row.patient ? [row.patient.id, row.patient.branchId] : null,
    booking: row.bookedAppointment ? [
      row.bookedAppointment.id,
      row.bookedAppointment.branchId,
      row.bookedAppointment.patientId,
      row.bookedAppointment.providerProfileId,
      row.bookedAppointment.receptionistCallLogId,
      row.bookedAppointment.patient.branchId,
      row.bookedAppointment.providerProfile?.branchId ?? null,
    ] : null,
    call: row.callLog ? [
      row.callLog.id,
      row.callLog.retellCallId,
      row.callLog.campaign?.id ?? null,
      row.callLog.outboundCampaign?.id ?? null,
      row.callLog.target?.id ?? null,
      row.callLog.target?.patientId ?? null,
      row.callLog.target?.patient?.branchId ?? null,
      sorted(row.callLog.campaign?.eligibleLocationIds ?? []),
      row.callLog.appointments.map(appointment => [
        appointment.id,
        appointment.branchId,
        appointment.patientId,
        appointment.providerProfileId,
        appointment.patient.branchId,
        appointment.providerProfile?.branchId ?? null,
      ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ] : null,
    requestCampaign: row.requestOutboundCampaign
      ? [row.requestOutboundCampaign.id, row.requestOutboundCampaign.defaultBranchId]
      : null,
  });
}

async function readEvidence(
  tx: Prisma.TransactionClient,
  tenantId: string,
  requestId: string,
): Promise<BookingRequestBranchEvidence | null> {
  const row = await tx.appointmentRequest.findFirst({
    where: { id: requestId, tenantId },
    include: bookingRequestBranchEvidenceInclude,
  });
  return row ? attachRequestCampaign(tx, tenantId, row) : null;
}

/**
 * Serialize staff mutations with the provider call lifecycle and request, then
 * lock every row that contributes branch authority. A bounded lock timeout
 * guarantees that an unhealthy peer produces a finite retry response rather
 * than an indefinitely hung front-desk request.
 */
export async function lockBookingRequestLifecycle(
  tx: Prisma.TransactionClient,
  tenantId: string,
  requestId: string,
  options: { selectedAppointmentId?: string } = {},
): Promise<BookingRequestBranchEvidence | null> {
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${BOOKING_REQUEST_LOCK_TIMEOUT_MS}ms`}, true)`;
  const preflight = await tx.appointmentRequest.findFirst({
    where: { id: requestId, tenantId },
    select: { callLogId: true, callLog: { select: { retellCallId: true } } },
  });
  if (preflight?.callLog?.retellCallId) {
    await acquireReceptionistCallLifecycleLock(tx, {
      tenantId,
      providerCallId: preflight.callLog.retellCallId,
      participant: 'staff_booking_review',
      timeoutMs: BOOKING_REQUEST_LOCK_TIMEOUT_MS,
    });
  }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-appointment-request:${tenantId}:${requestId}`}, 0))`;
  await tx.$queryRaw`SELECT id FROM "AppointmentRequest" WHERE id = ${requestId}::uuid AND "tenantId" = ${tenantId}::uuid FOR UPDATE`;

  let row = await readEvidence(tx, tenantId, requestId);
  if (!row) return null;
  if (row.callLogId !== (preflight?.callLogId ?? null)
    || (row.callLog?.retellCallId ?? null) !== (preflight?.callLog?.retellCallId ?? null)) {
    denyBookingRequestAccess('source_call_mismatch');
  }
  if (bookingRequestLockTestHook) await bookingRequestLockTestHook('evidence_read_before_lock');

  // Evidence may have changed between the initial read and its row lock. Keep
  // accumulated locks and repeat until a complete locked re-read is stable.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = evidenceFingerprint(row);
    await lockEvidenceRows(tx, tenantId, row, options.selectedAppointmentId);
    const reread = await readEvidence(tx, tenantId, requestId);
    if (!reread) denyBookingRequestAccess('request_not_found');
    if (evidenceFingerprint(reread) === before) {
      if (bookingRequestLockTestHook) await bookingRequestLockTestHook('evidence_locked');
      return reread;
    }
    row = reread;
  }
  denyBookingRequestAccess('appointment_evidence_mismatch');
}

export async function hydrateBookingRequestEvidence(
  tx: Prisma.TransactionClient,
  tenantId: string,
  row: BookingRequestBranchEvidenceBase,
): Promise<BookingRequestBranchEvidence> {
  return attachRequestCampaign(tx, tenantId, row);
}
