import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const files = execFileSync('rg', ['--files', 'server/modules', 'server/lib'], { encoding: 'utf8' })
  .trim().split('\n').filter(file => file.endsWith('.ts'));
const violations: string[] = [];

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  if (/\b(?:requestSummary|responseSummary):\s*(?:run|row|log)\.(?:requestSummary|responseSummary)/.test(source)) {
    violations.push(`${file}: returns stored IntegrationRunLog JSON without the shared serializer`);
  }
  if (/\bintegrationRunLog\.(?:create|createMany|update|updateMany|upsert)\b/.test(source)
      && !file.endsWith('/integrationRunLog.ts')) {
    violations.push(`${file}: writes IntegrationRunLog without integrationRunLogWriter/recordIntegrationRun`);
  }
  if (/\$executeRaw(?:Unsafe)?[\s\S]{0,400}(?:INSERT|UPDATE)[\s\S]{0,120}IntegrationRunLog/i.test(source)) {
    violations.push(`${file}: raw SQL can bypass the typed writer contract`);
  }
  if (/DISABLE\s+TRIGGER[\s\S]{0,100}integration_run_log_minimized/i.test(source)) {
    violations.push(`${file}: disables the at-rest minimization fence`);
  }
}

const migration = readFileSync('prisma/migrations/20260802022000_m18_inventory_integration_hardening/migration.sql', 'utf8');
for (const required of ['app_minimize_integration_summary', 'integration_run_log_minimized', 'UPDATE "IntegrationRunLog"']) {
  if (!migration.includes(required)) violations.push(`migration: missing ${required}`);
}

// Generic IntegrationRunLog telemetry remains tenant-writable by design and
// therefore must never feed operational readiness. Every status surface must
// consume the dedicated function-only attestation table instead.
for (const file of [
  'server/modules/control-plane/routes.ts',
  'server/modules/operations/routes.ts',
  'server/modules/revenue-protection.ts',
]) {
  const source = readFileSync(file, 'utf8');
  if (!source.includes('integrationVerificationAttestation.findMany')) {
    violations.push(`${file}: provider readiness does not load trusted attestations`);
  }
  if (/latestRun:\s*(?:logs|recentRuns)\.find\b/.test(source)) {
    violations.push(`${file}: provider readiness still trusts generic IntegrationRunLog telemetry`);
  }
}
const evaluator = readFileSync('server/lib/integrationReadiness.ts', 'utf8');
if (evaluator.includes('responseSummary')) {
  violations.push('server/lib/integrationReadiness.ts: generic IntegrationRunLog summaries are accepted by the readiness evaluator');
}
for (const required of ['providerContacted: boolean', 'verified: boolean', 'configurationFingerprint: string']) {
  if (!evaluator.includes(required)) violations.push(`server/lib/integrationReadiness.ts: authoritative evidence type is missing ${required}`);
}
const providerProbeMigration = readFileSync(
  'prisma/migrations/20260802023000_m18_provider_attestation_boundary/migration.sql',
  'utf8',
);
for (const postureSignal of [
  "session_user <> 'app_provider_probe'",
  'pg_auth_members',
  'rolbypassrls',
  "has_schema_privilege('app_provider_probe','public','CREATE')",
  'aclexplode(COALESCE(c.relacl',
]) {
  if (!providerProbeMigration.includes(postureSignal)) {
    violations.push(`provider attestation primitive does not continuously revalidate role posture: ${postureSignal}`);
  }
}

if (violations.length) throw new Error(`IntegrationRunLog boundary violations:\n${violations.join('\n')}`);
console.log(`IntegrationRunLog boundary OK (${files.length} source files checked)`);
