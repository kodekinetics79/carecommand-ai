import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RECEIPT_SCHEMA_VERSION = 1;
export const RECEIPT_GENERATOR_PATH = 'server/scripts/captureCurrentReleaseEvidence.ts';
export const RECEIPT_COMMANDS = Object.freeze({
  catalog: 'RLS_DISPOSABLE_DB_ACK=<required> DATABASE_MIGRATION_URL=<local-owner-url> npx tsx server/scripts/withDisposableRlsDatabase.ts -- npm run rls:verify',
  behavior: 'RLS_DISPOSABLE_DB_ACK=<required> DATABASE_MIGRATION_URL=<local-owner-url> npx tsx server/scripts/withDisposableRlsDatabase.ts -- npx vitest run server/test/rlsBehavioralCoverage.integration.test.ts --reporter=json',
  regression: 'RLS_DISPOSABLE_DB_ACK=<required> DATABASE_MIGRATION_URL=<local-owner-url> REDIS_URL=<local-url> npx tsx server/scripts/withDisposableRlsDatabase.ts -- npx vitest run --no-file-parallelism --reporter=json',
  audit: 'npm audit --omit=dev --audit-level=high --json',
  signatures: 'npm audit signatures',
});

type JsonObject = Record<string, unknown>;

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as JsonObject).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

function readJson(path: string): JsonObject {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as JsonObject;
}

function numberAt(input: JsonObject, path: string[]): number {
  let value: unknown = input;
  for (const key of path) value = (value as JsonObject)?.[key];
  if (typeof value !== 'number') throw new Error(`Missing numeric JSON field ${path.join('.')}`);
  return value;
}

export function buildReceipt(input: {
  root: string;
  evidenceBaseCommit: string;
  catalogText: string;
  behaviorJson: JsonObject;
  regressionJson: JsonObject;
  auditJson: JsonObject;
  signaturesText: string;
  raw: Record<string, string>;
}): JsonObject {
  const catalog = input.catalogText.match(
    /RLS catalog: applicationTables=(\d+) metadataTables=(\d+) protected=(\d+) exemptions=(\d+) policies=(\d+) enabled=(\d+) forced=(\d+) views=(\d+)/,
  );
  const role = input.catalogText.match(/Runtime role: (\S+) super=(true|false) bypassrls=(true|false) ownerProtected=(\d+)/);
  if (!catalog || !role || !input.catalogText.includes('RLS catalog guard passed.')) {
    throw new Error('Catalog output is missing a passing structured summary');
  }
  const testResults = (json: JsonObject) => ({
    files: Array.isArray(json.testResults) ? json.testResults.length : 0,
    passedFiles: Array.isArray(json.testResults) ? json.testResults.filter(item => (item as JsonObject).status === 'passed').length : 0,
    tests: numberAt(json, ['numTotalTests']),
    passedTests: numberAt(json, ['numPassedTests']),
  });
  const generatorText = readFileSync(resolve(input.root, RECEIPT_GENERATOR_PATH));
  const tagsAtBase = execFileSync('git', ['tag', '--points-at', input.evidenceBaseCommit], { cwd: input.root, encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
  const remoteBranchesContainingBase = execFileSync('git', ['branch', '-r', '--contains', input.evidenceBaseCommit], { cwd: input.root, encoding: 'utf8' })
    .trim().split('\n').map(value => value.trim()).filter(Boolean);
  const signedPackages = input.signaturesText.match(/(\d+) packages have verified registry signatures/);
  const attestations = input.signaturesText.match(/(\d+) packages have verified attestations/);
  if (!signedPackages || !attestations) throw new Error('Signature output is missing verified package/attestation counts');
  const payload: JsonObject = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    evidenceBaseCommit: input.evidenceBaseCommit,
    capturedAt: '2026-07-31',
    generator: { path: RECEIPT_GENERATOR_PATH, sha256: sha256(generatorText) },
    commands: RECEIPT_COMMANDS,
    results: {
      catalog: {
        applicationTables: Number(catalog[1]), metadataTables: Number(catalog[2]),
        protectedTables: Number(catalog[3]), exemptApplicationTables: Number(catalog[4]),
        policies: Number(catalog[5]), rlsEnabled: Number(catalog[6]), rlsForced: Number(catalog[7]),
        runtimeRole: role[1], runtimeRoleSuperuser: role[2] === 'true',
        runtimeRoleBypassesRls: role[3] === 'true', protectedTablesOwnedByRuntime: Number(role[4]),
      },
      behavior: testResults(input.behaviorJson),
      regression: testResults(input.regressionJson),
      supplyChain: {
        productionVulnerabilities: numberAt(input.auditJson, ['metadata', 'vulnerabilities', 'total']),
        signedPackages: Number(signedPackages[1]),
        attestations: Number(attestations[1]),
      },
      git: { tagsAtBase, remoteBranchesContainingBase },
    },
    rawOutputSha256: Object.fromEntries(Object.entries(input.raw).map(([key, value]) => [key, sha256(value)])),
  };
  return { ...payload, payloadSha256: sha256(stableStringify(payload)) };
}

function main(): void {
  const root = resolve(import.meta.dirname, '../..');
  const paths = {
    catalog: argument('catalog'), behavior: argument('behavior'), regression: argument('regression'),
    audit: argument('audit'), signatures: argument('signatures'),
  };
  const raw = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, readFileSync(resolve(path), 'utf8')]));
  const receipt = buildReceipt({
    root,
    evidenceBaseCommit: argument('base'),
    catalogText: raw.catalog,
    behaviorJson: readJson(paths.behavior), regressionJson: readJson(paths.regression),
    auditJson: readJson(paths.audit), signaturesText: raw.signatures, raw,
  });
  writeFileSync(resolve(argument('output')), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
