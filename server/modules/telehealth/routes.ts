import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { getRequestPermissions, requirePermission } from '../../lib/permissions';
import { clinicLocalDateRange, formatClinicInstant, validateIanaTimezone } from '../../lib/scheduling';
import { cursorPage } from '../../lib/pagination';

const sessionQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().uuid().optional(),
  branchId: z.string().uuid().optional(),
});

export const telehealthRoutes: FastifyPluginAsync = async app => {
  // This is an appointment view, not a video-session/waiting-room provider.
  // Every branch is filtered by its own civil "today" and returned with
  // canonical clinic-local presentation fields.
  app.get('/sessions', { preHandler: requirePermission('appointment:read') }, async request => {
    const query = sessionQuery.parse(request.query);
    const permissions = await getRequestPermissions(request);
    const canReadFinancials = permissions.has('billing:read') || permissions.has('revenue:read');
    const requestedBranchId = request.auth.branchId ?? query.branchId;
    const branches = await db.branch.findMany({
      where: {
        tenantId: request.auth.tenantId,
        active: true,
        ...(requestedBranchId ? { id: requestedBranchId } : {}),
      },
      select: { id: true, timezone: true },
    });
    const capabilities = {
      videoSession: false,
      waitingRoom: false,
      sessionNotes: false,
      reason: 'No video-session provider is configured in this application.',
    } as const;
    if (branches.length === 0) return { data: [], nextCursor: undefined, meta: { totalCount: 0, capabilities } };

    const now = new Date();
    const branchDays = branches.map(branch => {
      const timezone = validateIanaTimezone(branch.timezone);
      const clinicDate = formatClinicInstant(now, timezone).date;
      return { branchId: branch.id, timezone, clinicDate, ...clinicLocalDateRange(clinicDate, timezone) };
    });
    const appointmentWhere = {
        tenantId: request.auth.tenantId,
        channel: 'VIDEO',
        deletedAt: null,
        OR: branchDays.map(day => ({
          branchId: day.branchId,
          startsAt: { gte: day.start, lt: day.end },
        })),
    } as const;
    const [rows, totalCount] = await Promise.all([
      db.appointment.findMany({
      where: appointmentWhere,
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      take: query.limit + 1,
      include: {
        patient: { select: { firstName: true, lastName: true } },
        branch: { select: { name: true, timezone: true } },
        providerProfile: { select: { user: { select: { displayName: true } } } },
      },
      }),
      db.appointment.count({ where: appointmentWhere }),
    ]);
    const page = cursorPage(rows, query.limit);

    const intakePackets = page.data.length === 0 ? [] : await db.patientIntakePacket.findMany({
      where: { tenantId: request.auth.tenantId, appointmentId: { in: page.data.map(row => row.id) } },
      orderBy: [{ revision: 'desc' }, { createdAt: 'desc' }],
      select: { appointmentId: true, status: true },
    });
    const intakeStatusByAppointment = new Map<string, string>();
    for (const packet of intakePackets) {
      if (packet.appointmentId && !intakeStatusByAppointment.has(packet.appointmentId)) {
        intakeStatusByAppointment.set(packet.appointmentId, packet.status);
      }
    }

    const data = page.data.map(row => {
      const timezone = validateIanaTimezone(row.branch.timezone);
      const intakeStatus = intakeStatusByAppointment.get(row.id) ?? 'not_started';
      const canonicalProviderName = row.providerProfile?.user.displayName ?? null;
      return {
        id: row.id,
        patientName: `${row.patient.firstName} ${row.patient.lastName}`,
        service: row.service,
        startsAt: row.startsAt.toISOString(),
        startsAtLocal: formatClinicInstant(row.startsAt, timezone),
        status: row.status,
        provider: canonicalProviderName ?? row.providerRef ?? null,
        providerSource: canonicalProviderName ? 'provider_profile' : row.providerRef ? 'recorded_label' : 'unassigned',
        branchName: row.branch.name,
        value: canReadFinancials ? row.value.toString() : null,
        noShowRisk: row.noShowRisk,
        intakeStatus,
        intakeComplete: intakeStatus === 'approved',
        capabilities,
      };
    });
    return { data, nextCursor: page.nextCursor, meta: { totalCount, capabilities } };
  });
};
