import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { requirePortalAccess, requirePortalFeature, portalAudit } from '../../lib/portalAuth';
import { portalSelfView, submitSectionMutation, emitSectionSubmissionEffects, submitPacketMutation, emitPacketSubmissionEffects, readinessScore, SECTION_TYPES, IntakeSectionValidationError } from '../../lib/intake';
import { computeProviderSlots, findSlotConflict, formatClinicInstant, getLockedSchedulingPolicy, getSchedulingPolicy, isDoubleBookConflictError, resolveClinicLocalDateTime, resolveSchedulingService, unmetPreVisitRequirements, validateIanaTimezone } from '../../lib/scheduling';
import { handleAppointmentCancellationDepositTx, synchronizeDepositForAppointmentTx, toAmount } from '../../lib/deposits';
import { processAppointmentPaymentAuthorityIntents, revokeAppointmentPaymentAuthorityTx } from '../../lib/paymentAuthority';
import { acquireAppointmentPaymentAuthorityFence } from '../../lib/appointmentPaymentAuthorityFence';
import { canonicalDncDestination, recordActiveDncRequestTx } from '../../lib/receptionist/dncFence';
import { lockActivePatient, acquirePatientLifecycleLock, patientMutationBusyPayload } from '../../lib/patientLifecycle';
import { findPatientIdentityCollision, lockPatientIdentities, type PatientIdentity } from '../../lib/patientIdentity';
import { lockActivePortalAccountById, lockPortalContactFence, portalContactsAreUnique } from '../../lib/portalIdentityFence';

// Appointment states a patient can still act on from the portal. COMPLETED /
// ARRIVED / NO_SHOW are terminal-for-the-patient (staff-only from here on).
const PATIENT_MUTABLE_STATUSES = ['CONFIRMED', 'RISKY', 'WAITLIST'] as const;

const n = (v: unknown): number => typeof v === 'object' && v !== null && 'toString' in v ? Number(v) : Number(v) || 0;

async function reconcilePortalAccountIdentity(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    patientId: string;
    accountId: string;
    currentSessionHash: string;
    expectedAccountEmail: string | null;
    expectedAccountPhone: string | null;
    email?: string;
    phone?: string;
  },
): Promise<boolean> {
  const account = await lockActivePortalAccountById(tx, input, 'profile_reconciliation');
  if (!account) return false;
  if (account.email !== input.expectedAccountEmail || account.phone !== input.expectedAccountPhone) return false;
  const resultingEmail = input.email !== undefined ? input.email : account.email;
  const resultingPhone = input.phone !== undefined ? input.phone : account.phone;
  if (!resultingEmail && !resultingPhone) return false;
  if (!await portalContactsAreUnique(tx, {
    tenantId: input.tenantId,
    accountId: input.accountId,
    email: resultingEmail,
    phone: resultingPhone,
  })) return false;
  const contactChanged = (input.email !== undefined && account.email !== input.email)
    || (input.phone !== undefined && account.phone !== input.phone);
  const changed = await tx.patientPortalAccount.updateMany({
    where: { id: input.accountId, tenantId: input.tenantId, patientId: input.patientId, status: 'active' },
    data: { email: input.email, phone: input.phone },
  });
  if (changed.count !== 1) return false;
  if (contactChanged) {
    // Previously delivered one-time login links must not remain valid after a
    // contact/login identity correction. Active portal sessions remain valid.
    await tx.patientPortalToken.deleteMany({
      where: { tenantId: input.tenantId, accountId: input.accountId, usedAt: null, type: { in: ['magic_login', 'pending_magic_login'] } },
    });
    // A contact identity change preserves only the authenticated session that
    // performed it; every other live portal session is revoked server-side.
    await tx.patientPortalToken.updateMany({
      where: { tenantId: input.tenantId, accountId: input.accountId, usedAt: null, type: 'session', tokenHash: { not: input.currentSessionHash } },
      data: { usedAt: new Date() },
    });
  }
  return true;
}

// Patient-safe wording for insurance state (never the internal setup_required).
function safeInsuranceStatus(policy: { verificationStatus: string; verifiedAt: Date | null } | null): string {
  if (!policy) return 'needs_update';
  const s = policy.verificationStatus.toLowerCase();
  if (s.includes('verif') || s === 'active') {
    if (policy.verifiedAt && policy.verifiedAt > new Date(Date.now() - 30 * 86400000)) return 'verified_recently';
    return 'on_file';
  }
  if (s.includes('pending') || s.includes('review') || s === 'setup_required') return 'pending_review';
  if (s.includes('expire')) return 'expired';
  if (s.includes('fail') || s.includes('unable')) return 'unable_to_verify';
  return 'pending_review';
}

export function insuranceCardState(status: string): 'completed' | 'pending_review' | 'needs_update' | 'action_required' {
  if (status === 'verified_recently') return 'completed';
  if (status === 'needs_update') return 'needs_update';
  if (status === 'expired' || status === 'unable_to_verify') return 'action_required';
  return 'pending_review';
}
function intakeLabel(status: string): string {
  const s = status.toLowerCase();
  if (s === 'submitted' || s === 'reviewed') return 'completed';
  if (s === 'in_progress') return 'action_required';
  if (s === 'draft') return 'action_required';
  return 'pending_review';
}

function isPortalPolicyConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2004' || error.code === 'P2034')) return true;
  const message = error instanceof Error ? error.message : '';
  return message.includes('23P01') || message.includes('PatientInsurancePolicy_active_order_range_excl');
}

export const portalRoutes: FastifyPluginAsync = async app => {
  app.addHook('preHandler', requirePortalAccess());
  app.addHook('preHandler', requirePortalFeature());
  // A soft-deleted patient must not retain access through an otherwise-valid,
  // unexpired portal JWT.
  app.addHook('preHandler', async (request, reply) => {
    const portal = request.portal;
    if (!portal) return;
    const patient = await db.patient.findFirst({ where: { id: portal.patientId, tenantId: portal.tenantId, deletedAt: null }, select: { id: true } });
    if (!patient) return reply.code(401).send({ error: 'portal_unauthorized', message: 'This account is no longer active.' });
  });

  // ===== Dashboard (patient-safe summary) =================================
  app.get('/dashboard', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const now = new Date();
    const [patient, tenant, upcoming, requests, packet, payments, policy, estimate, account, documentCount, notificationCount] = await Promise.all([
      db.patient.findFirst({ where: { id: patientId, tenantId, deletedAt: null }, select: { firstName: true, lastName: true, branchId: true } }),
      db.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      db.appointment.findMany({ where: { tenantId, patientId, startsAt: { gte: now }, status: { notIn: ['CANCELED', 'NO_SHOW'] } }, orderBy: { startsAt: 'asc' }, take: 3, select: { id: true, service: true, startsAt: true, endsAt: true, status: true, providerRef: true, branch: { select: { id: true, name: true, timezone: true } } } }),
      db.appointmentRequest.count({ where: { tenantId, patientId, status: 'PENDING_REVIEW' } }),
      db.patientIntakePacket.findFirst({ where: { tenantId, patientId }, orderBy: { createdAt: 'desc' }, select: { id: true, status: true, readinessScore: true } }),
      db.paymentRequest.findMany({ where: { tenantId, patientId, status: { in: ['pending', 'requires_action', 'unpaid', 'requested'] } }, select: { amount: true, currency: true } }),
      db.patientInsurancePolicy.findFirst({ where: { tenantId, patientId, active: true }, orderBy: { createdAt: 'desc' }, select: { verificationStatus: true, verifiedAt: true } }),
      db.patientResponsibilityEstimate.findFirst({ where: { tenantId, patientId }, orderBy: { createdAt: 'desc' }, select: { id: true, acknowledgedAt: true } }),
      db.patientPortalAccount.findFirst({ where: { tenantId, patientId }, select: { paymentPolicyAckAt: true } }),
      db.patientIntakeDocument.count({ where: { tenantId, packet: { patientId } } }),
      db.notificationEvent.count({ where: { tenantId, patientId, recipientType: 'patient' } }),
    ]);

    const branchName = patient?.branchId ? (await db.branch.findUnique({ where: { id: patient.branchId }, select: { name: true } }))?.name ?? null : null;
    const unpaidByCurrency = new Map<string, number>();
    for (const payment of payments) unpaidByCurrency.set(payment.currency, (unpaidByCurrency.get(payment.currency) ?? 0) + n(payment.amount));
    const unpaidTotal = [...unpaidByCurrency.values()].reduce((sum, amount) => sum + amount, 0);
    const insuranceStatus = safeInsuranceStatus(policy);
    let nextAppointment: ReturnType<typeof safeAppt> | null;
    try { nextAppointment = upcoming[0] ? safeAppt(upcoming[0]) : null; }
    catch { return reply.code(409).send({ error: 'timezone_invalid', message: 'This clinic location needs staff timezone configuration before appointments can be displayed.' }); }
    const cards = {
      nextAppointment: nextAppointment ? { ...nextAppointment, state: 'scheduled' } : { state: 'unavailable' },
      intake: packet ? { state: intakeLabel(packet.status) } : { state: 'unavailable' },
      insurance: { state: insuranceCardState(insuranceStatus), detail: insuranceStatus },
      payment: unpaidTotal <= 0 ? { state: 'completed' }
        : unpaidByCurrency.size === 1 ? { state: 'payment_required', amount: unpaidTotal, currency: [...unpaidByCurrency.keys()][0] }
        : { state: 'payment_required', count: payments.length, detail: 'multiple_currencies' },
      estimate: estimate ? { state: estimate.acknowledgedAt ? 'completed' : 'action_required' } : { state: 'unavailable' },
      appointmentRequests: requests > 0 ? { state: 'pending_review', count: requests } : { state: 'completed' },
      documents: documentCount > 0 ? { state: 'on_file', count: documentCount, downloadAvailable: false } : { state: 'unavailable' },
      notifications: notificationCount > 0 ? { state: 'on_file', count: notificationCount } : { state: 'unavailable' },
      results: { state: 'unavailable', detail: 'patient_release_workflow_not_configured' },
    };
    return {
      displayName: `${patient?.firstName ?? ''} ${patient?.lastName ?? ''}`.trim() || 'Patient',
      clinicName: tenant?.name ?? 'Your clinic',
      branchName,
      cards,
      paymentPolicyAcknowledged: !!account?.paymentPolicyAckAt,
      allowedActions: ['view_appointments', 'request_appointment', 'continue_intake', 'update_insurance', 'view_payments', 'acknowledge_estimate', 'view_document_metadata', 'view_notifications', 'update_preferences'],
      deepLinkTargets: { appointments: '/client/appointments', requests: '/client/requests', intake: '/client/intake', insurance: '/client/insurance', payments: '/client/payments', documents: '/client/documents', notifications: '/client/notifications', profile: '/client/profile', preferences: '/client/preferences' },
    };
  });

  // ===== Appointments =====================================================
  app.get('/appointments', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const now = new Date();
    const rows = await db.appointment.findMany({ where: { tenantId, patientId }, orderBy: { startsAt: 'desc' }, take: 50, select: { id: true, service: true, startsAt: true, endsAt: true, status: true, providerRef: true, branch: { select: { id: true, name: true, timezone: true } } } });
    try {
      return {
        upcoming: rows.filter(r => r.startsAt >= now && !['CANCELED', 'NO_SHOW'].includes(r.status)).map(safeAppt),
        past: rows.filter(r => r.startsAt < now || ['CANCELED', 'NO_SHOW'].includes(r.status)).slice(0, 20).map(safeAppt),
      };
    } catch {
      return reply.code(409).send({ error: 'timezone_invalid', message: 'This clinic location needs staff timezone configuration before appointments can be displayed.' });
    }
  });
  app.get('/appointments/:id', async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const a = await db.appointment.findFirst({ where: { id, tenantId, patientId }, select: { id: true, service: true, startsAt: true, endsAt: true, status: true, providerRef: true, branch: { select: { id: true, name: true, timezone: true } } } });
    if (!a) return reply.code(404).send({ error: 'not_found' });
    try { return safeAppt(a); }
    catch { return reply.code(409).send({ error: 'timezone_invalid', message: 'This clinic location needs staff timezone configuration before this appointment can be displayed.' }); }
  });

  // ===== Appointment requests (submit for staff review; idempotent) ======
  app.get('/appointment-requests', async request => {
    const { tenantId, patientId } = request.portal!;
    const rows = await db.appointmentRequest.findMany({ where: { tenantId, patientId }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, requestedService: true, requestedDateTime: true, status: true, createdAt: true } });
    return rows.map(r => ({ id: r.id, service: r.requestedService, requestedDateTime: r.requestedDateTime?.toISOString() ?? null, status: r.status, createdAt: r.createdAt.toISOString() }));
  });
  app.post('/appointment-requests', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const body = z.object({ service: z.string().trim().min(2).max(120), requestedDateTime: z.coerce.date().optional(), notes: z.string().trim().max(500).optional() }).parse(request.body);
    let result;
    try {
      result = await db.$transaction(async tx => {
        const active = await lockActivePatient(tx, { tenantId, patientId });
        if (!active) return { inactive: true } as const;
        const patient = await tx.patient.findUniqueOrThrow({ where: { id: patientId }, select: { branchId: true, firstName: true, lastName: true, email: true, phone: true } });
        // Idempotency check runs under the same lifecycle lock as creation.
        const existing = await tx.appointmentRequest.findFirst({ where: { tenantId, patientId, status: 'PENDING_REVIEW', requestedService: body.service, requestedDateTime: body.requestedDateTime ?? null } });
        if (existing) return { existing } as const;
        const created = await tx.appointmentRequest.create({ data: { tenantId, branchId: patient?.branchId ?? null, patientId, requestedService: body.service, requestedDateTime: body.requestedDateTime, collectedName: `${patient?.firstName ?? ''} ${patient?.lastName ?? ''}`.trim(), collectedEmail: patient?.email ?? null, collectedPhone: patient?.phone ?? null, source: 'patient_portal', status: 'PENDING_REVIEW', rawCollectedFields: body.notes ? { notes: body.notes } : undefined } });
        await portalAudit(tenantId, 'portal.appointmentRequest.created', created.id, request, { service: body.service }, { critical: true, tx });
        return { created } as const;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if ('inactive' in result) return reply.code(401).send({ error: 'portal_unauthorized' });
    if ('existing' in result && result.existing) return reply.code(200).send({ id: result.existing.id, status: result.existing.status, deduped: true });
    return reply.code(201).send({ id: result.created.id, status: result.created.status, deduped: false });
  });

  // ===== Self-scheduling (direct booking on real availability) ===========
  // Patient books a real open slot for THEMSELVES (patientId from the portal
  // session, never the body), against providers in their own clinic. Slot math
  // + conflict checks are backend-owned (lib/scheduling.ts); booking is
  // conflict-safe in a transaction, and gated by the tenant's SchedulingPolicy
  // (self-book toggle, horizon/notice, pre-visit requirements). Distinct from
  // request-mode above.

  app.get('/booking/providers', async request => {
    const { tenantId, patientId } = request.portal!;
    const patient = await db.patient.findFirst({ where: { id: patientId, tenantId, deletedAt: null }, select: { branchId: true } });
    if (!patient) return [];
    const providers = await db.providerProfile.findMany({
      where: { tenantId, branchId: patient.branchId },
      select: { id: true, specialty: true, rating: true, reviewCount: true, user: { select: { displayName: true } } },
      orderBy: { rating: 'desc' },
    });
    // Patient-safe fields only — no utilization/revenue/internal metrics.
    return providers.map(p => ({ id: p.id, name: p.user.displayName, specialty: p.specialty, rating: n(p.rating), reviewCount: p.reviewCount }));
  });

  async function loadBookableProvider(tenantId: string, patientId: string, providerId: string) {
    const patient = await db.patient.findFirst({ where: { id: patientId, tenantId, deletedAt: null }, select: { branchId: true } });
    if (!patient) return null;
    return db.providerProfile.findFirst({ where: { id: providerId, tenantId, branchId: patient.branchId }, select: { id: true, branchId: true, branch: { select: { name: true, timezone: true, active: true } } } });
  }

  app.get('/booking/providers/:providerId/slots', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const { providerId } = z.object({ providerId: z.string().uuid() }).parse(request.params);
    const { date, durationMin, serviceCatalogItemId, service: serviceName } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), durationMin: z.coerce.number().int().min(5).max(240).optional(), serviceCatalogItemId: z.string().uuid().optional(), service: z.string().trim().max(160).optional() }).parse(request.query);
    const provider = await loadBookableProvider(tenantId, patientId, providerId);
    if (!provider) return reply.code(404).send({ error: 'not_found' });
    if (!provider.branch.active) return reply.code(409).send({ error: 'branch_inactive', message: 'Online scheduling is unavailable for this clinic location.' });
    try { validateIanaTimezone(provider.branch.timezone); }
    catch { return reply.code(409).send({ error: 'timezone_invalid', message: 'This clinic location needs staff timezone configuration before online scheduling can continue.' }); }
    const policy = await getSchedulingPolicy(tenantId);
    if (!policy.selfBookEnabled) return reply.code(403).send({ error: 'self_book_disabled', message: policy.configurationNotice ?? 'Online self-booking is not available at this clinic.' });
    const service = await resolveSchedulingService({ tenantId, serviceCatalogItemId, service: serviceName, fallbackDurationMin: durationMin });
    if (!service) return reply.code(400).send({ error: 'invalid_service' });
    const slots = await computeProviderSlots({ tenantId, providerProfileId: providerId, dateISO: date, durationMin: service.durationMin });
    return {
      providerId, branchId: provider.branchId, branchName: provider.branch.name, timezone: provider.branch.timezone, date,
      slots: slots.map(slot => ({
        startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
        startsAtLocal: formatClinicInstant(slot.startsAt, provider.branch.timezone),
        endsAtLocal: formatClinicInstant(slot.endsAt, provider.branch.timezone),
      })),
    };
  });

  app.post('/booking/providers/:providerId/book', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const { providerId } = z.object({ providerId: z.string().uuid() }).parse(request.params);
    const body = z.object({
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      localTime: z.string().regex(/^\d{2}:\d{2}$/),
      timezone: z.string().trim().min(1).max(80),
      durationMin: z.number().int().min(5).max(240).optional(),
      serviceCatalogItemId: z.string().uuid().optional(),
      reason: z.string().trim().min(2).max(160),
      channel: z.enum(['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'CALL', 'VIDEO']).default('EMAIL'),
    }).parse(request.body);
    const provider = await loadBookableProvider(tenantId, patientId, providerId);
    if (!provider) return reply.code(404).send({ error: 'not_found' });
    if (!provider.branch.active) return reply.code(409).send({ error: 'branch_inactive', message: 'Online scheduling is unavailable for this clinic location.' });
    try { validateIanaTimezone(provider.branch.timezone); }
    catch { return reply.code(409).send({ error: 'timezone_invalid', message: 'This clinic location needs staff timezone configuration before online scheduling can continue.' }); }
    if (body.timezone !== provider.branch.timezone) return reply.code(409).send({ error: 'timezone_mismatch', message: 'The selected slot timezone no longer matches this clinic location. Refresh available times.' });
    const resolution = resolveClinicLocalDateTime(body.localDate, body.localTime, provider.branch.timezone);
    if (resolution.kind !== 'valid') return reply.code(409).send({ error: `local_time_${resolution.kind}`, message: 'The selected local time is not uniquely valid in this clinic timezone. Refresh available times.' });
    const startsAt = resolution.instant;
    const service = await resolveSchedulingService({ tenantId, serviceCatalogItemId: body.serviceCatalogItemId, service: body.reason, fallbackDurationMin: body.durationMin });
    if (!service) return reply.code(400).send({ error: 'invalid_service', message: 'Select an active service before booking.' });

    // Per-tenant self-scheduling policy: toggle, booking horizon/notice, and
    // pre-visit requirement gates — all backend-enforced.
    const policy = await getSchedulingPolicy(tenantId);
    if (!policy.selfBookEnabled) return reply.code(403).send({ error: 'self_book_disabled', message: 'Online self-booking is not available at this clinic.' });

    const now = Date.now();
    if (startsAt.getTime() < now + policy.minNoticeHours * 3600_000) {
      return reply.code(400).send({ error: 'too_soon', message: `Bookings require at least ${policy.minNoticeHours} hours notice.` });
    }
    if (startsAt > new Date(now + policy.maxHorizonDays * 86400000)) {
      return reply.code(400).send({ error: 'too_far_out', message: `Bookings are limited to the next ${policy.maxHorizonDays} days.` });
    }

    // Block confirmation until pre-visit requirements (intake/eligibility) are met.
    const unmet = await unmetPreVisitRequirements(tenantId, patientId, policy);
    if (unmet.length > 0) {
      await portalAudit(tenantId, 'portal.appointment.book_blocked', null, request, { providerId, unmet });
      return reply.code(422).send({ error: 'pre_visit_requirements_unmet', unmet, message: 'Please complete the required pre-visit steps before booking.' });
    }

    const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);

    // DB exclusion constraint is the final guard if a concurrent booking races
    // past the in-transaction conflict check.
    let result:
      | { conflict: Awaited<ReturnType<typeof findSlotConflict>> | 'patient_inactive' }
      | { appointment: Awaited<ReturnType<typeof db.appointment.create>>; deposit: Awaited<ReturnType<typeof synchronizeDepositForAppointmentTx>> };
    try {
      result = await db.$transaction(async tx => {
        const patient = await lockActivePatient(tx, { tenantId, patientId, branchId: provider.branchId });
        if (!patient) return { conflict: 'patient_inactive' as const };
        const currentPolicy = await getLockedSchedulingPolicy(tenantId, tx);
        if (!currentPolicy.selfBookEnabled) throw app.httpErrors.forbidden('Online self-booking is not available at this clinic.');
        const transactionNow = Date.now();
        if (startsAt.getTime() < transactionNow + currentPolicy.minNoticeHours * 3600_000) {
          throw app.httpErrors.badRequest(`Bookings require at least ${currentPolicy.minNoticeHours} hours notice.`);
        }
        if (startsAt.getTime() > transactionNow + currentPolicy.maxHorizonDays * 86400000) {
          throw app.httpErrors.badRequest(`Bookings are limited to the next ${currentPolicy.maxHorizonDays} days.`);
        }
        const currentUnmet = await unmetPreVisitRequirements(tenantId, patientId, currentPolicy, tx);
        if (currentUnmet.length > 0) throw app.httpErrors.unprocessableEntity('Please complete the required pre-visit steps before booking.');
        const currentProvider = await tx.providerProfile.findFirst({
          where: { id: providerId, tenantId, branchId: provider.branchId },
          select: { branch: { select: { active: true, timezone: true } } },
        });
        if (!currentProvider?.branch.active) throw app.httpErrors.conflict('Online scheduling is unavailable for this clinic location.');
        let currentTimezone: string;
        try { currentTimezone = validateIanaTimezone(currentProvider.branch.timezone); }
        catch { throw app.httpErrors.conflict('This clinic location needs staff timezone configuration before online scheduling can continue.'); }
        if (body.timezone !== currentTimezone) throw app.httpErrors.conflict('The selected slot timezone no longer matches this clinic location. Refresh available times.');
        const conflict = await findSlotConflict({ tenantId, providerProfileId: providerId, startsAt, durationMin: service.durationMin }, tx);
        if (conflict) return { conflict } as const;
        const exactSlots = await computeProviderSlots({ tenantId, providerProfileId: providerId, dateISO: body.localDate, durationMin: service.durationMin }, tx);
        if (!exactSlots.some(slot => slot.startsAt.getTime() === startsAt.getTime())) return { conflict: 'outside_availability' as const };
        const appointment = await tx.appointment.create({
          data: { tenantId, branchId: provider.branchId, patientId, providerProfileId: providerId, providerRef: providerId, service: service.name, serviceCatalogItemId: service.id, startsAt, endsAt, status: 'CONFIRMED', channel: body.channel },
        });
        await portalAudit(tenantId, 'portal.appointment.booked', appointment.id, request, { providerId }, { critical: true, tx });
        const deposit = await synchronizeDepositForAppointmentTx(tx, tenantId, appointment.id, { actorUserId: null });
        if (deposit.manualReviewRequired) throw new Error('new_appointment_deposit_manual_review_invariant');
        return { appointment, deposit } as const;
      });
    } catch (error) {
      if (isDoubleBookConflictError(error)) return reply.code(409).send({ error: 'slot_unavailable', reason: 'already_booked' });
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if ('conflict' in result) return reply.code(409).send({ error: 'slot_unavailable', reason: result.conflict });

    return reply.code(201).send({
      ...safeAppt({ ...result.appointment, branch: { id: provider.branchId, name: provider.branch.name, timezone: provider.branch.timezone } }),
      deposit: result.deposit,
    });
  });

  // ===== Self cancel / reschedule =========================================
  // The patient acts on THEIR OWN appointment only. Ownership is enforced by a
  // findFirst scoped to BOTH the session tenantId AND patientId — a 404 (never a
  // 403) is returned otherwise, so one patient can never confirm the existence
  // of, or touch, another patient's appointment. The clinic SchedulingPolicy's
  // min-notice window bounds how late a self-service change is allowed; deposits
  // reuse the same staff-path helpers (void unpaid, flag paid for MANUAL refund —
  // never a faked refund).

  app.post('/appointments/:id/cancel', async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const body = z.object({ reason: z.string().trim().max(240).optional() }).parse(request.body ?? {});
    // STRICT ownership: must belong to this patient AND tenant, or 404.
    const appt = await db.appointment.findFirst({ where: { id, tenantId, patientId, deletedAt: null } });
    if (!appt) return reply.code(404).send({ error: 'not_found' });
    if (appt.status !== 'CANCELED' && !PATIENT_MUTABLE_STATUSES.includes(appt.status as (typeof PATIENT_MUTABLE_STATUSES)[number])) {
      return reply.code(409).send({ error: 'not_cancellable', message: 'This appointment can no longer be changed online. Please contact the clinic.' });
    }

    // Min-notice window: a patient may not self-cancel inside the clinic's notice window.
    const policy = await getSchedulingPolicy(tenantId);
    if (appt.status !== 'CANCELED' && policy.minNoticeHours > 0 && Date.now() > appt.startsAt.getTime() - policy.minNoticeHours * 3600_000) {
      return reply.code(422).send({ error: 'too_late_to_cancel', message: `Cancellations require at least ${policy.minNoticeHours} hours notice. Please contact the clinic to cancel.` });
    }

    let deposit;
    try {
      deposit = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId, branchId: appt.branchId })) return { inactive: true } as const;
        await acquireAppointmentPaymentAuthorityFence(tx, tenantId, id);
        const currentPolicy = await getLockedSchedulingPolicy(tenantId, tx);
        const current = await tx.appointment.findFirst({ where: { id, tenantId, patientId, deletedAt: null }, select: { status: true, startsAt: true } });
        if (!current) return { changed: true } as const;
        if (current.status === 'CANCELED') {
          const cancellation = await handleAppointmentCancellationDepositTx(tx, tenantId, id, null, request.id);
          if (cancellation.revokedPaymentAuthorities > 0) {
            await portalAudit(tenantId, 'portal.appointment.cancellation_reconciled', id, request, {
              revokedPaymentAuthorities: cancellation.revokedPaymentAuthorities,
            }, { critical: true, tx });
          }
          return { deduped: true, needsManualRefund: cancellation.needsManualRefund } as const;
        }
        if (!PATIENT_MUTABLE_STATUSES.includes(current.status as (typeof PATIENT_MUTABLE_STATUSES)[number])) return { changed: true } as const;
        if (currentPolicy.minNoticeHours > 0 && Date.now() > current.startsAt.getTime() - currentPolicy.minNoticeHours * 3600_000) return { tooLate: true } as const;
        const changed = await tx.appointment.updateMany({
          where: { id, tenantId, patientId, status: current.status, deletedAt: null },
          data: { status: 'CANCELED' },
        });
        if (changed.count !== 1) return { changed: true } as const;
        const cancellation = await handleAppointmentCancellationDepositTx(tx, tenantId, id, null, request.id);
        const needsManualRefund = cancellation.needsManualRefund;
        await portalAudit(tenantId, 'portal.appointment.cancelled', id, request, { reason: body.reason ?? null, needsManualRefund }, { critical: true, tx });
        return { needsManualRefund, revokedPaymentAuthorities: cancellation.revokedPaymentAuthorities } as const;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if ('inactive' in deposit) return reply.code(401).send({ error: 'portal_unauthorized' });
    if ('tooLate' in deposit) return reply.code(422).send({ error: 'too_late_to_cancel', message: `Cancellations require at least ${policy.minNoticeHours} hours notice. Please contact the clinic to cancel.` });
    if ('changed' in deposit) return reply.code(409).send({ error: 'not_cancellable', message: 'This appointment changed while you were viewing it. Refresh and contact the clinic if needed.' });
    await processAppointmentPaymentAuthorityIntents(tenantId, id);
    if ('deduped' in deposit) return { id, status: 'CANCELED', deduped: true, deposit: { needsManualRefund: deposit.needsManualRefund } };
    return { id, status: 'CANCELED', deposit: { needsManualRefund: deposit.needsManualRefund } };
  });

  app.post('/appointments/:id/reschedule', async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const body = z.object({
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      localTime: z.string().regex(/^\d{2}:\d{2}$/),
      timezone: z.string().trim().min(1).max(80),
      durationMin: z.number().int().min(5).max(240).optional(),
    }).strict().parse(request.body);
    // STRICT ownership: must belong to this patient AND tenant, or 404.
    const appt = await db.appointment.findFirst({ where: { id, tenantId, patientId, deletedAt: null }, include: { branch: { select: { active: true, timezone: true } } } });
    if (!appt) return reply.code(404).send({ error: 'not_found' });
    if (appt.status === 'CANCELED') return reply.code(409).send({ error: 'not_reschedulable', message: 'A cancelled appointment cannot be rescheduled. Please book a new time.' });
    if (!PATIENT_MUTABLE_STATUSES.includes(appt.status as (typeof PATIENT_MUTABLE_STATUSES)[number])) {
      return reply.code(409).send({ error: 'not_reschedulable', message: 'This appointment can no longer be changed online. Please contact the clinic.' });
    }

    const policy = await getSchedulingPolicy(tenantId);
    if (!policy.selfBookEnabled) return reply.code(403).send({ error: 'self_book_disabled', message: 'Online self-scheduling is not available at this clinic.' });
    if (!appt.branch.active) return reply.code(409).send({ error: 'branch_inactive', message: 'Online scheduling is unavailable for this clinic location.' });
    let initialTimezone: string;
    try { initialTimezone = validateIanaTimezone(appt.branch.timezone); }
    catch { return reply.code(409).send({ error: 'timezone_invalid', message: 'This clinic location needs staff timezone configuration before online scheduling can continue.' }); }
    if (body.timezone !== initialTimezone) return reply.code(409).send({ error: 'timezone_mismatch', message: 'The appointment timezone changed. Refresh before choosing another time.' });
    const initialResolution = resolveClinicLocalDateTime(body.localDate, body.localTime, initialTimezone);
    if (initialResolution.kind !== 'valid') return reply.code(409).send({ error: `local_time_${initialResolution.kind}`, message: 'The selected local time is not uniquely valid in this clinic timezone. Choose another time.' });
    const requestedStartsAt = initialResolution.instant;

    const now = Date.now();
    // Moving an imminent appointment inside the notice window is a staff action.
    if (policy.minNoticeHours > 0 && now > appt.startsAt.getTime() - policy.minNoticeHours * 3600_000) {
      return reply.code(422).send({ error: 'too_late_to_reschedule', message: `Changes require at least ${policy.minNoticeHours} hours notice. Please contact the clinic.` });
    }
    // The NEW time respects the same notice/horizon gates as a fresh booking.
    if (requestedStartsAt.getTime() < now + policy.minNoticeHours * 3600_000) {
      return reply.code(400).send({ error: 'too_soon', message: `Bookings require at least ${policy.minNoticeHours} hours notice.` });
    }
    if (requestedStartsAt > new Date(now + policy.maxHorizonDays * 86400000)) {
      return reply.code(400).send({ error: 'too_far_out', message: `Bookings are limited to the next ${policy.maxHorizonDays} days.` });
    }

    // Conflict-safe move: in-transaction check excludes self; the DB exclusion
    // constraint is the final guard against a concurrent booking racing in.
    let result:
      | { conflict: Awaited<ReturnType<typeof findSlotConflict>> }
      | { appointment: Awaited<ReturnType<typeof db.appointment.update>>; branch: { id: string; name: string; timezone: string }; deposit: Awaited<ReturnType<typeof synchronizeDepositForAppointmentTx>> }
      | { depositManualReview: true }
      | { reviewRequest: { id: string; status: string; deduped: boolean } };
    try {
      result = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId, branchId: appt.branchId })) throw app.httpErrors.unauthorized('This account is no longer active.');
        await acquireAppointmentPaymentAuthorityFence(tx, tenantId, id);
        const currentPolicy = await getLockedSchedulingPolicy(tenantId, tx);
        if (!currentPolicy.selfBookEnabled) throw app.httpErrors.forbidden('Online self-scheduling is not available at this clinic.');
        const current = await tx.appointment.findFirst({
          where: { id, tenantId, patientId, deletedAt: null },
          include: { branch: { select: { id: true, name: true, active: true, timezone: true } } },
        });
        if (!current) throw app.httpErrors.notFound('Appointment not found');
        if (!PATIENT_MUTABLE_STATUSES.includes(current.status as (typeof PATIENT_MUTABLE_STATUSES)[number])) throw app.httpErrors.conflict('This appointment can no longer be changed online.');
        if (!current.branch.active) throw app.httpErrors.conflict('Online scheduling is unavailable for this clinic location.');
        let branchTimezone: string;
        try { branchTimezone = validateIanaTimezone(current.branch.timezone); }
        catch { throw app.httpErrors.conflict('This clinic location needs staff timezone configuration before online scheduling can continue.'); }
        if (body.timezone !== branchTimezone) throw app.httpErrors.conflict('The appointment timezone changed. Refresh before choosing another time.');
        const resolution = resolveClinicLocalDateTime(body.localDate, body.localTime, branchTimezone);
        if (resolution.kind !== 'valid') throw app.httpErrors.conflict('The selected local time is not uniquely valid in this clinic timezone. Choose another time.');
        const startsAt = resolution.instant;
        const transactionNow = Date.now();
        if (currentPolicy.minNoticeHours > 0 && transactionNow > current.startsAt.getTime() - currentPolicy.minNoticeHours * 3600_000) {
          throw app.httpErrors.unprocessableEntity(`Changes require at least ${currentPolicy.minNoticeHours} hours notice. Please contact the clinic.`);
        }
        if (startsAt.getTime() < transactionNow + currentPolicy.minNoticeHours * 3600_000) {
          throw app.httpErrors.badRequest(`Bookings require at least ${currentPolicy.minNoticeHours} hours notice.`);
        }
        if (startsAt.getTime() > transactionNow + currentPolicy.maxHorizonDays * 86400000) {
          throw app.httpErrors.badRequest(`Bookings are limited to the next ${currentPolicy.maxHorizonDays} days.`);
        }
        const currentUnmet = await unmetPreVisitRequirements(tenantId, patientId, currentPolicy, tx);
        if (currentUnmet.length > 0) throw app.httpErrors.unprocessableEntity('Please complete the required pre-visit steps before rescheduling.');

        if (!current.providerProfileId) {
          const existing = await tx.appointmentRequest.findFirst({
            where: { tenantId, patientId, branchId: current.branchId, status: 'PENDING_REVIEW', source: 'patient_portal_reschedule', requestedService: current.service, requestedDateTime: startsAt },
            select: { id: true, status: true },
          });
          if (existing) return { reviewRequest: { ...existing, deduped: true } } as const;
          const patient = await tx.patient.findFirst({ where: { id: patientId, tenantId, deletedAt: null }, select: { firstName: true, lastName: true, email: true, phone: true } });
          if (!patient) throw app.httpErrors.notFound('Patient not found');
          const review = await tx.appointmentRequest.create({ data: {
            tenantId, branchId: current.branchId, patientId, requestedService: current.service, requestedDateTime: startsAt,
            collectedName: `${patient.firstName} ${patient.lastName}`.trim(), collectedEmail: patient.email, collectedPhone: patient.phone,
            source: 'patient_portal_reschedule', status: 'PENDING_REVIEW',
            rawCollectedFields: { sourceAppointmentId: current.id, requestedLocalDate: body.localDate, requestedLocalTime: body.localTime, timezone: branchTimezone },
          }, select: { id: true, status: true } });
          await portalAudit(tenantId, 'portal.appointment.reschedule_review_requested', id, request, { requestId: review.id, startsAt: startsAt.toISOString(), branchTimezone }, { critical: true, tx });
          return { reviewRequest: { ...review, deduped: false } } as const;
        }

        const service = await resolveSchedulingService({ tenantId, serviceCatalogItemId: current.serviceCatalogItemId, service: current.service, fallbackDurationMin: body.durationMin ?? Math.max(5, Math.round((current.endsAt.getTime() - current.startsAt.getTime()) / 60_000)) }, tx);
        if (!service) throw app.httpErrors.conflict('This service must be reviewed by staff before rescheduling.');
        const conflict = await findSlotConflict({ tenantId, providerProfileId: current.providerProfileId, startsAt, durationMin: service.durationMin, excludeAppointmentId: current.id }, tx);
        if (conflict) return { conflict } as const;
        const exactSlots = await computeProviderSlots({ tenantId, providerProfileId: current.providerProfileId, dateISO: body.localDate, durationMin: service.durationMin, excludeAppointmentId: current.id }, tx);
        if (!exactSlots.some(slot => slot.startsAt.getTime() === startsAt.getTime())) return { conflict: 'outside_availability' as const };
        const collectedRequirement = await tx.depositRequirement.findFirst({
          where: { tenantId, appointmentId: id, status: { notIn: ['cancelled', 'waived'] } },
          select: { status: true, collectedAmount: true },
        });
        const succeededPayment = await tx.paymentTransaction.findFirst({
          where: { tenantId, appointmentId: id, status: 'succeeded' }, select: { id: true },
        });
        const settledPaymentRequest = await tx.paymentRequest.findFirst({
          where: { tenantId, appointmentId: id, status: { in: ['collected', 'paid'] } }, select: { id: true },
        });
        if (succeededPayment || settledPaymentRequest || (collectedRequirement && (collectedRequirement.status === 'collected' || toAmount(collectedRequirement.collectedAmount) > 0))) {
          await portalAudit(tenantId, 'portal.appointment.reschedule_deposit_review_required', id, request, {
            requestedStartsAt: startsAt.toISOString(),
            reason: succeededPayment ? 'succeeded_payment' : settledPaymentRequest ? 'settled_payment_request' : 'collected_deposit',
          }, { critical: true, tx });
          return { depositManualReview: true } as const;
        }
        const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);
        const changed = await tx.appointment.updateMany({
          where: { id, tenantId, patientId, status: current.status, deletedAt: null },
          data: { startsAt, endsAt, service: service.name, serviceCatalogItemId: service.id },
        });
        if (changed.count !== 1) return { conflict: 'already_booked' as const };
        const appointment = await tx.appointment.findUniqueOrThrow({ where: { id } });
        await revokeAppointmentPaymentAuthorityTx(tx, { tenantId, appointmentId: id, actorUserId: null, requestId: request.id, reason: 'appointment_rescheduled' });
        const deposit = await synchronizeDepositForAppointmentTx(tx, tenantId, id, { actorUserId: null });
        if (deposit.manualReviewRequired) throw new Error('reschedule_deposit_manual_review_race');
        await portalAudit(tenantId, 'portal.appointment.rescheduled', id, request, { startsAt: startsAt.toISOString(), branchTimezone }, { critical: true, tx });
        return { appointment, branch: { id: current.branch.id, name: current.branch.name, timezone: branchTimezone }, deposit } as const;
      });
    } catch (error) {
      if (isDoubleBookConflictError(error)) return reply.code(409).send({ error: 'slot_unavailable', reason: 'already_booked', message: 'That time is no longer available. Please pick another.' });
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if ('conflict' in result) {
      const message = result.conflict === 'outside_availability' ? 'That time is outside the provider\'s available hours. Please pick another.'
        : result.conflict === 'in_past' ? 'That time is in the past. Please pick a future time.'
        : 'That time is no longer available. Please pick another.';
      return reply.code(409).send({ error: 'slot_unavailable', reason: result.conflict, message });
    }
    if ('reviewRequest' in result) {
      return reply.code(202).send({ status: 'PENDING_REVIEW', reviewRequest: result.reviewRequest, message: 'Your preferred time was sent to clinic staff for review. The existing appointment was not changed.' });
    }
    if ('depositManualReview' in result) {
      return reply.code(409).send({
        error: 'deposit_manual_review_required',
        message: 'This appointment has a collected deposit. The clinic must review deposit handling before the appointment can be moved; the appointment was not changed.',
      });
    }
    await processAppointmentPaymentAuthorityIntents(tenantId, id);
    return { ...safeAppt({ ...result.appointment, branch: result.branch }), deposit: result.deposit };
  });

  // ===== Intake (reuse the Patient Intake engine) ========================
  app.get('/intake', async request => {
    const { tenantId, patientId } = request.portal!;
    const packets = await db.patientIntakePacket.findMany({ where: { tenantId, patientId }, orderBy: { createdAt: 'desc' }, include: { sections: { select: { sectionType: true, status: true, data: true } } } });
    return packets.map(p => ({ id: p.id, status: p.status, label: intakeLabel(p.status), readinessScore: readinessScore(p.sections), createdAt: p.createdAt.toISOString() }));
  });
  app.get('/intake/:packetId', async (request, reply) => {
    const { packetId } = z.object({ packetId: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const packet = await db.patientIntakePacket.findFirst({ where: { id: packetId, tenantId, patientId }, include: { sections: { orderBy: { sectionType: 'asc' } } } });
    if (!packet) return reply.code(404).send({ error: 'not_found' });
    return portalSelfView(tenantId, packet, packet.sections);
  });
  app.post('/intake/:packetId/sections', async (request, reply) => {
    const { packetId } = z.object({ packetId: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const body = z.object({ sectionType: z.enum(SECTION_TYPES), data: z.record(z.string(), z.unknown()) }).strict().parse(request.body);
    const packet = await db.patientIntakePacket.findFirst({ where: { id: packetId, tenantId, patientId }, select: { id: true } });
    if (!packet) return reply.code(404).send({ error: 'not_found' });
    let outcome;
    try {
      outcome = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId })) throw app.httpErrors.unauthorized('This account is no longer active.');
        const mutation = await submitSectionMutation(tx, tenantId, packetId, body.sectionType, body.data as Record<string, unknown>, { source: 'patient_portal' });
        await portalAudit(tenantId, 'portal.intake.updated', packetId, request, { sectionType: body.sectionType }, { critical: true, tx });
        return mutation;
      });
    } catch (error) {
      if (error instanceof IntakeSectionValidationError) return reply.code(422).send({ error: 'intake_section_invalid', message: 'Please correct the highlighted fields.', fieldErrors: error.issues });
      const code = error instanceof Error ? error.message : '';
      if (code === 'packet_read_only') return reply.code(409).send({ error: 'intake_read_only', message: 'This intake was submitted and is now read-only.' });
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    await emitSectionSubmissionEffects(outcome);
    const refreshed = await db.patientIntakePacket.findFirstOrThrow({
      where: { id: packetId, tenantId, patientId }, include: { sections: { orderBy: { sectionType: 'asc' } } },
    });
    return portalSelfView(tenantId, refreshed, refreshed.sections);
  });
  app.post('/intake/:packetId/submit', async (request, reply) => {
    const { packetId } = z.object({ packetId: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const packet = await db.patientIntakePacket.findFirst({ where: { id: packetId, tenantId, patientId }, select: { id: true } });
    if (!packet) return reply.code(404).send({ error: 'not_found' });
    let outcome;
    try {
      outcome = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId })) throw app.httpErrors.unauthorized('This account is no longer active.');
        const mutation = await submitPacketMutation(tx, tenantId, packetId);
        await portalAudit(tenantId, 'portal.intake.submitted', packetId, request, undefined, { critical: true, tx });
        return mutation;
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'packet_read_only') return reply.code(409).send({ error: 'intake_read_only', message: 'This intake is read-only.' });
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    await emitPacketSubmissionEffects(tenantId, outcome);
    return outcome;
  });

  // ===== Documents, results, and notification history =====================
  // Intake document rows are the only canonical patient-owned document data
  // currently modeled. Storage keys are never exposed, and downloads remain
  // unavailable until a patient-release grant + signed-download boundary exists.
  app.get('/documents', async request => {
    const { tenantId, patientId } = request.portal!;
    const rows = await db.patientIntakeDocument.findMany({
      where: { tenantId, packet: { patientId } },
      orderBy: { createdAt: 'desc' }, take: 50,
      select: { id: true, packetId: true, documentType: true, fileName: true, mimeType: true, fileSize: true, status: true, uploadedAt: true, createdAt: true },
    });
    return {
      capability: { uploadAvailable: false, downloadAvailable: false, reason: 'secure_patient_document_delivery_not_configured' },
      items: rows.map(row => ({
        id: row.id, packetId: row.packetId, documentType: row.documentType,
        fileName: row.fileName, mimeType: row.mimeType, fileSize: row.fileSize,
        status: row.status, recordedAt: (row.uploadedAt ?? row.createdAt).toISOString(),
        downloadUrl: null,
      })),
    };
  });

  // The repository has no canonical patient-linked clinical-result release
  // grant. Returning an explicit empty capability is safer than inferring
  // ownership from staff partner-report data or fabricating a download path.
  app.get('/results', async () => ({
    capability: { available: false, reason: 'patient_result_release_workflow_not_configured' },
    items: [],
  }));

  app.get('/notifications', async request => {
    const { tenantId, patientId } = request.portal!;
    const rows = await db.notificationEvent.findMany({
      where: { tenantId, patientId, recipientType: 'patient' },
      orderBy: { createdAt: 'desc' }, take: 50,
      select: { id: true, channel: true, status: true, createdAt: true, sentAt: true, deliveredAt: true },
    });
    return rows.map(row => ({
      id: row.id, channel: row.channel,
      status: ['queued', 'sent', 'delivered', 'failed', 'retrying'].includes(row.status) ? row.status : 'processing',
      createdAt: row.createdAt.toISOString(), sentAt: row.sentAt?.toISOString() ?? null,
      deliveredAt: row.deliveredAt?.toISOString() ?? null,
      title: 'Clinic notification',
    }));
  });

  // ===== Insurance (patient-safe) =========================================
  app.get('/insurance', async request => {
    const { tenantId, patientId } = request.portal!;
    const policies = await db.patientInsurancePolicy.findMany({
      where: { tenantId, patientId, active: true },
      orderBy: [{ coverageOrder: 'asc' }, { effectiveFrom: 'desc' }],
      select: { id: true, planName: true, memberId: true, groupNumber: true, subscriberName: true, verificationStatus: true, verifiedAt: true, coverageOrder: true, effectiveFrom: true, effectiveTo: true, updatedAt: true },
    });
    return policies.map(p => ({
      id: p.id, planName: p.planName, memberId: maskMember(p.memberId), groupNumber: p.groupNumber,
      subscriberName: p.subscriberName, status: safeInsuranceStatus(p), coverageOrder: p.coverageOrder,
      effectiveFrom: p.effectiveFrom.toISOString(), effectiveTo: p.effectiveTo?.toISOString() ?? null,
      updatedAt: p.updatedAt.toISOString(),
    }));
  });
  app.post('/insurance', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const body = insuranceMutationSchema.parse(request.body);
    if (body.operation && body.operation !== 'replace' && !body.effectiveFrom) {
      return reply.code(400).send({ error: 'effective_start_required', message: 'Coverage start is required so retries can identify the same insurance operation.' });
    }
    const submittedEffectiveFrom = body.effectiveFrom ?? (body.operation === 'replace' ? null : new Date());
    if (body.effectiveTo && submittedEffectiveFrom && body.effectiveTo <= submittedEffectiveFrom) {
      return reply.code(400).send({ error: 'invalid_effective_range', message: 'Coverage end must be later than coverage start.' });
    }
    if (body.operation === 'add_secondary' && body.coverageOrder < 2) {
      return reply.code(400).send({ error: 'secondary_order_required', message: 'Secondary coverage must use order 2 or greater.' });
    }
    if (body.operation === 'replace' && (!body.replacePolicyId || !body.expectedUpdatedAt)) {
      return reply.code(400).send({ error: 'replacement_evidence_required', message: 'Select the policy version being replaced and refresh before retrying.' });
    }
    let result;
    try {
      result = await db.$transaction(async tx => {
        const patient = await lockActivePatient(tx, { tenantId, patientId });
        if (!patient) return { inactive: true } as const;
        const activePolicies = await tx.patientInsurancePolicy.findMany({
          where: { tenantId, patientId, active: true }, orderBy: [{ coverageOrder: 'asc' }, { effectiveFrom: 'desc' }],
        });
        const exactRetry = activePolicies.find(policy => policy.memberId === body.memberId
          && policy.planName === body.planName
          && (policy.groupNumber ?? null) === (body.groupNumber ?? null)
          && (policy.subscriberName ?? null) === (body.subscriberName ?? null)
          && policy.coverageOrder === body.coverageOrder
          && (body.operation === undefined
            ? (body.effectiveFrom === undefined || policy.effectiveFrom.getTime() === body.effectiveFrom.getTime())
              && (body.effectiveTo === undefined || (policy.effectiveTo?.getTime() ?? null) === (body.effectiveTo?.getTime() ?? null))
            : submittedEffectiveFrom !== null
              && policy.effectiveFrom.getTime() === submittedEffectiveFrom.getTime()
              && (policy.effectiveTo?.getTime() ?? null) === (body.effectiveTo?.getTime() ?? null)));
        if (exactRetry && body.operation !== 'replace') {
          return { id: exactRetry.id, deduped: true, operation: 'retry' as const };
        }

        const operation = body.operation ?? (activePolicies.length === 0 ? 'add_primary' : null);
        if (!operation) return { explicitIntentRequired: true } as const;
        if (operation === 'add_primary' && body.coverageOrder !== 1) return { invalidPrimaryOrder: true } as const;
        if (operation === 'add_primary' && activePolicies.some(policy => policy.coverageOrder === 1)) return { primaryExists: true } as const;

        if (operation === 'replace') {
          const current = activePolicies.find(policy => policy.id === body.replacePolicyId);
          if (!current) return { missing: true } as const;
          const replacementEffectiveFrom = body.effectiveFrom ?? current.effectiveFrom;
          const replacementEffectiveTo = body.effectiveTo === undefined ? current.effectiveTo : body.effectiveTo;
          if (replacementEffectiveTo && replacementEffectiveTo <= replacementEffectiveFrom) return { invalidRange: true } as const;
          const replacementAlreadyApplied = current.planName === body.planName
            && current.memberId === body.memberId
            && (current.groupNumber ?? null) === (body.groupNumber === undefined ? current.groupNumber : body.groupNumber)
            && (current.subscriberName ?? null) === (body.subscriberName === undefined ? current.subscriberName : body.subscriberName)
            && current.coverageOrder === body.coverageOrder
            && current.effectiveFrom.getTime() === replacementEffectiveFrom.getTime()
            && (current.effectiveTo?.getTime() ?? null) === (replacementEffectiveTo?.getTime() ?? null)
            && current.payerReference === null
            && current.verificationStatus === 'pending';
          if (replacementAlreadyApplied) return { id: current.id, deduped: true, operation } as const;
          if (current.updatedAt.getTime() !== body.expectedUpdatedAt!.getTime()) return { stale: true } as const;
          const updated = await tx.patientInsurancePolicy.updateMany({
            where: { id: current.id, tenantId, patientId, active: true, updatedAt: current.updatedAt },
            data: {
              planName: body.planName, memberId: body.memberId, groupNumber: body.groupNumber,
              subscriberName: body.subscriberName, payerReference: null,
              coverageOrder: body.coverageOrder, effectiveFrom: replacementEffectiveFrom, effectiveTo: replacementEffectiveTo,
              verificationStatus: 'pending', verifiedAt: null,
            },
          });
          if (updated.count !== 1) return { stale: true } as const;
          await portalAudit(tenantId, 'portal.insurance.replaced', current.id, request, {
            coverageOrder: body.coverageOrder, memberChanged: current.memberId !== body.memberId,
          }, { critical: true, tx });
          return { id: current.id, deduped: false, operation } as const;
        }

        const created = await tx.patientInsurancePolicy.create({ data: {
          tenantId, branchId: patient.branchId, patientId, planName: body.planName, memberId: body.memberId,
          groupNumber: body.groupNumber, subscriberName: body.subscriberName, payerReference: null,
          coverageOrder: body.coverageOrder, effectiveFrom: submittedEffectiveFrom!, effectiveTo: body.effectiveTo,
          verificationStatus: 'pending', active: true,
        } });
        await portalAudit(tenantId, 'portal.insurance.added', created.id, request, { operation, coverageOrder: body.coverageOrder }, { critical: true, tx });
        return { id: created.id, deduped: false, operation } as const;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      if (isPortalPolicyConflict(error)) return reply.code(409).send({ error: 'coverage_conflict', message: 'Coverage at this order overlaps another active policy. Refresh and review the effective dates.' });
      throw error;
    }
    if ('inactive' in result) return reply.code(401).send({ error: 'portal_unauthorized' });
    if ('explicitIntentRequired' in result) return reply.code(409).send({ error: 'insurance_intent_required', message: 'Choose whether this is secondary coverage or a replacement for an existing policy.' });
    if ('invalidPrimaryOrder' in result) return reply.code(400).send({ error: 'primary_order_required', message: 'Primary coverage must use order 1.' });
    if ('primaryExists' in result) return reply.code(409).send({ error: 'primary_exists', message: 'Primary coverage already exists. Choose replacement or add secondary coverage.' });
    if ('missing' in result) return reply.code(404).send({ error: 'not_found' });
    if ('stale' in result) return reply.code(409).send({ error: 'insurance_conflict', message: 'This policy changed. Refresh before replacing it.' });
    if ('invalidRange' in result) return reply.code(400).send({ error: 'invalid_effective_range', message: 'Coverage end must be later than coverage start.' });
    return reply.code(result.deduped || result.operation === 'replace' ? 200 : 201).send({ id: result.id, status: 'pending_review', deduped: result.deduped });
  });
  app.patch('/insurance/:policyId', async (request, reply) => {
    const { policyId } = z.object({ policyId: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    const body = insurancePatchSchema.parse(request.body);
    try {
      const changed = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId })) return { inactive: true } as const;
        const current = await tx.patientInsurancePolicy.findFirst({ where: { id: policyId, tenantId, patientId, active: true } });
        if (!current) return { missing: true } as const;
        if (current.updatedAt.getTime() !== body.expectedUpdatedAt.getTime()) return { stale: true } as const;
        const effectiveFrom = body.effectiveFrom ?? current.effectiveFrom;
        const effectiveTo = body.effectiveTo === undefined ? current.effectiveTo : body.effectiveTo;
        if (effectiveTo && effectiveTo <= effectiveFrom) return { invalidRange: true } as const;
        const memberChanged = body.memberId !== undefined && body.memberId !== current.memberId;
        const updated = await tx.patientInsurancePolicy.updateMany({
          where: { id: policyId, tenantId, patientId, active: true, updatedAt: current.updatedAt },
          data: {
            planName: body.planName, memberId: body.memberId,
            ...(memberChanged ? { payerReference: null } : {}),
            groupNumber: body.groupNumber, subscriberName: body.subscriberName,
            coverageOrder: body.coverageOrder, effectiveFrom, effectiveTo,
            verificationStatus: 'pending', verifiedAt: null,
          },
        });
        if (updated.count !== 1) return { stale: true } as const;
        await portalAudit(tenantId, 'portal.insurance.updated', policyId, request, { memberChanged, coverageOrder: body.coverageOrder ?? current.coverageOrder }, { critical: true, tx });
        return { updated: true } as const;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if ('inactive' in changed) return reply.code(401).send({ error: 'portal_unauthorized' });
      if ('missing' in changed) return reply.code(404).send({ error: 'not_found' });
      if ('stale' in changed) return reply.code(409).send({ error: 'insurance_conflict', message: 'This policy changed. Refresh before saving.' });
      if ('invalidRange' in changed) return reply.code(400).send({ error: 'invalid_effective_range', message: 'Coverage end must be later than coverage start.' });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      if (isPortalPolicyConflict(error)) return reply.code(409).send({ error: 'coverage_conflict', message: 'Coverage at this order overlaps another active policy. Refresh and review the effective dates.' });
      throw error;
    }
    return { id: policyId, status: 'pending_review' };
  });

  // ===== Payments & estimates (never settle from portal) =================
  app.get('/payments', async request => {
    const { tenantId, patientId } = request.portal!;
    const rows = await db.paymentRequest.findMany({
      where: { tenantId, patientId },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        id: true, amount: true, currency: true, status: true, reason: true,
        paymentUrl: true, linkExpiresAt: true, dueAt: true,
        appointment: { select: { status: true, deletedAt: true } },
        paymentAuthorityIntents: { where: { operation: 'deactivate' }, select: { id: true }, take: 1 },
      },
    });
    const now = new Date();
    return rows.map(p => {
      const live = !p.linkExpiresAt || p.linkExpiresAt > now;
      const settled = p.status === 'collected' || p.status === 'paid';
      const authorityRevoked = p.status === 'cancelled'
        || p.appointment?.status === 'CANCELED'
        || Boolean(p.appointment?.deletedAt)
        || p.paymentAuthorityIntents.length > 0;
      // The REAL, provider-hosted checkout page (absolute Stripe/mock URL the
      // provider returned). We never fabricate a link: when none exists (mock/
      // unconfigured or expired), payLink is null and the UI shows an honest
      // "not available — contact clinic" state instead of a dead 404.
      const payLink = p.status === 'link_sent' && live && !authorityRevoked ? safePaymentUrl(p.paymentUrl) : null;
      return {
        id: p.id, amount: n(p.amount), currency: p.currency, status: p.status, reason: p.reason,
        payLink,
        // True when a balance is owed but no usable link exists yet (honest CTA).
        payLinkUnavailable: !settled && !authorityRevoked && !payLink,
        dueAt: p.dueAt?.toISOString() ?? null,
      };
    });
  });
  app.get('/estimates', async request => {
    const { tenantId, patientId } = request.portal!;
    const rows = await db.patientResponsibilityEstimate.findMany({ where: { tenantId, patientId }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, estimatedPatientResponsibility: true, recommendedCollectAmount: true, acknowledgedAt: true, createdAt: true } });
    return rows.map(e => ({ id: e.id, estimatedPatientResponsibility: n(e.estimatedPatientResponsibility), recommendedCollectAmount: n(e.recommendedCollectAmount), acknowledged: !!e.acknowledgedAt, createdAt: e.createdAt.toISOString(), disclaimer: 'This is an estimate, not a guarantee of final cost.' }));
  });
  app.post('/estimates/:id/acknowledge', async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { tenantId, patientId } = request.portal!;
    let outcome;
    try {
      outcome = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId })) return 'inactive' as const;
        const estimate = await tx.patientResponsibilityEstimate.findFirst({ where: { id, tenantId, patientId }, select: { acknowledgedAt: true } });
        if (!estimate) return 'missing' as const;
        if (estimate.acknowledgedAt) return 'deduped' as const;
        const changed = await tx.patientResponsibilityEstimate.updateMany({ where: { id, tenantId, patientId, acknowledgedAt: null }, data: { acknowledgedAt: new Date() } });
        if (changed.count !== 1) return 'deduped' as const;
        await portalAudit(tenantId, 'portal.estimate.acknowledged', id, request, undefined, { critical: true, tx });
        return 'created' as const;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if (outcome === 'inactive') return reply.code(401).send({ error: 'portal_unauthorized' });
    if (outcome === 'missing') return reply.code(404).send({ error: 'not_found' });
    return { id, acknowledged: true, deduped: outcome === 'deduped' };
  });
  app.post('/payment-policy/acknowledge', async (request, reply) => {
    const { tenantId, patientId, accountId } = request.portal!;
    let outcome;
    try {
      outcome = await db.$transaction(async tx => {
        if (!await lockActivePatient(tx, { tenantId, patientId })) return 'inactive' as const;
        const account = await tx.patientPortalAccount.findFirst({ where: { id: accountId, tenantId, patientId, status: 'active' }, select: { paymentPolicyAckAt: true } });
        if (!account) return 'inactive' as const;
        if (account.paymentPolicyAckAt) return 'deduped' as const;
        const changed = await tx.patientPortalAccount.updateMany({ where: { id: accountId, tenantId, patientId, status: 'active', paymentPolicyAckAt: null }, data: { paymentPolicyAckAt: new Date() } });
        if (changed.count !== 1) return 'deduped' as const;
        await portalAudit(tenantId, 'portal.paymentPolicy.acknowledged', patientId, request, undefined, { critical: true, tx });
        return 'created' as const;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if (outcome === 'inactive') throw app.httpErrors.unauthorized('This account is no longer active.');
    return { acknowledged: true, deduped: outcome === 'deduped' };
  });

  // ===== Profile & communication preferences =============================
  app.get('/profile', async request => {
    const { tenantId, patientId } = request.portal!;
    const p = await db.patient.findFirst({ where: { id: patientId, tenantId, deletedAt: null }, select: { firstName: true, lastName: true, email: true, phone: true, updatedAt: true } });
    return { firstName: p?.firstName ?? '', lastName: p?.lastName ?? '', email: p?.email ?? '', phone: p?.phone ?? '', updatedAt: p?.updatedAt.toISOString() ?? null };
  });
  app.patch('/profile', async (request, reply) => {
    const { tenantId, patientId, accountId, sessionIdHash } = request.portal!;
    const body = z.object({ email: z.string().email().trim().toLowerCase().optional(), phone: z.string().trim().min(7).max(40).optional(), expectedUpdatedAt: z.coerce.date() }).refine(value => value.email !== undefined || value.phone !== undefined, { message: 'Provide an email or phone update.' }).parse(request.body);
    const normalized = { email: body.email, phone: body.phone?.trim() };
    const accountSnapshot = await db.patientPortalAccount.findFirst({
      where: { id: accountId, tenantId, patientId, status: 'active' },
      select: { email: true, phone: true },
    });
    if (!accountSnapshot) return reply.code(401).send({ error: 'portal_unauthorized' });
    let outcome: boolean;
    try {
      outcome = await db.$transaction(async tx => {
        await lockPortalContactFence(tx, {
          tenantId,
          emails: [accountSnapshot.email, normalized.email],
          phones: [accountSnapshot.phone, normalized.phone],
        });
        await acquirePatientLifecycleLock(tx, { tenantId, patientId });
        const rows = await tx.$queryRaw<Array<PatientIdentity & { id: string; updatedAt: Date; deletedAt: Date | null }>>`
          SELECT id, "externalRef", "firstName", "lastName", "dateOfBirth", email, phone, "updatedAt", "deletedAt"
          FROM "Patient" WHERE id = ${patientId}::uuid AND "tenantId" = ${tenantId}::uuid FOR UPDATE
        `;
        const current = rows[0];
        if (!current || current.deletedAt) return false;
        if (current.updatedAt.getTime() !== body.expectedUpdatedAt.getTime()) {
          const alreadyApplied = (normalized.email === undefined || current.email === normalized.email)
            && (normalized.phone === undefined || current.phone === normalized.phone);
          if (!alreadyApplied) return false;
          const reconciled = await reconcilePortalAccountIdentity(tx, {
            tenantId, patientId, accountId, currentSessionHash: sessionIdHash,
            expectedAccountEmail: accountSnapshot.email, expectedAccountPhone: accountSnapshot.phone,
            ...normalized,
          });
          if (!reconciled) return false;
          await portalAudit(tenantId, 'portal.profile.reconciled', patientId, request, { fields: Object.keys(normalized).filter(field => normalized[field as keyof typeof normalized] !== undefined) }, { critical: true, tx });
          return true;
        }
        const identity = { ...current, ...normalized };
        await lockPatientIdentities(tx, tenantId, [current, identity]);
        if (await findPatientIdentityCollision(tx, tenantId, identity, patientId)) return false;
        const changed = await tx.patient.updateMany({ where: { id: patientId, tenantId, deletedAt: null, updatedAt: body.expectedUpdatedAt }, data: normalized });
        if (changed.count !== 1) return false;
        if (!await reconcilePortalAccountIdentity(tx, {
          tenantId, patientId, accountId, currentSessionHash: sessionIdHash,
          expectedAccountEmail: accountSnapshot.email, expectedAccountPhone: accountSnapshot.phone,
          ...normalized,
        })) {
          throw new Error('portal_profile_account_reconciliation_failed');
        }
        await portalAudit(tenantId, 'portal.profile.updated', patientId, request, { fields: Object.keys(normalized).filter(field => normalized[field as keyof typeof normalized] !== undefined) }, { critical: true, tx });
        return true;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if (!outcome) return reply.code(409).send({ error: 'profile_conflict', message: 'The profile could not be saved because it conflicts with another record or changed concurrently. Refresh and review before retrying.' });
    return { ok: true };
  });

  app.get('/preferences', async request => {
    const { tenantId, patientId } = request.portal!;
    const [events, voiceConsents, patient, voiceOptOuts] = await Promise.all([
      db.consentEvent.findMany({ where: { tenantId, patientId }, orderBy: { occurredAt: 'desc' } }),
      db.communicationConsent.findMany({ where: { tenantId, patientId, channel: 'voice' }, orderBy: { capturedAt: 'desc' }, select: { status: true } }),
      db.patient.findFirst({ where: { tenantId, id: patientId }, select: { phone: true } }),
      db.receptionistOptOut.findMany({ where: { tenantId, revokedAt: null, channel: { in: ['ALL', 'VOICE'] }, contactPhone: { not: null } }, select: { contactPhone: true } }),
    ]);
    const latest = (purpose: string) => events.find(e => e.purpose === purpose)?.granted ?? false;
    const phone = canonicalDncDestination(patient?.phone ?? '');
    const globallyOptedOut = Boolean(phone) && voiceOptOuts.some(row => canonicalDncDestination(row.contactPhone ?? '') === phone);
    const voice = !globallyOptedOut && voiceConsents[0]?.status === 'opted_in';
    return { sms: latest('SMS'), email: latest('EMAIL'), whatsapp: latest('WHATSAPP'), voice, marketing: latest('MARKETING') };
  });
  app.patch('/preferences', async (request, reply) => {
    const { tenantId, patientId } = request.portal!;
    const preferenceFields = z.object({ sms: z.boolean().optional(), email: z.boolean().optional(), whatsapp: z.boolean().optional(), voice: z.boolean().optional(), marketing: z.boolean().optional() });
    const body = preferenceFields.extend({ expected: preferenceFields.optional() })
      .refine(value => ['sms', 'email', 'whatsapp', 'voice', 'marketing'].some(key => value[key as keyof typeof value] !== undefined), { message: 'Provide at least one preference.' }).parse(request.body);
    if (body.voice === true) {
      throw app.httpErrors.conflict('Voice opt-in requires a purpose-specific disclosure and consent workflow; the generic preference toggle cannot grant outbound authority.');
    }
    const updates: Array<[string, boolean]> = [];
    if (body.sms !== undefined) updates.push(['SMS', body.sms]);
    if (body.email !== undefined) updates.push(['EMAIL', body.email]);
    if (body.whatsapp !== undefined) updates.push(['WHATSAPP', body.whatsapp]);
    if (body.voice !== undefined) updates.push(['VOICE', body.voice]);
    if (body.marketing !== undefined) updates.push(['MARKETING', body.marketing]);
    let outcome;
    try {
      outcome = await db.$transaction(async tx => {
      if (!await lockActivePatient(tx, { tenantId, patientId })) return { inactive: true } as const;
      // Interactive transactions use one physical PostgreSQL connection; keep
      // its reads serialized so the adapter never receives concurrent work.
      const events = await tx.consentEvent.findMany({ where: { tenantId, patientId }, orderBy: { occurredAt: 'desc' } });
      const voiceConsents = await tx.communicationConsent.findMany({ where: { tenantId, patientId, channel: 'voice' }, orderBy: { capturedAt: 'desc' }, select: { status: true } });
      const patient = await tx.patient.findFirst({ where: { tenantId, id: patientId, deletedAt: null }, select: { phone: true } });
      const voiceOptOuts = await tx.receptionistOptOut.findMany({ where: { tenantId, revokedAt: null, channel: { in: ['ALL', 'VOICE'] }, contactPhone: { not: null } }, select: { contactPhone: true } });
      if (!patient) return { inactive: true } as const;
      const latest = (purpose: string) => events.find(event => event.purpose === purpose)?.granted ?? false;
      const phone = canonicalDncDestination(patient.phone ?? '');
      const current = {
        sms: latest('SMS'), email: latest('EMAIL'), whatsapp: latest('WHATSAPP'), marketing: latest('MARKETING'),
        voice: Boolean(phone) && !voiceOptOuts.some(row => canonicalDncDestination(row.contactPhone ?? '') === phone) && voiceConsents[0]?.status === 'opted_in',
      };
      for (const [key, expected] of Object.entries(body.expected ?? {})) {
        if (expected !== undefined && current[key as keyof typeof current] !== expected) return { conflict: true } as const;
      }
      const changedUpdates = updates.filter(([purpose, granted]) => {
        const key = purpose.toLowerCase() as keyof typeof current;
        return current[key] !== granted;
      });
      for (const [purpose, granted] of changedUpdates) {
        // Append-only consent history. SMS/EMAIL/WHATSAPP/MARKETING continue to
        // use ConsentEvent; voice uses CommunicationConsent so the portal can read
        // and persist it without expanding the legacy enum. No history is erased.
        if (purpose === 'VOICE') {
          await recordPortalVoiceOptOut(tx, tenantId, patientId, {
            requestId: request.id,
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
          });
          continue;
        }
        await tx.consentEvent.create({ data: { tenantId, patientId, purpose: purpose as 'SMS' | 'EMAIL' | 'WHATSAPP' | 'MARKETING', granted, source: 'patient_portal' } });
      }
      if (changedUpdates.some(([purpose]) => purpose === 'VOICE')) {
        await tx.businessEvent.create({ data: {
          tenantId,
          eventType: 'receptionist.voice_global_opt_out.recorded',
          entityType: 'patient', entityId: patientId, sourceModule: 'patient_portal',
          payload: { channel: 'voice', granted: false },
        } });
      }
      if (changedUpdates.length > 0) await portalAudit(tenantId, 'portal.preference.updated', patientId, request, { changed: changedUpdates.map(u => u[0]) }, { critical: true, tx });
      return { deduped: changedUpdates.length === 0 } as const;
      });
    } catch (error) {
      const busy = patientMutationBusyPayload(error);
      if (busy) return reply.code(409).send(busy);
      throw error;
    }
    if ('inactive' in outcome) return reply.code(401).send({ error: 'portal_unauthorized' });
    if ('conflict' in outcome) return reply.code(409).send({ error: 'preference_conflict', message: 'These preferences changed in another session. Refresh before retrying.' });
    return { ok: true, deduped: outcome.deduped };
  });

  app.get('/consents', async request => {
    const { tenantId, patientId } = request.portal!;
    const events = await db.consentEvent.findMany({ where: { tenantId, patientId }, orderBy: { occurredAt: 'desc' }, take: 50, select: { purpose: true, granted: true, occurredAt: true } });
    return events.map(e => ({ purpose: e.purpose, granted: e.granted, at: e.occurredAt.toISOString() }));
  });
};

// ---- helpers ---------------------------------------------------------------
function safeAppt(a: { id: string; service: string; startsAt: Date; endsAt: Date; status: string; providerRef: string | null; branch: { id: string; name: string; timezone: string } }) {
  const timezone = validateIanaTimezone(a.branch.timezone);
  return {
    id: a.id,
    service: a.service,
    startsAt: a.startsAt.toISOString(),
    endsAt: a.endsAt.toISOString(),
    startsAtLocal: formatClinicInstant(a.startsAt, timezone),
    endsAtLocal: formatClinicInstant(a.endsAt, timezone),
    branch: { id: a.branch.id, name: a.branch.name },
    branchTimezone: timezone,
    status: a.status,
    provider: a.providerRef,
  };
}
function safePaymentUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}
function maskMember(m: string): string { return m.length <= 4 ? '••••' : `••••${m.slice(-4)}`; }
const portalInsuranceFields = {
  planName: z.string().trim().min(1).max(120),
  memberId: z.string().trim().min(2).max(80),
  groupNumber: z.string().trim().max(80).optional(),
  subscriberName: z.string().trim().max(120).optional(),
  coverageOrder: z.number().int().min(1).max(9),
  effectiveFrom: z.coerce.date().optional(),
  effectiveTo: z.coerce.date().nullable().optional(),
};
const insuranceMutationSchema = z.object({
  ...portalInsuranceFields,
  coverageOrder: portalInsuranceFields.coverageOrder.default(1),
  operation: z.enum(['add_primary', 'add_secondary', 'replace']).optional(),
  replacePolicyId: z.string().uuid().optional(),
  expectedUpdatedAt: z.coerce.date().optional(),
}).strict();
const insurancePatchSchema = z.object({
  planName: portalInsuranceFields.planName.optional(),
  memberId: portalInsuranceFields.memberId.optional(),
  groupNumber: portalInsuranceFields.groupNumber.nullable(),
  subscriberName: portalInsuranceFields.subscriberName.nullable(),
  coverageOrder: portalInsuranceFields.coverageOrder.optional(),
  effectiveFrom: portalInsuranceFields.effectiveFrom,
  effectiveTo: portalInsuranceFields.effectiveTo,
  expectedUpdatedAt: z.coerce.date(),
}).strict().refine(value => Object.keys(value).some(key => key !== 'expectedUpdatedAt'), { message: 'Provide at least one policy field.' });
async function recordPortalVoiceOptOut(
  tx: Prisma.TransactionClient,
  tenantId: string,
  patientId: string,
  requestEvidence: { requestId: string; ipAddress: string; userAgent?: string },
) {
  const patient = await tx.patient.findFirst({ where: { tenantId, id: patientId, deletedAt: null }, select: { phone: true } });
  const phone = canonicalDncDestination(patient?.phone ?? '');
  if (!phone) throw new Error('portal_voice_opt_out_destination_unavailable');
  await recordActiveDncRequestTx(tx, {
    tenantId,
    contactPhone: phone,
    channel: 'ALL',
    reason: 'Patient portal global voice opt-out',
    source: 'patient_portal',
    requestId: requestEvidence.requestId,
    ipAddress: requestEvidence.ipAddress,
    userAgent: requestEvidence.userAgent,
  });
}
