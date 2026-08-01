import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const TESTED_TREE_ALGORITHM = 'sha256:path-nul-size-nul-content-nul:v1';

const GENERATED_EVIDENCE = new Set([
  'docs/testing/current-release-evidence.json',
  'docs/testing/current-release-evidence-receipt.json',
  'docs/testing/release-evidence-document-registry.json',
]);

export function isGeneratedEvidenceArtifact(path: string): boolean {
  return GENERATED_EVIDENCE.has(path) || path.startsWith('docs/testing/evidence-artifacts/');
}

function lines(value: string): string[] {
  return value.split('\n').map(item => item.trim()).filter(Boolean);
}

function trackedPaths(root: string, ref?: string): string[] {
  const args = ref
    ? ['ls-tree', '-r', '--name-only', ref]
    : ['ls-files', '--cached', '--others', '--exclude-standard'];
  return lines(execFileSync('git', args, { cwd: root, encoding: 'utf8' }))
    .filter(path => !isGeneratedEvidenceArtifact(path))
    .sort((a, b) => a.localeCompare(b));
}

function content(root: string, path: string, ref?: string): Buffer {
  return ref
    ? execFileSync('git', ['show', `${ref}:${path}`], { cwd: root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
    : readFileSync(resolve(root, path));
}

export type TestedTree = {
  algorithm: typeof TESTED_TREE_ALGORITHM;
  sha256: string;
  fileCount: number;
};

export function computeTestedTree(root: string, ref?: string): TestedTree {
  const hash = createHash('sha256');
  const paths = trackedPaths(root, ref);
  for (const path of paths) {
    const bytes = content(root, path, ref);
    hash.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes).update('\0');
  }
  return { algorithm: TESTED_TREE_ALGORITHM, sha256: hash.digest('hex'), fileCount: paths.length };
}
