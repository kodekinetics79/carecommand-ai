import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { cursorPage, paginationSchema } from '../../lib/pagination';
import { requireRoles } from '../../plugins/roles';
import { branchScope } from '../../lib/scope';
import { validateIanaTimezone } from '../../lib/scheduling';
import { resolveLocationAllowance } from '../../lib/entitlements';

const timezoneInput = z.string().trim().min(1).max(80).refine(value => {
  try { validateIanaTimezone(value); return true; } catch { return false; }
}, { message: 'timezone must be a valid IANA timezone identifier' });

const branchInput = z.object({
  name: z.string().trim().min(2).max(120),
  location: z.string().trim().min(2).max(240),
  timezone: timezoneInput.default('America/New_York'),
});

export const branchRoutes: FastifyPluginAsync = async app => {
  app.get('/', async request => {
    const query = paginationSchema.parse(request.query);
    const scope = branchScope(request);
    const rows = await db.branch.findMany({
      // Branch-scoped actors may only list their assigned Branch. Other models
      // expose this relationship as `branchId`; on Branch itself the key is `id`.
      where: { tenantId: request.auth.tenantId, ...(scope.branchId ? { id: scope.branchId } : {}) },
      orderBy: { id: 'asc' },
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      take: query.limit + 1,
      include: { _count: { select: { patients: true } } },
    });
    return cursorPage(rows, query.limit);
  });

  app.post('/', { preHandler: requireRoles('OWNER', 'ADMIN') }, async (request, reply) => {
    const input = branchInput.parse(request.body);
    // The plan's location limit is enforced HERE, at the only write path that
    // can exceed it, rather than being displayed on the Subscription page and
    // enforced nowhere. Counted and created in one transaction so two
    // concurrent creates cannot both pass the check.
    const branch = await db.$transaction(async tx => {
      const allowance = await resolveLocationAllowance(request.auth.tenantId, tx);
      if (!allowance.allowed) {
        return { limitExceeded: true as const, allowance };
      }
      return { limitExceeded: false as const, row: await tx.branch.create({
        data: { tenantId: request.auth.tenantId, ...input },
      }) };
    });
    if (branch.limitExceeded) {
      return reply.code(403).send({
        error: 'plan_limit_reached',
        feature: 'multi_location',
        limit: Number.isFinite(branch.allowance.limit) ? branch.allowance.limit : null,
        used: branch.allowance.used,
        message: branch.allowance.reason,
      });
    }
    await audit(request, { action: 'branch.created', resource: 'branch', resourceId: branch.row.id });
    return reply.code(201).send(branch.row);
  });
};
