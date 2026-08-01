import type { FastifyPluginAsync } from 'fastify';
import { db } from '../../lib/db';
import { branchScope } from '../../lib/scope';
import { getRequestPermissions, requirePermission } from '../../lib/permissions';
import { clinicLocalDateRange, formatClinicInstant, validateIanaTimezone } from '../../lib/scheduling';

export const dashboardRoutes: FastifyPluginAsync = async app => {
  app.get('/dashboard/summary', { preHandler: requirePermission('operations:read') }, async request => {
    const now = new Date();
    const scope = branchScope(request);
    const permissions = await getRequestPermissions(request);
    const canReadRevenue = permissions.has('revenue:read') || permissions.has('billing:read');
    const branchBound = Boolean(request.auth.branchId);
    const branches = await db.branch.findMany({
      where: { tenantId: request.auth.tenantId, active: true, ...(request.auth.branchId ? { id: request.auth.branchId } : {}) },
      select: { id: true, timezone: true },
    });
    const branchDays = branches.map(branch => {
      const timezone = validateIanaTimezone(branch.timezone);
      const clinicDate = formatClinicInstant(now, timezone).date;
      return { branchId: branch.id, ...clinicLocalDateRange(clinicDate, timezone) };
    });
    const todayScope = {
      OR: branchDays.map(day => ({ branchId: day.branchId, startsAt: { gte: day.start, lt: day.end } })),
    };

    const [
      snapshot,
      activeCustomers,
      todaysAppointments,
      riskOrNoShowAppointments,
      aiHandledCallRecords,
      unreadCallRecords,
      opportunityEstimate,
      pendingApprovals,
    ] = await Promise.all([
      canReadRevenue ? db.revenueSnapshot.findFirst({
        where: { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? null },
        orderBy: { period: 'desc' },
      }) : Promise.resolve(null),
      db.patient.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, lifecycleStage: { in: ['ACTIVE', 'RETAINED'] } },
      }),
      db.appointment.count({
        where: { tenantId: request.auth.tenantId, ...scope, ...todayScope, deletedAt: null },
      }),
      db.appointment.count({
        where: { tenantId: request.auth.tenantId, ...scope, ...todayScope, deletedAt: null, status: { in: ['RISKY', 'NO_SHOW'] } },
      }),
      db.conversation.count({
        where: { tenantId: request.auth.tenantId, ...scope, channel: 'CALL', aiHandled: true },
      }),
      db.conversation.count({
        where: { tenantId: request.auth.tenantId, ...scope, channel: 'CALL', status: 'unread' },
      }),
      db.opportunity.aggregate({
        where: { tenantId: request.auth.tenantId, ...scope },
        _sum: { expectedRevenue: true },
      }),
      branchBound ? Promise.resolve(null) : db.autopilotApproval.count({
        where: { tenantId: request.auth.tenantId, status: 'PENDING' },
      }),
    ]);

    return {
      generatedAt: now.toISOString(),
      scope: branchBound ? 'branch' : 'tenant',
      todayDefinition: 'clinic_local_by_active_branch',
      networkRevenue: snapshot ? Number(snapshot.revenue) : null,
      revenueRecovered: snapshot ? Number(snapshot.recovered) : null,
      activeCustomers,
      todaysAppointments,
      riskOrNoShowAppointments,
      aiHandledCallRecords,
      unreadCallRecords,
      recordedOpportunityEstimate: Number(opportunityEstimate._sum.expectedRevenue ?? 0),
      pendingApprovals,
      capabilities: {
        revenueVisible: canReadRevenue,
        opportunityEstimateVisible: true,
        tenantWidePendingApprovals: !branchBound,
      },
    };
  });
};
