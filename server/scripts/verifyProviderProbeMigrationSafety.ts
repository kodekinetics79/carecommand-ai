import 'dotenv/config';

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Client, Pool } from 'pg';
import {
  PROVIDER_PROBE_PROVISION_ACK,
  provisionProviderProbeRole,
} from './provisionProviderProbeRole';

const SAFETY_ACK = 'RUN_ON_EMPTY_LOCAL_POSTGRES_18_CLUSTER';
const DATABASE_PREFIX = 'carecommand_probe_safety_';
const OTHER_ROLE = 'carecommand_probe_safety_other';
const OLD_PASSWORD = 'OldProbeCredential-0123456789-ABCDEFG';
const FIRST_PASSWORD = 'FirstProbeRotation-0123456789-ABCDEFG';
const SECOND_PASSWORD = 'SecondProbeRotation-0123456789-ABCDEFG';
const PROVIDER_PROBE_MIGRATION = '20260802023000_m18_provider_attestation_boundary';

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function quotedIdentifier(value: string): string {
  invariant(new RegExp(`^${DATABASE_PREFIX}[a-z0-9_]+$`).test(value), `Unsafe disposable database name: ${value}`);
  return `"${value}"`;
}

function databaseUrl(base: string, database: string, user?: string, password?: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  url.searchParams.set('schema', 'public');
  if (user !== undefined) url.username = user;
  if (password !== undefined) url.password = password;
  return url.toString();
}

function runCanonicalDeploy(url: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'db:deploy'], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: url, DATABASE_MIGRATION_URL: url },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.once('error', reject);
    child.once('exit', code => resolve({ code: code ?? -1, output }));
  });
}

function resolveRejectedMigration(url: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['prisma', 'migrate', 'resolve', '--rolled-back', PROVIDER_PROBE_MIGRATION], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: url, DATABASE_MIGRATION_URL: url },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.once('error', reject);
    child.once('exit', code => resolve({ code: code ?? -1, output }));
  });
}

async function expectNewLoginRejected(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch {
    return;
  }
  await client.end().catch(() => undefined);
  throw new Error('A stale provider-probe credential unexpectedly opened a new session.');
}

async function main(): Promise<void> {
  invariant(process.env.PROVIDER_PROBE_MIGRATION_SAFETY_ACK === SAFETY_ACK,
    `Set PROVIDER_PROBE_MIGRATION_SAFETY_ACK=${SAFETY_ACK} only for a disposable local cluster.`);
  const adminUrl = process.env.DATABASE_MIGRATION_URL;
  invariant(adminUrl, 'DATABASE_MIGRATION_URL is required.');
  const parsed = new URL(adminUrl);
  invariant(['postgres:', 'postgresql:'].includes(parsed.protocol), 'DATABASE_MIGRATION_URL must use PostgreSQL.');
  invariant(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase()),
    'Provider-probe migration safety verification requires a loopback PostgreSQL endpoint.');
  invariant(decodeURIComponent(parsed.pathname.slice(1)) === 'postgres',
    'Provider-probe migration safety verification requires the postgres administrative database.');

  const suffix = `${process.pid}_${randomBytes(3).toString('hex')}`;
  const foreignDatabase = `${DATABASE_PREFIX}foreign_${suffix}`;
  const rejectedDatabase = `${DATABASE_PREFIX}rejected_${suffix}`;
  const cleanDatabase = `${DATABASE_PREFIX}clean_${suffix}`;
  const staleLedgerDatabase = `${DATABASE_PREFIX}stale_${suffix}`;
  const managedDatabases = [rejectedDatabase, cleanDatabase, staleLedgerDatabase, foreignDatabase];
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  const openClients = new Set<Client>();
  let operationError: unknown;
  try {
    const cluster = await admin.query<{ version: number; user_databases: number; reserved_roles: number }>(`
      SELECT current_setting('server_version_num')::integer version,
        (SELECT count(*)::integer FROM pg_database WHERE datallowconn AND NOT datistemplate AND datname<>'postgres') user_databases,
        (SELECT count(*)::integer FROM pg_roles WHERE rolname IN ('app_provider_probe','app_rls','app_platform','${OTHER_ROLE}')) reserved_roles
    `);
    invariant(cluster.rows[0]?.version >= 180000 && cluster.rows[0].version < 190000,
      `Expected PostgreSQL 18.x, received server_version_num=${cluster.rows[0]?.version ?? 'unknown'}.`);
    invariant(cluster.rows[0]?.user_databases === 0 && cluster.rows[0]?.reserved_roles === 0,
      'Safety verifier requires an empty disposable cluster with no application roles.');

    await admin.query(`CREATE DATABASE ${quotedIdentifier(foreignDatabase)}`);
    await admin.query(`CREATE DATABASE ${quotedIdentifier(rejectedDatabase)}`);
    await admin.query(`CREATE ROLE app_provider_probe LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${OLD_PASSWORD}'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${quotedIdentifier(foreignDatabase)} TO app_provider_probe`);
    const passwordBefore = await admin.query<{ password: string; foreign_acl: string }>(`
      SELECT (SELECT rolpassword FROM pg_authid WHERE rolname='app_provider_probe') password,
        (SELECT datacl::text FROM pg_database WHERE datname=$1) foreign_acl
    `, [foreignDatabase]);

    const foreignHeld = new Client({ connectionString: databaseUrl(adminUrl, foreignDatabase, 'app_provider_probe', OLD_PASSWORD) });
    foreignHeld.on('error', () => undefined);
    await foreignHeld.connect();
    openClients.add(foreignHeld);
    const heldPid = Number((await foreignHeld.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]?.pid);

    const rejectedUrl = databaseUrl(adminUrl, rejectedDatabase);
    const rejected = await runCanonicalDeploy(rejectedUrl);
    invariant(rejected.code !== 0, 'Canonical deploy unexpectedly accepted a preexisting cluster-global probe role.');
    invariant(rejected.output.includes('preexisting cluster-global app_provider_probe role requires explicit DBA cleanup'),
      `Canonical deploy failed for an unexpected reason: ${rejected.output}`);

    const rejectedOwner = new Pool({ connectionString: rejectedUrl, max: 1 });
    try {
      const boundary = await rejectedOwner.query<{
        table_oid: string | null; function_oid: string | null;
        applied_migrations: number; failed_migration: number;
      }>(`
        SELECT to_regclass('public."IntegrationVerificationAttestation"')::text table_oid,
          to_regprocedure('public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)')::text function_oid,
          (SELECT count(*)::integer FROM "_prisma_migrations"
            WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) applied_migrations,
          (SELECT count(*)::integer FROM "_prisma_migrations"
            WHERE migration_name='20260802023000_m18_provider_attestation_boundary'
              AND finished_at IS NULL AND rolled_back_at IS NULL) failed_migration
      `);
      invariant(boundary.rows[0]?.table_oid === null && boundary.rows[0]?.function_oid === null
        && boundary.rows[0]?.applied_migrations === 116 && boundary.rows[0]?.failed_migration === 1,
      'Rejected migration left the attestation object boundary partially activated.');
    } finally {
      await rejectedOwner.end();
    }

    const passwordAfter = await admin.query<{ password: string; foreign_acl: string }>(`
      SELECT (SELECT rolpassword FROM pg_authid WHERE rolname='app_provider_probe') password,
        (SELECT datacl::text FROM pg_database WHERE datname=$1) foreign_acl
    `, [foreignDatabase]);
    invariant(passwordAfter.rows[0]?.password === passwordBefore.rows[0]?.password,
      'Rejected migration changed the preexisting cluster-global password.');
    invariant(passwordAfter.rows[0]?.foreign_acl === passwordBefore.rows[0]?.foreign_acl,
      'Rejected migration changed another database CONNECT ACL.');
    const heldAfter = await foreignHeld.query<{ pid: number; user: string }>('SELECT pg_backend_pid() pid,session_user "user"');
    invariant(Number(heldAfter.rows[0]?.pid) === heldPid && heldAfter.rows[0]?.user === 'app_provider_probe',
      'Rejected migration disrupted the preexisting other-database session.');

    const staleTarget = new Client({ connectionString: databaseUrl(adminUrl, rejectedDatabase, 'app_provider_probe', OLD_PASSWORD) });
    staleTarget.on('error', () => undefined);
    await staleTarget.connect();
    const staleBoundary = await staleTarget.query<{ can_connect: boolean; function_oid: string | null }>(`
      SELECT has_database_privilege(current_user,current_database(),'CONNECT') can_connect,
        to_regprocedure('public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)')::text function_oid
    `);
    invariant(staleBoundary.rows[0]?.can_connect && staleBoundary.rows[0]?.function_oid === null,
      'The rejected stale credential gained an attestation function boundary.');
    await staleTarget.end();

    await foreignHeld.end();
    openClients.delete(foreignHeld);
    await admin.query(`REVOKE CONNECT ON DATABASE ${quotedIdentifier(foreignDatabase)} FROM app_provider_probe`);
    await admin.query('DROP ROLE app_provider_probe');

    const resolved = await resolveRejectedMigration(rejectedUrl);
    invariant(resolved.code === 0 && resolved.output.includes('marked as rolled back'),
      `Could not mark the reviewed current-checksum rejection rolled back: ${resolved.output}`);
    const retried = await runCanonicalDeploy(rejectedUrl);
    invariant(retried.code === 0 && retried.output.includes('preflight-first'),
      `Same-target canonical retry did not complete after explicit role cleanup: ${retried.output}`);
    const retriedOwner = new Pool({ connectionString: rejectedUrl, max: 1 });
    try {
      const retryState = await retriedOwner.query<{ finished: number; rolled_back: number; password_null: boolean }>(`
        SELECT (SELECT count(*)::integer FROM "_prisma_migrations"
            WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) finished,
          (SELECT count(*)::integer FROM "_prisma_migrations"
            WHERE migration_name=$1 AND rolled_back_at IS NOT NULL) rolled_back,
          (SELECT rolpassword IS NULL FROM pg_authid WHERE rolname='app_provider_probe') password_null
      `, [PROVIDER_PROBE_MIGRATION]);
      invariant(retryState.rows[0]?.finished === 117 && retryState.rows[0]?.rolled_back === 1
        && retryState.rows[0]?.password_null,
      `Same-target retry ledger/posture mismatch: ${JSON.stringify(retryState.rows[0] ?? {})}`);
    } finally {
      await retriedOwner.end();
    }
    await admin.query(`DROP DATABASE ${quotedIdentifier(rejectedDatabase)} WITH (FORCE)`);
    await admin.query('DROP ROLE app_provider_probe');

    await admin.query(`CREATE DATABASE ${quotedIdentifier(staleLedgerDatabase)}`);
    const staleLedgerUrl = databaseUrl(adminUrl, staleLedgerDatabase);
    const staleLedger = new Pool({ connectionString: staleLedgerUrl, max: 1 });
    try {
      await staleLedger.query(`CREATE TABLE "_prisma_migrations" (
        id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
        finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
        rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
        applied_steps_count integer NOT NULL DEFAULT 0
      )`);
      await staleLedger.query(`INSERT INTO "_prisma_migrations"
        (id,checksum,finished_at,migration_name,started_at,applied_steps_count)
        VALUES
          ('00000000-0000-0000-0000-000000000001',$1,now(),'20260802020000_m18_inventory_integration_hardening',now(),1),
          ('00000000-0000-0000-0000-000000000002',$2,NULL,$3,now(),0)`, [
        '4439246729d9e9e6217ca0b46f96da77e723b80c13cca586b1c07fd0aa6b292d',
        'b9ce34c94dbd5b28766df262e12c55be49c0e2c0e864179f573143a144d40f8d',
        PROVIDER_PROBE_MIGRATION,
      ]);
      const staleRejected = await runCanonicalDeploy(staleLedgerUrl);
      invariant(staleRejected.code !== 0 && staleRejected.output.includes('M18 migration ledger is incompatible'),
        `Stale M18 ledger was not rejected before deployment: ${staleRejected.output}`);
      const untouched = await staleLedger.query<{ relations: number; rows: number }>(`
        SELECT (SELECT count(*)::integer FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')) relations,
          (SELECT count(*)::integer FROM "_prisma_migrations") rows
      `);
      invariant(untouched.rows[0]?.relations === 1 && untouched.rows[0]?.rows === 2,
        'Stale-ledger preflight mutated the quarantined target.');
    } finally {
      await staleLedger.end();
    }
    await admin.query(`DROP DATABASE ${quotedIdentifier(staleLedgerDatabase)} WITH (FORCE)`);

    await admin.query(`CREATE DATABASE ${quotedIdentifier(cleanDatabase)}`);
    const cleanUrl = databaseUrl(adminUrl, cleanDatabase);
    const clean = await runCanonicalDeploy(cleanUrl);
    invariant(clean.code === 0 && clean.output.includes('bootstrap-first') && !/P3005|not empty/i.test(clean.output),
      `Clean canonical bootstrap failed: ${clean.output}`);
    const cleanOwner = new Pool({ connectionString: cleanUrl, max: 1 });
    try {
      const state = await cleanOwner.query<{ migrations: number; login: boolean; password_null: boolean; execute: boolean }>(`
        SELECT (SELECT count(*)::integer FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) migrations,
          r.rolcanlogin login,
          (SELECT rolpassword IS NULL FROM pg_authid WHERE rolname='app_provider_probe') password_null,
          has_function_privilege('app_provider_probe',
            'public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)','EXECUTE') execute
        FROM pg_roles r WHERE r.rolname='app_provider_probe'
      `);
      invariant(state.rows[0]?.migrations === 117 && state.rows[0]?.login
        && state.rows[0]?.password_null && state.rows[0]?.execute,
      `Clean bootstrap posture mismatch: ${JSON.stringify(state.rows[0] ?? {})}`);
    } finally {
      await cleanOwner.end();
    }
    await expectNewLoginRejected(databaseUrl(adminUrl, cleanDatabase, 'app_provider_probe', OLD_PASSWORD));

    await admin.query(`CREATE ROLE ${OTHER_ROLE} LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${FIRST_PASSWORD}'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${quotedIdentifier(foreignDatabase)} TO ${OTHER_ROLE}`);
    const firstProbeUrl = databaseUrl(adminUrl, cleanDatabase, 'app_provider_probe', FIRST_PASSWORD);
    const firstRotation = await provisionProviderProbeRole({
      PROVIDER_PROBE_PROVISION_ACTION: 'rotate',
      PROVIDER_PROBE_PROVISION_ACK,
      DATABASE_MIGRATION_URL: cleanUrl,
      PROVIDER_PROBE_DATABASE_URL: firstProbeUrl,
    });
    invariant(firstRotation.terminatedSessions === 0, 'Initial activation unexpectedly found a target probe session.');

    const targetProbe = new Client({ connectionString: firstProbeUrl });
    targetProbe.on('error', () => undefined);
    await targetProbe.connect();
    openClients.add(targetProbe);
    const crossProbe = new Client({ connectionString: databaseUrl(adminUrl, foreignDatabase, 'app_provider_probe', FIRST_PASSWORD) });
    crossProbe.on('error', () => undefined);
    await crossProbe.connect();
    openClients.add(crossProbe);
    const crossProbePid = Number((await crossProbe.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]?.pid);
    const other = new Client({ connectionString: databaseUrl(adminUrl, foreignDatabase, OTHER_ROLE, FIRST_PASSWORD) });
    other.on('error', () => undefined);
    await other.connect();
    openClients.add(other);
    const otherPid = Number((await other.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]?.pid);

    const secondProbeUrl = databaseUrl(adminUrl, cleanDatabase, 'app_provider_probe', SECOND_PASSWORD);
    const secondRotation = await provisionProviderProbeRole({
      PROVIDER_PROBE_PROVISION_ACTION: 'rotate',
      PROVIDER_PROBE_PROVISION_ACK,
      DATABASE_MIGRATION_URL: cleanUrl,
      PROVIDER_PROBE_DATABASE_URL: secondProbeUrl,
    });
    invariant(secondRotation.terminatedSessions === 1,
      `Rotation terminated ${secondRotation.terminatedSessions} sessions instead of the exact target session.`);
    let targetRejected = false;
    try { await targetProbe.query('SELECT 1'); } catch { targetRejected = true; }
    invariant(targetRejected, 'Rotation left the old target-database probe session alive.');
    openClients.delete(targetProbe);
    await targetProbe.end().catch(() => undefined);
    const crossAfter = await crossProbe.query<{ pid: number; function_oid: string | null }>(`
      SELECT pg_backend_pid() pid,
        to_regprocedure('public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)')::text function_oid
    `);
    invariant(Number(crossAfter.rows[0]?.pid) === crossProbePid && crossAfter.rows[0]?.function_oid === null,
      'Target rotation disrupted or privileged the exact role session in another database.');
    const otherAfter = await other.query<{ pid: number }>('SELECT pg_backend_pid() pid');
    invariant(Number(otherAfter.rows[0]?.pid) === otherPid, 'Target rotation disrupted an unrelated cross-database principal.');
    await expectNewLoginRejected(databaseUrl(adminUrl, foreignDatabase, 'app_provider_probe', FIRST_PASSWORD));

    await provisionProviderProbeRole({
      PROVIDER_PROBE_PROVISION_ACTION: 'disable',
      PROVIDER_PROBE_PROVISION_ACK,
      DATABASE_MIGRATION_URL: cleanUrl,
      PROVIDER_PROBE_DATABASE_URL: secondProbeUrl,
    });
    const crossAfterDisable = await crossProbe.query<{ pid: number }>('SELECT pg_backend_pid() pid');
    invariant(Number(crossAfterDisable.rows[0]?.pid) === crossProbePid,
      'Target disable unexpectedly terminated the other-database probe session.');
    await expectNewLoginRejected(secondProbeUrl);
    console.log('Provider probe migration safety PASS: rejected preexisting credential without mutation; reviewed same-target retry, stale-ledger rejection, clean 117/117 bootstrap, and scoped provisioning verified on PostgreSQL 18.');
  } catch (error) {
    operationError = error;
  } finally {
    for (const client of openClients) await client.end().catch(() => undefined);
    for (const database of managedDatabases) {
      await admin.query(`DROP DATABASE IF EXISTS ${quotedIdentifier(database)} WITH (FORCE)`).catch(() => undefined);
    }
    await admin.query(`DROP ROLE IF EXISTS app_provider_probe, app_rls, app_platform, ${OTHER_ROLE}`).catch(() => undefined);
    await admin.end();
  }
  if (operationError) throw operationError;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
