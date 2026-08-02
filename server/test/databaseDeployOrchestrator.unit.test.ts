import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('canonical database deployment wrapper', () => {
  it('is the only implementation behind npm run db:deploy and documents both safe orderings', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
    const source = readFileSync(new URL('../scripts/deployDatabase.ts', import.meta.url), 'utf8');
    expect(manifest.scripts['db:deploy']).toBe('tsx server/scripts/deployDatabase.ts');
    expect(source).toContain("'bootstrap-first'");
    expect(source).toContain("'preflight-first'");
    expect(source.indexOf('output = await runMigrations(databaseUrl)')).toBeLessThan(source.indexOf('preflight = await runPreflight(databaseUrl)'));
    expect(source).not.toContain('prisma migrate resolve');
    expect(source).toContain('assertM18MigrationLedgerCompatibility(client)');
    expect(source.indexOf('assertM18MigrationLedgerCompatibility(client)')).toBeLessThan(source.indexOf('const mode = await classifyDeployMode(client)'));
    expect(source).toContain('20260802020000_m18_inventory_integration_hardening');
    expect(source).toContain('stale provider-boundary checksum present');
  });
});
