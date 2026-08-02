import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';

export const DISPOSABLE_ACK = 'CREATE_AND_DROP_LOCAL_RLS_TEST_DATABASE';
export const DISPOSABLE_PREFIX = 'carecommand_rls_behavior_';

function normalizedHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizedHostname(hostname).toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  const octets = normalized.split('.').map(Number);
  return octets.length === 4
    && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
    && octets[0] === 127;
}

export type DisposableDatabasePlan = {
  adminUrl: string;
  ownerUrl: string;
  runtimeUrl: string;
  platformUrl: string;
  databaseName: string;
};

export function buildDisposableDatabasePlan(input: {
  migrationUrl?: string;
  acknowledgement?: string;
  nodeEnv?: string;
  suffix?: string;
}): DisposableDatabasePlan {
  if (input.nodeEnv === 'production') throw new Error('Refusing disposable database lifecycle in NODE_ENV=production');
  if (input.acknowledgement !== DISPOSABLE_ACK) {
    throw new Error(`Refusing database lifecycle without RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK}`);
  }
  if (!input.migrationUrl) throw new Error('DATABASE_MIGRATION_URL is required');

  const migration = new URL(input.migrationUrl);
  if (!['postgres:', 'postgresql:'].includes(migration.protocol)) throw new Error('Only PostgreSQL URLs are accepted');
  if (!isLoopbackHostname(migration.hostname)) throw new Error(`Refusing non-loopback PostgreSQL host "${migration.hostname}"`);
  if (!migration.pathname || migration.pathname === '/') throw new Error('Migration URL must name an administrative database');

  const suffix = input.suffix ?? `${Date.now()}_${process.pid}_${randomBytes(4).toString('hex')}`;
  if (!/^[a-z0-9_]+$/.test(suffix)) throw new Error('Disposable database suffix contains unsafe characters');
  const databaseName = `${DISPOSABLE_PREFIX}${suffix}`;
  if (databaseName.length > 63) throw new Error('Disposable database name exceeds PostgreSQL identifier length');

  const admin = new URL(migration);
  admin.searchParams.delete('schema');
  admin.searchParams.delete('options');
  const owner = new URL(migration);
  owner.pathname = `/${databaseName}`;
  owner.searchParams.set('schema', 'public');
  owner.searchParams.delete('options');
  const runtime = new URL(owner);
  runtime.searchParams.set('options', '-c role=app_rls');
  // Authenticate with the disposable schema owner and immediately assume the
  // least-privilege platform role. This never provisions or rotates a shared
  // app_platform password, while current_user remains app_platform.
  const platform = new URL(owner);
  platform.searchParams.set('options', '-c role=app_platform');

  return {
    adminUrl: admin.toString(),
    ownerUrl: owner.toString(),
    runtimeUrl: runtime.toString(),
    platformUrl: platform.toString(),
    databaseName,
  };
}

export function assertGeneratedDisposableName(databaseName: string): void {
  if (!/^carecommand_rls_behavior_[a-z0-9_]+$/.test(databaseName) || databaseName.length > 63) {
    throw new Error(`Refusing destructive operation for non-disposable database "${databaseName}"`);
  }
}

export function assertLocalServerAddress(serverAddress: string | null): void {
  const address = serverAddress?.split('/')[0]?.toLowerCase() ?? '';
  const octets = address.split('.').map(Number);
  const loopbackIpv4 = octets.length === 4
    && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
    && octets[0] === 127;
  const loopbackIpv6 = address === '::1' || address === '0:0:0:0:0:0:0:1';
  if (!loopbackIpv4 && !loopbackIpv6) {
    throw new Error(`Refusing database lifecycle on non-loopback PostgreSQL server "${serverAddress ?? 'unknown'}"`);
  }
}

function validatedDisposableUrl(value: string, label: string): URL {
  const parsed = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error(`${label} must be PostgreSQL`);
  if (!isLoopbackHostname(parsed.hostname)) throw new Error(`${label} must target a loopback server`);
  return parsed;
}

export function buildDisposableChildEnvironment(
  plan: DisposableDatabasePlan,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  assertGeneratedDisposableName(plan.databaseName);
  return {
    ...baseEnv,
    DATABASE_URL: plan.runtimeUrl,
    DATABASE_MIGRATION_URL: plan.ownerUrl,
    // Always overwrite an inherited/configured platform URL. A dotenv value
    // for a normal development or production database must not escape scope.
    PLATFORM_DATABASE_URL: plan.platformUrl,
    SYNTHETIC_DATABASE_URL: plan.ownerUrl,
    CONFIRM_SYNTHETIC_DATABASE: plan.databaseName,
    RLS_DISPOSABLE_DB: plan.databaseName,
  };
}

/** Fail-closed child-process boundary used by destructive/integration verifiers. */
export function assertDisposableChildScope(env: NodeJS.ProcessEnv): string {
  if (env.NODE_ENV === 'production') throw new Error('Refusing disposable child scope in NODE_ENV=production');
  const expected = env.RLS_DISPOSABLE_DB;
  if (!expected) throw new Error('RLS_DISPOSABLE_DB is required; invoke through withDisposableRlsDatabase');
  assertGeneratedDisposableName(expected);
  if (env.RLS_DISPOSABLE_DB_ACK !== DISPOSABLE_ACK) throw new Error(`RLS_DISPOSABLE_DB_ACK=${DISPOSABLE_ACK} is required`);
  if (env.CONFIRM_SYNTHETIC_DATABASE !== expected) throw new Error('CONFIRM_SYNTHETIC_DATABASE does not match RLS_DISPOSABLE_DB');

  const requiredUrls = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'PLATFORM_DATABASE_URL', 'SYNTHETIC_DATABASE_URL'] as const;
  const parsedUrls: URL[] = [];
  for (const key of requiredUrls) {
    const value = env[key];
    if (!value) throw new Error(`${key} is required in disposable child scope`);
    const parsed = validatedDisposableUrl(value, key);
    if (decodeURIComponent(parsed.pathname.slice(1)) !== expected) throw new Error(`${key} escapes disposable database scope`);
    parsedUrls.push(parsed);
  }
  const [runtime, migration, platform, synthetic] = parsedUrls as [URL, URL, URL, URL];
  const connectionIdentity = (url: URL) => [url.protocol, url.hostname, url.port, url.username, url.password].join('|');
  if ([runtime, platform, synthetic].some(url => connectionIdentity(url) !== connectionIdentity(migration))) {
    throw new Error('Disposable child URLs must share the migration connection endpoint and owner credentials');
  }
  if (runtime.searchParams.get('options') !== '-c role=app_rls') throw new Error('DATABASE_URL must assume app_rls in disposable child scope');
  if (platform.searchParams.get('options') !== '-c role=app_platform') throw new Error('PLATFORM_DATABASE_URL must assume app_platform in disposable child scope');
  if (migration.searchParams.has('options') || synthetic.searchParams.has('options')) throw new Error('Owner URLs must not assume a runtime role');
  return expected;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} failed (${signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`})`));
    });
  });
}

export async function withDisposableRlsDatabase(
  command: string,
  args: string[],
  options: { baseEnv?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const baseEnv = options.baseEnv ?? process.env;
  const plan = buildDisposableDatabasePlan({
    migrationUrl: baseEnv.DATABASE_MIGRATION_URL,
    acknowledgement: baseEnv.RLS_DISPOSABLE_DB_ACK,
    nodeEnv: baseEnv.NODE_ENV,
  });
  assertGeneratedDisposableName(plan.databaseName);
  const admin = new Pool({ connectionString: plan.adminUrl, max: 1 });
  let operationError: unknown;
  let created = false;
  let probeRoleAbsentAtStart = false;
  try {
    const connected = await admin.query<{ database: string; server: string | null }>(
      `SELECT current_database() AS database, inet_server_addr()::text AS server`,
    );
    const expectedAdminDatabase = decodeURIComponent(new URL(plan.adminUrl).pathname.slice(1));
    if (connected.rows[0]?.database !== expectedAdminDatabase) {
      throw new Error(`Administrative connection database mismatch: expected "${expectedAdminDatabase}"`);
    }
    assertLocalServerAddress(connected.rows[0]?.server ?? null);
    const existingProbe = await admin.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_provider_probe') present`,
    );
    if (existingProbe.rows[0]?.present) {
      throw new Error('RLS behavioral verification requires a disposable cluster without app_provider_probe');
    }
    probeRoleAbsentAtStart = true;
    await admin.query(`CREATE DATABASE "${plan.databaseName}"`);
    created = true;
    const ownerEnv = {
      ...baseEnv,
      DATABASE_URL: plan.ownerUrl,
      DATABASE_MIGRATION_URL: plan.ownerUrl,
      PLATFORM_DATABASE_URL: plan.platformUrl,
    };
    await run(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['prisma', 'migrate', 'deploy'], ownerEnv);
    const childEnv = buildDisposableChildEnvironment(plan, baseEnv);
    assertDisposableChildScope(childEnv);
    await run(command, args, childEnv);
  } catch (error) {
    operationError = error;
  }
  let cleanupError: unknown;
  try {
    if (created) {
      assertGeneratedDisposableName(plan.databaseName);
      await admin.query(`DROP DATABASE "${plan.databaseName}" WITH (FORCE)`);
    }
    if (probeRoleAbsentAtStart) {
      // The test owned the cluster-global role and has removed its only
      // database-local dependencies, so repeated isolated runs remain safe.
      await admin.query('DROP ROLE IF EXISTS app_provider_probe');
    }
  } catch (error) {
    cleanupError = error;
  } finally {
    await admin.end();
  }
  if (operationError && cleanupError) {
    throw new AggregateError([operationError, cleanupError], `RLS behavioral operation and cleanup both failed for ${plan.databaseName}`);
  }
  if (operationError) throw operationError;
  if (cleanupError) throw new Error(`Failed to drop disposable database ${plan.databaseName}`, { cause: cleanupError });
}

async function main(): Promise<void> {
  await import('dotenv/config');
  const separator = process.argv.indexOf('--');
  const command = separator >= 0 ? process.argv[separator + 1] : undefined;
  const args = separator >= 0 ? process.argv.slice(separator + 2) : [];
  if (!command) throw new Error('Usage: tsx server/scripts/withDisposableRlsDatabase.ts -- <command> [...args]');
  await withDisposableRlsDatabase(command, args);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
