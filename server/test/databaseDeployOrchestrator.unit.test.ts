import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { deployDatabase } from '../scripts/deployDatabase';

describe('canonical database deployment wrapper', () => {
  it('rejects every reserved runtime role before opening a database connection', async () => {
    for (const role of ['app_rls', 'app_platform', 'app_provider_probe', 'app_worker', 'app_webhook']) {
      await expect(deployDatabase(`postgresql://${role}:secret@127.0.0.1:1/carecommand`))
        .rejects.toThrow('schema-owner principal');
    }
  });

  it('is the only implementation behind npm run db:deploy and documents both safe orderings', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
    const source = readFileSync(new URL('../scripts/deployDatabase.ts', import.meta.url), 'utf8');
    const recovery = readFileSync(new URL('../scripts/reconcileReceptionistDestinations.ts', import.meta.url), 'utf8');
    expect(manifest.scripts['db:deploy']).toBe('tsx server/scripts/deployDatabase.ts');
    expect(source).toContain("'bootstrap-first'");
    expect(source).toContain("'preflight-first'");
    const migration = source.indexOf('output = await runMigrations(databaseUrl)');
    const destination = source.indexOf('await runDestinationPreflight(databaseUrl)', migration);
    const partner = source.indexOf('preflight = await runPreflight(databaseUrl)', migration);
    expect(migration).toBeGreaterThan(-1);
    expect(migration).toBeLessThan(destination);
    expect(destination).toBeLessThan(partner);
    expect(source).not.toContain('prisma migrate resolve');
    expect(source).toContain('assertAcceptedCandidateMigrationLedgerCompatibility(client)');
    expect(source.indexOf('assertAcceptedCandidateMigrationLedgerCompatibility(client)')).toBeLessThan(source.indexOf('const mode = await classifyDeployMode(client)'));
    expect(source).toContain('assertUnappliedClusterRoleCompatibility(client, applied)');
    expect(source).toContain("'app_worker', 'app_webhook'");
    expect(source).toContain('20260802020000_m18_inventory_integration_hardening');
    expect(source).toContain('e0b58dbd9002b7d8e0f2f48be9f797663612212350c838d807f40731504e2034');
    expect(source).toContain('1297b09c3114a0045441785923fe2a71690671766af79b202ff8ce20a76a7c75');
    expect(source).toContain('77dd9986c142ad771a6e41815131c143515773961044b9ca00ced83bc8be6d03');
    expect(source).toContain('4439246729d9e9e6217ca0b46f96da77e723b80c13cca586b1c07fd0aa6b292d');
    expect(source).toContain('c0c101b24a7bc67f5b157f3b48a3814e3e1ac355743a83574602e6a6a945fe77');
    expect(source).toContain('4ef480ff8d39f0e4483579660996edacc961898e06b6a925ae630376ba44da79');
    expect(source).toContain('81d9c570d9a3f427f26a4b834bb61c3197934f6ab0bd56ad8294a14cb6cc2d40');
    expect(source).toContain('EXPECTED_RELEASE_MIGRATIONS = 121');
    expect(source).toContain('public schema is non-empty but has no Prisma migration ledger');
    expect(source).toContain('20260801150000_reputation_lifecycle_integrity');
    expect(source).toContain('Migration ledger has unresolved row(s)');
    expect(recovery).toContain('parseReceptionistDestinationEvidenceKey(process.env.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY)');
    expect(recovery).toContain('[canonicalEvidenceKey]');
  });
});
