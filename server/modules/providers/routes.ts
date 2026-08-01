import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { cursorPage, paginationSchema } from '../../lib/pagination';
import { getRequestPermissions, requirePermission } from '../../lib/permissions';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { runWithTenantContext } from '../../lib/tenantContext';
import { clinicLocalDateRange, formatClinicInstant, validateIanaTimezone } from '../../lib/scheduling';

// Provider identities are workforce master data, distinct from maintaining a
// clinician's calendar. Reading requires staff-directory access; onboarding and
// reassignment require tenant administration so a clinician cannot create or
// rewrite provider identities merely because they can maintain a schedule.
const canReadProviders = requirePermission('staff:read');
const canManageProviders = requirePermission('admin:manage');
const CLINICIAN_CAPABLE_ROLES = ['PROVIDER', 'OWNER', 'ADMIN'] as const;

const providerQuery = paginationSchema.extend({
  branchId: z.string().uuid().optional(),
});

const providerCreateInput = z.object({
  userId: z.string().uuid(),
  branchId: z.string().uuid(),
  specialty: z.string().trim().min(1).max(160),
});

const providerUpdateInput = z.object({
  branchId: z.string().uuid().optional(),
  specialty: z.string().trim().min(1).max(160).optional(),
}).refine(input => input.branchId !== undefined || input.specialty !== undefined, {
  message: 'At least one field (branchId, specialty) must be provided',
});

export const providerRoutes: FastifyPluginAsync = async app => {
  app.get('/overview', { preHandler: canReadProviders }, async request => {
    const query = providerQuery.parse(request.query);
    const permissions = await getRequestPermissions(request);
    const canReadFinancials = permissions.has('billing:read') || permissions.has('revenue:read');
    const providerWhere = {
        tenantId: request.auth.tenantId,
        ...branchScope(request),
        branchId: request.auth.branchId ?? query.branchId,
    };
    const [rows, totalCount, metricBranches] = await Promise.all([
      db.providerProfile.findMany({
      where: providerWhere,
      // ID order makes cursor pagination stable. Stored aggregate columns are
      // intentionally not used: they have no measurement timestamp/source.
      orderBy: { id: 'asc' },
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      take: query.limit + 1,
      include: {
        branch: { select: { name: true, timezone: true } },
        user: { select: { displayName: true } },
      },
      }),
      db.providerProfile.count({ where: providerWhere }),
      db.branch.findMany({
        where: { tenantId: request.auth.tenantId, ...branchScope(request) },
        select: { id: true, name: true, timezone: true },
      }),
    ]);
    const page = cursorPage(rows, query.limit);
    const now = new Date();
    // Attribute every historical appointment to the branch/timezone recorded
    // on that appointment, not the provider's current assignment.
    const branchWindows = new Map(metricBranches.map(branch => {
      const timezone = validateIanaTimezone(branch.timezone);
      const localToday = formatClinicInstant(now, timezone).date;
      const today = clinicLocalDateRange(localToday, timezone);
      const [year, month] = localToday.split('-').map(Number);
      const monthStartDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
      const nextMonth = new Date(Date.UTC(year!, month!, 1)).toISOString().slice(0, 10);
      const monthStart = clinicLocalDateRange(monthStartDate, timezone).start;
      const monthEnd = clinicLocalDateRange(nextMonth, timezone).start;
      return [branch.id, { branchName: branch.name, timezone, localToday, today, monthStart, monthEnd }] as const;
    }));
    const earliestMonthStart = [...branchWindows.values()].reduce<Date | null>(
      (earliest, window) => !earliest || window.monthStart < earliest ? window.monthStart : earliest,
      null,
    );
    const latestMonthEnd = [...branchWindows.values()].reduce<Date | null>(
      (latest, window) => !latest || window.monthEnd > latest ? window.monthEnd : latest,
      null,
    );
    const appointments = page.data.length === 0 || !earliestMonthStart || !latestMonthEnd ? [] : await db.appointment.findMany({
      where: {
        tenantId: request.auth.tenantId,
        providerProfileId: { in: page.data.map(provider => provider.id) },
        deletedAt: null,
        status: { not: 'CANCELED' },
        startsAt: { gte: earliestMonthStart, lt: latestMonthEnd },
      },
      select: { providerProfileId: true, branchId: true, startsAt: true, value: true },
    });
    return {
      data: page.data.map(provider => {
        const providerAppointments = appointments.filter(appointment => appointment.providerProfileId === provider.id);
        const monthAppointments = providerAppointments.filter(appointment => {
          const window = branchWindows.get(appointment.branchId);
          return Boolean(window && appointment.startsAt >= window.monthStart && appointment.startsAt < window.monthEnd);
        });
        const todayAppointments = providerAppointments.filter(appointment => {
          const window = branchWindows.get(appointment.branchId);
          return Boolean(window && appointment.startsAt >= window.today.start && appointment.startsAt < window.today.end);
        });
        const branchBreakdown = metricBranches.map(branch => {
          const window = branchWindows.get(branch.id)!;
          const branchMonth = monthAppointments.filter(appointment => appointment.branchId === branch.id);
          return {
            branchId: branch.id,
            branchName: branch.name,
            timezone: window.timezone,
            localDate: window.localToday,
            appointmentsToday: todayAppointments.filter(appointment => appointment.branchId === branch.id).length,
            appointmentsThisMonth: branchMonth.length,
            scheduledValueThisMonth: canReadFinancials
              ? branchMonth.reduce((sum, appointment) => sum + Number(appointment.value), 0).toFixed(2)
              : null,
          };
        }).filter(branch => branch.appointmentsToday > 0 || branch.appointmentsThisMonth > 0);
        return {
          id: provider.id,
          branchId: provider.branchId,
          specialty: provider.specialty,
          branch: provider.branch,
          user: provider.user,
          appointmentsToday: todayAppointments.length,
          appointmentsThisMonth: monthAppointments.length,
          scheduledValueThisMonth: canReadFinancials
            ? monthAppointments.reduce((sum, appointment) => sum + Number(appointment.value), 0).toFixed(2)
            : null,
          appointmentBranchBreakdown: branchBreakdown,
          // These stored legacy aggregates lack source/timestamp contracts and
          // are therefore unavailable rather than presented as current facts.
          utilization: null,
          rating: null,
          reviewCount: null,
          repeatVisitRate: null,
          followUpRate: null,
          metrics: {
            asOf: now.toISOString(),
            source: 'appointment_records',
            timezone: branchBreakdown.length === 1 ? branchBreakdown[0]!.timezone : null,
            localDate: branchBreakdown.length === 1 ? branchBreakdown[0]!.localDate : null,
            attribution: 'appointment_branch',
            excludesCanceledAndDeleted: true,
            unavailable: ['utilization', 'rating', 'reviewCount', 'repeatVisitRate', 'followUpRate'],
          },
        };
      }),
      nextCursor: page.nextCursor,
      meta: { generatedAt: now.toISOString(), source: 'appointment_records', totalCount },
    };
  });

  // ----- Onboard a clinician (create a ProviderProfile for a tenant user) -----
  app.post('/', { preHandler: canManageProviders }, async (request, reply) => {
    const input = providerCreateInput.parse(request.body);
    assertBranchAccess(request, input.branchId);

    const result = await runWithTenantContext(request.auth.tenantId, async tx => {
      // Serialize by tenant/user so concurrent onboarding cannot leak a raw
      // uniqueness error or create an unaudited provider identity.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`provider:${request.auth.tenantId}:${input.userId}`}::text, 0))::text AS locked`;
      const branch = await tx.branch.findFirst({ where: { id: input.branchId, tenantId: request.auth.tenantId, active: true }, select: { id: true } });
      if (!branch) return { kind: 'invalid_branch' as const };
      const user = await tx.user.findFirst({
        where: { id: input.userId, tenantId: request.auth.tenantId, active: true },
        select: { id: true, role: true, branchId: true, clinicAccesses: { where: { branchId: input.branchId }, select: { id: true } } },
      });
      if (!user) return { kind: 'invalid_user' as const };
      if (!CLINICIAN_CAPABLE_ROLES.includes(user.role as typeof CLINICIAN_CAPABLE_ROLES[number])) return { kind: 'invalid_role' as const };
      if (user.branchId !== input.branchId && user.clinicAccesses.length === 0) return { kind: 'invalid_access' as const };
      const existing = await tx.providerProfile.findUnique({ where: { userId: input.userId }, select: { id: true } });
      if (existing) return { kind: 'duplicate' as const };
      const provider = await tx.providerProfile.create({
        data: { tenantId: request.auth.tenantId, branchId: input.branchId, userId: input.userId, specialty: input.specialty },
      });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'provider.created', resource: 'providerProfile', resourceId: provider.id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { branchId: provider.branchId, userId: provider.userId },
      } });
      return { kind: 'created' as const, provider };
    });
    if (result.kind === 'invalid_branch') throw app.httpErrors.badRequest('Branch does not belong to this tenant');
    if (result.kind === 'invalid_user') throw app.httpErrors.badRequest('Active user does not belong to this tenant');
    if (result.kind === 'invalid_role') throw app.httpErrors.badRequest('Provider profiles require a PROVIDER, OWNER, or ADMIN clinician identity');
    if (result.kind === 'invalid_access') throw app.httpErrors.badRequest('Provider user does not have access to the selected branch');
    if (result.kind === 'duplicate') throw app.httpErrors.conflict('This user already has a provider profile');
    return reply.code(201).send(result.provider);
  });

  // ----- Edit a clinician's profile (specialty / branch) ----------------------
  app.patch('/:id', { preHandler: canManageProviders }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const input = providerUpdateInput.parse(request.body);
    const provider = await db.providerProfile.findFirst({
      where: { id, tenantId: request.auth.tenantId, ...branchScope(request) },
    });
    if (!provider) throw app.httpErrors.notFound('Provider not found');
    assertBranchAccess(request, provider.branchId);

    if (input.branchId && input.branchId !== provider.branchId) {
      assertBranchAccess(request, input.branchId);
      const branch = await db.branch.findFirst({ where: { id: input.branchId, tenantId: request.auth.tenantId, active: true }, select: { id: true } });
      if (!branch) throw app.httpErrors.badRequest('Branch does not belong to this tenant');
      const userAccess = await db.user.findFirst({
        where: { id: provider.userId, tenantId: request.auth.tenantId, active: true, role: { in: [...CLINICIAN_CAPABLE_ROLES] } },
        select: { branchId: true, clinicAccesses: { where: { branchId: input.branchId }, select: { id: true } } },
      });
      if (!userAccess || (userAccess.branchId !== input.branchId && userAccess.clinicAccesses.length === 0)) {
        throw app.httpErrors.badRequest('Provider user does not have access to the selected branch');
      }
    }

    const updated = await runWithTenantContext(request.auth.tenantId, async tx => {
      const row = await tx.providerProfile.update({
        where: { id: provider.id },
        data: { branchId: input.branchId ?? undefined, specialty: input.specialty ?? undefined },
      });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'provider.updated', resource: 'providerProfile', resourceId: provider.id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { fromBranchId: provider.branchId, toBranchId: row.branchId, specialtyChanged: input.specialty !== undefined },
      } });
      return row;
    });
    return updated;
  });
};
