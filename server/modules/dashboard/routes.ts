import type { FastifyPluginAsync } from 'fastify';
import { db } from '../../lib/db';
import { branchScope } from '../../lib/scope';
import { revenueSummary } from '../revenue/service';
import { hasPermission } from '../../lib/permissions';

export const dashboardRoutes: FastifyPluginAsync = async app => {
  app.get('/dashboard/summary', async request => {
    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);
    const scope = branchScope(request);

    const [
      revenue,
      activeCustomers,
      todaysAppointments,
      noShowRisk,
      staffCallReplyConversations,
      missedCalls,
      leadOpportunity,
      conversationOpportunity,
      pendingApprovals,
    ] = await Promise.all([
      // The headline money used to be the newest RevenueSnapshot row — a table
      // with no writer anywhere in the product, so this tile has always read
      // $0 for every tenant that ever existed. It now shares the one definition
      // of collected money with /v1/revenue/summary and the revenue-protection
      // overview, and therefore cannot disagree with them.
      revenueSummary(
        { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined },
        request.auth.branchId ? { branchId: request.auth.branchId } : {},
      ),
      db.patient.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, lifecycleStage: { in: ['ACTIVE', 'RETAINED'] } },
      }),
      db.appointment.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, startsAt: { gte: dayStart, lt: dayEnd } },
      }),
      db.appointment.count({
        where: { tenantId: request.auth.tenantId, ...scope, deletedAt: null, startsAt: { gte: dayStart, lt: dayEnd }, status: { in: ['RISKY', 'NO_SHOW'] } },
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
        where: { tenantId: request.auth.tenantId },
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

    // The Command Center is the fallback landing page and must stay reachable for
    // every role, so the ENDPOINT is not gated — but its money is. Until now this
    // route carried no permission check at all, which was harmless only because
    // the figure was always 0; making it real would otherwise have handed every
    // authenticated user the network's collections without the revenue:read
    // grant that governs the same number everywhere else.
    const canReadRevenue = await hasPermission(request, 'revenue:read');

    return {
      generatedAt: now.toISOString(),
      // Net money received: transactions less refunds, plus manually collected
      // deposits that have no linked transaction.
      // Null, not 0, when the caller may not read revenue: a withheld figure and
      // a clinic that collected nothing must not look identical.
      networkRevenue: canReadRevenue ? revenue.revenueProtected : null,
      // Legacy response key. It never had a producer of its own; it now reports
      // deposits actually collected, which is a real figure with a real writer.
      revenueRecovered: canReadRevenue ? revenue.depositsCollected : null,
      revenueCurrency: canReadRevenue ? revenue.currency : null,
      revenueMixedCurrency: canReadRevenue ? revenue.mixedCurrency : false,
      revenueWithheld: !canReadRevenue,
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
