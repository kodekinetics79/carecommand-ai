import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { DISPOSABLE_ACK, withDisposableRlsDatabase } from './withDisposableRlsDatabase';
import { verifyReceptionistBackendControlRehearsalReceipt } from './verifyReceptionistBackendControlRehearsalReceipt';
import { prepareReceptionistBackendRehearsalPaths } from './receptionistBackendControlRehearsalPaths';

const PASSTHROUGH_ENV = ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'NO_COLOR', 'CI'] as const;

function assertCleanGitTree(): void {
  const status = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
  if (status.trim()) throw new Error('Backend control rehearsal requires a clean committed git worktree');
}

function parseSingleEnvValue(raw: string): string {
  const value = raw.trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value.replace(/\s+#.*$/, '').trim();
}

async function readAllowlistedLocalEnvValue(key: string): Promise<string | undefined> {
  const stream = createReadStream(resolve('.env'), { encoding: 'utf8' });
  stream.on('error', () => undefined);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
      if (match?.[1] === key) return parseSingleEnvValue(match[2] ?? '');
    }
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function buildSanitizedChildEnv(outputPath: string, manifestPath: string, runNonce: string): Promise<NodeJS.ProcessEnv> {
  const migrationUrl = process.env.DATABASE_MIGRATION_URL?.trim()
    || await readAllowlistedLocalEnvValue('DATABASE_MIGRATION_URL');
  if (!migrationUrl) throw new Error('DATABASE_MIGRATION_URL is required for the local disposable rehearsal database');
  const migration = new URL(migrationUrl);
  if (!['localhost', '127.0.0.1', '::1'].includes(migration.hostname)) {
    throw new Error('Backend control rehearsal accepts only a loopback PostgreSQL migration URL');
  }

  const child: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH_ENV) if (process.env[key] !== undefined) child[key] = process.env[key];
  Object.assign(child, {
    NODE_ENV: 'test',
    CARECOMMAND_DISABLE_DOTENV: 'true',
    DATABASE_MIGRATION_URL: migration.toString(),
    RLS_DISPOSABLE_DB_ACK: DISPOSABLE_ACK,
    JWT_SECRET: 'backend-control-rehearsal-jwt-secret-only-0000000000000001',
    JWT_REFRESH_SECRET: 'backend-control-rehearsal-refresh-only-0000000000000001',
    QUEUES_ENABLED: 'false',
    RLS_ENFORCE_RUNTIME_ROLE: 'true',
    LOG_LEVEL: 'silent',
    AI_PROVIDER: 'mock',
    INSURANCE_PROVIDER: 'mock',
    PAYMENT_PROVIDER: 'mock',
    TRANSLATION_PROVIDER: 'off',
    PUBLIC_API_URL: 'http://127.0.0.1:3001',
    CORS_ORIGINS: 'http://127.0.0.1:12000',
    RECEPTIONIST_BACKEND_REHEARSAL_RECEIPT_PATH: outputPath,
    RECEPTIONIST_BACKEND_REHEARSAL_MANIFEST_PATH: manifestPath,
    RECEPTIONIST_BACKEND_REHEARSAL_RUN_NONCE: runNonce,
    RECEPTIONIST_MIGRATION_NETWORK_GUARD_SELF_TEST: 'true',
    NODE_OPTIONS: `--require=${resolve('server/scripts/receptionistMigrationNetworkGuard.cjs')}`,
    npm_config_offline: 'true',
  });
  return child;
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Synthetic backend receptionist control rehearsal is disabled in NODE_ENV=production');
  const repositoryRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const runNonce = randomUUID();
  // This must precede directory creation, unlink, receipt writes, and manifest
  // writes so a dirty or substituted tree cannot destroy an arbitrary target.
  assertCleanGitTree();
  const paths = await prepareReceptionistBackendRehearsalPaths(repositoryRoot);
  for (const outputPath of [paths.receipt, paths.manifest]) await unlink(outputPath).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  const childEnv = await buildSanitizedChildEnv(paths.receipt, paths.manifest, runNonce);
  await withDisposableRlsDatabase(process.platform === 'win32' ? 'npx.cmd' : 'npx', [
    'vitest',
    'run',
    'server/test/receptionistBackendControlRehearsal.integration.test.ts',
    '--config',
    'server/scripts/vitest.receptionistBackendControlRehearsal.config.ts',
    '--reporter=verbose',
  ], { baseEnv: childEnv });
  const receipt = await verifyReceptionistBackendControlRehearsalReceipt(paths.receipt, paths.manifest, runNonce, repositoryRoot);
  console.log(JSON.stringify({
    command: 'rehearsal:receptionist:backend',
    status: 'passed',
    rehearsalKind: receipt.rehearsalKind,
    autonomousPilotReady: receipt.autonomousPilotReady,
    providerVoiceRuntime: receipt.journeyResults.providerVoiceRuntime,
    checksumMeaning: receipt.checksumMeaning,
    receiptPath: paths.receipt,
    receiptSha256: receipt.integrity.canonicalPayloadSha256,
    externalBlockedCapabilities: receipt.externalBlockedCapabilities,
  }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
