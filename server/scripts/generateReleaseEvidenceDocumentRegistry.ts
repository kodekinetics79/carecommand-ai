import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DOCUMENT_REGISTRY_GENERATOR = 'server/scripts/generateReleaseEvidenceDocumentRegistry.ts';
export const RELEASE_VOCABULARY = /\b(current|authoritative|release|readiness|deployed|production)\b/i;
export const CURRENT_DOCUMENTS = new Set([
  'docs/ARCHITECTURE_ROADMAP.md',
  'docs/KNOWN_LIMITATIONS_REGISTER.md',
  'docs/P0_COMPLIANCE_CONTROL_MATRIX.md',
  'docs/PRODUCTION_READINESS.md',
  'docs/completion/CROSS_MODULE_CONTRACT_MATRIX.md',
  'docs/completion/MODULE_REGISTRY.md',
  'docs/completion/MODULE_RESULT_LOG.md',
  'docs/completion/modules/database-prisma-rls/FEATURE_INVENTORY.md',
  'docs/security/PRISMA_DRIFT_GUARD.md',
  'docs/security/RLS_BEHAVIORAL_EVIDENCE.md',
  'docs/security/RLS_COVERAGE_MATRIX.md',
  'docs/security/SECURITY_FINDINGS_LEDGER.md',
  'docs/security/TENANT_CONTEXT_ENTRY_POINTS.md',
  'docs/testing/FINDINGS_LEDGER.md',
  'docs/testing/RELEASE_READINESS_REPORT.md',
  'docs/testing/RLS_TEST_EXECUTION_EVIDENCE.md',
  'docs/testing/TEST_COVERAGE_MATRIX.md',
  'docs/testing/TEST_EXECUTION_EVIDENCE.md',
]);

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const stable = (value: unknown): string => Array.isArray(value)
  ? `[${value.map(stable).join(',')}]`
  : value && typeof value === 'object'
    ? `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`
    : JSON.stringify(value);

export function discoverReleaseDocuments(root: string): string[] {
  const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]);
  return walk(resolve(root, 'docs')).filter(path => path.endsWith('.md'))
    .filter(path => RELEASE_VOCABULARY.test(readFileSync(path, 'utf8')))
    .map(path => relative(root, path)).sort();
}

export function buildDocumentRegistry(root: string, testedTreeSha256: string, evidenceStatus: string): Record<string, unknown> {
  const generator = readFileSync(resolve(root, DOCUMENT_REGISTRY_GENERATOR));
  const documents = discoverReleaseDocuments(root).map(path => ({
    path,
    status: CURRENT_DOCUMENTS.has(path) ? 'CURRENT' : 'SUPERSEDED_FOR_RELEASE_EVIDENCE',
    asOf: '2026-07-31',
    evidenceBinding: CURRENT_DOCUMENTS.has(path) ? testedTreeSha256 : 'document-specific historical/reference content',
    reason: CURRENT_DOCUMENTS.has(path)
      ? 'Authoritative current release/compliance evidence; exact canonical marker required.'
      : 'Not authoritative for current release numbers or verdicts; defer to current-release-evidence.json.',
    contentSha256: sha256(readFileSync(resolve(root, path))),
  }));
  const payload = {
    schemaVersion: 2, testedTreeSha256, evidenceStatus,
    generator: { path: DOCUMENT_REGISTRY_GENERATOR, sha256: sha256(generator) },
    documents,
  };
  return { ...payload, payloadSha256: sha256(stable(payload)) };
}

function main(): void {
  const root = resolve(import.meta.dirname, '../..');
  const treeIndex = process.argv.indexOf('--tree');
  const statusIndex = process.argv.indexOf('--status');
  const outputIndex = process.argv.indexOf('--output');
  const manifest = JSON.parse(readFileSync(resolve(root, 'docs/testing/current-release-evidence.json'), 'utf8')) as {
    evidenceTree?: { sha256?: string }; evidenceStatus?: string;
  };
  const tree = treeIndex >= 0 ? process.argv[treeIndex + 1] : manifest.evidenceTree?.sha256;
  const status = statusIndex >= 0 ? process.argv[statusIndex + 1] : manifest.evidenceStatus;
  const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : 'docs/testing/release-evidence-document-registry.json';
  if (!tree || !status || !output || !/^[0-9a-f]{64}$/.test(tree)) {
    throw new Error('Usage: --tree <64-char tested-tree hash> --status <status> --output <path>');
  }
  writeFileSync(resolve(root, output), `${JSON.stringify(buildDocumentRegistry(root, tree, status), null, 2)}\n`, 'utf8');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
