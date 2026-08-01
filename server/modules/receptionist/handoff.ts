import { runWithWebhookTenantContext } from '../../lib/tenantContext';
import { acquireReceptionistCallLifecycleLock } from '../../lib/receptionist/callLifecycleLock';
import { lockActivePatient } from '../../lib/patientLifecycle';
import { resolveReceptionistProviderCallOwner } from '../../lib/tenantIngressResolvers';
import type { Prisma } from '../../generated/prisma/client';

// AI Receptionist analysis handoff. The legacy analysis path is request-only:
// it records scheduling intake for staff and never makes clinical decisions or
// books from unattested transcript fields.

const HANDOFF_SCOPE = 'receptionist.booking';

const REQUIRED_FIELD_LABEL: Record<string, string> = {
  firstName: 'first_name', lastName: 'last_name', phone: 'phone', email: 'email',
  preferredBranch: 'preferred_branch', preferredService: 'preferred_service', preferredDateTime: 'preferred_datetime',
};

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function collectFields(custom: Record<string, unknown>, fallbackPhone?: string | null) {
  const dt = str(custom.preferred_datetime)
    ?? (str(custom.preferred_date) && str(custom.preferred_time) ? `${str(custom.preferred_date)} ${str(custom.preferred_time)}` : str(custom.preferred_date));
  return {
    firstName: str(custom.first_name),
    lastName: str(custom.last_name),
    phone: str(custom.phone) ?? (fallbackPhone ?? undefined),
    email: str(custom.email),
    preferredBranch: str(custom.preferred_branch),
    preferredService: str(custom.preferred_service),
    preferredDateTime: dt,
  };
}

export interface HandoffResult { handled: boolean; status?: string; appointmentRequestId?: string; reason?: string }

async function completeRecoveredHandoff(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; retellCallId: string; request: { id: string; status: string } },
): Promise<HandoffResult> {
  const auditWhere = {
    tenantId: input.tenantId,
    action: 'receptionist.appointmentRequest.created',
    resource: 'receptionistBooking',
    resourceId: input.request.id,
  };
  if (!await tx.auditEvent.findFirst({ where: auditWhere, select: { id: true } })) {
    await tx.auditEvent.create({ data: {
      ...auditWhere, actorUserId: null, userAgent: 'retell-webhook',
      metadata: { status: input.request.status, recovered: true },
    } });
  }
  if (!await tx.businessEvent.findFirst({
    where: { tenantId: input.tenantId, eventType: 'receptionist.appointmentRequest.created', entityType: 'appointmentRequest', entityId: input.request.id },
    select: { id: true },
  })) {
    await tx.businessEvent.create({ data: {
      tenantId: input.tenantId, eventType: 'receptionist.appointmentRequest.created', entityType: 'appointmentRequest',
      entityId: input.request.id, sourceModule: 'receptionist', payload: { status: input.request.status, recovered: true },
    } });
  }
  await tx.idempotencyKey.upsert({
    where: { scope_key: { scope: HANDOFF_SCOPE, key: input.retellCallId } },
    update: { tenantId: input.tenantId, resultId: input.request.id },
    create: { tenantId: input.tenantId, scope: HANDOFF_SCOPE, key: input.retellCallId, resultId: input.request.id },
  });
  return { handled: true, status: input.request.status, appointmentRequestId: input.request.id, reason: 'duplicate_webhook' };
}

export async function runBookingHandoff(retellCallId: string, custom: Record<string, unknown>): Promise<HandoffResult> {
  // The minimal SECURITY DEFINER resolver returns an owner only for one unique
  // provider call. Every PHI read and mutation then occurs in tenant context.
  const discovered = await resolveReceptionistProviderCallOwner(retellCallId);
  if (!discovered) return { handled: false };

  return runWithWebhookTenantContext(discovered.tenantId, async tx => {
    await acquireReceptionistCallLifecycleLock(tx, {
      tenantId: discovered.tenantId,
      providerCallId: retellCallId,
      participant: 'analysis_handoff',
      // Stay below Prisma's 5s interactive-transaction budget so a contended
      // lock fails as a retryable PostgreSQL lock timeout, not an expired tx.
      timeoutMs: 4_000,
    });

    const callLog = await tx.receptionistCallLog.findFirst({
      where: { id: discovered.resourceId, tenantId: discovered.tenantId, retellCallId, outboundCampaignId: { not: null } },
      select: { id: true, tenantId: true, outboundCampaignId: true, callerPhone: true },
    });
    if (!callLog?.outboundCampaignId) return { handled: false };

    const claim = await tx.idempotencyKey.findUnique({
      where: { scope_key: { scope: HANDOFF_SCOPE, key: retellCallId } },
      select: { tenantId: true, resultId: true },
    });
    if (claim?.tenantId && claim.tenantId !== callLog.tenantId) throw new Error('receptionist_handoff_idempotency_scope_mismatch');
    if (claim?.resultId) {
      const result = await tx.appointmentRequest.findFirst({
        where: { id: claim.resultId, tenantId: callLog.tenantId, callLogId: callLog.id },
        select: { id: true, status: true },
      });
      if (!result) throw new Error('receptionist_handoff_idempotency_result_missing');
      return { handled: true, status: result.status, appointmentRequestId: result.id, reason: 'duplicate_webhook' };
    }

    // Recover legacy partial executions that committed a request before binding
    // a result. Missing evidence is repaired exactly once in this transaction.
    const existing = await tx.appointmentRequest.findUnique({
      where: { tenantId_callLogId: { tenantId: callLog.tenantId, callLogId: callLog.id } },
      select: { id: true, status: true },
    });
    if (existing) return completeRecoveredHandoff(tx, { tenantId: callLog.tenantId, retellCallId, request: existing });

    const campaign = await tx.receptionistOutboundCampaign.findFirst({
      where: { id: callLog.outboundCampaignId, tenantId: callLog.tenantId },
    });
    if (!campaign) return { handled: false };

    const collected = collectFields(custom, callLog.callerPhone);
    const required = campaign.requiredFields.length ? campaign.requiredFields : ['firstName', 'lastName', 'phone'];
    const missingFields = required.filter(key => !(collected as Record<string, string | undefined>)[key]);

    const matchOr: Prisma.PatientWhereInput[] = [];
    if (collected.phone) matchOr.push({ phone: collected.phone });
    if (collected.email) matchOr.push({ email: collected.email });
    const patientMatches = matchOr.length ? await tx.patient.findMany({
      where: {
        tenantId: callLog.tenantId,
        deletedAt: null,
        ...(campaign.defaultBranchId ? { branchId: campaign.defaultBranchId } : {}),
        OR: matchOr,
      },
      select: { id: true, branchId: true },
      take: 2,
    }) : [];
    const matchedPatient = patientMatches.length === 1 ? patientMatches[0] : null;
    // Lock order is call -> slot (not used by request-only handoff) -> patient.
    const patient = matchedPatient
      ? await lockActivePatient(tx, { tenantId: callLog.tenantId, patientId: matchedPatient.id, branchId: matchedPatient.branchId })
      : null;
    const branchId = campaign.defaultBranchId ?? patient?.branchId ?? null;

    const requestedDateTime = collected.preferredDateTime ? new Date(collected.preferredDateTime) : null;
    const validDateTime = requestedDateTime && !Number.isNaN(requestedDateTime.getTime()) ? requestedDateTime : null;
    const requestedLegacyDirect = campaign.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE';
    const baseData = {
      tenantId: callLog.tenantId,
      campaignId: campaign.id,
      callLogId: callLog.id,
      branchId,
      patientId: patient?.id,
      requestedService: collected.preferredService ?? campaign.defaultService ?? null,
      collectedName: [collected.firstName, collected.lastName].filter(Boolean).join(' ') || null,
      collectedPhone: collected.phone ?? null,
      collectedEmail: collected.email ?? null,
      rawCollectedFields: custom as Prisma.InputJsonValue,
      source: 'ai_receptionist',
    };

    let leadId: string | null = null;
    let status: 'MISSING_INFO' | 'PENDING_REVIEW';
    let reason: string;
    if (missingFields.length > 0) {
      status = 'MISSING_INFO';
      reason = `Missing required fields: ${missingFields.join(', ')}`;
    } else {
      status = 'PENDING_REVIEW';
      reason = requestedLegacyDirect
        ? 'Unattested direct booking mode was downgraded to staff review.'
        : 'Appointment request only — routed to staff review.';
      if (!patient?.id && collected.phone) {
        const lead = await tx.lead.create({ data: {
          tenantId: callLog.tenantId, name: baseData.collectedName ?? 'AI receptionist lead', phone: collected.phone,
          email: collected.email, channel: 'CALL', service: baseData.requestedService ?? 'Consultation',
          stage: 'new', source: 'ai_receptionist',
        } });
        leadId = lead.id;
      }
    }

    const request = await tx.appointmentRequest.create({ data: {
      ...baseData, leadId, requestedDateTime: validDateTime, status, missingFields, outcomeReason: reason,
    } });
    await tx.auditEvent.create({ data: {
      tenantId: callLog.tenantId, actorUserId: null, action: 'receptionist.appointmentRequest.created',
      resource: 'receptionistBooking', resourceId: request.id, userAgent: 'retell-webhook', metadata: { status, missingFields },
    } });
    await tx.businessEvent.create({ data: {
      tenantId: callLog.tenantId, eventType: 'receptionist.appointmentRequest.created', entityType: 'appointmentRequest',
      entityId: request.id, sourceModule: 'receptionist', payload: { status },
    } });
    // The claim is written last, but still inside the same transaction. A
    // trigger/audit/timeout failure therefore commits neither claim nor result.
    await tx.idempotencyKey.upsert({
      where: { scope_key: { scope: HANDOFF_SCOPE, key: retellCallId } },
      update: { tenantId: callLog.tenantId, resultId: request.id },
      create: { tenantId: callLog.tenantId, scope: HANDOFF_SCOPE, key: retellCallId, resultId: request.id },
    });
    return { handled: true, status, appointmentRequestId: request.id, reason };
  });
}

export { REQUIRED_FIELD_LABEL };
