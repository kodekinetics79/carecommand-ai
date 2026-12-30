import type { FastifyPluginAsync } from 'fastify';
import { db } from '../../lib/db';
import { branchScope } from '../../lib/scope';
import { leadScope } from '../operations/clinicScope';
import { limitedBranch } from '../receptionist/branchScope';
import { clinicTodayRange } from '../telehealth/routes';

export const dashboardRoutes: FastifyPluginAsync = async app => {
  app.get('/dashboard/summary', async request => {
    const now = new Date();
    const scope = branchScope(request);
    // "Today" is each clinic's local day, not the server's.
    const branches = await db.branch.findMany({
      where: { tenantId: request.auth.tenantId, ...(request.auth.branchId ? { id: request.auth.branchId } : {}) },
      select: { id: true, timezone: true, active: true },
    });
    const todayByBranch = branches.map(branch => {
      const range = clinicTodayRange(branch.timezone, now);
      return { branchId: branch.id, startsAt: { gte: range.from, lt: range.to } };
    });

    const [
      snapshot,
      activeCustomers,
      todaysAppointments,
      noShowRisk,
      staffCallReplyConversations,
      missedCalls,
      leadOpportunity,
      conversationOpportunity,
      pendingApprovals,
    ] = await Promise.all([
      db.revenueSnapshot.findFirst({
        where: { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? null },
        orderBy: { period: 'desc' },
      }),
      db.patient.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, lifecycleStage: { in: ['ACTIVE', 'RETAINED'] } },
      }),
      db.appointment.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, OR: todayByBranch },
      }),
      db.appointment.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, OR: todayByBranch, status: { in: ['RISKY', 'NO_SHOW'] } },
      }),
      db.conversationReplyAttempt.findMany({
        where: {
          tenantId: request.auth.tenantId,
          phase: 'RESULT',
          status: { in: ['provider_accepted', 'delivered'] },
          conversation: { is: { channel: 'CALL', ...scope } },
        },
        select: { conversationId: true },
        distinct: ['conversationId'],
      }),
      db.conversation.count({
        where: { tenantId: request.auth.tenantId, ...scope, channel: 'CALL', status: 'unread' },
      }),
      db.lead.aggregate({
        where: { tenantId: request.auth.tenantId, ...leadScope(await limitedBranch(request)) },
        _sum: { estimatedValue: true },
      }),
      db.conversation.aggregate({
        where: { tenantId: request.auth.tenantId, ...scope, status: 'unread' },
        _sum: { estimatedValue: true },
      }),
      db.autopilotApproval.count({
        where: { tenantId: request.auth.tenantId, status: 'PENDING' },
      }),
    ]);

    return {
      generatedAt: now.toISOString(),
      // null means nothing has been recorded yet, which is not the same as zero.
      networkRevenue: snapshot ? Number(snapshot.revenue) : null,
      revenueRecovered: snapshot ? Number(snapshot.recovered) : null,
      timezones: [...new Set(branches.filter(branch => branch.active).map(branch => branch.timezone))].sort(),
      activeCustomers,
      todaysAppointments,
      noShowRisk,
      // Legacy response key retained for compatibility. The value now has
      // actor-attributed reply-attempt evidence and is not an AI-recovery count.
      callsRecovered: staffCallReplyConversations.length,
      missedCalls,
      activeOpportunities: Number(leadOpportunity._sum.estimatedValue ?? 0) + Number(conversationOpportunity._sum.estimatedValue ?? 0),
      pendingApprovals,
    };
  });
};
