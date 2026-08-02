import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildProviderProbeProvisionPlan,
  PROVIDER_PROBE_PROVISION_ACK,
} from '../scripts/provisionProviderProbeRole';

const password = '0123456789abcdefghijklmnopqrstuv';
const owner = 'postgresql://schema_owner:owner-secret@db.example.com:5432/carecommand';
const probe = `postgresql://app_provider_probe:${password}@db.example.com:5432/carecommand`;

describe('provider probe least-privilege provisioning plan', () => {
  it('rejects every preexisting cluster role and leaves the migration-created principal NOLOGIN', () => {
    const migration = readFileSync(new URL('../../prisma/migrations/20260802023000_m18_provider_attestation_boundary/migration.sql', import.meta.url), 'utf8');
    const reject = migration.indexOf("IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_provider_probe') THEN");
    const create = migration.indexOf('CREATE ROLE app_provider_probe NOLOGIN');
    const grant = migration.indexOf('GRANT EXECUTE ON FUNCTION app_record_provider_probe_attestation');
    expect(reject).toBeGreaterThan(0);
    expect(reject).toBeLessThan(create);
    expect(migration.slice(reject, create)).toContain("ERRCODE='55000'");
    expect(migration).toContain('PASSWORD NULL');
    expect(create).toBeLessThan(grant);
    expect(migration).not.toContain('ALTER ROLE app_provider_probe LOGIN');
    expect(migration).not.toContain('ALTER ROLE app_provider_probe PASSWORD NULL');
  });

  it('materializes exact-role sessions and terminates them during rotation and disable', () => {
    const source = readFileSync(new URL('../scripts/provisionProviderProbeRole.ts', import.meta.url), 'utf8');
    expect(source).toContain('WITH exact_probe_sessions AS MATERIALIZED');
    expect(source).toContain("datname=current_database() AND usename='app_provider_probe'");
    expect(source).toContain('terminatedSessions = await terminateExactProbeSessions(client)');
    expect(source).toContain('ALTER ROLE app_provider_probe NOLOGIN PASSWORD NULL');
    expect(source).toContain('ALTER ROLE app_provider_probe LOGIN PASSWORD');
    const enable = source.indexOf('ALTER ROLE app_provider_probe LOGIN PASSWORD');
    const postEnableTermination = source.indexOf('terminateExactProbeSessions(client)', enable);
    const directVerification = source.indexOf('await verifyDirectProbe(plan.probeUrl!)', enable);
    expect(source.indexOf('ALTER ROLE app_provider_probe NOLOGIN PASSWORD NULL')).toBeLessThan(enable);
    expect(enable).toBeLessThan(postEnableTermination);
    expect(postEnableTermination).toBeLessThan(directVerification);
    expect(source).toContain('assertOwnerPosture(initialPosture, true)');
    expect(source).toContain('assertOwnerPosture(await readOwnerPosture(client), false)');
  });

  it('accepts direct rotation only with an explicit acknowledgement and same database target', () => {
    const plan = buildProviderProbeProvisionPlan({
      PROVIDER_PROBE_PROVISION_ACTION: 'rotate',
      PROVIDER_PROBE_PROVISION_ACK,
      DATABASE_MIGRATION_URL: owner,
      PROVIDER_PROBE_DATABASE_URL: probe,
    });
    expect(plan).toMatchObject({ action: 'rotate', databaseName: 'carecommand', endpoint: 'db.example.com:5432' });
  });

  it('supports read-only verification without a mutation acknowledgement', () => {
    expect(buildProviderProbeProvisionPlan({
      PROVIDER_PROBE_PROVISION_ACTION: 'verify',
      DATABASE_MIGRATION_URL: owner,
      PROVIDER_PROBE_DATABASE_URL: probe,
    }).action).toBe('verify');
  });

  it('supports acknowledged rollback without requiring the disabled credential', () => {
    expect(buildProviderProbeProvisionPlan({
      PROVIDER_PROBE_PROVISION_ACTION: 'disable',
      PROVIDER_PROBE_PROVISION_ACK,
      DATABASE_MIGRATION_URL: owner,
    }).action).toBe('disable');
  });

  it('accepts the old direct URL during disable so new-login rejection can be verified', () => {
    expect(buildProviderProbeProvisionPlan({
      PROVIDER_PROBE_PROVISION_ACTION: 'disable',
      PROVIDER_PROBE_PROVISION_ACK,
      DATABASE_MIGRATION_URL: owner,
      PROVIDER_PROBE_DATABASE_URL: probe,
    }).probeUrl).toContain('app_provider_probe');
  });

  it.each([
    { PROVIDER_PROBE_PROVISION_ACTION: 'rotate', DATABASE_MIGRATION_URL: owner, PROVIDER_PROBE_DATABASE_URL: probe },
    { PROVIDER_PROBE_PROVISION_ACTION: 'rotate', PROVIDER_PROBE_PROVISION_ACK, DATABASE_MIGRATION_URL: owner, PROVIDER_PROBE_DATABASE_URL: owner },
    { PROVIDER_PROBE_PROVISION_ACTION: 'verify', DATABASE_MIGRATION_URL: owner, PROVIDER_PROBE_DATABASE_URL: `${probe}?options=-c+role%3Dapp_provider_probe` },
    { PROVIDER_PROBE_PROVISION_ACTION: 'verify', DATABASE_MIGRATION_URL: owner, PROVIDER_PROBE_DATABASE_URL: probe.replace('/carecommand', '/other') },
    { PROVIDER_PROBE_PROVISION_ACTION: 'verify', DATABASE_MIGRATION_URL: owner, PROVIDER_PROBE_DATABASE_URL: 'postgresql://app_provider_probe:lowentropy-lowentropy-lowentropy-low@db.example.com:5432/carecommand' },
  ])('fails closed for unsafe or incomplete input %#', input => {
    expect(() => buildProviderProbeProvisionPlan(input)).toThrow();
  });
});
