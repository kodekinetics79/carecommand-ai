import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { RECEIPT_COMMANDS, RECEIPT_GENERATOR_PATH, RECEIPT_SCHEMA_VERSION, stableStringify } from './captureCurrentReleaseEvidence';
import { CURRENT_DOCUMENTS, DOCUMENT_REGISTRY_GENERATOR, discoverReleaseDocuments } from './generateReleaseEvidenceDocumentRegistry';

type JsonObject = Record<string, unknown>;

export type Evidence = {
  schemaVersion: number;
  evidenceDate: string;
  candidateLineage: {
    evidenceBaseCommit: string;
    state: string;
    tagAtCandidate: string | null;
    remotePushOrDeployment: boolean;
  };
  verdicts: {
    localEngineeringCandidate: string;
    supervisedSyntheticPilot: string;
    productionPhiOrUnattendedAutonomy: string;
  };
  database: Record<string, number | string | boolean>;
  regression: { testFiles: number; tests: number };
  supplyChain: { productionVulnerabilities: number; signedPackages: number; attestations: number };
  scope: { data: string; externalProviderTransactions: boolean; complianceCertification: boolean };
};

export type EvidenceSnapshot = {
  root: string;
  evidence: Evidence;
  receipt: JsonObject;
  documentRegistry: JsonObject;
  documents: Record<string, string>;
  discoveredDocuments: string[];
  structural: {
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
  git: { head: string; baseIsAncestor: boolean; tagsAtHead: string[]; remoteBranchesContainingHead: string[] };
};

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
    if (/^\s*tenantId\s+String\s+[^\n]*@db\.Uuid/m.test(body)) protectedModels.add(name);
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

function gitLines(root: string, args: string[]): string[] {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim().split('\n').map(value => value.trim()).filter(Boolean);
}

export function buildCurrentMarker(evidence: Evidence): string {
  const db = evidence.database;
  const summary = [
    `date=${evidence.evidenceDate}`,
    `lineage=${evidence.candidateLineage.evidenceBaseCommit}`,
    `state=${evidence.candidateLineage.state}`,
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
  const documentRegistry = readJson(resolve(root, registryPath));
  const registryDocuments = documentRegistry.documents as Array<{ path: string }>;
  const documents = Object.fromEntries(registryDocuments.map(item => [item.path, readFileSync(resolve(root, item.path), 'utf8')]));
  const schemaFacts = prismaFacts(readFileSync(resolve(root, 'prisma/schema.prisma'), 'utf8'));
  const integrity = integrityFacts(readFileSync(resolve(root, 'server/modules/platform/prismaDriftGuard.ts'), 'utf8'));
  const functionOnlyProtectedTables = functionOnlyCount(readFileSync(resolve(root, 'server/test/helpers/rlsBehaviorHarness.ts'), 'utf8'));
  const testFiles = walk(resolve(root, 'server')).filter(path => /\.test\.(ts|tsx)$/.test(path)).length;
  const head = gitLines(root, ['rev-parse', 'HEAD'])[0] ?? '';
  let baseIsAncestor = false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', evidence.candidateLineage.evidenceBaseCommit, 'HEAD'], { cwd: root });
    baseIsAncestor = true;
  } catch { /* recorded below */ }
  return {
    root, evidence, receipt, documentRegistry, documents,
    discoveredDocuments: discoverReleaseDocuments(root),
    structural: {
      migrations: readdirSync(resolve(root, 'prisma/migrations'), { withFileTypes: true }).filter(entry => entry.isDirectory()).length,
      applicationTables: schemaFacts.applicationTables,
      metadataTables: 1,
      protectedTables: schemaFacts.protectedTables,
      exemptApplicationTables: schemaFacts.applicationTables - schemaFacts.protectedTables,
      directBehavioralAdapters: schemaFacts.protectedTables - functionOnlyProtectedTables,
      functionOnlyProtectedTables,
      testFiles,
      ...integrity,
    },
    git: {
      head, baseIsAncestor,
      tagsAtHead: gitLines(root, ['tag', '--points-at', 'HEAD']),
      remoteBranchesContainingHead: gitLines(root, ['branch', '-r', '--contains', 'HEAD']),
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

export function verifyEvidenceSnapshot(snapshot: EvidenceSnapshot): string[] {
  const { evidence, structural, receipt } = snapshot;
  const db = evidence.database;
  const failures: string[] = [];
  const equal = (label: string, actual: unknown, expected: unknown) => {
    if (actual !== expected) failures.push(`${label}: ${String(actual)} != ${String(expected)}`);
  };

  equal('evidence schema', evidence.schemaVersion, 2);
  equal('evidence date', evidence.evidenceDate, '2026-07-31');
  equal('candidate state', evidence.candidateLineage.state, 'untagged_local_candidate');
  equal('candidate tag claim', evidence.candidateLineage.tagAtCandidate, null);
  equal('remote/deployment claim', evidence.candidateLineage.remotePushOrDeployment, false);
  if (!/^[0-9a-f]{40}$/.test(evidence.candidateLineage.evidenceBaseCommit)) failures.push('invalid evidence base commit');
  if (!snapshot.git.baseIsAncestor) failures.push('evidence base commit is not an ancestor of HEAD');
  if (snapshot.git.tagsAtHead.length) failures.push(`current HEAD has tags: ${snapshot.git.tagsAtHead.join(', ')}`);
  if (snapshot.git.remoteBranchesContainingHead.length) failures.push(`current HEAD is already contained by remote refs: ${snapshot.git.remoteBranchesContainingHead.join(', ')}`);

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
  equal('receipt base', receipt.evidenceBaseCommit, evidence.candidateLineage.evidenceBaseCommit);
  equal('receipt payload hash', receipt.payloadSha256, sha256(stableStringify(withoutField(receipt, 'payloadSha256'))));
  equal('receipt generator path', (receipt.generator as JsonObject)?.path, RECEIPT_GENERATOR_PATH);
  equal('receipt generator hash', (receipt.generator as JsonObject)?.sha256, sha256(readFileSync(resolve(snapshot.root, RECEIPT_GENERATOR_PATH))));
  equal('receipt commands', stableStringify(receipt.commands), stableStringify(RECEIPT_COMMANDS));
  for (const [key, digest] of Object.entries((receipt.rawOutputSha256 ?? {}) as JsonObject)) {
    if (!['catalog', 'behavior', 'regression', 'audit', 'signatures'].includes(key) || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      failures.push(`invalid raw-output receipt digest ${key}`);
    }
  }
  equal('raw-output receipt count', Object.keys((receipt.rawOutputSha256 ?? {}) as JsonObject).length, 5);

  const catalog = receiptResult(receipt, 'catalog');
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
  const behavior = receiptResult(receipt, 'behavior');
  equal('behavior assertions', db.behavioralAssertions, behavior.tests);
  equal('behavior passed assertions', behavior.passedTests, behavior.tests);
  equal('behavior files passed', behavior.passedFiles, behavior.files);
  const regression = receiptResult(receipt, 'regression');
  equal('regression files', evidence.regression.testFiles, regression.files);
  equal('regression passed files', regression.passedFiles, regression.files);
  equal('regression tests', evidence.regression.tests, regression.tests);
  equal('regression passed tests', regression.passedTests, regression.tests);
  const supply = receiptResult(receipt, 'supplyChain');
  equal('production vulnerabilities', evidence.supplyChain.productionVulnerabilities, supply.productionVulnerabilities);
  equal('signed packages', evidence.supplyChain.signedPackages, supply.signedPackages);
  equal('attestations', evidence.supplyChain.attestations, supply.attestations);
  const receiptGit = receiptResult(receipt, 'git');
  equal('base tags at capture', stableStringify(receiptGit.tagsAtBase), '[]');
  equal('base remote refs at capture', stableStringify(receiptGit.remoteBranchesContainingBase), '[]');

  equal('local verdict', evidence.verdicts.localEngineeringCandidate, 'CONDITIONAL_GO');
  equal('synthetic verdict', evidence.verdicts.supervisedSyntheticPilot, 'CONDITIONAL_GO');
  equal('production verdict', evidence.verdicts.productionPhiOrUnattendedAutonomy, 'NO_GO');
  equal('data scope', evidence.scope.data, 'synthetic_only');
  equal('external provider transaction scope', evidence.scope.externalProviderTransactions, false);
  equal('compliance certification scope', evidence.scope.complianceCertification, false);

  const registry = snapshot.documentRegistry;
  equal('document registry schema', registry.schemaVersion, 1);
  equal('document registry base', registry.evidenceBaseCommit, evidence.candidateLineage.evidenceBaseCommit);
  equal('document registry payload hash', registry.payloadSha256, sha256(stableStringify(withoutField(registry, 'payloadSha256'))));
  equal('document registry generator path', (registry.generator as JsonObject)?.path, DOCUMENT_REGISTRY_GENERATOR);
  equal('document registry generator hash', (registry.generator as JsonObject)?.sha256, sha256(readFileSync(resolve(snapshot.root, DOCUMENT_REGISTRY_GENERATOR))));
  const entries = registry.documents as Array<JsonObject>;
  equal('discovered document registry', stableStringify(entries.map(entry => entry.path).sort()), stableStringify(snapshot.discoveredDocuments));
  equal('current document registry', stableStringify(entries.filter(entry => entry.status === 'CURRENT').map(entry => entry.path).sort()), stableStringify([...CURRENT_DOCUMENTS].sort()));
  const marker = buildCurrentMarker(evidence);
  for (const entry of entries) {
    const path = String(entry.path);
    const content = snapshot.documents[path];
    if (typeof content !== 'string') { failures.push(`registered document missing: ${path}`); continue; }
    equal(`${path} content hash`, entry.contentSha256, sha256(content));
    if (entry.status === 'CURRENT') {
      if (!content.includes(marker)) failures.push(`${path} is missing the exact current marker`);
      const active = currentText(content);
      const stale = /\b(?:69[- ]migrations?|119 protected|962(?:\/962)?(?: assertions| RLS)?|522 policies|120 composite|149 managed indexes)\b/i.exec(active);
      if (stale) failures.push(`${path} contains an unarchived stale current claim: ${stale[0]}`);
    } else if (entry.status !== 'SUPERSEDED_FOR_RELEASE_EVIDENCE') {
      failures.push(`${path} has invalid release-evidence classification ${String(entry.status)}`);
    }
  }

  const matrix = snapshot.documents['docs/security/RLS_COVERAGE_MATRIX.md'] ?? '';
  equal('RLS matrix protected PASS rows', (matrix.match(/\| \*\*PASS\*\* \|/g) ?? []).length, db.protectedTables);
  if (matrix.includes('CRUD PENDING')) failures.push('RLS coverage matrix contains stale CRUD PENDING semantics');
  return failures;
}

export function verifyCurrentReleaseEvidence(root?: string): string[] {
  return verifyEvidenceSnapshot(loadEvidenceSnapshot(root));
}

function main(): void {
  const failures = verifyCurrentReleaseEvidence();
  if (failures.length) {
    console.error('Current release evidence verification FAILED:');
    failures.forEach(failure => console.error(`- ${failure}`));
    process.exitCode = 1;
  } else {
    console.log('Current release evidence verification PASS: derived facts, receipts, git lineage, and classified documents agree.');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
