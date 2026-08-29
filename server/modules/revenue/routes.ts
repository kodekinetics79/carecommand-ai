import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { requirePermission } from '../../lib/permissions';
import { assertBranchAccess } from '../../lib/scope';
import { monthlyRevenueTrend, revenueSummary, valueByService } from './service';

// ===========================================================================
// Revenue read API.
//
// Three routes, one job: hand the front end figures that were actually
// measured. Every number below is derived live from tables that have writers —
// nothing reads RevenueSnapshot, which has never had a row written to it in any
// environment.
//
// AUTHORIZATION is the action-permission layer, never a role list: `revenue:read`
// (OWNER/ADMIN/MANAGER/BILLING/ANALYST by default), so a tenant that re-cuts that
// grant through RoleDefinition re-cuts these routes with it.
//
// BRANCH SCOPE. A branch-restricted caller is pinned to their own branch and a
// `branchId` query parameter that disagrees is a 403, not a silent override —
// the same contract `branchFilter()` enforces in revenue-protection.ts. An
// unrestricted caller may pass `branchId` to narrow the read.
// ===========================================================================

const revenueRead = requirePermission('revenue:read');

const summaryQuery = z.object({
  branchId: z.string().uuid().optional(),
});

const trendQuery = z.object({
  // A year is the longest window the chart is legible at; two is the hard cap so
  // the VALUES join stays small and the read stays bounded.
  months: z.coerce.number().int().min(1).max(24).default(6),
  branchId: z.string().uuid().optional(),
});

const byServiceQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  branchId: z.string().uuid().optional(),
}).refine(input => !input.from || !input.to || input.from < input.to, {
  message: '`from` must be before `to`',
});

export const revenueRoutes: FastifyPluginAsync = async app => {
  app.get('/summary', { preHandler: revenueRead }, async request => {
    const query = summaryQuery.parse(request.query);
    if (query.branchId) assertBranchAccess(request, query.branchId);
    const branchId = request.auth.branchId ?? query.branchId;
    const result = await revenueSummary(
      { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined },
      branchId ? { branchId } : {},
    );
    await audit(request, { action: 'revenue.summary.read', resource: 'revenue', metadata: { branchId: branchId ?? null } });
    return result;
  });

  app.get('/trend', { preHandler: revenueRead }, async request => {
    const query = trendQuery.parse(request.query);
    if (query.branchId) assertBranchAccess(request, query.branchId);
    const result = await monthlyRevenueTrend(
      { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined },
      { months: query.months, branchId: query.branchId },
    );
    await audit(request, { action: 'revenue.trend.read', resource: 'revenue', metadata: { months: query.months, branchId: result.branchId } });
    return result;
  });

  app.get('/by-service', { preHandler: revenueRead }, async request => {
    const query = byServiceQuery.parse(request.query);
    if (query.branchId) assertBranchAccess(request, query.branchId);
    const result = await valueByService(
      { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined },
      { from: query.from, to: query.to, branchId: query.branchId },
    );
    await audit(request, { action: 'revenue.byService.read', resource: 'revenue', metadata: { from: result.from, to: result.to, branchId: result.branchId } });
    return result;
  });
};
