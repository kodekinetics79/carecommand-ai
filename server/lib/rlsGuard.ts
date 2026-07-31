import { db } from './db';
import { env } from '../config/env';

// ===========================================================================
// RLS runtime-role guard.
//
// Tenant row-level security is only effective when the connecting database role
// CANNOT bypass it. A superuser, or any role with rolbypassrls, silently ignores
// every RLS policy — so the FORCEd tenant-isolation policies become a no-op and
// the only remaining control is the app-level `where: { tenantId }`. The prod
// cutover requirement ("runtime role must be app_rls / rolbypassrls=false") was
// a manual checklist item; this turns it into an automated boot-time guard.
//
// Behaviour:
//   - Always inspects the connected role at boot.
//   - Production always fails closed on unsafe or unverifiable roles.
//   - Non-production logs unsafe roles unless RLS_ENFORCE_RUNTIME_ROLE=true.
// The enforce flag only opts non-production into fail-closed mode.
// ===========================================================================

// Minimal shape shared by the Prisma client and an interactive-transaction
// client, so the check can run on a SET-LOCAL-ROLE transaction in tests.
interface RawQueryClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

export interface RlsRoleStatus {
  /** The Postgres role the connection authenticated as (current_user). */
  role: string;
  /** Role is a superuser (implicitly bypasses RLS). */
  isSuperuser: boolean;
  /** Role has rolbypassrls. */
  hasBypassRls: boolean;
  canCreateRole: boolean;
  canCreateDb: boolean;
  canReplicate: boolean;
  canCreateInPublic: boolean;
  publicSchemaOwner: string;
  ownsPublicObjects: number;
  unsafeRoleMemberships: number;
  isExpectedRole: boolean;
  /** True when the role bypasses RLS for any reason (superuser OR rolbypassrls). */
  bypassesRls: boolean;
  /** Exact least-privilege runtime posture required for a production boot. */
  unsafeRuntimeRole: boolean;
  /** The diagnostic query could not run (e.g. DB not reachable at boot). */
  checkFailed?: boolean;
}

/**
 * Inspect the RLS-bypass status of the role on a given connection. This is an
 * advisory diagnostic: it must NEVER crash the process, so a query failure
 * (DB not ready at boot, permissions) resolves to a checkFailed status instead
 * of throwing. The real tenant control (RLS policies + app-level scoping) is
 * independent of this check.
 */
export async function checkRlsRuntimeRole(client: RawQueryClient = db): Promise<RlsRoleStatus> {
  try {
    const rows = await client.$queryRaw<Array<{
      role: string;
      super: boolean;
      bypass: boolean;
      create_role: boolean;
      create_db: boolean;
      replicate: boolean;
      create_in_public: boolean;
      public_schema_owner: string;
      owns_public_objects: bigint;
      unsafe_role_memberships: bigint;
    }>>`
      SELECT current_user::text AS role,
             runtime_role.rolsuper AS super,
             runtime_role.rolbypassrls AS bypass,
             runtime_role.rolcreaterole AS create_role,
             runtime_role.rolcreatedb AS create_db,
             runtime_role.rolreplication AS replicate,
             has_schema_privilege(current_user, 'public', 'CREATE') AS create_in_public,
             schema_owner.rolname::text AS public_schema_owner,
             (SELECT count(*)
                FROM pg_class owned
                JOIN pg_namespace owned_ns ON owned_ns.oid = owned.relnamespace
               WHERE owned_ns.nspname = 'public'
                 AND owned.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
                 AND owned.relowner = runtime_role.oid) AS owns_public_objects,
             (SELECT count(*)
                FROM pg_roles inherited_role
               WHERE inherited_role.oid <> runtime_role.oid
                 AND pg_has_role(runtime_role.rolname, inherited_role.rolname, 'MEMBER')
                 AND (
                   inherited_role.rolsuper
                   OR inherited_role.rolbypassrls
                   OR inherited_role.rolcreaterole
                   OR inherited_role.rolcreatedb
                   OR inherited_role.rolreplication
                   OR inherited_role.oid = public_schema.nspowner
                   OR EXISTS (
                     SELECT 1
                       FROM pg_class inherited_owned
                       JOIN pg_namespace inherited_ns ON inherited_ns.oid = inherited_owned.relnamespace
                      WHERE inherited_ns.nspname = 'public'
                        AND inherited_owned.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
                        AND inherited_owned.relowner = inherited_role.oid
                   )
                 )) AS unsafe_role_memberships
      FROM pg_roles runtime_role
      JOIN pg_namespace public_schema ON public_schema.nspname = 'public'
      JOIN pg_roles schema_owner ON schema_owner.oid = public_schema.nspowner
      WHERE runtime_role.rolname = current_user`;
    const row = rows[0];
    const isSuperuser = Boolean(row?.super);
    const hasBypassRls = Boolean(row?.bypass);
    const role = row?.role ?? 'unknown';
    const canCreateRole = Boolean(row?.create_role);
    const canCreateDb = Boolean(row?.create_db);
    const canReplicate = Boolean(row?.replicate);
    const canCreateInPublic = Boolean(row?.create_in_public);
    const publicSchemaOwner = row?.public_schema_owner ?? 'unknown';
    const ownsPublicObjects = Number(row?.owns_public_objects ?? 0n);
    const unsafeRoleMemberships = Number(row?.unsafe_role_memberships ?? 0n);
    const isExpectedRole = role === 'app_rls';
    return {
      role,
      isSuperuser,
      hasBypassRls,
      canCreateRole,
      canCreateDb,
      canReplicate,
      canCreateInPublic,
      publicSchemaOwner,
      ownsPublicObjects,
      unsafeRoleMemberships,
      isExpectedRole,
      bypassesRls: isSuperuser || hasBypassRls,
      unsafeRuntimeRole: !isExpectedRole || isSuperuser || hasBypassRls || canCreateRole || canCreateDb
        || canReplicate || canCreateInPublic || publicSchemaOwner === role || ownsPublicObjects > 0
        || unsafeRoleMemberships > 0,
    };
  } catch {
    return {
      role: 'unknown', isSuperuser: false, hasBypassRls: false, canCreateRole: false,
      canCreateDb: false, canReplicate: false, canCreateInPublic: false,
      publicSchemaOwner: 'unknown', ownsPublicObjects: 0, unsafeRoleMemberships: 0, isExpectedRole: false,
      bypassesRls: false, unsafeRuntimeRole: true, checkFailed: true,
    };
  }
}

export function rlsRoleMessage(status: RlsRoleStatus): string {
  const reasons = [
    !status.isExpectedRole ? 'role is not exactly app_rls' : null,
    status.isSuperuser ? 'SUPERUSER' : null,
    status.hasBypassRls ? 'BYPASSRLS' : null,
    status.canCreateRole ? 'CREATEROLE' : null,
    status.canCreateDb ? 'CREATEDB' : null,
    status.canReplicate ? 'REPLICATION' : null,
    status.canCreateInPublic ? 'CREATE on schema public' : null,
    status.publicSchemaOwner === status.role ? 'owns schema public' : null,
    status.ownsPublicObjects > 0 ? `owns ${status.ownsPublicObjects} public object(s)` : null,
    status.unsafeRoleMemberships > 0 ? `inherits ${status.unsafeRoleMemberships} unsafe role(s)` : null,
  ].filter(Boolean).join(', ');
  return `RLS runtime-role guard: database role "${status.role}" has unsafe runtime posture (${reasons}). `
    + 'Use the dedicated app_rls role with NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE, NOCREATEDB, '
    + 'NOREPLICATION, no schema CREATE privilege, and no owned public schema objects for the runtime '
    + 'DATABASE_URL. Set RLS_ENFORCE_RUNTIME_ROLE=true in non-production to make this fatal before cutover.';
}

interface AssertLogger {
  warn(msg: string): void;
  error(msg: string): void;
}

interface AssertOptions {
  client?: RawQueryClient;
  /** Throw when the role bypasses RLS. Defaults to env.RLS_ENFORCE_RUNTIME_ROLE. */
  enforce?: boolean;
  /** Drives error-vs-warn log level. Defaults to NODE_ENV==='production'. */
  isProduction?: boolean;
  logger?: AssertLogger;
}

/**
 * Boot-time assertion. Returns the role status; logs (or throws when enforced)
 * if the role can bypass RLS. Never throws for a correctly-restricted role.
 */
export async function assertRlsRuntimeRole(options: AssertOptions = {}): Promise<RlsRoleStatus> {
  const isProduction = options.isProduction ?? (env.NODE_ENV === 'production');
  const enforce = isProduction || (options.enforce ?? env.RLS_ENFORCE_RUNTIME_ROLE);
  const status = await checkRlsRuntimeRole(options.client ?? db);
  if (status.checkFailed) {
    const message = 'RLS runtime-role guard: could not verify the DB role at boot.';
    if (enforce) {
      throw new Error(`${message} Refusing to boot.`);
    }
    (options.logger ?? console).warn(`${message} Continuing in non-production without enforcement.`);
    return status;
  }
  if (!status.unsafeRuntimeRole) return status;

  const message = rlsRoleMessage(status);
  if (enforce) throw new Error(message);

  const logger = options.logger ?? console;
  if (isProduction) logger.error(message);
  else logger.warn(message);
  return status;
}
