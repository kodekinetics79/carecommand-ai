import type { FastifyRequest } from 'fastify';
import { db } from './db';
import { audit } from './audit';
import { runWithTenantContext } from './tenantContext';
import type { UserRole } from '../generated/prisma/enums';

// ===========================================================================
// Admin role safety guards. Prevent a tenant from locking itself out of
// administrative access via role changes or deactivation. These are app-layer
// safety checks only — they do not change the tenant model or RoleDefinition
// (which remains descriptive). Blocked attempts are recorded in AuditEvent.
// ===========================================================================

const isAdminRole = (role: string) => role === 'OWNER' || role === 'ADMIN';

function isAuthorityContextRejection(error: unknown) {
  const candidate = error as { code?: string; message?: string; meta?: { code?: string; message?: string } };
  return candidate.code === '42501' || candidate.meta?.code === '42501'
    || candidate.message?.includes('User authority mutation is not authorized') === true
    || candidate.meta?.message?.includes('User authority mutation is not authorized') === true
    || candidate.message?.includes('TenantContext: tenant is unknown, suspended, or archived (fail-closed)') === true;
}

async function activeAdminCount(tenantId: string, excludeUserId?: string) {
  return db.user.count({
    where: {
      tenantId,
      active: true,
      role: { in: ['OWNER', 'ADMIN'] },
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
    },
  });
}

async function recordBlocked(request: FastifyRequest, targetId: string, metadata: Record<string, unknown>) {
  await audit(request, {
    action: 'admin.roleSafety.blocked',
    resource: 'user',
    resourceId: targetId,
    metadata: metadata as Parameters<typeof audit>[1]['metadata'],
  });
}

/**
 * Reject an unsafe role change. A change is unsafe when it removes the last
 * administrative access path:
 *  - self-demotion: an OWNER/ADMIN demoting *themselves* to a non-admin role
 *    (regardless of how many other admins exist — they must not lock themselves
 *    out; another admin can do it).
 *  - last admin: demoting the only remaining active OWNER/ADMIN of the tenant.
 * Promotions, lateral admin changes, and non-admin changes are always allowed.
 */
export async function assertRoleChangeSafe(request: FastifyRequest, target: { id: string; role: string }, newRole: string) {
  const demotingFromAdmin = isAdminRole(target.role) && !isAdminRole(newRole);
  if (!demotingFromAdmin) return;

  if (request.auth.userId === target.id) {
    await recordBlocked(request, target.id, { operation: 'roleChange', reason: 'self_demotion', fromRole: target.role, attemptedRole: newRole });
    throw request.server.httpErrors.conflict('You cannot remove your own administrative access. Ask another OWNER or ADMIN to change your role.');
  }

  if ((await activeAdminCount(request.auth.tenantId, target.id)) < 1) {
    await recordBlocked(request, target.id, { operation: 'roleChange', reason: 'last_admin', fromRole: target.role, attemptedRole: newRole });
    throw request.server.httpErrors.conflict('This is the last active administrator. Assign another OWNER or ADMIN before changing this role.');
  }
}

/**
 * Reject deactivating the last active OWNER/ADMIN of a tenant. Deactivating a
 * non-admin, or an admin while another active admin remains, is allowed.
 */
export async function assertDeactivateSafe(request: FastifyRequest, target: { id: string; role: string }) {
  if (!isAdminRole(target.role)) return;
  if ((await activeAdminCount(request.auth.tenantId, target.id)) < 1) {
    await recordBlocked(request, target.id, { operation: 'deactivate', reason: 'last_admin', role: target.role });
    throw request.server.httpErrors.conflict('This is the last active administrator and cannot be deactivated. Assign another OWNER or ADMIN first.');
  }
}

/** Serialize the last-admin invariant with the mutation and its audit receipt. */
export async function setUserActiveSafely(request: FastifyRequest, targetId: string, active: boolean, action: string) {
  const result = await runWithTenantContext(request.auth.tenantId, async tx => {
    const target = await tx.user.findFirst({ where: { id: targetId, tenantId: request.auth.tenantId }, select: { id: true, updatedAt: true } });
    if (!target) return { kind: 'not_found' as const };
    const rows = await tx.$queryRaw<Array<{ result: string }>>`
      SELECT app_admin_set_user_active(
        ${request.auth.tenantId}::uuid,${request.auth.userId}::uuid,${target.id}::uuid,
        ${target.updatedAt}::timestamp(3),${active},${action},${request.id},${request.ip},
        ${request.headers['user-agent'] ?? null}::text
      ) result`;
    const status = rows[0]?.result;
    if (status === 'stale') return { kind: 'stale' as const, message: 'User authority changed; reload and retry.' };
    if (status === 'last_admin') return { kind: 'blocked' as const, message: 'This is the last active administrator and cannot be deactivated. Assign another OWNER or ADMIN first.' };
    if (status === 'inactive_branch') return { kind: 'inactive_clinic' as const, message: 'Reassign this user to active clinics before activation.' };
    if (status !== 'updated') return { kind: 'not_found' as const };
    const updated = await tx.user.findFirstOrThrow({ where: { id: target.id, tenantId: request.auth.tenantId } });
    return { kind: 'updated' as const, updated };
  }).catch(error => {
    // A concurrent request may deactivate this request's actor after HTTP
    // authentication but before the authority primitive locks and rechecks the
    // persisted actor. Keep that fail-closed database decision non-oracular.
    if (isAuthorityContextRejection(error)) return { kind: 'not_found' as const };
    throw error;
  });
  if (result.kind === 'not_found') throw request.server.httpErrors.notFound('User not found');
  if (result.kind === 'blocked') throw request.server.httpErrors.conflict(result.message);
  if (result.kind === 'inactive_clinic') throw request.server.httpErrors.conflict(result.message);
  if (result.kind === 'stale') throw request.server.httpErrors.conflict(result.message);
  return result.updated;
}

/** Serialize self-demotion/last-admin checks with the role change and audit. */
export async function setUserRoleSafely(request: FastifyRequest, targetId: string, role: UserRole, action: string) {
  const result = await runWithTenantContext(request.auth.tenantId, async tx => {
    const target = await tx.user.findFirst({ where: { id: targetId, tenantId: request.auth.tenantId }, select: { id: true, updatedAt: true } });
    if (!target) return { kind: 'not_found' as const };
    const rows = await tx.$queryRaw<Array<{ result: string }>>`
      SELECT app_admin_set_user_role(
        ${request.auth.tenantId}::uuid,${request.auth.userId}::uuid,${target.id}::uuid,
        ${target.updatedAt}::timestamp(3),${role},${action},${request.id},${request.ip},
        ${request.headers['user-agent'] ?? null}::text
      ) result`;
    const status = rows[0]?.result;
    if (status === 'self_demotion') return { kind: 'blocked' as const, message: 'You cannot remove your own administrative access. Ask another OWNER or ADMIN to change your role.' };
    if (status === 'last_admin') return { kind: 'blocked' as const, message: 'This is the last active administrator. Assign another OWNER or ADMIN before changing this role.' };
    if (status === 'stale') return { kind: 'blocked' as const, message: 'User authority changed; reload and retry.' };
    if (status !== 'updated') return { kind: 'not_found' as const };
    const updated = await tx.user.findFirstOrThrow({ where: { id: target.id, tenantId: request.auth.tenantId } });
    return { kind: 'updated' as const, updated };
  }).catch(error => {
    if (isAuthorityContextRejection(error)) return { kind: 'not_found' as const };
    throw error;
  });
  if (result.kind === 'not_found') throw request.server.httpErrors.notFound('User not found');
  if (result.kind === 'blocked') throw request.server.httpErrors.conflict(result.message);
  return result.updated;
}
