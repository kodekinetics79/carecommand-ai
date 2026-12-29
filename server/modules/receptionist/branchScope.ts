// ===========================================================================
// Branch isolation for the receptionist routes.
//
// Postgres row security separates tenants, not branches, so every route that
// reads or writes branch-owned data narrows for itself with the helpers here.
//
// Two attribution rules apply:
//   - A record that names a branch (directly, or through its patient, provider
//     or location) belongs to that branch.
//   - A clinic line can serve several branches, and a call carries no location
//     of its own. Such a record belongs to a branch only when every location on
//     the line is that branch's. Otherwise a branch-limited user does not see it.
// ===========================================================================

import type { FastifyRequest } from 'fastify';
import type { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { assertBranchAccess } from '../../lib/scope';

const limited = new WeakMap<FastifyRequest, Promise<string | null>>();

/**
 * The branch this request must be narrowed to, or null when there is nothing to
 * hide: the caller is tenant-wide, or the tenant has no other branch.
 */
export function limitedBranch(request: FastifyRequest): Promise<string | null> {
  let branch = limited.get(request);
  if (!branch) {
    const { tenantId, branchId } = request.auth;
    branch = branchId
      ? db.branch.count({ where: { tenantId, id: { not: branchId } } }).then(others => (others > 0 ? branchId : null))
      : Promise.resolve(null);
    limited.set(request, branch);
  }
  return branch;
}

// --- Query filters ---------------------------------------------------------
// Each returns {} for an unrestricted request, and otherwise wraps itself in
// AND so it composes with a query that already has its own OR.

export function exclusiveBranchCallScope(branchId: string): Prisma.ReceptionistCallLogWhereInput {
  return {
    AND: [
      { clinic: { locations: { some: { branchId } } } },
      { clinic: { locations: { every: { branchId } } } },
    ],
  };
}

export function appointmentRequestScope(branch: string | null): Prisma.AppointmentRequestWhereInput {
  if (!branch) return {};
  return { AND: [{ OR: [
    { branchId: branch },
    { branchId: null, patient: { is: { branchId: branch } } },
    { branchId: null, patientId: null, callLog: { is: exclusiveBranchCallScope(branch) } },
  ] }] };
}

export function confirmationScope(branch: string | null): Prisma.NotificationEventWhereInput {
  return branch ? { AND: [{ appointment: { is: { branchId: branch } } }] } : {};
}

/** Clinic lines a branch may see: the ones that serve it, plus lines no branch owns yet. */
export function servedClinicScope(branch: string | null): Prisma.ReceptionistClinicWhereInput {
  if (!branch) return {};
  return { AND: [{ OR: [
    { locations: { some: { branchId: branch } } },
    { locations: { every: { branchId: null } } },
  ] }] };
}

export function optOutScope(branch: string | null): Prisma.ReceptionistOptOutWhereInput {
  if (!branch) return {};
  return { AND: [{ OR: [{ clinicId: null }, { clinic: { is: servedClinicScope(branch) } }] }] };
}

/** A campaign is a branch's when it books into that branch, or runs on a line wholly its own. */
export function outboundCampaignScope(branch: string | null): Prisma.ReceptionistOutboundCampaignWhereInput {
  if (!branch) return {};
  return { AND: [{ OR: [
    { defaultBranchId: branch },
    { defaultBranchId: null, clinic: { locations: { every: { branchId: branch } } } },
  ] }] };
}

/** Inside a visible campaign, hide recipients who belong to another branch. */
export function callTargetScope(branch: string | null): Prisma.ReceptionistCallTargetWhereInput {
  if (!branch) return {};
  return { AND: [
    { OR: [{ patientId: null }, { patient: { is: { branchId: branch } } }] },
    { OR: [{ appointmentId: null }, { appointment: { is: { branchId: branch } } }] },
    { OR: [
      { leadId: null },
      { lead: { is: { OR: [{ patientId: null }, { patient: { is: { branchId: branch } } }] } } },
    ] },
  ] };
}

// --- Route guards ------------------------------------------------------------

/** 404 unless the clinic line serves the caller's branch. */
export async function assertClinicVisible(request: FastifyRequest, clinicId: string, message = 'Clinic not found') {
  const branch = await limitedBranch(request);
  if (!branch) return;
  const found = await db.receptionistClinic.findFirst({
    where: { id: clinicId, tenantId: request.auth.tenantId, ...servedClinicScope(branch) },
    select: { id: true },
  });
  if (!found) throw request.server.httpErrors.notFound(message);
}

/** Changing a line's configuration changes it for every branch it serves. */
export async function assertClinicWritable(request: FastifyRequest, clinicId: string, message?: string) {
  const branch = await limitedBranch(request);
  if (!branch) return;
  await assertClinicVisible(request, clinicId, message);
  const outsiders = await db.receptionistLocation.count({
    where: { tenantId: request.auth.tenantId, clinicId, OR: [{ branchId: null }, { branchId: { not: branch } }] },
  });
  if (outsiders > 0) {
    throw request.server.httpErrors.forbidden('This clinic line also serves other branches; a tenant-wide administrator must change it.');
  }
}

/** A Studio campaign belongs to the clinic line it runs on. */
export async function assertStudioCampaignAccess(request: FastifyRequest, campaignId: string, access: 'read' | 'write') {
  if (!(await limitedBranch(request))) return;
  const campaign = await db.receptionistCampaign.findFirst({
    where: { id: campaignId, tenantId: request.auth.tenantId },
    select: { clinicId: true },
  });
  if (!campaign) throw request.server.httpErrors.notFound('Campaign not found');
  const guard = access === 'write' ? assertClinicWritable : assertClinicVisible;
  await guard(request, campaign.clinicId, 'Campaign not found');
}

/** 404 unless the outbound campaign belongs to the caller's branch. */
export async function assertOutboundCampaignAccess(request: FastifyRequest, campaignId: string) {
  const branch = await limitedBranch(request);
  if (!branch) return;
  const found = await db.receptionistOutboundCampaign.findFirst({
    where: { id: campaignId, tenantId: request.auth.tenantId, ...outboundCampaignScope(branch) },
    select: { id: true },
  });
  if (!found) throw request.server.httpErrors.notFound('Campaign not found');
}

/**
 * A branch user may keep a campaign only inside their own branch: it books into
 * that branch, or it names none and runs on a line wholly theirs.
 */
export async function assertOutboundPlacement(request: FastifyRequest, clinicId: string, defaultBranchId: string | null | undefined) {
  if (!(await limitedBranch(request))) return;
  await assertClinicVisible(request, clinicId);
  if (defaultBranchId) return assertBranchAccess(request, defaultBranchId);
  await assertClinicWritable(request, clinicId);
}
