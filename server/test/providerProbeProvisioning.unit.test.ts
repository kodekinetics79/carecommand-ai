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
  it('materializes exact-role sessions and terminates them during rotation and disable', () => {
    const source = readFileSync(new URL('../scripts/provisionProviderProbeRole.ts', import.meta.url), 'utf8');
    expect(source).toContain('WITH exact_probe_sessions AS MATERIALIZED');
    expect(source).toContain("datname=current_database() AND usename='app_provider_probe'");
    expect(source).toContain('terminatedSessions = await terminateExactProbeSessions(client)');
    expect(source.indexOf('rotated = true;')).toBeLessThan(source.lastIndexOf('terminatedSessions = await terminateExactProbeSessions(client)'));
    expect(source.lastIndexOf('terminatedSessions = await terminateExactProbeSessions(client)')).toBeLessThan(source.indexOf('await assertDirectProbe(plan.probeUrl!)'));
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
