import 'dotenv/config';

import { pathToFileURL } from 'node:url';
import { Client, Pool, type PoolClient } from 'pg';

export const PROVIDER_PROBE_PROVISION_ACK = 'ROTATE_OR_DISABLE_PROVIDER_PROBE_CREDENTIAL';
export type ProviderProbeProvisionAction = 'rotate' | 'verify' | 'disable';

type ProvisionPlan = {
  action: ProviderProbeProvisionAction;
  ownerUrl: string;
  probeUrl?: string;
  databaseName: string;
  endpoint: string;
};

function postgresUrl(raw: string | undefined, label: string): URL {
  if (!raw) throw new Error(`${label} is required.`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${label} must be a valid PostgreSQL URL.`); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error(`${label} must use PostgreSQL.`);
  if (!url.hostname || !url.pathname || url.pathname === '/') throw new Error(`${label} must name a host and database.`);
  return url;
}

function connectionTarget(url: URL): string {
  return [
    url.hostname.toLowerCase(),
    url.port || '5432',
    decodeURIComponent(url.pathname),
    url.searchParams.get('sslmode') ?? '',
  ].join('|');
}

export function buildProviderProbeProvisionPlan(input: NodeJS.ProcessEnv): ProvisionPlan {
  const action = input.PROVIDER_PROBE_PROVISION_ACTION as ProviderProbeProvisionAction | undefined;
  if (!action || !['rotate', 'verify', 'disable'].includes(action)) {
    throw new Error('PROVIDER_PROBE_PROVISION_ACTION must be rotate, verify, or disable.');
  }
  if (action !== 'verify' && input.PROVIDER_PROBE_PROVISION_ACK !== PROVIDER_PROBE_PROVISION_ACK) {
    throw new Error(`Set PROVIDER_PROBE_PROVISION_ACK=${PROVIDER_PROBE_PROVISION_ACK} after change approval.`);
  }
  const owner = postgresUrl(input.DATABASE_MIGRATION_URL, 'DATABASE_MIGRATION_URL');
  const ownerUser = decodeURIComponent(owner.username);
  if (!ownerUser || ['app_rls', 'app_platform', 'app_provider_probe'].includes(ownerUser)) {
    throw new Error('DATABASE_MIGRATION_URL must authenticate as the schema owner, never an application role.');
  }
  let probe: URL | undefined;
  if (action !== 'disable' || input.PROVIDER_PROBE_DATABASE_URL) {
    probe = postgresUrl(input.PROVIDER_PROBE_DATABASE_URL, 'PROVIDER_PROBE_DATABASE_URL');
    if (decodeURIComponent(probe.username) !== 'app_provider_probe' || probe.searchParams.has('options')) {
      throw new Error('PROVIDER_PROBE_DATABASE_URL must authenticate directly as app_provider_probe without SET ROLE options.');
    }
    if (connectionTarget(probe) !== connectionTarget(owner)) {
      throw new Error('Provider probe and migration URLs must target the same database endpoint.');
    }
    const password = decodeURIComponent(probe.password);
    if (password.length < 32 || new Set(password).size < 16) {
      throw new Error('The provider probe password must contain at least 32 high-entropy characters.');
    }
    if (password === decodeURIComponent(owner.password)) {
      throw new Error('The provider probe credential must not reuse the migration-owner password.');
    }
  }
  return {
    action,
    ownerUrl: owner.toString(),
    probeUrl: probe?.toString(),
    databaseName: decodeURIComponent(owner.pathname.slice(1)),
    endpoint: `${owner.hostname}:${owner.port || '5432'}`,
  };
}

type PostureRow = {
  exists: boolean;
  rolcanlogin: boolean | null;
  unsafe_flags: boolean | null;
  memberships: string;
  owned_objects: string;
  public_create: boolean;
  table_privileges: string;
  public_table_privileges: string;
  target_execute: boolean;
};

async function readOwnerPosture(client: PoolClient): Promise<PostureRow> {
  const result = await client.query<PostureRow>(`
    SELECT
      r.oid IS NOT NULL AS exists,
      r.rolcanlogin,
      COALESCE(r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolinherit,true) AS unsafe_flags,
      (SELECT count(*) FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS memberships,
      (SELECT count(*) FROM pg_database d WHERE d.datdba=r.oid)
        + (SELECT count(*) FROM pg_namespace n WHERE n.nspowner=r.oid)
        + (SELECT count(*) FROM pg_class c WHERE c.relowner=r.oid)
        + (SELECT count(*) FROM pg_proc p WHERE p.proowner=r.oid) AS owned_objects,
      COALESCE(has_schema_privilege(r.rolname,'public','CREATE'),true) AS public_create,
      (SELECT count(*) FROM information_schema.role_table_grants g
        WHERE g.grantee='app_provider_probe') AS table_privileges,
      (SELECT count(*) FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace,
          LATERAL aclexplode(COALESCE(c.relacl,acldefault(
            CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner
          ))) acl
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f') AND acl.grantee=0
      ) AS public_table_privileges,
      COALESCE(has_function_privilege(
        r.rolname,
        'public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)',
        'EXECUTE'
      ),false) AS target_execute
    FROM (SELECT 1) seed
    LEFT JOIN pg_roles r ON r.rolname='app_provider_probe'
  `);
  return result.rows[0]!;
}

function assertOwnerPosture(posture: PostureRow, expectedLogin?: boolean): void {
  if (!posture.exists || posture.unsafe_flags
    || (expectedLogin !== undefined && posture.rolcanlogin !== expectedLogin)
    || Number(posture.memberships) !== 0 || Number(posture.owned_objects) !== 0
    || posture.public_create || Number(posture.table_privileges) !== 0
    || Number(posture.public_table_privileges) !== 0 || !posture.target_execute) {
    throw new Error('app_provider_probe posture is unsafe or incomplete; refusing credential activation.');
  }
}

async function assertDirectProbe(url: string): Promise<void> {
  const probe = new Client({ connectionString: url });
  // Authentication rejection and administrator termination are expected in
  // the disable proof; keep pg's background pool event from becoming an
  // uncaught process error while the awaited query reports the same failure.
  probe.on('error', () => undefined);
  let connected = false;
  try {
    await probe.connect();
    connected = true;
    const result = await probe.query<{
      current_user: string; session_user: string; unsafe_flags: boolean;
      table_dml: boolean; function_execute: boolean;
    }>(`
      SELECT current_user,session_user,
        r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole
          OR r.rolreplication OR r.rolinherit AS unsafe_flags,
        has_table_privilege(current_user,'public."IntegrationVerificationAttestation"','INSERT,UPDATE,DELETE')
          OR has_table_privilege(current_user,'public."IntegrationRunLog"','INSERT,UPDATE,DELETE') AS table_dml,
        has_function_privilege(current_user,
          'public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)',
          'EXECUTE') AS function_execute
      FROM pg_roles r WHERE r.rolname=current_user
    `);
    const row = result.rows[0];
    if (!row || row.current_user !== 'app_provider_probe' || row.session_user !== 'app_provider_probe'
      || row.unsafe_flags || row.table_dml || !row.function_execute) {
      throw new Error('Direct app_provider_probe session verification failed.');
    }
  } finally {
    if (connected) await probe.end().catch(() => undefined);
  }
}

async function terminateExactProbeSessions(client: PoolClient): Promise<number> {
  const terminated = await client.query<{ count: number }>(`
    WITH exact_probe_sessions AS MATERIALIZED (
      SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND usename='app_provider_probe'
        AND pid<>pg_backend_pid()
    )
    SELECT count(*)::integer count FROM exact_probe_sessions
    WHERE pg_terminate_backend(pid)
  `);
  return terminated.rows[0]?.count ?? 0;
}

export async function provisionProviderProbeRole(
  input: NodeJS.ProcessEnv = process.env,
  dependencies: { verifyDirectProbe?: (url: string) => Promise<void> } = {},
): Promise<{
  action: ProviderProbeProvisionAction; databaseName: string; endpoint: string; terminatedSessions: number;
}> {
  const plan = buildProviderProbeProvisionPlan(input);
  const verifyDirectProbe = dependencies.verifyDirectProbe ?? assertDirectProbe;
  const owner = new Pool({ connectionString: plan.ownerUrl, max: 1 });
  const client = await owner.connect();
  let rotationMutationStarted = false;
  let terminatedSessions = 0;
  try {
    await client.query(`SELECT pg_advisory_lock(hashtextextended('carecommand:provider-probe-provision',0))`);
    const identity = await client.query<{ database: string; user: string }>('SELECT current_database() database,current_user "user"');
    if (identity.rows[0]?.database !== plan.databaseName
      || ['app_rls', 'app_platform', 'app_provider_probe'].includes(identity.rows[0]?.user ?? '')) {
      throw new Error('Migration-owner connection identity mismatch.');
    }
    const initialPosture = await readOwnerPosture(client);
    if (plan.action === 'verify') {
      assertOwnerPosture(initialPosture, true);
      await verifyDirectProbe(plan.probeUrl!);
      assertOwnerPosture(await readOwnerPosture(client), true);
      return { action: plan.action, databaseName: plan.databaseName, endpoint: plan.endpoint, terminatedSessions };
    }
    // Validate every non-login property before changing a cluster-global role.
    // Rotation may start from the migration-created/disabled NOLOGIN state or
    // from an already active LOGIN state.
    assertOwnerPosture(initialPosture);
    if (plan.action === 'disable') {
      await client.query('ALTER ROLE app_provider_probe NOLOGIN PASSWORD NULL');
      terminatedSessions = await terminateExactProbeSessions(client);
      assertOwnerPosture(await readOwnerPosture(client), false);
      if (plan.probeUrl) {
        let rejected = false;
        try { await assertDirectProbe(plan.probeUrl); } catch { rejected = true; }
        if (!rejected) throw new Error('Disabled app_provider_probe unexpectedly accepted a new direct login.');
      }
      return { action: plan.action, databaseName: plan.databaseName, endpoint: plan.endpoint, terminatedSessions };
    }
    rotationMutationStarted = true;
    // Quiesce first so trust/peer/certificate authentication cannot race the
    // credential transition. Password and LOGIN are then enabled atomically.
    await client.query('ALTER ROLE app_provider_probe NOLOGIN PASSWORD NULL');
    terminatedSessions += await terminateExactProbeSessions(client);
    assertOwnerPosture(await readOwnerPosture(client), false);
    const password = decodeURIComponent(new URL(plan.probeUrl!).password);
    const quoted = await client.query<{ literal: string }>('SELECT quote_literal($1) literal', [password]);
    await client.query(`ALTER ROLE app_provider_probe LOGIN PASSWORD ${quoted.rows[0]!.literal}`);
    terminatedSessions += await terminateExactProbeSessions(client);
    assertOwnerPosture(await readOwnerPosture(client), true);
    await verifyDirectProbe(plan.probeUrl!);
    assertOwnerPosture(await readOwnerPosture(client), true);
    return { action: plan.action, databaseName: plan.databaseName, endpoint: plan.endpoint, terminatedSessions };
  } catch (error) {
    if (rotationMutationStarted) {
      await client.query('ALTER ROLE app_provider_probe NOLOGIN PASSWORD NULL').catch(() => undefined);
      await terminateExactProbeSessions(client).catch(() => undefined);
    }
    throw error;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtextextended('carecommand:provider-probe-provision',0))`).catch(() => undefined);
    client.release();
    await owner.end();
  }
}

async function main() {
  const result = await provisionProviderProbeRole();
  console.log(`Provider probe credential action ${result.action} completed for ${result.databaseName} at ${result.endpoint}; terminatedSessions=${result.terminatedSessions}; no credential was printed.`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
