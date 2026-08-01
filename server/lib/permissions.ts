import type { FastifyReply, FastifyRequest } from 'fastify';
import type { UserRole } from '../generated/prisma/enums';
import type { Prisma } from '../generated/prisma/client';
import { db } from './db';

// ===========================================================================
// Permission / action RBAC.
//
// The auth layer assigns each user a coarse `UserRole` enum. This module adds a
// fine-grained, action-level permission layer ON TOP of that enum so access can
// be reasoned about (and customised per tenant) as `resource:action` grants
// rather than role labels alone.
//
// Source of truth + safe default: ROLE_PERMISSIONS (code). A tenant MAY override
// the grant set for a given role by setting RoleDefinition.permissions (a JSON
// string[]). When that column is an array (including []) it REPLACES the code defaults
// for that role in that tenant — this is what makes the per-tenant role editor an
// actual enforcement control and not a cosmetic catalogue. Only when the value
// is NULL/missing do the code defaults apply (fail-safe).
//
// Enforcement is always server-side via requirePermission(); never frontend-only.
// ===========================================================================

export const PERMISSIONS = [
  'patient:read',
  'patient:write',
  // Technical patient access export — more sensitive than read, so
  // least-privilege by default (owner/admin/compliance only). External legal
  // scope, exception review, storage, and recipient delivery remain separate.
  'patient:export',
  // Intake PHI and consent records have a dedicated grant so users do not gain
  // access merely because they can view a patient directory or billing totals.
  'intake:read',
  'intake:write',
  'appointment:read',
  'appointment:write',
  // Manage a provider's recurring availability + time-off (distinct from booking).
  'schedule:manage',
  'billing:read',
  'billing:write',
  'staff:read',
  'staff:write',
  // Narrow operational grant: update an existing task's lifecycle without
  // gaining staff/profile administration.
  'staff:task-status',
  'settings:read',
  'settings:write',
  'compliance:read',
  'compliance:manage',
  'audit:read',
  // Cross-module operational surfaces are separated by data class so access to
  // one workflow never implies access to unrelated revenue, CRM, inventory, or
  // provider-configuration data.
  // Aggregate-sensitive briefing/signals permission. The briefing intentionally
  // combines appointment, revenue, receptionist, insurance, CRM, and intake
  // counts, so it is not a fallback for any narrower data-class permission.
  'operations:read',
  'operations:write',
  // AI surfaces are deliberately separated: advisory answers can expose
  // cross-module operational aggregates, usage/evaluation data is narrower,
  // and approving an Autopilot action is a mutation authority of its own.
  'advisory:read',
  'ai:read',
  'ai:manage',
  'autopilot:read',
  'autopilot:approve',
  'crm:read',
  'crm:write',
  'campaign:read',
  'campaign:manage',
  'revenue:read',
  'revenue:write',
  'inventory:read',
  'inventory:write',
  'inventory:manage',
  'integrations:read',
  'integrations:manage',
  // Partner reports can contain clinical summaries. Reading, creating, and
  // marking one reviewed are deliberately independent grants; review defaults
  // only to OWNER/ADMIN/PROVIDER.
  'partner-report:read',
  'partner-report:write',
  'partner-report:review',
  // Resolve fail-closed legacy report rows. Separate from clinical review so
  // a clinician cannot reinterpret migrated source-system values.
  'partner-report:reconcile',
  // AI receptionist call metadata, summaries, and appointment-request artifacts.
  'receptionist:call-artifacts:read',
  // Provider-hosted call recordings may contain substantially more PHI than a
  // scheduling record and therefore require a separate, narrower grant.
  'receptionist:recordings:read',
  // Configure receptionist clinics/agents/campaigns and mutate their workflow.
  'receptionist:manage',
  // Narrow front-desk operation: decide or reconcile an AI appointment request
  // against an already-created canonical scheduler appointment.
  'receptionist:booking-review',
  // Resolve ambiguous provider submissions after independent terminal evidence
  // is obtained. Deliberately separate from configuration and booking review.
  'receptionist:reconcile',
  // Tenant administration: manage users, roles, sessions, security posture.
  'admin:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ALL: Permission[] = [...PERMISSIONS];

/**
 * Default grant matrix. These defaults are calibrated to exactly reproduce the
 * historical `requireRoles(...)` membership on every route converted to
 * requirePermission(), so behaviour (and existing security tests) are preserved:
 *   - patient:write  → OWNER, ADMIN, MANAGER, FRONT_DESK  (matches patient create)
 *   - settings:write → OWNER, ADMIN, MANAGER              (matches settings writeRoles)
 *   - admin:manage   → OWNER, ADMIN                       (matches ownerAdminRoles)
 */
export const ROLE_PERMISSIONS: Record<UserRole, Permission[]> = {
  OWNER: ALL,
  ADMIN: ALL,
  MANAGER: [
    'patient:read', 'patient:write',
    'intake:read', 'intake:write',
    'appointment:read', 'appointment:write', 'schedule:manage',
    'billing:read',
    'staff:read', 'staff:write', 'staff:task-status',
    'settings:read', 'settings:write',
    'operations:read', 'operations:write',
    'advisory:read', 'ai:read', 'ai:manage', 'autopilot:read', 'autopilot:approve',
    'crm:read', 'crm:write',
    'campaign:read', 'campaign:manage',
    'revenue:read', 'revenue:write',
    'inventory:read', 'inventory:write', 'inventory:manage',
    'integrations:read', 'integrations:manage',
    'partner-report:read', 'partner-report:write',
    'receptionist:call-artifacts:read', 'receptionist:manage', 'receptionist:booking-review',
  ],
  BILLING: [
    'billing:read', 'billing:write', 'settings:read', 'patient:read', 'intake:read', 'intake:write',
    'revenue:read', 'revenue:write',
  ],
  PROVIDER: [
    'patient:read', 'intake:read', 'appointment:read', 'appointment:write', 'schedule:manage', 'staff:read', 'settings:read',
    'advisory:read',
    'partner-report:read', 'partner-report:review',
  ],
  FRONT_DESK: [
    'patient:read', 'patient:write', 'intake:read', 'intake:write', 'appointment:read', 'appointment:write', 'billing:read', 'staff:read', 'staff:task-status',
    'crm:read', 'crm:write', 'campaign:read', 'inventory:read', 'inventory:write', 'partner-report:write',
    'advisory:read', 'autopilot:read',
    'receptionist:call-artifacts:read',
    'receptionist:booking-review',
  ],
  ANALYST: [
    'patient:read', 'appointment:read', 'billing:read', 'staff:read', 'settings:read', 'audit:read',
    'operations:read', 'advisory:read', 'ai:read', 'autopilot:read', 'crm:read', 'campaign:read', 'revenue:read', 'inventory:read',
  ],
  COMPLIANCE_OFFICER: [
    'compliance:read', 'compliance:manage', 'audit:read', 'patient:export',
    'receptionist:call-artifacts:read', 'receptionist:recordings:read',
  ],
  AUDITOR: [
    'compliance:read', 'audit:read',
    'receptionist:call-artifacts:read', 'receptionist:recordings:read',
  ],
};

// Display-name defaults for catalogue presentation and initial binding only.
// Runtime authorization never resolves by this editable label.
export const ROLE_ENUM_TO_NAME: Record<UserRole, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  MANAGER: 'Branch Manager',
  BILLING: 'Billing',
  PROVIDER: 'Provider',
  FRONT_DESK: 'Front Desk',
  ANALYST: 'Analyst',
  COMPLIANCE_OFFICER: 'Compliance Officer',
  AUDITOR: 'Auditor',
};

const PERMISSION_SET = new Set<string>(PERMISSIONS);

/** Validate + dedupe a caller-supplied permission list against the vocabulary. */
export function sanitizePermissions(input: unknown): Permission[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<Permission>();
  for (const value of input) {
    if (typeof value === 'string' && PERMISSION_SET.has(value)) out.add(value as Permission);
  }
  return [...out];
}

/**
 * Resolve the effective permission set for a (tenant, role): the tenant's
 * RoleDefinition override if present as a JSON array (including []), otherwise
 * the code defaults. Malformed stored JSON fails closed to an empty grant set.
 */
export async function resolvePermissions(tenantId: string, role: UserRole): Promise<Set<Permission>> {
  const defaults = ROLE_PERMISSIONS[role] ?? [];
  const definition = await db.roleDefinition.findUnique({
    where: { tenantId_roleKey: { tenantId, roleKey: role } },
    select: { permissions: true },
  });
  if (definition?.permissions !== null && definition?.permissions !== undefined) {
    return new Set(sanitizePermissions(definition.permissions));
  }
  return new Set(defaults);
}

/** Transaction-bound resolver for security decisions that must remain stable
 * with the protected mutation and its audit receipt. Callers are responsible
 * for taking the matching role-permission authority lock first. */
export async function resolvePermissionsWithClient(
  tx: Prisma.TransactionClient,
  tenantId: string,
  role: UserRole,
): Promise<Set<Permission>> {
  const definition = await tx.roleDefinition.findUnique({
    where: { tenantId_roleKey: { tenantId, roleKey: role } },
    select: { permissions: true },
  });
  if (definition?.permissions !== null && definition?.permissions !== undefined) {
    return new Set(sanitizePermissions(definition.permissions));
  }
  return new Set(ROLE_PERMISSIONS[role] ?? []);
}

/** Effective permissions for the current request, memoised on the request. */
export async function getRequestPermissions(request: FastifyRequest): Promise<Set<Permission>> {
  const req = request as FastifyRequest & { _permissionCache?: Set<Permission> };
  if (req._permissionCache) return req._permissionCache;
  const set = await resolvePermissions(request.auth.tenantId, request.auth.role);
  req._permissionCache = set;
  return set;
}

/**
 * preHandler guard: requires ALL listed permissions. Returns 403
 * `insufficient_permission` (with the missing permission) when any is absent —
 * enforcement is at the API, never frontend-only.
 */
export function requirePermission(...required: Permission[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const granted = await getRequestPermissions(request);
    const missing = required.find(perm => !granted.has(perm));
    if (missing) {
      return reply.code(403).send({
        error: 'insufficient_permission',
        permission: missing,
        message: `Your role does not have the required permission (${missing}) for this action.`,
      });
    }
  };
}
