import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertExactReceptionistBackendRehearsalPath,
  expectedReceptionistBackendRehearsalPaths,
  prepareReceptionistBackendRehearsalPaths,
} from '../scripts/receptionistBackendControlRehearsalPaths';

const temporaryDirectories: string[] = [];
const repositoryRoot = resolve('.');

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

function sanitizedEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    CARECOMMAND_DISABLE_DOTENV: 'true',
    DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1:55432/synthetic',
    DATABASE_MIGRATION_URL: 'postgresql://synthetic:synthetic@127.0.0.1:55432/synthetic',
    JWT_SECRET: 'backend-control-isolation-jwt-secret-0000000000000001',
    JWT_REFRESH_SECRET: 'backend-control-isolation-refresh-00000000000001',
    ...extra,
  };
}

describe('backend control rehearsal process and path isolation', () => {
  it('does not hydrate .env sentinel or provider keys when dotenv is explicitly disabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'receptionist-dotenv-isolation-'));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, '.env'), [
      'RECEPTIONIST_DOTENV_SENTINEL=must-not-load',
      'RETELL_API_KEY=must-not-load-provider-key',
      'OPENAI_API_KEY=must-not-load-ai-key',
    ].join('\n'), { mode: 0o600 });
    const envModule = pathToFileURL(join(repositoryRoot, 'server/config/env.ts')).href;
    const child = spawnSync(join(repositoryRoot, 'node_modules/.bin/tsx'), [
      '--eval',
      `import(${JSON.stringify(envModule)}).then(()=>process.stdout.write(JSON.stringify({sentinel:process.env.RECEPTIONIST_DOTENV_SENTINEL,retell:process.env.RETELL_API_KEY,openai:process.env.OPENAI_API_KEY})))`,
    ], { cwd: directory, env: sanitizedEnvironment(), encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({});
  });

  it('preloads and proves the migration network guard while Prisma dotenv loading is disabled', () => {
    const guard = join(repositoryRoot, 'server/scripts/receptionistMigrationNetworkGuard.cjs');
    const child = spawnSync(process.execPath, ['--require', guard, '--eval', 'process.stdout.write(process.env.RECEPTIONIST_MIGRATION_NETWORK_GUARD_PROVEN)'], {
      cwd: repositoryRoot,
      env: sanitizedEnvironment({ RECEPTIONIST_MIGRATION_NETWORK_GUARD_SELF_TEST: 'true' }),
      encoding: 'utf8',
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain('[receptionist-migration-network-guard] blocked=dns,http,https,net,tls');
    expect(child.stdout).toMatch(/dns,http,https,net,tls$/);
  });

  it('uses only fixed contained outputs and leaves an arbitrary writable sentinel untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'receptionist-path-isolation-'));
    temporaryDirectories.push(root);
    const sentinel = join(root, 'arbitrary-writable-sentinel.txt');
    await writeFile(sentinel, 'untouched', { mode: 0o600 });
    const expected = expectedReceptionistBackendRehearsalPaths(root);
    expect(() => assertExactReceptionistBackendRehearsalPath(sentinel, expected.receipt, 'Receipt')).toThrow('fixed contained');
    const prepared = await prepareReceptionistBackendRehearsalPaths(root);
    expect(prepared).toEqual(expected);
    expect(await readFile(sentinel, 'utf8')).toBe('untouched');
  });

  it('rejects a symlinked rehearsal parent before any output replacement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'receptionist-path-symlink-'));
    const target = await mkdtemp(join(tmpdir(), 'receptionist-path-target-'));
    temporaryDirectories.push(root, target);
    await symlink(target, join(root, '.rehearsal'));
    await expect(prepareReceptionistBackendRehearsalPaths(root)).rejects.toThrow('not a symlink');
  });
});
