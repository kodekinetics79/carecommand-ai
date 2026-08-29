import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { cursorPage, paginationSchema } from '../../lib/pagination';
import { hasPermission, requirePermission } from '../../lib/permissions';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { runWithTenantContext } from '../../lib/tenantContext';
import { providerMetrics } from '../revenue/service';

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
  // ----- Clinician roster + live performance metrics --------------------------
  // The row shape is unchanged; each row now carries a `metrics` object derived
  // from real appointment, availability and payment data.
  //
  // Two things were removed here deliberately:
  //
  //   1. `orderBy: [{ revenueThisMonth }, { utilization }]`. Those two columns
  //      have no writer anywhere in this repository, so every row held the
  //      column default and the "top performers first" ordering was really
  //      "whatever order Postgres felt like". Ordering by a clinician's name is
  //      at least a claim the data can support.
  //
  //   2. The fully-tied sort itself. Cursor paging works by finding the cursor
  //      row and taking what follows it IN THE SORT ORDER; when every row sorts
  //      equal, "what follows" is undefined between queries and pages could skip
  //      or repeat clinicians. `id` is appended as a unique tiebreak so the total
  //      order is strict and paging is stable.
  //
  //   3. The eight stored metric columns are no longer SELECTED, let alone
  //      returned. Serialising them beside `metrics` left the false number
  //      reachable — and default — for every existing caller: the client mapper
  //      reads `row.revenueThisMonth` and would print $0 for a clinician whose
  //      derived figure is $440. A column nothing writes must not be on the wire.
  //      Anything that needs these numbers reads `metrics`.
  app.get('/overview', { preHandler: canReadProviders }, async request => {
    const query = providerQuery.parse(request.query);
    // A branch-restricted caller is pinned to their own branch; a `branchId` that
    // disagrees is refused rather than silently ignored.
    if (query.branchId) assertBranchAccess(request, query.branchId);
    const branchId = request.auth.branchId ?? query.branchId;
    const rows = await db.providerProfile.findMany({
      where: {
        tenantId: request.auth.tenantId,
        ...branchScope(request),
        branchId,
      },
      orderBy: [{ user: { displayName: 'asc' } }, { id: 'asc' }],
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      take: query.limit + 1,
      // An explicit select, not an include: it is what keeps the eight dead
      // metric columns off the wire. Adding a field here is a deliberate act.
      select: {
        id: true,
        tenantId: true,
        branchId: true,
        userId: true,
        specialty: true,
        createdAt: true,
        updatedAt: true,
        branch: { select: { name: true } },
        user: { select: { displayName: true } },
      },
    });

    const page = cursorPage(rows, query.limit);
    // Bounded by construction: metrics are derived for the ids on THIS page only.
    const metrics = await providerMetrics(
      { tenantId: request.auth.tenantId, branchId: request.auth.branchId ?? undefined },
      { branchId: query.branchId, providerProfileIds: page.data.map(row => row.id) },
    );

    // The roster is staff-directory data and reads on `staff:read`. Money is not:
    // per-clinician collected revenue is exactly what `revenue:read` governs on
    // every sibling route, and attaching it to the roster would have let any
    // holder of `staff:read` — FRONT_DESK among them — read each clinician's
    // earnings without ever holding the revenue grant. The roster still answers;
    // the money field is withheld with a reason, the same shape the UI already
    // renders for a metric that could not be measured.
    const canReadRevenue = await hasPermission(request, 'revenue:read');

    return {
      ...page,
      data: page.data.map(row => {
        const derived = metrics.get(row.id) ?? null;
        if (!derived) {
          // Present even when every field inside is null — the absence of a
          // measurement is itself information the UI has to be able to render.
          return { ...row, metrics: null };
        }
        return {
          ...row,
          metrics: canReadRevenue ? derived : {
            ...derived,
            revenueThisMonth: null,
            unavailable: {
              ...derived.unavailable,
              revenueThisMonth: 'Your role does not have access to revenue figures. Ask a workspace administrator if you need them.',
            },
          },
        };
      }),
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
