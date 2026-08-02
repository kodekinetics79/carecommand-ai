import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertDisposableChildScope,
  assertGeneratedDisposableName,
  assertLocalServerAddress,
  buildDisposableChildEnvironment,
  buildDisposableDatabasePlan,
  DISPOSABLE_ACK,
  DISPOSABLE_PREFIX,
} from '../scripts/withDisposableRlsDatabase';

const localUrl = 'postgresql://owner:secret@127.0.0.1:5432/carecommand?schema=public';

describe('guarded disposable RLS database lifecycle', () => {
  it('builds owner/runtime URLs only for a generated local disposable database', () => {
    const plan = buildDisposableDatabasePlan({
      migrationUrl: localUrl,
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'test',
      suffix: 'unit_123',
    });
    expect(plan.databaseName).toBe(`${DISPOSABLE_PREFIX}unit_123`);
    expect(new URL(plan.ownerUrl).pathname).toBe(`/${plan.databaseName}`);
    expect(new URL(plan.runtimeUrl).searchParams.get('options')).toBe('-c role=app_rls');
    expect(new URL(plan.platformUrl).pathname).toBe(`/${plan.databaseName}`);
    expect(new URL(plan.platformUrl).username).toBe('owner');
    expect(new URL(plan.platformUrl).searchParams.get('options')).toBe('-c role=app_platform');
    expect(new URL(plan.adminUrl).pathname).toBe('/carecommand');
  });

  it('overwrites a configured non-disposable platform URL and rejects every scope escape', () => {
    const plan = buildDisposableDatabasePlan({
      migrationUrl: localUrl,
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'test',
      suffix: 'env_fence',
    });
    const inheritedPlatform = 'postgresql://app_platform:real-secret@127.0.0.1:5432/carecommand';
    const child = buildDisposableChildEnvironment(plan, {
      NODE_ENV: 'test',
      RLS_DISPOSABLE_DB_ACK: DISPOSABLE_ACK,
      PLATFORM_DATABASE_URL: inheritedPlatform,
    });
    expect(child.PLATFORM_DATABASE_URL).not.toBe(inheritedPlatform);
    expect(new URL(child.PLATFORM_DATABASE_URL!).pathname).toBe(`/${plan.databaseName}`);
    expect(new URL(child.PLATFORM_DATABASE_URL!).searchParams.get('options')).toBe('-c role=app_platform');
    expect(() => assertDisposableChildScope(child)).not.toThrow();

    expect(() => assertDisposableChildScope({
      ...child,
      RLS_DISPOSABLE_DB_ACK: undefined,
    })).toThrow('RLS_DISPOSABLE_DB_ACK');

    expect(() => assertDisposableChildScope({
      ...child,
      PLATFORM_DATABASE_URL: inheritedPlatform,
    })).toThrow('PLATFORM_DATABASE_URL escapes disposable database scope');
    expect(() => assertDisposableChildScope({
      ...child,
      RLS_DISPOSABLE_DB: undefined,
    })).toThrow('RLS_DISPOSABLE_DB is required');
    expect(() => assertDisposableChildScope({
      ...child,
      PLATFORM_DATABASE_URL: child.PLATFORM_DATABASE_URL!.replace(':5432/', ':6543/'),
    })).toThrow('must share the migration connection endpoint');
  });

  it('keeps the operations verifier behind the disposable guard without role-password mutation', () => {
    const source = readFileSync(join(process.cwd(), 'server/modules/operations/operations.verify.ts'), 'utf8');
    expect(source).toContain('assertDisposableChildScope(process.env)');
    expect(source).toContain('withDisposableRlsDatabase.ts -- npx tsx');
    expect(source).not.toMatch(/ALTER ROLE|PASSWORD NULL|synthetic-operations-verify-only/);
  });

  it('accepts only loopback URL endpoints and verified loopback server addresses', () => {
    expect(() => buildDisposableDatabasePlan({
      migrationUrl: 'postgresql://owner:secret@[::1]:5432/carecommand',
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'test',
      suffix: 'ipv6',
    })).not.toThrow();
    expect(() => assertLocalServerAddress('127.0.0.1')).not.toThrow();
    expect(() => assertLocalServerAddress('127.255.10.20/32')).not.toThrow();
    expect(() => assertLocalServerAddress('::1')).not.toThrow();
    expect(() => buildDisposableDatabasePlan({
      migrationUrl: 'postgresql://owner:secret@127.1.2.3:5432/carecommand',
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'test',
      suffix: 'ipv4_range',
    })).not.toThrow();
  });

  it.each([
    null,
    '',
    '10.0.0.4',
    '172.24.0.2/32',
    '192.168.1.10',
    'fc00::10',
    'fd12:3456::10',
    '203.0.113.10',
    '8.8.8.8',
  ])(
    'refuses every non-loopback server address, including RFC1918 and ULA, %j', server => {
      expect(() => assertLocalServerAddress(server)).toThrow('non-loopback PostgreSQL server');
    },
  );

  it.each([
    [undefined, DISPOSABLE_ACK, 'missing migration URL'],
    [localUrl, undefined, 'missing acknowledgement'],
    [localUrl, 'yes', 'incorrect acknowledgement'],
    ['postgresql://owner:secret@db.example.com:5432/carecommand', DISPOSABLE_ACK, 'remote host'],
    ['postgresql://owner:secret@10.0.0.4:5432/carecommand', DISPOSABLE_ACK, 'RFC1918 host'],
    ['postgresql://owner:secret@[fd12:3456::10]:5432/carecommand', DISPOSABLE_ACK, 'ULA host'],
    ['https://127.0.0.1/carecommand', DISPOSABLE_ACK, 'non-PostgreSQL protocol'],
    ['postgresql://owner:secret@127.0.0.1:5432', DISPOSABLE_ACK, 'unnamed admin database'],
  ])('refuses %s (%s): %s', (migrationUrl, acknowledgement, reason) => {
    expect(reason).toBeTruthy();
    expect(() => buildDisposableDatabasePlan({ migrationUrl, acknowledgement, nodeEnv: 'test' })).toThrow();
  });

  it('refuses every production invocation even with an acknowledgement', () => {
    expect(() => buildDisposableDatabasePlan({
      migrationUrl: localUrl,
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'production',
    })).toThrow('NODE_ENV=production');
  });

  it.each(['carecommand', 'postgres', 'carecommand_test', '/', '', 'carecommand_rls_behavior_bad-name'])(
    'refuses destructive targeting of %j', databaseName => {
      expect(() => assertGeneratedDisposableName(databaseName)).toThrow('Refusing destructive operation');
    },
  );

  it('refuses unsafe generated suffixes and overlong names', () => {
    expect(() => buildDisposableDatabasePlan({
      migrationUrl: localUrl,
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'test',
      suffix: '../shared',
    })).toThrow('unsafe characters');
    expect(() => buildDisposableDatabasePlan({
      migrationUrl: localUrl,
      acknowledgement: DISPOSABLE_ACK,
      nodeEnv: 'test',
      suffix: 'a'.repeat(60),
    })).toThrow('identifier length');
  });
});
