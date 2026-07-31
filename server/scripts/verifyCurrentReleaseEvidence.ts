import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Evidence = {
  schemaVersion: number;
  evidenceDate: string;
  candidateLineage: {
    evidenceParentCommit: string;
    state: string;
    tagAtCandidate: string | null;
    remotePushOrDeployment: boolean;
  };
  verdicts: Record<string, string>;
  database: Record<string, number | string | boolean>;
  regression: { testFiles: number; tests: number };
  supplyChain: { productionVulnerabilities: number; signedPackages: number; attestations: number };
  scope: Record<string, string | boolean>;
};

const root = resolve(import.meta.dirname, '../..');
const manifestPath = resolve(root, 'docs/testing/current-release-evidence.json');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

export const CURRENT_EVIDENCE_DOCUMENTS = [
  'docs/testing/RELEASE_READINESS_REPORT.md',
  'docs/testing/TEST_EXECUTION_EVIDENCE.md',
  'docs/testing/RLS_TEST_EXECUTION_EVIDENCE.md',
  'docs/PRODUCTION_READINESS.md',
  'docs/security/RLS_BEHAVIORAL_EVIDENCE.md',
  'docs/P0_COMPLIANCE_CONTROL_MATRIX.md',
  'docs/completion/MODULE_RESULT_LOG.md',
  'docs/completion/modules/database-prisma-rls/FEATURE_INVENTORY.md',
  'docs/completion/CROSS_MODULE_CONTRACT_MATRIX.md',
  'docs/testing/TEST_COVERAGE_MATRIX.md',
  'docs/testing/FINDINGS_LEDGER.md',
  'docs/security/SECURITY_FINDINGS_LEDGER.md',
  'docs/security/RLS_COVERAGE_MATRIX.md',
] as const;

export function verifyCurrentReleaseEvidence(): string[] {
  const evidence = JSON.parse(readFileSync(manifestPath, 'utf8')) as Evidence;
  const failures: string[] = [];
  const db = evidence.database;
  const expectedSummary = [
    `date=${evidence.evidenceDate}`,
    `lineage=${evidence.candidateLineage.evidenceParentCommit}`,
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
  const marker = `<!-- CURRENT_RELEASE_EVIDENCE ${expectedSummary} -->`;

  if (evidence.schemaVersion !== 1) failures.push('unsupported evidence schemaVersion');
  if (!/^[0-9a-f]{40}$/.test(evidence.candidateLineage.evidenceParentCommit)) failures.push('invalid evidence parent commit');
  if (evidence.candidateLineage.state !== 'untagged_local_candidate') failures.push('candidate state must remain untagged_local_candidate');
  if (evidence.candidateLineage.tagAtCandidate !== null) failures.push('current candidate must not claim a tag');
  if (evidence.candidateLineage.remotePushOrDeployment !== false) failures.push('current evidence must not claim push/deployment');
  if (evidence.verdicts.productionPhiOrUnattendedAutonomy !== 'NO_GO') failures.push('production PHI/unattended autonomy must remain NO_GO');
  if (evidence.scope.complianceCertification !== false) failures.push('engineering evidence cannot claim compliance certification');

  const migrationCount = readdirSync(resolve(root, 'prisma/migrations'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).length;
  if (migrationCount !== db.migrations) failures.push(`migration count ${migrationCount} != manifest ${db.migrations}`);

  const driftSource = read('server/modules/platform/prismaDriftGuard.ts');
  const sourceFacts: Array<[string, number]> = [
    ['compositeForeignKeys', Number(db.compositeTenantForeignKeys)],
    ['totalManagedIndexes', Number(db.managedIndexes)],
    ['prismaDiffManagedIndexes', Number(db.prismaDiffManagedIndexes)],
  ];
  for (const [name, value] of sourceFacts) {
    if (!new RegExp(`\\b${name}:\\s*${value}\\b`).test(driftSource)) failures.push(`${name} does not match repository manifest`);
  }

  for (const path of CURRENT_EVIDENCE_DOCUMENTS) {
    const content = read(path);
    if (!content.includes(marker)) failures.push(`${path} is missing the canonical current-evidence marker`);
  }

  const matrix = read('docs/security/RLS_COVERAGE_MATRIX.md');
  if ((matrix.match(/\| \*\*PASS\*\* \|/g) ?? []).length !== Number(db.protectedTables)) {
    failures.push('RLS coverage matrix does not mark every protected table PASS');
  }
  if (matrix.includes('CRUD PENDING')) failures.push('RLS coverage matrix contains stale CRUD PENDING semantics');

  return failures;
}

function main(): void {
  const failures = verifyCurrentReleaseEvidence();
  if (failures.length > 0) {
    console.error('Current release evidence verification FAILED:');
    failures.forEach(failure => console.error(`- ${failure}`));
    process.exitCode = 1;
    return;
  }
  console.log('Current release evidence verification PASS: manifest, structural facts, and authoritative documents agree.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
