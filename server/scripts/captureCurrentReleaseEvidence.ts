import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { TESTED_TREE_ALGORITHM, type TestedTree } from './releaseEvidenceTree';

export const RECEIPT_SCHEMA_VERSION = 2;
export const RECEIPT_GENERATOR_VERSION = '2.0.0';
export const RECEIPT_GENERATOR_PATH = 'server/scripts/captureCurrentReleaseEvidence.ts';
export const EVIDENCE_ARTIFACT_DIRECTORY = 'docs/testing/evidence-artifacts';

export const EVIDENCE_ARTIFACTS = Object.freeze({
  executionContext: `${EVIDENCE_ARTIFACT_DIRECTORY}/execution-context.json`,
  catalog: `${EVIDENCE_ARTIFACT_DIRECTORY}/rls-catalog.json`,
  behavior: `${EVIDENCE_ARTIFACT_DIRECTORY}/rls-behavior-vitest.json`,
  regression: `${EVIDENCE_ARTIFACT_DIRECTORY}/regression-vitest.json`,
  audit: `${EVIDENCE_ARTIFACT_DIRECTORY}/npm-audit-production.json`,
  signatures: `${EVIDENCE_ARTIFACT_DIRECTORY}/npm-signatures-attestations.json`,
  signatureDetails: `${EVIDENCE_ARTIFACT_DIRECTORY}/npm-signatures-attestations-verbose.json`,
  driftLifecycle: `${EVIDENCE_ARTIFACT_DIRECTORY}/prisma-drift-lifecycle.json`,
});

export const RECEIPT_ENVIRONMENT_SCHEMA = Object.freeze({
  RLS_DISPOSABLE_DB_ACK: { required: true, value: 'CREATE_AND_DROP_LOCAL_RLS_TEST_DATABASE', secret: false },
  DATABASE_MIGRATION_URL: { required: true, constraint: 'local/private PostgreSQL owner URL; value never recorded', secret: true },
  REDIS_URL: { required: true, constraint: 'local/private Redis URL; value never recorded', secret: true },
  NODE_ENV: { required: false, forbiddenValue: 'production', secret: false },
});

export const RECEIPT_COMMANDS = Object.freeze({
  catalog: ['npx', 'tsx', 'server/scripts/withDisposableRlsDatabase.ts', '--', 'npm', 'run', 'rls:verify'],
  behavior: ['npx', 'tsx', 'server/scripts/withDisposableRlsDatabase.ts', '--', 'npx', 'vitest', 'run', 'server/test/rlsBehavioralCoverage.integration.test.ts', '--reporter=json', '--outputFile=/tmp/carecommand-evidence-capture.sApyc1/behavior.json'],
  regression: ['npx', 'tsx', 'server/scripts/withDisposableRlsDatabase.ts', '--', 'npx', 'vitest', 'run', '--no-file-parallelism', '--reporter=json', '--outputFile=/tmp/carecommand-evidence-capture.sApyc1/regression-final-pass.json'],
  audit: ['npm', 'audit', '--omit=dev', '--audit-level=high', '--json'],
  signatureSummary: ['npm', 'audit', 'signatures'],
  signatureDetails: ['npm', 'audit', 'signatures', '--json', '--verbose'],
  driftLifecycle: ['npx', 'tsx', 'server/scripts/withDisposableRlsDatabase.ts', '--', 'npm', 'run', 'verify:prisma-drift'],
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

function argument(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value && !fallback) throw new Error(`Missing --${name}`);
  return value ?? fallback!;
}

function parseJson(raw: Buffer, label: string): JsonObject {
  try { return JSON.parse(raw.toString('utf8')) as JsonObject; }
  catch { throw new Error(`${label} is not valid JSON`); }
}

function numberAt(input: JsonObject, path: string[]): number {
  let value: unknown = input;
  for (const key of path) value = (value as JsonObject)?.[key];
  if (typeof value !== 'number') throw new Error(`Missing numeric JSON field ${path.join('.')}`);
  return value;
}

function passingVitest(json: JsonObject, label: string) {
  const results = Array.isArray(json.testResults) ? json.testResults as JsonObject[] : [];
  const value = {
    files: results.length,
    passedFiles: results.filter(item => item.status === 'passed').length,
    tests: numberAt(json, ['numTotalTests']),
    passedTests: numberAt(json, ['numPassedTests']),
    failedTests: numberAt(json, ['numFailedTests']),
  };
  if (!value.files || value.files !== value.passedFiles || value.tests !== value.passedTests || value.failedTests !== 0) {
    throw new Error(`${label} artifact is not an all-pass Vitest result`);
  }
  return value;
}

function passingCommandArtifact(json: JsonObject, label: string): string {
  if (json.exitCode !== 0 || typeof json.stdout !== 'string' || typeof json.stderr !== 'string') {
    throw new Error(`${label} artifact is not a successful captured command`);
  }
  return json.stdout;
}

export function buildReceipt(input: { root: string; rawArtifacts: Record<string, Buffer> }): JsonObject {
  const artifact = (key: keyof typeof EVIDENCE_ARTIFACTS) => parseJson(input.rawArtifacts[key]!, key);
  const context = artifact('executionContext');
  const testedTree = context.testedTree as TestedTree;
  if (testedTree?.algorithm !== TESTED_TREE_ALGORITHM || !/^[0-9a-f]{64}$/.test(testedTree?.sha256 ?? '')) {
    throw new Error('Execution context has no valid tested-tree binding');
  }
  if (context.captureBinding !== 'clean_tree_content_hash' || context.commandSchemaVersion !== 1) {
    throw new Error('Execution context has unsupported capture binding');
  }
  if (stableStringify(context.commands) !== stableStringify(RECEIPT_COMMANDS)
    || stableStringify(context.environmentSchema) !== stableStringify(RECEIPT_ENVIRONMENT_SCHEMA)) {
    throw new Error('Execution context command/environment schema does not match the generator');
  }

  const catalogStdout = passingCommandArtifact(artifact('catalog'), 'catalog');
  const catalog = catalogStdout.match(
    /RLS catalog: applicationTables=(\d+) metadataTables=(\d+) protected=(\d+) exemptions=(\d+) policies=(\d+) enabled=(\d+) forced=(\d+) views=(\d+)/,
  );
  const role = catalogStdout.match(/Runtime role: (\S+) super=(true|false) bypassrls=(true|false) ownerProtected=(\d+)/);
  if (!catalog || !role || !catalogStdout.includes('RLS catalog guard passed.')) throw new Error('Catalog artifact lacks a passing structured summary');

  const signatureSummary = artifact('signatures');
  const signatureStdout = passingCommandArtifact(signatureSummary, 'signatures');
  const signed = signatureStdout.match(/(\d+) packages have verified registry signatures/);
  const attested = signatureStdout.match(/(\d+) packages have verified attestations/);
  if (!signed || !attested) throw new Error('Signature artifact lacks package and attestation counts');
  const signatureDetails = artifact('signatureDetails');
  if (!Array.isArray(signatureDetails.invalid) || signatureDetails.invalid.length
    || !Array.isArray(signatureDetails.missing) || signatureDetails.missing.length
    || !Array.isArray(signatureDetails.verified)
    || signatureDetails.verified.length !== Number(attested[1])) {
    throw new Error('Verbose signature/attestation artifact is incomplete or inconsistent');
  }

  const driftStdout = passingCommandArtifact(artifact('driftLifecycle'), 'drift/lifecycle');
  const migrations = driftStdout.match(/(\d+) migrations found in prisma\/migrations/);
  const drift = driftStdout.match(/Prisma drift guard PASS: only (\d+) migration-owned composite FKs and (\d+) migration-owned indexes/);
  if (!migrations || !drift) throw new Error('Drift/lifecycle artifact lacks passing migration and drift facts');

  const audit = artifact('audit');
  const generator = readFileSync(resolve(input.root, RECEIPT_GENERATOR_PATH));
  const payload: JsonObject = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    generator: { path: RECEIPT_GENERATOR_PATH, version: RECEIPT_GENERATOR_VERSION, sha256: sha256(generator) },
    capturedAt: context.capturedAt,
    testedTree,
    commands: RECEIPT_COMMANDS,
    environmentSchema: RECEIPT_ENVIRONMENT_SCHEMA,
    provenance: {
      kind: 'repository_self_hash_consistency_only',
      independentAttestation: false,
      externalCiOidcSigstoreProvenance: 'REQUIRED_FOR_RELEASE',
    },
    artifacts: Object.fromEntries(Object.entries(EVIDENCE_ARTIFACTS).map(([key, path]) => [key, {
      path, format: 'json', bytes: input.rawArtifacts[key]!.length, sha256: sha256(input.rawArtifacts[key]!),
    }])),
    results: {
      catalog: {
        applicationTables: Number(catalog[1]), metadataTables: Number(catalog[2]),
        protectedTables: Number(catalog[3]), exemptApplicationTables: Number(catalog[4]),
        policies: Number(catalog[5]), rlsEnabled: Number(catalog[6]), rlsForced: Number(catalog[7]),
        runtimeRole: role[1], runtimeRoleSuperuser: role[2] === 'true',
        runtimeRoleBypassesRls: role[3] === 'true', protectedTablesOwnedByRuntime: Number(role[4]),
      },
      behavior: passingVitest(artifact('behavior'), 'behavior'),
      regression: passingVitest(artifact('regression'), 'regression'),
      supplyChain: {
        productionVulnerabilities: numberAt(audit, ['metadata', 'vulnerabilities', 'total']),
        signedPackages: Number(signed[1]), attestations: Number(attested[1]),
      },
      driftLifecycle: {
        migrations: Number(migrations[1]), compositeTenantForeignKeys: Number(drift[1]),
        prismaDiffManagedIndexes: Number(drift[2]),
      },
    },
  };
  return { ...payload, payloadSha256: sha256(stableStringify(payload)) };
}

function main(): void {
  const root = resolve(import.meta.dirname, '../..');
  const rawArtifacts = Object.fromEntries(Object.entries(EVIDENCE_ARTIFACTS).map(([key, path]) => [key, readFileSync(resolve(root, path))]));
  const receipt = buildReceipt({ root, rawArtifacts });
  writeFileSync(resolve(argument('output', 'docs/testing/current-release-evidence-receipt.json')), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
