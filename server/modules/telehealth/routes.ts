import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { getRequestPermissions, requirePermission } from '../../lib/permissions';
import { clinicLocalDateRange, formatClinicInstant, validateIanaTimezone } from '../../lib/scheduling';

const sessionQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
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
        ...(requestedBranchId ? { id: requestedBranchId } : {}),
      },
      select: { id: true, timezone: true },
    });
    if (branches.length === 0) return [];

    const now = new Date();
    const branchDays = branches.map(branch => {
      const timezone = validateIanaTimezone(branch.timezone);
      const clinicDate = formatClinicInstant(now, timezone).date;
      return { branchId: branch.id, timezone, clinicDate, ...clinicLocalDateRange(clinicDate, timezone) };
    });
    const rows = await db.appointment.findMany({
      where: {
        tenantId: request.auth.tenantId,
        channel: 'VIDEO',
        deletedAt: null,
        OR: branchDays.map(day => ({
          branchId: day.branchId,
          startsAt: { gte: day.start, lt: day.end },
        })),
      },
      orderBy: { startsAt: 'asc' },
      take: query.limit,
      include: {
        patient: { select: { firstName: true, lastName: true } },
        branch: { select: { name: true, timezone: true } },
        providerProfile: { select: { user: { select: { displayName: true } } } },
      },
    });

    const intakePackets = rows.length === 0 ? [] : await db.patientIntakePacket.findMany({
      where: { tenantId: request.auth.tenantId, appointmentId: { in: rows.map(row => row.id) } },
      orderBy: [{ revision: 'desc' }, { createdAt: 'desc' }],
      select: { appointmentId: true, status: true },
    });
    const intakeStatusByAppointment = new Map<string, string>();
    for (const packet of intakePackets) {
      if (packet.appointmentId && !intakeStatusByAppointment.has(packet.appointmentId)) {
        intakeStatusByAppointment.set(packet.appointmentId, packet.status);
      }
    }

    return rows.map(row => {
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
        capabilities: {
          videoSession: false,
          waitingRoom: false,
          sessionNotes: false,
          reason: 'No video-session provider is configured in this application.',
        },
      };
    });
  });
};
