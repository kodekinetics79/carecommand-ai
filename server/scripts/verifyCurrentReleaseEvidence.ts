import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildReceipt,
  EVIDENCE_ARTIFACTS,
  RECEIPT_COMMANDS,
  RECEIPT_ENVIRONMENT_SCHEMA,
  RECEIPT_GENERATOR_PATH,
  RECEIPT_GENERATOR_VERSION,
  RECEIPT_SCHEMA_VERSION,
  stableStringify,
} from './captureCurrentReleaseEvidence';
import { CURRENT_DOCUMENTS, DOCUMENT_REGISTRY_GENERATOR, discoverReleaseDocuments } from './generateReleaseEvidenceDocumentRegistry';
import { computeTestedTree, TESTED_TREE_ALGORITHM, type TestedTree } from './releaseEvidenceTree';

type JsonObject = Record<string, unknown>;

export type Evidence = {
  schemaVersion: number;
  evidenceDate: string;
  evidenceStatus: 'CURRENT_VERIFIED' | 'REGENERATION_REQUIRED';
  evidenceTree: TestedTree;
  currentTree: TestedTree;
  gitContextInformational: { commit: string; proofOfDeployment: false };
  verdicts: {
    localEngineeringCandidate: string;
    supervisedSyntheticPilot: string;
    productionPhiOrUnattendedAutonomy: string;
  };
  database: Record<string, number | string | boolean>;
  regression: { testFiles: number; tests: number };
  supplyChain: { productionVulnerabilities: number; signedPackages: number; attestations: number };
  scope: {
    data: string;
    externalProviderTransactions: boolean;
    complianceCertification: boolean;
    deploymentPerformed: boolean;
    remotePushPerformed: boolean;
  };
  provenance: { kind: string; independentAttestation: boolean; externalCiOidcSigstoreProvenance: string };
};

export type EvidenceSnapshot = {
  root: string;
  evidence: Evidence;
  receipt: JsonObject;
  rawArtifacts: Record<string, string>;
  documentRegistry: JsonObject;
  documents: Record<string, string>;
  discoveredDocuments: string[];
  structural: {
    currentTestedTree: TestedTree;
    migrations: number;
    applicationTables: number;
    metadataTables: number;
    protectedTables: number;
    exemptApplicationTables: number;
    directBehavioralAdapters: number;
    functionOnlyProtectedTables: number;
    testFiles: number;
    compositeTenantForeignKeys: number;
    managedIndexes: number;
    prismaDiffManagedIndexes: number;
  };
};

export type ReleaseEvidenceVerificationResult = {
  integrity: 'PASS' | 'FAIL';
  readiness: 'READY' | 'BLOCKED';
  evidenceStatus: Evidence['evidenceStatus'];
  releaseScope: 'LOCAL_SYNTHETIC_CANDIDATE';
  failures: string[];
  reasons: string[];
};

export type ReleaseEvidenceCommandMode = 'integrity' | 'release-ready';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as JsonObject;
const receiptPath = 'docs/testing/current-release-evidence-receipt.json';
const registryPath = 'docs/testing/release-evidence-document-registry.json';

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]);
}

function prismaFacts(schema: string): { applicationTables: number; protectedTables: number } {
  const models = [...schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)];
  const protectedModels = new Set<string>(['Tenant', 'IdempotencyKey']);
  for (const [, name, body] of models) {
    if (name === 'PlatformAuditEvent') continue;
    if (/^\s*tenantId\s+String\s+[^\n]*@db\.Uuid/m.test(body)) protectedModels.add(name!);
  }
  return { applicationTables: models.length, protectedTables: protectedModels.size };
}

function integrityFacts(source: string): Pick<EvidenceSnapshot['structural'], 'compositeTenantForeignKeys' | 'managedIndexes' | 'prismaDiffManagedIndexes'> {
  const value = (name: string) => {
    const match = source.match(new RegExp(`\\b${name}:\\s*(\\d+)\\b`));
    if (!match) throw new Error(`Unable to derive ${name}`);
    return Number(match[1]);
  };
  return {
    compositeTenantForeignKeys: value('compositeForeignKeys'),
    managedIndexes: value('totalManagedIndexes'),
    prismaDiffManagedIndexes: value('prismaDiffManagedIndexes'),
  };
}

function functionOnlyCount(source: string): number {
  const declaration = source.match(/FUNCTION_ONLY_RLS\s*=\s*new Set\(\[([\s\S]*?)\]\)/)?.[1];
  if (!declaration) throw new Error('Unable to derive function-only RLS tables');
  return [...declaration.matchAll(/['"][^'"]+['"]/g)].length;
}

export function buildCurrentMarker(evidence: Evidence): string {
  const db = evidence.database;
  const summary = [
    `date=${evidence.evidenceDate}`,
    `evidence_status=${evidence.evidenceStatus}`,
    'binding=tested_tree_sha256_in_machine_manifest',
    `migrations=${db.migrations}`,
    `application_tables=${db.applicationTables}`,
    `metadata_tables=${db.metadataTables}`,
    `protected=${db.protectedTables}`,
    `exemptions=${db.exemptApplicationTables}`,
    `rls_enabled=${db.rlsEnabled}`,
    `rls_forced=${db.rlsForced}`,
    `policies=${db.policies}`,
    `direct_adapters=${db.directBehavioralAdapters}`,
    `function_only=${db.functionOnlyProtectedTables}`,
    `behavior=${db.behavioralAssertions}`,
    `tenant_fks=${db.compositeTenantForeignKeys}`,
    `indexes=${db.managedIndexes}`,
    `prisma_diff_indexes=${db.prismaDiffManagedIndexes}`,
    `test_files=${evidence.regression.testFiles}`,
    `tests=${evidence.regression.tests}`,
    `prod_vulnerabilities=${evidence.supplyChain.productionVulnerabilities}`,
    `signed_packages=${evidence.supplyChain.signedPackages}`,
    `attestations=${evidence.supplyChain.attestations}`,
  ].join('; ');
  return `<!-- CURRENT_RELEASE_EVIDENCE ${summary} -->`;
}

export function loadEvidenceSnapshot(root = resolve(import.meta.dirname, '../..')): EvidenceSnapshot {
  const evidence = readJson(resolve(root, 'docs/testing/current-release-evidence.json')) as unknown as Evidence;
  const receipt = readJson(resolve(root, receiptPath));
  const rawArtifacts = Object.fromEntries(Object.entries(EVIDENCE_ARTIFACTS)
    .map(([key, path]) => [key, readFileSync(resolve(root, path), 'utf8')]));
  const documentRegistry = readJson(resolve(root, registryPath));
  const registryDocuments = documentRegistry.documents as Array<{ path: string }>;
  const documents = Object.fromEntries(registryDocuments.map(item => [item.path, readFileSync(resolve(root, item.path), 'utf8')]));
  const schemaFacts = prismaFacts(readFileSync(resolve(root, 'prisma/schema.prisma'), 'utf8'));
  const integrity = integrityFacts(readFileSync(resolve(root, 'server/modules/platform/prismaDriftGuard.ts'), 'utf8'));
  const functionOnlyProtectedTables = functionOnlyCount(readFileSync(resolve(root, 'server/test/helpers/rlsBehaviorHarness.ts'), 'utf8'));
  return {
    root, evidence, receipt, rawArtifacts, documentRegistry, documents,
    discoveredDocuments: discoverReleaseDocuments(root),
    structural: {
      currentTestedTree: computeTestedTree(root),
      migrations: readdirSync(resolve(root, 'prisma/migrations'), { withFileTypes: true }).filter(entry => entry.isDirectory()).length,
      applicationTables: schemaFacts.applicationTables,
      metadataTables: 1,
      protectedTables: schemaFacts.protectedTables,
      exemptApplicationTables: schemaFacts.applicationTables - schemaFacts.protectedTables,
      directBehavioralAdapters: schemaFacts.protectedTables - functionOnlyProtectedTables,
      functionOnlyProtectedTables,
      testFiles: walk(resolve(root, 'server')).filter(path => /\.test\.(ts|tsx)$/.test(path)).length,
      ...integrity,
    },
  };
}

function withoutField(input: JsonObject, field: string): JsonObject {
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== field));
}

function receiptResult(receipt: JsonObject, category: string): JsonObject {
  return ((receipt.results as JsonObject)?.[category] ?? {}) as JsonObject;
}

function currentText(content: string): string {
  return content.replace(/<!-- ARCHIVED_EVIDENCE_BEGIN[\s\S]*?ARCHIVED_EVIDENCE_END -->/g, '');
}

function nonHistoricalLines(content: string): string[] {
  const result: string[] = [];
  let historicalHeadingDepth: number | null = null;
  for (const line of currentText(content).split('\n')) {
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const depth = heading[1]!.length;
      if (historicalHeadingDepth !== null && depth <= historicalHeadingDepth) historicalHeadingDepth = null;
      if (/\b(historical|archived|superseded)\b/i.test(heading[2]!)) historicalHeadingDepth = depth;
    }
    if (historicalHeadingDepth === null) result.push(line);
  }
  return result;
}

type NumericClaim = { label: string; expected: number; patterns: RegExp[] };

function semanticCurrentClaimFailures(path: string, content: string, evidence: Evidence, currentDocumentCount: number): string[] {
  const lines = nonHistoricalLines(content).filter(line =>
    /\b(current|authoritative|release|candidate|checkpoint|post-evidence|full repository regression|npm test|disposable)\b/i.test(line)
    && !/\b(historical|archived|earlier|prior|older)\b/i.test(line));
  const db = evidence.database;
  const claims: NumericClaim[] = [
    { label: 'migrations', expected: Number(db.migrations), patterns: [/(\d[\d,]*)[- ]migrations?\b/gi, /\b(?:all|current)\s+(\d[\d,]*)\s+migrations?\b/gi] },
    { label: 'application tables', expected: Number(db.applicationTables), patterns: [/(\d[\d,]*)\s+application tables?\b/gi] },
    { label: 'protected tables', expected: Number(db.protectedTables), patterns: [/(\d[\d,]*)(?:\/\d[\d,]*)?\s+protected(?: tenant\/PHI)? tables?\b/gi] },
    { label: 'exemptions', expected: Number(db.exemptApplicationTables), patterns: [/(\d[\d,]*)\s+(?:explicit )?(?:application-table )?exemptions?\b/gi] },
    { label: 'policies', expected: Number(db.policies), patterns: [/(\d[\d,]*)\s+(?:RLS )?policies\b/gi] },
    { label: 'behavior assertions', expected: Number(db.behavioralAssertions), patterns: [/(\d[\d,]*)(?:\/\d[\d,]*)?\s+(?:restricted-role |behavioral )?assertions?\b/gi] },
    { label: 'direct adapters', expected: Number(db.directBehavioralAdapters), patterns: [/(\d[\d,]*)\s+direct(?: protected-table| behavioral)? adapters?\b/gi] },
    { label: 'function-only tables', expected: Number(db.functionOnlyProtectedTables), patterns: [/(\d[\d,]*)\s+function-only protected tables?\b/gi] },
    { label: 'tenant FKs', expected: Number(db.compositeTenantForeignKeys), patterns: [/(\d[\d,]*)\s+(?:composite |protected )?tenant (?:foreign keys|FKs)\b/gi] },
    { label: 'managed indexes', expected: Number(db.managedIndexes), patterns: [/(\d[\d,]*)\s+managed indexes\b/gi] },
    { label: 'Prisma-diff indexes', expected: Number(db.prismaDiffManagedIndexes), patterns: [/(\d[\d,]*)\s+Prisma-diff(?:-visible)?(?: managed)? indexes\b/gi, /(\d[\d,]*)\s+diff-visible indexes\b/gi] },
    { label: 'test files', expected: evidence.regression.testFiles, patterns: [/(\d[\d,]*)\s+(?:test )?files\b/gi] },
    { label: 'regression tests', expected: evidence.regression.tests, patterns: [/(?:post-evidence|full repository|full post-evidence|npm test)[^\n|]*?(\d[\d,]*)(?:\/\d[\d,]*)?\s+tests?\b/gi] },
    { label: 'current documents', expected: currentDocumentCount, patterns: [/(\d[\d,]*)\s+authoritative current documents?\b/gi] },
    { label: 'signed packages', expected: evidence.supplyChain.signedPackages, patterns: [/(\d[\d,]*)\s+signed packages?\b/gi] },
    { label: 'attestations', expected: evidence.supplyChain.attestations, patterns: [/(\d[\d,]*)\s+attestations?\b/gi] },
  ];
  const failures: string[] = [];
  for (const line of lines) {
    if (/[0-9a-f]{40}\b/i.test(line)) failures.push(`${path} contains a current Git-hash claim; current evidence must use the tested-tree content hash`);
    for (const claim of claims) for (const pattern of claim.patterns) {
      pattern.lastIndex = 0;
      for (const match of line.matchAll(pattern)) {
        const actual = Number(match[1]!.replaceAll(',', ''));
        if (actual !== claim.expected) failures.push(`${path} current ${claim.label} claim ${actual} != ${claim.expected}`);
      }
    }
  }
  return [...new Set(failures)];
}

export function verifyEvidenceSnapshot(snapshot: EvidenceSnapshot): string[] {
  const { evidence, structural, receipt } = snapshot;
  const db = evidence.database;
  const failures: string[] = [];
  const equal = (label: string, actual: unknown, expected: unknown) => {
    if (stableStringify(actual) !== stableStringify(expected)) failures.push(`${label}: ${String(actual)} != ${String(expected)}`);
  };

  equal('evidence schema', evidence.schemaVersion, 3);
  equal('evidence date', evidence.evidenceDate, '2026-07-31');
  equal('evidence tree algorithm', evidence.evidenceTree.algorithm, TESTED_TREE_ALGORITHM);
  equal('current tree manifest', evidence.currentTree, structural.currentTestedTree);
  equal('receipt tested tree', receipt.testedTree, evidence.evidenceTree);
  equal('Git context is informational only', evidence.gitContextInformational.proofOfDeployment, false);
  equal('provenance kind', evidence.provenance.kind, 'repository_self_hash_consistency_only');
  equal('independent attestation claim', evidence.provenance.independentAttestation, false);
  equal('external provenance gate', evidence.provenance.externalCiOidcSigstoreProvenance, 'REQUIRED_FOR_RELEASE');

  if (evidence.evidenceStatus === 'CURRENT_VERIFIED') {
    equal('current verified tree binding', evidence.evidenceTree, structural.currentTestedTree);
    equal('local verdict', evidence.verdicts.localEngineeringCandidate, 'CONDITIONAL_GO');
    equal('synthetic verdict', evidence.verdicts.supervisedSyntheticPilot, 'CONDITIONAL_GO');
  } else if (evidence.evidenceStatus === 'REGENERATION_REQUIRED') {
    if (evidence.evidenceTree.sha256 === structural.currentTestedTree.sha256) failures.push('regeneration-required evidence unexpectedly matches the current tested tree');
    equal('blocked local verdict', evidence.verdicts.localEngineeringCandidate, 'NO_GO_EVIDENCE_REGENERATION_REQUIRED');
    equal('blocked synthetic verdict', evidence.verdicts.supervisedSyntheticPilot, 'NO_GO_EVIDENCE_REGENERATION_REQUIRED');
  } else failures.push(`invalid evidence status ${String(evidence.evidenceStatus)}`);
  equal('production verdict', evidence.verdicts.productionPhiOrUnattendedAutonomy, 'NO_GO');
  equal('data scope', evidence.scope.data, 'synthetic_only');
  equal('external provider transaction scope', evidence.scope.externalProviderTransactions, false);
  equal('compliance certification scope', evidence.scope.complianceCertification, false);
  equal('deployment operational statement', evidence.scope.deploymentPerformed, false);
  equal('remote-push operational statement', evidence.scope.remotePushPerformed, false);

  const structuralPairs: Array<[string, unknown, unknown]> = [
    ['migrations', db.migrations, structural.migrations],
    ['application tables', db.applicationTables, structural.applicationTables],
    ['metadata tables', db.metadataTables, structural.metadataTables],
    ['protected tables', db.protectedTables, structural.protectedTables],
    ['exempt application tables', db.exemptApplicationTables, structural.exemptApplicationTables],
    ['direct behavioral adapters', db.directBehavioralAdapters, structural.directBehavioralAdapters],
    ['function-only protected tables', db.functionOnlyProtectedTables, structural.functionOnlyProtectedTables],
    ['test files', evidence.regression.testFiles, structural.testFiles],
    ['composite tenant FKs', db.compositeTenantForeignKeys, structural.compositeTenantForeignKeys],
    ['managed indexes', db.managedIndexes, structural.managedIndexes],
    ['Prisma-diff indexes', db.prismaDiffManagedIndexes, structural.prismaDiffManagedIndexes],
  ];
  structuralPairs.forEach(([label, actual, expected]) => equal(label, actual, expected));
  equal('protected adapter partition', Number(db.directBehavioralAdapters) + Number(db.functionOnlyProtectedTables), db.protectedTables);

  equal('receipt schema', receipt.schemaVersion, RECEIPT_SCHEMA_VERSION);
  equal('receipt payload hash', receipt.payloadSha256, sha256(stableStringify(withoutField(receipt, 'payloadSha256'))));
  equal('receipt generator path', (receipt.generator as JsonObject)?.path, RECEIPT_GENERATOR_PATH);
  equal('receipt generator version', (receipt.generator as JsonObject)?.version, RECEIPT_GENERATOR_VERSION);
  equal('receipt generator hash', (receipt.generator as JsonObject)?.sha256, sha256(readFileSync(resolve(snapshot.root, RECEIPT_GENERATOR_PATH))));
  equal('receipt commands', receipt.commands, RECEIPT_COMMANDS);
  equal('receipt environment schema', receipt.environmentSchema, RECEIPT_ENVIRONMENT_SCHEMA);
  equal('receipt provenance', receipt.provenance, evidence.provenance);
  let parsedReceipt: JsonObject | undefined;
  try {
    parsedReceipt = buildReceipt({
      root: snapshot.root,
      rawArtifacts: Object.fromEntries(Object.entries(snapshot.rawArtifacts).map(([key, value]) => [key, Buffer.from(value)])),
    });
    equal('receipt re-derived from raw artifacts', receipt, parsedReceipt);
  } catch (error) {
    failures.push(`raw artifact parse failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const catalog = receiptResult(parsedReceipt ?? receipt, 'catalog');
  const catalogPairs: Array<[string, unknown, unknown]> = [
    ['catalog application tables', db.applicationTables, catalog.applicationTables],
    ['catalog metadata tables', db.metadataTables, catalog.metadataTables],
    ['catalog protected tables', db.protectedTables, catalog.protectedTables],
    ['catalog exemptions', db.exemptApplicationTables, catalog.exemptApplicationTables],
    ['catalog policies', db.policies, catalog.policies],
    ['catalog RLS enabled', db.rlsEnabled, catalog.rlsEnabled],
    ['catalog RLS forced', db.rlsForced, catalog.rlsForced],
    ['runtime role', db.runtimeRole, catalog.runtimeRole],
    ['runtime superuser', catalog.runtimeRoleSuperuser, false],
    ['runtime BYPASSRLS', catalog.runtimeRoleBypassesRls, false],
    ['runtime protected ownership', catalog.protectedTablesOwnedByRuntime, 0],
    ['runtime safe claim', db.runtimeRoleSafe, true],
  ];
  catalogPairs.forEach(([label, actual, expected]) => equal(label, actual, expected));
  const behavior = receiptResult(parsedReceipt ?? receipt, 'behavior');
  equal('behavior assertions', db.behavioralAssertions, behavior.tests);
  equal('behavior passed assertions', behavior.passedTests, behavior.tests);
  const regression = receiptResult(parsedReceipt ?? receipt, 'regression');
  equal('regression files', evidence.regression.testFiles, regression.files);
  equal('regression passed files', regression.passedFiles, regression.files);
  equal('regression tests', evidence.regression.tests, regression.tests);
  equal('regression passed tests', regression.passedTests, regression.tests);
  const supply = receiptResult(parsedReceipt ?? receipt, 'supplyChain');
  equal('production vulnerabilities', evidence.supplyChain.productionVulnerabilities, supply.productionVulnerabilities);
  equal('signed packages', evidence.supplyChain.signedPackages, supply.signedPackages);
  equal('attestations', evidence.supplyChain.attestations, supply.attestations);
  const drift = receiptResult(parsedReceipt ?? receipt, 'driftLifecycle');
  equal('artifact migrations', db.migrations, drift.migrations);
  equal('artifact composite tenant FKs', db.compositeTenantForeignKeys, drift.compositeTenantForeignKeys);
  equal('artifact Prisma-diff indexes', db.prismaDiffManagedIndexes, drift.prismaDiffManagedIndexes);

  const registry = snapshot.documentRegistry;
  equal('document registry schema', registry.schemaVersion, 2);
  equal('document registry tree', registry.testedTreeSha256, evidence.evidenceTree.sha256);
  equal('document registry status', registry.evidenceStatus, evidence.evidenceStatus);
  equal('document registry payload hash', registry.payloadSha256, sha256(stableStringify(withoutField(registry, 'payloadSha256'))));
  equal('document registry generator path', (registry.generator as JsonObject)?.path, DOCUMENT_REGISTRY_GENERATOR);
  equal('document registry generator hash', (registry.generator as JsonObject)?.sha256, sha256(readFileSync(resolve(snapshot.root, DOCUMENT_REGISTRY_GENERATOR))));
  const entries = registry.documents as Array<JsonObject>;
  equal('discovered document registry', entries.map(entry => entry.path).sort(), snapshot.discoveredDocuments);
  equal('current document registry', entries.filter(entry => entry.status === 'CURRENT').map(entry => entry.path).sort(), [...CURRENT_DOCUMENTS].sort());
  const marker = buildCurrentMarker(evidence);
  for (const entry of entries) {
    const path = String(entry.path);
    const content = snapshot.documents[path];
    if (typeof content !== 'string') { failures.push(`registered document missing: ${path}`); continue; }
    equal(`${path} content hash`, entry.contentSha256, sha256(content));
    if (entry.status === 'CURRENT') {
      equal(`${path} evidence binding`, entry.evidenceBinding, evidence.evidenceTree.sha256);
      if (!content.includes(marker)) failures.push(`${path} is missing the exact current marker`);
      failures.push(...semanticCurrentClaimFailures(path, content, evidence, CURRENT_DOCUMENTS.size));
    } else if (entry.status !== 'SUPERSEDED_FOR_RELEASE_EVIDENCE') {
      failures.push(`${path} has invalid release-evidence classification ${String(entry.status)}`);
    }
  }

  const matrix = snapshot.documents['docs/security/RLS_COVERAGE_MATRIX.md'] ?? '';
  equal('RLS matrix protected PASS rows', (matrix.match(/\| \*\*PASS\*\* \|/g) ?? []).length, db.protectedTables);
  if (matrix.includes('CRUD PENDING')) failures.push('RLS coverage matrix contains stale CRUD PENDING semantics');
  return failures;
}

export function buildReleaseEvidenceResult(evidence: Evidence, failures: string[]): ReleaseEvidenceVerificationResult {
  const integrity = failures.length === 0 ? 'PASS' : 'FAIL';
  const readiness = integrity === 'PASS' && evidence.evidenceStatus === 'CURRENT_VERIFIED'
    ? 'READY' : 'BLOCKED';
  const reasons = integrity === 'FAIL'
    ? ['INTEGRITY_VALIDATION_FAILED']
    : readiness === 'BLOCKED'
      ? [`EVIDENCE_STATUS_${evidence.evidenceStatus}`, 'CURRENT_TESTED_TREE_EVIDENCE_REQUIRED']
      : [];
  return {
    integrity, readiness, evidenceStatus: evidence.evidenceStatus,
    releaseScope: 'LOCAL_SYNTHETIC_CANDIDATE', failures, reasons,
  };
}

export function evaluateEvidenceSnapshot(snapshot: EvidenceSnapshot): ReleaseEvidenceVerificationResult {
  return buildReleaseEvidenceResult(snapshot.evidence, verifyEvidenceSnapshot(snapshot));
}

export function verifyCurrentReleaseEvidence(root?: string): ReleaseEvidenceVerificationResult {
  return evaluateEvidenceSnapshot(loadEvidenceSnapshot(root));
}

export function releaseEvidenceCommandExitCode(result: ReleaseEvidenceVerificationResult, mode: ReleaseEvidenceCommandMode): 0 | 1 {
  return mode === 'integrity'
    ? result.integrity === 'PASS' ? 0 : 1
    : result.integrity === 'PASS' && result.readiness === 'READY' && result.evidenceStatus === 'CURRENT_VERIFIED' ? 0 : 1;
}

function commandMode(): ReleaseEvidenceCommandMode {
  const value = process.argv.find(argument => argument.startsWith('--mode='))?.slice('--mode='.length);
  if (value === 'integrity' || value === 'release-ready') return value;
  throw new Error('Explicit --mode=integrity or --mode=release-ready is required');
}

function main(): void {
  const mode = commandMode();
  const result = verifyCurrentReleaseEvidence();
  const headline = mode === 'integrity'
    ? `RELEASE_EVIDENCE_INTEGRITY=${result.integrity}; RELEASE_READINESS=${result.readiness}; EVIDENCE_STATUS=${result.evidenceStatus}`
    : `RELEASE_GATE=${result.readiness}; RELEASE_EVIDENCE_INTEGRITY=${result.integrity}; EVIDENCE_STATUS=${result.evidenceStatus}`;
  const output = `${headline}\n${JSON.stringify(result, null, 2)}`;
  if (releaseEvidenceCommandExitCode(result, mode) === 0) console.log(output);
  else {
    console.error(output);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
