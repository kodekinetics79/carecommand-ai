import type { FastifyRequest } from 'fastify';
import type { Prisma } from '../../generated/prisma/client';
import { assertBranchAccess } from '../scope';

export const bookingRequestBranchEvidenceInclude = {
  patient: { select: { branchId: true } },
  bookedAppointment: {
    select: {
      id: true,
      branchId: true,
      patientId: true,
      receptionistCallLogId: true,
      patient: { select: { branchId: true } },
      service: true,
      startsAt: true,
      branch: { select: { timezone: true, name: true, location: true } },
      providerProfile: {
        select: {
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
      campaign: { select: { clinicId: true, eligibleLocationIds: true } },
      outboundCampaign: { select: { defaultBranchId: true } },
      target: { select: { patient: { select: { branchId: true } } } },
      appointments: {
        select: {
          branchId: true,
          patient: { select: { branchId: true } },
        },
      },
    },
  },
} satisfies Prisma.AppointmentRequestInclude;

export type BookingRequestBranchEvidence = Prisma.AppointmentRequestGetPayload<{
  include: typeof bookingRequestBranchEvidenceInclude;
}>;

export type BookingRequestBranchResolution =
  | { ok: true; branchId: string; source: 'canonical_binding' | 'single_campaign_location' }
  | { ok: false; reason: 'missing_branch' | 'ambiguous_branch' | 'campaign_location_mismatch' };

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
  add(row.callLog?.outboundCampaign?.defaultBranchId);
  add(row.callLog?.target?.patient?.branchId);
  for (const appointment of row.callLog?.appointments ?? []) {
    add(appointment.branchId);
    add(appointment.patient.branchId);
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
  if (!resolution.ok) {
    throw request.server.httpErrors.forbidden(`Booking request branch could not be established (${resolution.reason})`);
  }
  assertBranchAccess(request, resolution.branchId);
  return resolution.branchId;
}

/**
 * Serialize all staff mutations with the provider call lifecycle, then lock
 * the request row. Re-reading after both locks closes the stale preflight / ID
 * swap window without reversing the live-booking call-first lock order.
 */
export async function lockBookingRequestLifecycle(
  tx: Prisma.TransactionClient,
  tenantId: string,
  requestId: string,
): Promise<BookingRequestBranchEvidence | null> {
  const preflight = await tx.appointmentRequest.findFirst({
    where: { id: requestId, tenantId },
    select: { callLog: { select: { retellCallId: true } } },
  });
  if (preflight?.callLog?.retellCallId) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-call-lifecycle:${tenantId}:${preflight.callLog.retellCallId}`})::bigint)`;
  }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-appointment-request:${tenantId}:${requestId}`})::bigint)`;
  await tx.$queryRaw`SELECT id FROM "AppointmentRequest" WHERE id = ${requestId}::uuid AND "tenantId" = ${tenantId}::uuid FOR UPDATE`;

  const row = await tx.appointmentRequest.findFirst({
    where: { id: requestId, tenantId },
    include: bookingRequestBranchEvidenceInclude,
  });
  if (!row) return null;
  if (row.callLog?.retellCallId && row.callLog.retellCallId !== preflight?.callLog?.retellCallId) {
    throw new Error('booking_request_source_changed_during_lock');
  }

  if (row.callLogId) {
    await tx.$queryRaw`SELECT id FROM "ReceptionistCallLog" WHERE id = ${row.callLogId}::uuid AND "tenantId" = ${tenantId}::uuid FOR SHARE`;
  }
  if (row.patientId) {
    await tx.$queryRaw`SELECT id FROM "Patient" WHERE id = ${row.patientId}::uuid AND "tenantId" = ${tenantId}::uuid FOR SHARE`;
  }
  if (row.bookedAppointmentId) {
    await tx.$queryRaw`SELECT id FROM "Appointment" WHERE id = ${row.bookedAppointmentId}::uuid AND "tenantId" = ${tenantId}::uuid FOR SHARE`;
  }
  return row;
}
