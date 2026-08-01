import { execFileSync } from 'node:child_process';
import {
  canonicalJson,
  readReceptionistBackendRehearsalReceipt,
  sha256,
  type ReceptionistBackendRehearsalReceipt,
} from './receptionistBackendControlRehearsalReceipt';
import { RECEPTIONIST_BACKEND_CONTROL_REHEARSAL_SCENARIO } from './receptionistBackendControlRehearsalSpec';
import {
  assertEvidenceManifestMatchesReceipt,
  evidenceBindingKeySha256,
  readReceptionistBackendRehearsalEvidenceManifest,
} from './receptionistBackendControlRehearsalEvidence';
import {
  assertExactReceptionistBackendRehearsalPath,
  expectedReceptionistBackendRehearsalPaths,
} from './receptionistBackendControlRehearsalPaths';

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

export type ReceptionistBackendRehearsalSourceBindings = Pick<
  ReceptionistBackendRehearsalReceipt['source'],
  'gitCommit' | 'gitTree' | 'scenarioInputSha256' | 'runNonceSha256'
>;

export function assertReceptionistBackendControlRehearsalSourceBindings(
  receipt: ReceptionistBackendRehearsalReceipt,
  expected: ReceptionistBackendRehearsalSourceBindings,
): void {
  for (const key of ['gitCommit', 'gitTree', 'scenarioInputSha256', 'runNonceSha256'] as const) {
    if (receipt.source[key] !== expected[key]) {
      throw new Error(`Receipt source binding mismatch: ${key}`);
    }
  }
}

export async function verifyReceptionistBackendControlRehearsalReceipt(
  path: string,
  manifestPath: string,
  expectedRunNonce: string,
  repositoryRoot: string,
): Promise<ReceptionistBackendRehearsalReceipt> {
  if (git(['status', '--porcelain=v1', '--untracked-files=all'])) {
    throw new Error('Cannot verify backend control rehearsal receipt from a dirty worktree');
  }
  const fixedPaths = expectedReceptionistBackendRehearsalPaths(repositoryRoot);
  assertExactReceptionistBackendRehearsalPath(path, fixedPaths.receipt, 'Rehearsal receipt');
  assertExactReceptionistBackendRehearsalPath(manifestPath, fixedPaths.manifest, 'Rehearsal evidence manifest');
  const receipt = await readReceptionistBackendRehearsalReceipt(path);
  const manifest = await readReceptionistBackendRehearsalEvidenceManifest(manifestPath);
  const expected: ReceptionistBackendRehearsalSourceBindings = {
    gitCommit: git(['rev-parse', 'HEAD']),
    gitTree: git(['rev-parse', 'HEAD^{tree}']),
    scenarioInputSha256: sha256(canonicalJson(RECEPTIONIST_BACKEND_CONTROL_REHEARSAL_SCENARIO)),
    runNonceSha256: sha256(expectedRunNonce),
  };
  assertReceptionistBackendControlRehearsalSourceBindings(receipt, expected);
  assertReceptionistBackendControlRehearsalSourceBindings({ ...receipt, source: {
    ...receipt.source,
    gitCommit: manifest.source.gitCommit,
    gitTree: manifest.source.gitTree,
    scenarioInputSha256: manifest.source.scenarioInputSha256,
    runNonceSha256: manifest.source.runNonceSha256,
  } }, expected);
  if (manifest.source.evidenceBindingKeySha256 !== evidenceBindingKeySha256(expectedRunNonce)) {
    throw new Error('Evidence manifest is not keyed to the current run nonce');
  }
  assertEvidenceManifestMatchesReceipt(manifest, receipt);
  if (receipt.autonomousPilotReady !== false || receipt.journeyResults.providerVoiceRuntime !== 'EXTERNAL_BLOCKED') {
    throw new Error('Backend rehearsal receipt must never claim autonomous voice pilot readiness');
  }
  return receipt;
}
