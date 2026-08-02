import { Pool } from 'pg';
import { assertGeneratedDisposableName } from '../../scripts/withDisposableRlsDatabase';

const TEST_PASSWORD = 'carecommand-platform-test-only-2026';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const localHostname = (hostname: string) => hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

/** Provision a disposable/local app_platform login for automated tests only. */
export async function ensurePlatformTestDatabaseUrl(): Promise<string> {
  // The disposable wrapper owns this boundary. Ignore any inherited dotenv
  // platform URL and assume app_platform through the disposable owner session;
  // never rotate a cluster-global role password for a disposable test.
  if (process.env.RLS_DISPOSABLE_DB) {
    const expected = process.env.RLS_DISPOSABLE_DB;
    assertGeneratedDisposableName(expected);
    if (!process.env.DATABASE_MIGRATION_URL) throw new Error('DATABASE_MIGRATION_URL is required for disposable platform tests.');
    const ownerUrl = new URL(process.env.DATABASE_MIGRATION_URL);
    if (decodeURIComponent(ownerUrl.pathname.slice(1)) !== expected) {
      throw new Error('Disposable platform test database does not match RLS_DISPOSABLE_DB.');
    }
    if (!LOCAL_HOSTS.has(localHostname(ownerUrl.hostname))) throw new Error('Disposable platform test database must be local.');
    ownerUrl.searchParams.set('schema', 'public');
    ownerUrl.searchParams.set('options', '-c role=app_platform');
    return ownerUrl.toString();
  }

  if (process.env.PLATFORM_DATABASE_URL) {
    const configured = new URL(process.env.PLATFORM_DATABASE_URL);
    if (configured.username !== 'app_platform') throw new Error('Test PLATFORM_DATABASE_URL must use app_platform.');
    return configured.toString();
  }
  if (!process.env.DATABASE_MIGRATION_URL) throw new Error('DATABASE_MIGRATION_URL is required for platform tests.');
  const ownerUrl = new URL(process.env.DATABASE_MIGRATION_URL);
  if (!LOCAL_HOSTS.has(localHostname(ownerUrl.hostname))) {
    throw new Error('Refusing to provision app_platform credentials on a non-local database.');
  }
  const owner = new Pool({ connectionString: ownerUrl.toString(), max: 1 });
  try {
    await owner.query(`SELECT pg_advisory_lock(7645300133000)`);
    await owner.query(`ALTER ROLE app_platform PASSWORD '${TEST_PASSWORD}'`);
  } finally {
    await owner.query(`SELECT pg_advisory_unlock(7645300133000)`).catch(() => undefined);
    await owner.end();
  }
  const platformUrl = new URL(ownerUrl);
  platformUrl.username = 'app_platform';
  platformUrl.password = TEST_PASSWORD;
  platformUrl.searchParams.set('schema', 'public');
  return platformUrl.toString();
}
