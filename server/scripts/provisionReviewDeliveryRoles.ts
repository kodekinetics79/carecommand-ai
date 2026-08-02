import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';

const ACK = 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL';
const ROLE_NAME = /^[a-z][a-z0-9_]{2,62}$/;
const RESERVED = new Set(['app_rls', 'app_worker', 'app_webhook', 'app_platform', 'app_provider_probe', 'postgres']);

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function roleName(value: string, name: string): string {
  if (!ROLE_NAME.test(value) || value.startsWith('pg_') || RESERVED.has(value)) {
    throw new Error(`${name} must be a non-reserved PostgreSQL role name`);
  }
  return value;
}

function password(value: string, name: string): string {
  const hasControlCharacter = [...value].some(character => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
  if (value.length < 32 || value.length > 256 || hasControlCharacter) {
    throw new Error(`${name} must be a 32-256 character generated secret without control characters`);
  }
  return value;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function assertSafeExistingRole(
  client: PoolClient,
  login: string,
  expectedGroup: string,
  expectedMarker: string,
): Promise<'missing' | 'active' | 'quarantined'> {
  const result = await client.query<{
    exists: boolean; login: boolean; superuser: boolean; bypassRls: boolean; createDb: boolean;
    createRole: boolean; replication: boolean; inherit: boolean; outbound: number; inbound: number;
    ownsDatabase: boolean; ownsSchema: boolean; ownsRelation: boolean; ownsRoutine: boolean;
    marker: string | null; passwordNull: boolean;
  }>(`SELECT r.oid IS NOT NULL AS exists,coalesce(r.rolcanlogin,false) AS login,
      coalesce(r.rolsuper,false) AS superuser,coalesce(r.rolbypassrls,false) AS "bypassRls",
      coalesce(r.rolcreatedb,false) AS "createDb",coalesce(r.rolcreaterole,false) AS "createRole",
      coalesce(r.rolreplication,false) AS replication,coalesce(r.rolinherit,false) AS inherit,
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.member=r.oid) AS outbound,
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid=r.oid) AS inbound,
      EXISTS(SELECT 1 FROM pg_database d WHERE d.datdba=r.oid) AS "ownsDatabase",
      EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspowner=r.oid) AS "ownsSchema",
      EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=r.oid) AS "ownsRelation",
      EXISTS(SELECT 1 FROM pg_proc p WHERE p.proowner=r.oid) AS "ownsRoutine",
      shobj_description(r.oid,'pg_authid') AS marker,r.rolpassword IS NULL AS "passwordNull"
    FROM (SELECT $1::name AS requested) wanted LEFT JOIN pg_authid r ON r.rolname=wanted.requested`, [login]);
  const role = result.rows[0]!;
  if (!role.exists) return 'missing';
  if (role.marker !== expectedMarker) {
    throw new Error(`${login} is not marked as this database's managed review-delivery login; refusing rotation`);
  }
  if (role.superuser || role.bypassRls || role.createDb || role.createRole || role.replication || !role.inherit
    || role.inbound !== 0 || role.ownsDatabase || role.ownsSchema || role.ownsRelation || role.ownsRoutine) {
    throw new Error(`${login} exists with an unsafe role posture; refusing to mutate it`);
  }
  const memberships = await client.query<{ role: string; inherit: boolean; set: boolean; admin: boolean }>(
    `SELECT parent.rolname AS role,m.inherit_option AS inherit,m.set_option AS set,m.admin_option AS admin
       FROM pg_auth_members m JOIN pg_roles member ON member.oid=m.member JOIN pg_roles parent ON parent.oid=m.roleid
      WHERE member.rolname=$1 ORDER BY parent.rolname`, [login],
  );
  if (role.outbound !== 1 || memberships.rows[0]?.role !== expectedGroup
    || memberships.rows[0]?.inherit !== true || memberships.rows[0]?.set !== false || memberships.rows[0]?.admin !== false) {
    throw new Error(`${login} has unexpected membership; expected only inherited, non-SET ${expectedGroup}`);
  }
  if (!role.login) {
    if (!role.passwordNull) {
      throw new Error(`${login} is NOLOGIN but retains a password; refusing unmanaged recovery`);
    }
    return 'quarantined';
  }
  if (role.passwordNull) throw new Error(`${login} is LOGIN without a password; refusing partial posture repair`);
  return 'active';
}

async function provision(
  client: PoolClient,
  login: string,
  secret: string,
  expectedGroup: 'app_worker' | 'app_webhook',
  databaseOid: number,
): Promise<void> {
  const group = await client.query<{ safe: boolean }>(`SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
    AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AS safe FROM pg_roles WHERE rolname=$1`, [expectedGroup]);
  if (group.rows[0]?.safe !== true) throw new Error(`${expectedGroup} is missing or unsafe; apply the owning migrations first`);
  const marker = `carecommand:review-delivery-login:v1:database-oid=${databaseOid}:group=${expectedGroup}`;
  const state = await assertSafeExistingRole(client, login, expectedGroup, marker);
  if (state === 'missing') {
    await client.query(`CREATE ROLE ${quoteIdentifier(login)} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
      NOREPLICATION INHERIT PASSWORD ${quoteLiteral(secret)}`);
    await client.query(`COMMENT ON ROLE ${quoteIdentifier(login)} IS ${quoteLiteral(marker)}`);
    await client.query(`GRANT ${quoteIdentifier(expectedGroup)} TO ${quoteIdentifier(login)} WITH INHERIT TRUE, SET FALSE`);
  } else if (state === 'quarantined') {
    // The only repair path is the exact database-marked emergency posture
    // created by this provisioner's own termination-failure quarantine.
    await client.query(`ALTER ROLE ${quoteIdentifier(login)} LOGIN PASSWORD ${quoteLiteral(secret)}`);
  } else {
    await client.query(`ALTER ROLE ${quoteIdentifier(login)} PASSWORD ${quoteLiteral(secret)}`);
  }
  const restored = await assertSafeExistingRole(client, login, expectedGroup, marker);
  if (restored !== 'active') throw new Error(`${login} provisioning did not produce the exact active posture`);
}

export type ReviewDeliveryRoleProvisioningInput = {
  acknowledgement: string;
  adminUrl: string;
  workerLogin: string;
  workerPassword: string;
  webhookLogin: string;
  webhookPassword: string;
};

type ProvisioningTestOptions = { forcePrimaryTerminationFailure?: boolean };

async function materializedSessionPids(client: PoolClient, principals: [string, string]): Promise<number[]> {
  const targets = await client.query<{ pids: number[] | null }>(`WITH target AS MATERIALIZED (
    SELECT pid FROM pg_stat_activity WHERE datname=current_database()
      AND usename=ANY($1::text[]) AND pid<>pg_backend_pid()
  ) SELECT array_agg(pid ORDER BY pid)::int[] AS pids FROM target`, [principals]);
  return targets.rows[0]?.pids ?? [];
}

async function terminateExactSessions(client: PoolClient, pids: number[]): Promise<void> {
  if (pids.length === 0) return;
  await client.query(`SELECT pid,pg_terminate_backend(pid,5000) FROM unnest($1::int[]) AS pid`, [pids]);
  const surviving = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM pg_stat_activity WHERE pid=ANY($1::int[])`, [pids],
  );
  if (surviving.rows[0]?.count !== 0) throw new Error('Exact pre-rotation worker/webhook session set did not terminate');
}

async function quarantineAfterTerminationFailure(adminUrl: string, worker: string, webhook: string): Promise<void> {
  const pool = new Pool({ connectionString: adminUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('carecommand:review-delivery-role-provisioning',0))`);
    await client.query(`ALTER ROLE ${quoteIdentifier(worker)} NOLOGIN PASSWORD NULL`);
    await client.query(`ALTER ROLE ${quoteIdentifier(webhook)} NOLOGIN PASSWORD NULL`);
    await client.query('COMMIT');
    const retryPids = await materializedSessionPids(client, [worker, webhook]);
    await terminateExactSessions(client, retryPids);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

export async function provisionReviewDeliveryRoles(
  input: ReviewDeliveryRoleProvisioningInput,
  testOptions: ProvisioningTestOptions = {},
): Promise<{ terminatedSessions: number }> {
  if (input.acknowledgement !== ACK) {
    throw new Error(`PROVISION_REVIEW_DELIVERY_ROLES=${ACK} is required`);
  }
  const parsed = new URL(input.adminUrl);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.username || parsed.searchParams.has('options')) {
    throw new Error('REVIEW_DELIVERY_ROLE_ADMIN_URL must be a direct PostgreSQL role-admin connection without SET ROLE options');
  }
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (!loopback && parsed.searchParams.get('sslmode') !== 'verify-full') {
    throw new Error('Remote REVIEW_DELIVERY_ROLE_ADMIN_URL must use sslmode=verify-full');
  }
  if (testOptions.forcePrimaryTerminationFailure && !process.env.RLS_DISPOSABLE_DB) {
    throw new Error('Termination-failure injection is allowed only in the disposable database harness');
  }
  const worker = roleName(input.workerLogin.trim(), 'REVIEW_WORKER_DB_LOGIN');
  const webhook = roleName(input.webhookLogin.trim(), 'REVIEW_WEBHOOK_DB_LOGIN');
  const workerPassword = password(input.workerPassword, 'REVIEW_WORKER_DB_PASSWORD');
  const webhookPassword = password(input.webhookPassword, 'REVIEW_WEBHOOK_DB_PASSWORD');
  if (worker === webhook || worker === decodeURIComponent(parsed.username) || webhook === decodeURIComponent(parsed.username)) {
    throw new Error('role-admin, worker and webhook principals must all be distinct');
  }
  if (workerPassword === webhookPassword) throw new Error('worker and webhook secrets must be distinct');

  const pool = new Pool({ connectionString: input.adminUrl, max: 1 });
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('carecommand:review-delivery-role-provisioning',0))`);
    const posture = await client.query<{
      current: string; session: string; createRole: boolean; superuser: boolean; canSignal: boolean;
      canReadAuth: boolean;
    }>(
      `SELECT current_user AS current,session_user AS session,r.rolcreaterole AS "createRole",r.rolsuper AS superuser,
        (r.rolsuper OR pg_has_role(session_user,'pg_signal_backend','member')) AS "canSignal",
        has_table_privilege(session_user,'pg_catalog.pg_authid','SELECT') AS "canReadAuth"
         FROM pg_roles r WHERE r.rolname=session_user`,
    );
    if (posture.rows[0]?.current !== posture.rows[0]?.session
      || (!posture.rows[0]?.createRole && !posture.rows[0]?.superuser)
      || !posture.rows[0]?.canSignal || !posture.rows[0]?.canReadAuth) {
      throw new Error('REVIEW_DELIVERY_ROLE_ADMIN_URL must authenticate directly as a role administrator with backend-signal and pg_authid read authority');
    }
    const database = await client.query<{ oid: number }>(
      `SELECT oid::int AS oid FROM pg_database WHERE datname=current_database()`,
    );
    const databaseOid = database.rows[0]?.oid;
    if (!databaseOid) throw new Error('Current database identity could not be resolved');
    await provision(client, worker, workerPassword, 'app_worker', databaseOid);
    await provision(client, webhook, webhookPassword, 'app_webhook', databaseOid);
    await client.query('COMMIT');
    committed = true;

    // Password rotation does not invalidate already-authenticated sessions.
    // Freeze the exact current-database PID set once, then terminate only that
    // materialized set. Newly authenticated sessions are never selected by a
    // later volatile predicate, and other databases/principals are untouched.
    const pids = await materializedSessionPids(client, [worker, webhook]);
    try {
      if (testOptions.forcePrimaryTerminationFailure) throw new Error('synthetic primary termination failure');
      await terminateExactSessions(client, pids);
    } catch (terminationError) {
      try {
        await quarantineAfterTerminationFailure(input.adminUrl, worker, webhook);
      } catch (quarantineError) {
        throw new AggregateError([terminationError, quarantineError],
          'Session termination failed and emergency NOLOGIN quarantine could not be proven; escalate to the database provider immediately',
          { cause: quarantineError });
      }
      throw new AggregateError([terminationError],
        'Session termination failed; both review-delivery roles were quarantined NOLOGIN with NULL passwords and exact sessions terminated',
        { cause: terminationError });
    }
    return { terminatedSessions: pids.length };
  } catch (error) {
    if (!committed) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function main(): Promise<void> {
  const result = await provisionReviewDeliveryRoles({
    acknowledgement: process.env.PROVISION_REVIEW_DELIVERY_ROLES ?? '',
    adminUrl: required('REVIEW_DELIVERY_ROLE_ADMIN_URL'),
    workerLogin: required('REVIEW_WORKER_DB_LOGIN'),
    workerPassword: required('REVIEW_WORKER_DB_PASSWORD'),
    webhookLogin: required('REVIEW_WEBHOOK_DB_LOGIN'),
    webhookPassword: required('REVIEW_WEBHOOK_DB_PASSWORD'),
  });
  process.stdout.write(`Review delivery LOGIN roles provisioned; ${result.terminatedSessions} prior session(s) terminated.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
