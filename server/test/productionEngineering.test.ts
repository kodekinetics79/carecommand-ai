import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = resolve(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

type EnvEntry = {
  key?: string;
  value?: string | boolean;
  sync?: boolean;
  generateValue?: boolean;
  fromGroup?: string;
  fromService?: Record<string, string>;
};
type Service = {
  type: string;
  name: string;
  plan?: string;
  startCommand?: string;
  healthCheckPath?: string;
  autoDeploy?: boolean;
  preDeployCommand?: string;
  envVars?: EnvEntry[];
};
type Blueprint = {
  services: Service[];
  envVarGroups: Array<{ name: string; envVars: EnvEntry[] }>;
};

const blueprintText = read('render.pilot.yaml');
const blueprint = parse(blueprintText) as Blueprint;
const service = (type: string) => blueprint.services.find(item => item.type === type)!;
const keyed = (entries: EnvEntry[] = []) => new Map(entries.filter(item => item.key).map(item => [item.key!, item]));
const externalKeys = [
  'DATABASE_URL', 'PLATFORM_DATABASE_URL', 'CORS_ORIGINS', 'PUBLIC_API_URL',
  'PAYMENT_PROVIDER', 'INSURANCE_PROVIDER', 'AI_PROVIDER', 'ALLOWED_MOCK_INTEGRATIONS',
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SUCCESS_URL', 'STRIPE_CANCEL_URL',
  'STEDI_API_KEY', 'RETELL_API_KEY', 'RETELL_FROM_NUMBER',
  'CAMPAIGN_WEBHOOK_SECRET', 'EMAIL_HTTP_API_URL', 'EMAIL_HTTP_API_KEY',
  'EMAIL_FROM_ADDRESS', 'OTEL_ENABLED', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS',
];

const releaseConnections = {
  DATABASE_MIGRATION_URL: 'postgresql://schema_owner:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
  DATABASE_MIGRATION_PRINCIPAL: 'schema_owner',
  DATABASE_URL: 'postgresql://tenant_runtime:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
  PLATFORM_DATABASE_URL: 'postgresql://app_platform:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
  PROVIDER_PROBE_DATABASE_URL: 'postgresql://app_provider_probe:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
  WORKER_DATABASE_URL: 'postgresql://review_worker:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
  WEBHOOK_DATABASE_URL: 'postgresql://review_webhook:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
};

const runMigrationGuard = (overrides: Record<string, string> = {}) => spawnSync(
  'bash',
  ['scripts/deploy-migrations.sh'],
  {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      RELEASE_MIGRATION_ACK: 'APPLY_REVIEWED_CARECOMMAND_MIGRATIONS',
      ...releaseConnections,
      ...overrides,
    },
  },
);

describe('production engineering repository gates', () => {
  it('parses into separate always-on API, worker, and persistent queue services', () => {
    expect(blueprint.services).toHaveLength(3);
    expect(blueprint.services.map(item => item.type).sort()).toEqual(['keyvalue', 'web', 'worker']);
    expect(blueprint.services.every(item => item.plan === 'starter')).toBe(true);
    expect(service('web').healthCheckPath).toBe('/health/ready');
    expect(service('web').startCommand).toBe('npm run api:start');
    expect(service('worker').startCommand).toBe('npm run worker:start');
    expect(service('web').autoDeploy).toBe(false);
    expect(service('worker').autoDeploy).toBe(false);
    expect(service('web').preDeployCommand).toBeUndefined();
  });

  it('fails configuration toward production, RLS, queues, and protected metrics', () => {
    const group = blueprint.envVarGroups.find(item => item.name === 'carecommand-pilot-shared');
    expect(group).toBeDefined();
    const shared = keyed(group?.envVars);
    expect(shared.get('NODE_ENV')?.value).toBe('production');
    expect(shared.get('DEPLOYMENT_PROFILE')?.value).toBe('pilot');
    expect(shared.get('INGRESS_MODE')?.value).toBe('trusted_proxy');
    expect(shared.get('QUEUES_ENABLED')?.value).toBe('true');
    expect(shared.get('RLS_ENFORCE_RUNTIME_ROLE')?.value).toBe('true');
    expect(shared.get('PLATFORM_LEGACY_TOKEN_ENABLED')?.value).toBe('false');
    expect(shared.get('COOKIE_SAMESITE')?.value).toBe('none');
    expect(shared.get('METRICS_ENABLED')?.value).toBe('true');
    expect(shared.get('METRICS_TOKEN')?.generateValue).toBe(true);
    expect(shared.get('RECEPTIONIST_BOOKING_TOKEN_SECRET')?.generateValue).toBe(true);
    const apiEnv = keyed(service('web').envVars);
    const workerEnv = keyed(service('worker').envVars);
    expect(apiEnv.get('RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY')?.sync).toBe(false);
    expect(workerEnv.get('RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY')).toBeUndefined();
    expect(apiEnv.get('TRUSTED_PROXY_CIDRS')?.sync).toBe(false);
  });

  it('uses a dedicated fail-fast Redis client for Retell callback limits', () => {
    const source = read('server/lib/receptionist/retellRateStore.ts');
    expect(source).toContain('enableOfflineQueue: false');
    expect(source).toContain('maxRetriesPerRequest: 0');
    expect(source).toContain('retryStrategy: () => null');
    expect(source).toContain('disconnect(false)');
  });

  it('uses sync:false only on services, never in an environment group', () => {
    for (const group of blueprint.envVarGroups) {
      expect(group.envVars.filter(entry => entry.sync !== undefined), `${group.name} contains unsupported sync`).toEqual([]);
    }
    for (const runtime of [service('web'), service('worker')]) {
      const environment = keyed(runtime.envVars);
      for (const key of externalKeys) {
        expect(environment.get(key)?.sync, `${runtime.name} must request ${key}`).toBe(false);
      }
      expect(environment.get('DATABASE_MIGRATION_URL')).toBeUndefined();
    }
  });

  it('contains no embedded provider mode, credential, loopback URL, or automatic deployment', () => {
    expect(blueprintText).not.toMatch(/value:\s*mock\b/);
    expect(blueprintText).not.toMatch(/localhost|127\.0\.0\.1/);
    expect(blueprintText).not.toMatch(/(?:sk_live|whsec_|AKIA|Bearer\s+[A-Za-z0-9])/);
  });

  it('provides a reproducible clean-clone verifier that installs from the lockfile', () => {
    const verifier = read('scripts/verify-clean-clone.sh');
    expect(verifier).toContain('git clone --quiet --local --no-hardlinks');
    expect(verifier).toContain('npm ci');
    expect(verifier).toContain('npm run check');
    expect(verifier).toContain('npm test');
    expect(verifier).toContain('npm run test:rls:behavior');
    expect(verifier).toContain('npm run verify:db-lifecycle');
    expect(verifier).toContain('npm run test:e2e');
  });

  it('regenerates the ignored Prisma client explicitly without a postinstall hook or database credential', () => {
    const manifest = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const verifier = read('scripts/verify-clean-clone.sh');
    const prismaConfig = read('prisma.config.ts');
    expect(manifest.scripts.postinstall).toBeUndefined();
    expect(manifest.scripts['api:typecheck']).toContain('npm run db:generate');
    expect(manifest.scripts.build).toContain('npm run db:generate');
    expect(manifest.scripts.test).toContain('npm run db:generate');
    expect(manifest.scripts['db:generate']).toContain('PRISMA_GENERATE_ONLY=true');
    expect(prismaConfig).toContain("process.env.PRISMA_GENERATE_ONLY === 'true'");
    expect(verifier).toContain('rm -rf "$checkout/server/generated/prisma"');
    expect(verifier).toContain('test -f "$checkout/server/generated/prisma/client.ts"');
  });

  it('keeps the schema-owner secret in an explicit isolated migration command', () => {
    const migration = read('scripts/deploy-migrations.sh');
    expect(migration).toContain('RELEASE_MIGRATION_ACK');
    expect(migration).toContain('DATABASE_MIGRATION_URL');
    expect(migration).toContain('DATABASE_MIGRATION_PRINCIPAL');
    expect(migration).toContain("<<'NODE'");
    expect(migration).toContain('must be pairwise distinct');
    expect(migration).toContain('exact migration protocol, host, port, database, and sslmode');
    expect(migration).toContain('npm run db:deploy');
    expect(migration).not.toContain('partnerReportLegacyPreflight.ts');
  });

  it('rejects every reserved application role as the migration owner', () => {
    for (const role of ['app_rls', 'app_platform', 'app_provider_probe', 'app_worker', 'app_webhook']) {
      const result = runMigrationGuard({
        DATABASE_MIGRATION_URL: `postgresql://${role}:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full`,
        DATABASE_MIGRATION_PRINCIPAL: role,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`dedicated runtime principal ${role} cannot own schema migrations`);
    }
  });

  it('rejects shared principals between every configured database plane', () => {
    const alias = runMigrationGuard({
      DATABASE_URL: 'postgresql://schema_owner:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
    });
    expect(alias.status).not.toBe(0);
    expect(alias.stderr).toContain('must be pairwise distinct');

    for (const key of [
      'PLATFORM_DATABASE_URL', 'PROVIDER_PROBE_DATABASE_URL', 'WORKER_DATABASE_URL', 'WEBHOOK_DATABASE_URL',
    ]) {
      const result = runMigrationGuard({
        [key]: 'postgresql://tenant_runtime:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('must be pairwise distinct');
    }
  });

  it('rejects every endpoint and TLS mismatch independently', () => {
    for (const url of [
      'postgres://app_platform:secret@db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
      'postgresql://app_platform:secret@other.carecommand.example.com:5432/carecommand?sslmode=verify-full',
      'postgresql://app_platform:secret@db.carecommand.example.com:6432/carecommand?sslmode=verify-full',
      'postgresql://app_platform:secret@db.carecommand.example.com:5432/other?sslmode=verify-full',
      'postgresql://app_platform:secret@db.carecommand.example.com:5432/carecommand?sslmode=require',
    ]) {
      const result = runMigrationGuard({ PLATFORM_DATABASE_URL: url });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('exact migration protocol, host, port, database, and sslmode');
    }
    for (const key of [
      'DATABASE_URL', 'PLATFORM_DATABASE_URL', 'PROVIDER_PROBE_DATABASE_URL',
      'WORKER_DATABASE_URL', 'WEBHOOK_DATABASE_URL',
    ]) {
      const result = runMigrationGuard({
        [key]: releaseConnections[key as keyof typeof releaseConnections]
          .replace('db.carecommand.example.com', 'other.carecommand.example.com'),
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('exact migration protocol, host, port, database, and sslmode');
    }
  });

  it('rejects options-based role assumption for every configured connection', () => {
    for (const key of Object.keys(releaseConnections).filter(key => key.endsWith('_URL'))) {
      const separator = releaseConnections[key as keyof typeof releaseConnections].includes('?') ? '&' : '?';
      const result = runMigrationGuard({
        [key]: `${releaseConnections[key as keyof typeof releaseConnections]}${separator}options=-c+role%3Dapp_rls`,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('cannot use options-based role assumption');
    }
  });

  it('fails closed on malformed protocols and missing principals or database names', () => {
    for (const migrationUrl of [
      'not-a-url',
      'https://schema_owner:secret@db.carecommand.example.com/carecommand',
      'postgresql://db.carecommand.example.com:5432/carecommand?sslmode=verify-full',
      'postgresql://schema_owner:secret@db.carecommand.example.com:5432/?sslmode=verify-full',
    ]) {
      const result = runMigrationGuard({ DATABASE_MIGRATION_URL: migrationUrl });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Refusing migration: migration database');
    }
  });

  it('allows one coherent direct six-principal boundary to reach only the canonical wrapper', () => {
    const fakeBin = mkdtempSync(`${tmpdir()}/carecommand-migration-guard-`);
    try {
      const fakeNpm = resolve(fakeBin, 'npm');
      writeFileSync(fakeNpm, '#!/usr/bin/env bash\nprintf "guard-forwarded:%s\\n" "$*"\n');
      chmodSync(fakeNpm, 0o700);
      const result = runMigrationGuard({ PATH: `${fakeBin}:${process.env.PATH ?? ''}` });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('guard-forwarded:run db:deploy');
    } finally {
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it('does not require runtime database secrets in the isolated migration job', () => {
    const result = spawnSync('bash', ['scripts/deploy-migrations.sh'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        RELEASE_MIGRATION_ACK: 'APPLY_REVIEWED_CARECOMMAND_MIGRATIONS',
        DATABASE_MIGRATION_URL: 'postgresql://app_worker:secret@db.carecommand.example.com/carecommand',
        DATABASE_MIGRATION_PRINCIPAL: 'app_worker',
        DATABASE_URL: '',
        PLATFORM_DATABASE_URL: '',
      },
    });
    expect(result.stderr).not.toContain('DATABASE_URL and PLATFORM_DATABASE_URL');
    expect(result.stderr).toContain('dedicated runtime principal app_worker cannot own schema migrations');
  });

  it('keeps local and platform-generated environment files outside version control', () => {
    const ignore = read('.gitignore');
    expect(ignore).toMatch(/^\.env$/m);
    expect(ignore).toMatch(/^\.env\.\*$/m);
    expect(ignore).toMatch(/^\.vercel$/m);
  });
});
