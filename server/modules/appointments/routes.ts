import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { cursorPage, paginationSchema } from '../../lib/pagination';
import { requirePermission } from '../../lib/permissions';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { evaluateDepositForAppointment, getAppointmentPaymentSummaries, handleAppointmentCancellationDeposit } from '../../lib/deposits';
import { recordWorkflowEvent } from '../../lib/intelligence';
import { clinicLocalDateRange, findSlotConflict, formatClinicInstant, isDoubleBookConflictError, resolveClinicLocalDateTime, resolveSchedulingService, validateIanaTimezone } from '../../lib/scheduling';
import { runWithTenantContext } from '../../lib/tenantContext';

const uuid = z.string().uuid();

// PHI reads now ENFORCE `appointment:read` (previously a cosmetic toggle) and are
// audited. Lifecycle status transitions gate on `appointment:write`.
const canReadAppointments = requirePermission('appointment:read');
const canWriteAppointments = requirePermission('appointment:write');

// Staff-advanceable lifecycle transitions and the states each may originate from.
// Terminal states (CANCELED, COMPLETED) are absent as sources, so e.g.
// completed→scheduled or cancelled→completed are rejected. Cancellation has its
// own route (PATCH /:id/cancel) with deposit handling.
const STATUS_TRANSITIONS: Record<'ARRIVED' | 'NO_SHOW' | 'COMPLETED', ReadonlyArray<string>> = {
  ARRIVED: ['CONFIRMED', 'RISKY', 'WAITLIST'],
  NO_SHOW: ['CONFIRMED', 'RISKY', 'WAITLIST'],
  COMPLETED: ['ARRIVED', 'CONFIRMED', 'RISKY'],
};
const STAFF_CANCELLABLE_STATUSES = ['CONFIRMED', 'RISKY', 'WAITLIST', 'ARRIVED'] as const;
const STAFF_RESCHEDULABLE_STATUSES = ['CONFIRMED', 'RISKY', 'WAITLIST', 'NO_SHOW'] as const;

const appointmentQuery = paginationSchema.extend({
  branchId: z.string().uuid().optional(),
  patientId: z.string().uuid().optional(),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'localDate must be YYYY-MM-DD').optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  status: z.enum(['CONFIRMED', 'RISKY', 'ARRIVED', 'NO_SHOW', 'CANCELED', 'COMPLETED', 'WAITLIST']).optional(),
}).superRefine((query, ctx) => {
  if (query.localDate && (query.from || query.to)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'localDate cannot be combined with from/to', path: ['localDate'] });
});

function appointmentLocalFields(appointment: { startsAt: Date; endsAt: Date; branch: { id: string; name: string; timezone: string } }) {
  const startsAtLocal = formatClinicInstant(appointment.startsAt, appointment.branch.timezone);
  const endsAtLocal = formatClinicInstant(appointment.endsAt, appointment.branch.timezone);
  return {
    branch: { id: appointment.branch.id, name: appointment.branch.name, timezone: appointment.branch.timezone },
    branchTimezone: appointment.branch.timezone,
    startsAtLocal,
    endsAtLocal,
  };
}

const appointmentInput = z.object({
  branchId: z.string().uuid(),
  patientId: z.string().uuid(),
  // Canonical provider link — when supplied, this appointment participates in
  // cross-path conflict detection (portal self-book, scheduling module).
  providerProfileId: z.string().uuid().optional(),
  providerRef: z.string().trim().max(120).optional(),
  serviceCatalogItemId: z.string().uuid().optional(),
  service: z.string().trim().min(2).max(160),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  // Historical/terminal states must be reached through explicit lifecycle
  // transitions, never injected while creating a new appointment.
  status: z.enum(['CONFIRMED', 'WAITLIST']).default('CONFIRMED'),
  channel: z.enum(['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'CALL', 'VIDEO']),
  value: z.coerce.number().min(0).max(1_000_000).default(0),
  notes: z.string().trim().max(2000).optional(),
}).superRefine((input, ctx) => {
  if (input.endsAt <= input.startsAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'endsAt must be after startsAt', path: ['endsAt'] });
  }
  // A confirmed appointment must always name the provider whose capacity is
  // reserved. Provider-less work is a request/waitlist item, never a booking.
  if (input.status === 'CONFIRMED' && !input.providerProfileId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Confirmed appointments require an assigned provider', path: ['providerProfileId'] });
  }
});

export const appointmentRoutes: FastifyPluginAsync = async app => {
  app.get('/', { preHandler: canReadAppointments }, async request => {
    const query = appointmentQuery.parse(request.query);
    if (query.branchId) assertBranchAccess(request, query.branchId);

    const requestedBranchId = request.auth.branchId ?? query.branchId;
    const calendarBranches = query.localDate ? await runWithTenantContext(request.auth.tenantId, tx => tx.branch.findMany({
      where: { tenantId: request.auth.tenantId, id: requestedBranchId },
      select: { id: true, name: true, timezone: true },
      orderBy: { id: 'asc' },
    })) : [];
    if (query.localDate && calendarBranches.length === 0) throw app.httpErrors.badRequest('No authorized branch is available for this local calendar date');

    let localDayFilters: Array<{ branchId: string; startsAt: { gte: Date; lt: Date } }> | undefined;
    try {
      localDayFilters = query.localDate ? calendarBranches.map(branch => {
        const timezone = validateIanaTimezone(branch.timezone);
        const { start, end } = clinicLocalDateRange(query.localDate!, timezone);
        return { branchId: branch.id, startsAt: { gte: start, lt: end } };
      }) : undefined;
    } catch (error) {
      throw app.httpErrors.badRequest(error instanceof Error ? error.message : 'Branch timezone cannot be resolved');
    }

    const rows = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.findMany({
      where: {
        tenantId: request.auth.tenantId,
        deletedAt: null,
        ...branchScope(request),
        branchId: requestedBranchId,
        patientId: query.patientId,
        status: query.status,
        OR: localDayFilters,
        startsAt: !query.localDate && (query.from || query.to) ? { gte: query.from, lte: query.to } : undefined,
      },
      // Include the patient's name (only firstName/lastName — no extra PHI) so the
      // client can show the real customer instead of a hardcoded placeholder.
      include: {
        patient: { select: { firstName: true, lastName: true } },
        branch: { select: { id: true, name: true, timezone: true } },
      },
      orderBy: { id: 'asc' },
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      take: query.limit + 1,
    }));
    const page = cursorPage(rows, query.limit);
    // Attach appointment-checkout payment/deposit status (batched, no N+1).
    const summaries = await getAppointmentPaymentSummaries(request.auth.tenantId, page.data.map(a => a.id));
    // HIPAA access accounting for a PHI list read (id-only, no PHI in the log).
    await audit(request, { action: 'appointment.list', resource: 'appointment', metadata: { count: page.data.length } });
    return {
      ...page,
      hasMore: Boolean(page.nextCursor),
      limit: query.limit,
      calendar: query.localDate ? {
        localDate: query.localDate,
        scope: requestedBranchId ? 'branch' : 'all_branches',
        branches: calendarBranches.map(branch => ({ id: branch.id, name: branch.name, timezone: branch.timezone })),
      } : null,
      data: page.data.map(({ patient, ...a }) => ({
        ...a,
        ...appointmentLocalFields(a),
        patientName: `${patient.firstName} ${patient.lastName}`.trim(),
        payment: summaries.get(a.id) ?? null,
      })),
    };
  });

  // ----- Single-appointment detail read (PHI: patient identity) --------------
  app.get('/:id', { preHandler: canReadAppointments }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const appointment = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.findFirst({
      where: { id, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        branch: { select: { id: true, name: true, timezone: true } },
      },
    }));
    if (!appointment) throw app.httpErrors.notFound('Appointment not found');
    const summaries = await getAppointmentPaymentSummaries(request.auth.tenantId, [appointment.id]);
    // Audit only an actual disclosure (a 404 above discloses nothing). Id-only.
    await audit(request, { action: 'appointment.read', resource: 'appointment', resourceId: appointment.id });
    const patientName = appointment.patient ? `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim() : null;
    try {
      return { ...appointment, ...appointmentLocalFields(appointment), patientName, payment: summaries.get(appointment.id) ?? null };
    } catch (error) {
      throw app.httpErrors.conflict(error instanceof Error ? error.message : 'Appointment branch timezone is invalid');
    }
  });

  app.post('/', { preHandler: canWriteAppointments }, async (request, reply) => {
    const input = appointmentInput.parse(request.body);
    assertBranchAccess(request, input.branchId);
    const patient = await runWithTenantContext(request.auth.tenantId, tx => tx.patient.findFirst({
      where: { id: input.patientId, branchId: input.branchId, tenantId: request.auth.tenantId, deletedAt: null },
    }));
    if (!patient) throw app.httpErrors.badRequest('Patient and branch must belong to this tenant');

    const appointmentBranch = await runWithTenantContext(request.auth.tenantId, tx => tx.branch.findFirst({
      where: { id: input.branchId, tenantId: request.auth.tenantId },
      select: { id: true, name: true, timezone: true, active: true },
    }));
    if (!appointmentBranch || !appointmentBranch.active) throw app.httpErrors.conflict('Appointment branch is inactive or unavailable');
    try { validateIanaTimezone(appointmentBranch.timezone); }
    catch { throw app.httpErrors.conflict('Appointment branch timezone is missing or invalid; booking is blocked'); }

    const service = await resolveSchedulingService({
      tenantId: request.auth.tenantId,
      serviceCatalogItemId: input.serviceCatalogItemId,
      service: input.service,
      fallbackDurationMin: Math.round((input.endsAt.getTime() - input.startsAt.getTime()) / 60_000),
    });
    if (!service) throw app.httpErrors.badRequest('Select an active service before booking');

    // Guard the provider FK against cross-tenant references (IDOR).
    if (input.providerProfileId) {
      const provider = await runWithTenantContext(request.auth.tenantId, tx => tx.providerProfile.findFirst({ where: { id: input.providerProfileId, tenantId: request.auth.tenantId, branchId: input.branchId }, select: { id: true, branch: { select: { timezone: true, active: true } } } }));
      if (!provider) throw app.httpErrors.badRequest('Provider does not belong to this tenant and branch');
      if (!provider.branch.active) throw app.httpErrors.conflict('Provider branch is inactive');
      try { validateIanaTimezone(provider.branch.timezone); }
      catch { throw app.httpErrors.conflict('Provider branch timezone is missing or invalid; booking is blocked'); }
    }

    // When a provider is linked, this create participates in cross-path conflict
    // detection: the DB-level exclusion constraint (see migration) is the final
    // guard against a race, and a pre-check gives a clean 409 in the common case.
    let appointment: Awaited<ReturnType<typeof db.appointment.create>>;
    try {
      if (input.providerProfileId) {
        const conflict = await runWithTenantContext(request.auth.tenantId, tx => findSlotConflict({ tenantId: request.auth.tenantId, providerProfileId: input.providerProfileId!, startsAt: input.startsAt, durationMin: service.durationMin }, tx));
        if (conflict) return reply.code(409).send({ error: conflict, message: `Slot unavailable: ${conflict}` });
      }
      appointment = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.create({
        data: { tenantId: request.auth.tenantId, ...input, service: service.name, serviceCatalogItemId: service.id, endsAt: new Date(input.startsAt.getTime() + service.durationMin * 60_000) },
      }));
    } catch (error) {
      // Lost the race to a concurrent booking → the exclusion constraint fires.
      if (isDoubleBookConflictError(error)) return reply.code(409).send({ error: 'already_booked', message: 'Provider is already booked for this time' });
      throw error;
    }
    await audit(request, { action: 'appointment.created', resource: 'appointment', resourceId: appointment.id });

    // Appointment Checkout: evaluate deposit rules and link a requirement if one
    // applies (best-effort; no-op when payments_deposits isn't entitled, and
    // idempotent so reschedules/retries never duplicate the requirement).
    let depositEvaluation = null;
    try {
      depositEvaluation = await evaluateDepositForAppointment(request.auth.tenantId, appointment.id, { actorUserId: request.auth.userId });
    } catch (error) {
      request.log.error({ err: error }, 'Deposit evaluation on booking failed');
    }
    await recordWorkflowEvent(request.auth.tenantId, { eventType: 'appointment.created', entityType: 'appointment', entityId: appointment.id, sourceModule: 'appointments', payload: { branchId: appointment.branchId, value: Number(appointment.value), depositRequired: depositEvaluation?.applied ?? false } });
    return reply.code(201).send({ ...appointment, ...appointmentLocalFields({ ...appointment, branch: appointmentBranch }), depositEvaluation });
  });

  // ----- Cancel: void unpaid deposits (never fake a refund) ----------------
  app.patch('/:id/cancel', { preHandler: canWriteAppointments }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const reason = z.object({ reason: z.string().trim().max(240).optional() }).parse(request.body ?? {});
    const appointment = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.findFirst({ where: { id, tenantId: request.auth.tenantId, deletedAt: null } }));
    if (!appointment) throw app.httpErrors.notFound('Appointment not found');
    assertBranchAccess(request, appointment.branchId);
    if (appointment.status === 'CANCELED') throw app.httpErrors.conflict('Appointment is already cancelled');
    if (!STAFF_CANCELLABLE_STATUSES.includes(appointment.status as (typeof STAFF_CANCELLABLE_STATUSES)[number])) {
      throw app.httpErrors.conflict(`An appointment in ${appointment.status} status cannot be cancelled`);
    }

    const changed = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.updateMany({
      where: { id, tenantId: request.auth.tenantId, status: appointment.status, deletedAt: null },
      data: { status: 'CANCELED' },
    }));
    if (changed.count !== 1) throw app.httpErrors.conflict('Appointment changed concurrently; refresh and retry');
    // Void unpaid deposit requirements; paid ones are flagged for MANUAL refund.
    const depositOutcome = await handleAppointmentCancellationDeposit(request.auth.tenantId, id, request.auth.userId);
    await audit(request, { action: 'appointment.cancelled', resource: 'appointment', resourceId: id, metadata: { reason: reason.reason ?? null, needsManualRefund: depositOutcome.needsManualRefund } });
    await recordWorkflowEvent(request.auth.tenantId, { eventType: 'appointment.cancelled', entityType: 'appointment', entityId: id, sourceModule: 'appointments', payload: { needsManualRefund: depositOutcome.needsManualRefund } });

    const summaries = await getAppointmentPaymentSummaries(request.auth.tenantId, [id]);
    return { id, status: 'CANCELED', deposit: depositOutcome, payment: summaries.get(id) ?? null };
  });

  // ----- Reschedule: preserve / idempotently re-evaluate the deposit -------
  app.patch('/:id/reschedule', { preHandler: canWriteAppointments }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      startsAt: z.coerce.date().optional(),
      endsAt: z.coerce.date().optional(),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      localTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      timezone: z.string().trim().min(1).max(80).optional(),
    }).superRefine((value, ctx) => {
      const hasLocal = value.localDate !== undefined || value.localTime !== undefined || value.timezone !== undefined;
      if (hasLocal && (!value.localDate || !value.localTime || !value.timezone)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'localDate, localTime, and timezone are required together', path: ['localDate'] });
      if (!hasLocal && (!value.startsAt || !value.endsAt)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide an explicit branch-local time or startsAt/endsAt instants', path: ['startsAt'] });
      if (value.startsAt && value.endsAt && value.endsAt <= value.startsAt) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'endsAt must be after startsAt', path: ['endsAt'] });
    }).parse(request.body);
    const appointment = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.findFirst({ where: { id, tenantId: request.auth.tenantId, deletedAt: null } }));
    if (!appointment) throw app.httpErrors.notFound('Appointment not found');
    assertBranchAccess(request, appointment.branchId);
    if (!STAFF_RESCHEDULABLE_STATUSES.includes(appointment.status as (typeof STAFF_RESCHEDULABLE_STATUSES)[number])) {
      throw app.httpErrors.conflict(`An appointment in ${appointment.status} status cannot be rescheduled`);
    }

    const branch = await runWithTenantContext(request.auth.tenantId, tx => tx.branch.findFirst({
      where: { id: appointment.branchId, tenantId: request.auth.tenantId },
      select: { timezone: true },
    }));
    if (!branch) throw app.httpErrors.conflict('Appointment branch is unavailable');
    let branchTimezone: string;
    try { branchTimezone = validateIanaTimezone(branch.timezone); }
    catch { throw app.httpErrors.conflict('Appointment branch timezone is missing or invalid; rescheduling is blocked'); }

    let startsAt = body.startsAt;
    let endsAt = body.endsAt;
    if (body.localDate && body.localTime && body.timezone) {
      if (body.timezone !== branchTimezone) throw app.httpErrors.conflict('Submitted timezone does not match the authoritative branch timezone');
      const resolution = resolveClinicLocalDateTime(body.localDate, body.localTime, branchTimezone);
      if (resolution.kind === 'ambiguous') throw app.httpErrors.conflict('This local time occurs twice during the daylight-saving transition; choose another time');
      if (resolution.kind === 'nonexistent') throw app.httpErrors.conflict('This local time does not exist in the branch timezone; choose another time');
      startsAt = resolution.instant;
      if (!endsAt) endsAt = new Date(startsAt.getTime() + (appointment.endsAt.getTime() - appointment.startsAt.getTime()));
    }
    if (!startsAt) throw app.httpErrors.badRequest('A reschedule start time is required');

    // Don't drop this appointment onto another for the same provider. Pre-check
    // (excluding self) for a clean 409; the DB exclusion constraint is the final
    // guard against a concurrent move. Provider-less appointments keep their prior
    // unconstrained behavior.
    const nextStatus = appointment.status === 'NO_SHOW' ? 'CONFIRMED' : appointment.status;
    if (appointment.providerProfileId) {
      const service = await resolveSchedulingService({ tenantId: request.auth.tenantId, serviceCatalogItemId: appointment.serviceCatalogItemId, service: appointment.service, fallbackDurationMin: endsAt ? Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000) : Math.round((appointment.endsAt.getTime() - appointment.startsAt.getTime()) / 60_000) });
      if (!service) throw app.httpErrors.conflict('Appointment service requires staff review');
      const conflict = await runWithTenantContext(request.auth.tenantId, tx => findSlotConflict({ tenantId: request.auth.tenantId, providerProfileId: appointment.providerProfileId!, startsAt, durationMin: service.durationMin, excludeAppointmentId: appointment.id }, tx));
      if (conflict) return reply.code(409).send({ error: conflict, message: `Slot unavailable: ${conflict}` });
      endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);
    }
    if (!endsAt || endsAt <= startsAt) throw app.httpErrors.badRequest('A valid reschedule end time is required');

    let updated: Awaited<ReturnType<typeof db.appointment.update>>;
    try {
      updated = await runWithTenantContext(request.auth.tenantId, async tx => {
        const changed = await tx.appointment.updateMany({
          where: { id, tenantId: request.auth.tenantId, status: appointment.status, deletedAt: null },
          data: { startsAt, endsAt, status: nextStatus },
        });
        if (changed.count !== 1) throw app.httpErrors.conflict('Appointment changed concurrently; refresh and retry');
        return tx.appointment.findUniqueOrThrow({ where: { id } });
      });
    } catch (error) {
      if (isDoubleBookConflictError(error)) throw app.httpErrors.conflict('Provider is already booked for this time');
      throw error;
    }
    // Idempotent: an existing requirement is preserved (never duplicated).
    let depositEvaluation = null;
    try {
      depositEvaluation = await evaluateDepositForAppointment(request.auth.tenantId, id, { actorUserId: request.auth.userId });
    } catch (error) {
      request.log.error({ err: error }, 'Deposit re-evaluation on reschedule failed');
    }
    await audit(request, { action: 'appointment.rescheduled', resource: 'appointment', resourceId: id, metadata: { startsAt: startsAt.toISOString(), branchTimezone } });
    await recordWorkflowEvent(request.auth.tenantId, { eventType: 'appointment.rescheduled', entityType: 'appointment', entityId: id, sourceModule: 'appointments', payload: { startsAt: startsAt.toISOString(), branchTimezone } });

    const summaries = await getAppointmentPaymentSummaries(request.auth.tenantId, [id]);
    return {
      ...updated,
      branchTimezone,
      startsAtLocal: formatClinicInstant(updated.startsAt, branchTimezone),
      endsAtLocal: formatClinicInstant(updated.endsAt, branchTimezone),
      depositEvaluation,
      payment: summaries.get(id) ?? null,
    };
  });

  // ----- Lifecycle status transitions (check-in / no-show / complete) --------
  // Advances an appointment through the staff-visible lifecycle with validated
  // transitions. Cancellation stays on its own deposit-aware route.
  app.patch('/:id/status', { preHandler: canWriteAppointments }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const { status } = z.object({ status: z.enum(['ARRIVED', 'NO_SHOW', 'COMPLETED']) }).parse(request.body);
    const appointment = await runWithTenantContext(request.auth.tenantId, tx => tx.appointment.findFirst({ where: { id, tenantId: request.auth.tenantId, deletedAt: null } }));
    if (!appointment) throw app.httpErrors.notFound('Appointment not found');
    assertBranchAccess(request, appointment.branchId);

    const allowedFrom = STATUS_TRANSITIONS[status];
    if (!allowedFrom.includes(appointment.status)) {
      throw app.httpErrors.conflict(`Cannot transition appointment from ${appointment.status} to ${status}`);
    }

    const updated = await runWithTenantContext(request.auth.tenantId, async tx => {
      const changed = await tx.appointment.updateMany({
        where: { id, tenantId: request.auth.tenantId, status: appointment.status, deletedAt: null },
        data: { status },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('Appointment changed concurrently; refresh and retry');
      return tx.appointment.findUniqueOrThrow({ where: { id } });
    });
    await audit(request, { action: 'appointment.status_changed', resource: 'appointment', resourceId: id, metadata: { from: appointment.status, to: status } });
    // Feed the intelligence loop the one transition it already models (no-show).
    if (status === 'NO_SHOW') {
      await recordWorkflowEvent(request.auth.tenantId, { eventType: 'appointment.no_show', entityType: 'appointment', entityId: id, sourceModule: 'appointments', payload: { from: appointment.status } });
    }

    const summaries = await getAppointmentPaymentSummaries(request.auth.tenantId, [id]);
    return { ...updated, payment: summaries.get(id) ?? null };
  });
};
