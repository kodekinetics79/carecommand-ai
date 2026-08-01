import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { stableStringify } from '../scripts/captureCurrentReleaseEvidence';
import { computeTestedTree } from '../scripts/releaseEvidenceTree';
import {
  buildCurrentMarker,
  evaluateEvidenceSnapshot,
  loadEvidenceSnapshot,
  releaseEvidenceCommandExitCode,
  verifyEvidenceSnapshot,
  type Evidence,
  type EvidenceSnapshot,
} from '../scripts/verifyCurrentReleaseEvidence';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const baseline = loadEvidenceSnapshot();
const snapshot = () => structuredClone(baseline);

function refreshReceipt(value: EvidenceSnapshot): void {
  const payload = Object.fromEntries(Object.entries(value.receipt).filter(([key]) => key !== 'payloadSha256'));
  value.receipt.payloadSha256 = sha256(stableStringify(payload));
}

function refreshRegistry(value: EvidenceSnapshot): void {
  const registry = value.documentRegistry;
  const entries = registry.documents as Array<Record<string, unknown>>;
  for (const entry of entries) entry.contentSha256 = sha256(value.documents[String(entry.path)]);
  const payload = Object.fromEntries(Object.entries(registry).filter(([key]) => key !== 'payloadSha256'));
  registry.payloadSha256 = sha256(stableStringify(payload));
}

function coordinatedManifestEdit(value: EvidenceSnapshot, edit: (evidence: Evidence) => void): void {
  const oldMarker = buildCurrentMarker(value.evidence);
  edit(value.evidence);
  const newMarker = buildCurrentMarker(value.evidence);
  for (const [path, content] of Object.entries(value.documents)) value.documents[path] = content.replace(oldMarker, newMarker);
  refreshRegistry(value);
}

function expectFailure(value: EvidenceSnapshot, fragment: string): void {
  expect(verifyEvidenceSnapshot(value).join('\n')).toContain(fragment);
}

describe('current release evidence raw-artifact and tested-tree verification', () => {
  it('accepts the checked-in tamper-evident blocked state', () => {
    expect(baseline.evidence.evidenceStatus).toBe('REGENERATION_REQUIRED');
    expect(verifyEvidenceSnapshot(snapshot())).toEqual([]);
  });

  it('returns an unambiguous structured integrity-pass/readiness-blocked result', () => {
    expect(evaluateEvidenceSnapshot(snapshot())).toEqual(expect.objectContaining({
      integrity: 'PASS',
      readiness: 'BLOCKED',
      evidenceStatus: 'REGENERATION_REQUIRED',
      releaseScope: 'LOCAL_SYNTHETIC_CANDIDATE',
      failures: [],
      reasons: ['EVIDENCE_STATUS_REGENERATION_REQUIRED', 'CURRENT_TESTED_TREE_EVIDENCE_REQUIRED'],
    }));
  });

  it('allows the integrity command but fails the release-ready command for the checked-in blocked state', () => {
    const result = evaluateEvidenceSnapshot(snapshot());
    expect(releaseEvidenceCommandExitCode(result, 'integrity')).toBe(0);
    expect(releaseEvidenceCommandExitCode(result, 'release-ready')).toBe(1);
  });

  it('passes the release gate for a consistent CURRENT_VERIFIED tested-tree fixture', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.evidenceStatus = 'CURRENT_VERIFIED';
      evidence.currentTree = structuredClone(evidence.evidenceTree);
      evidence.verdicts.localEngineeringCandidate = 'CONDITIONAL_GO';
      evidence.verdicts.supervisedSyntheticPilot = 'CONDITIONAL_GO';
    });
    value.structural.currentTestedTree = structuredClone(value.evidence.evidenceTree);
    value.documentRegistry.evidenceStatus = 'CURRENT_VERIFIED';
    for (const entry of value.documentRegistry.documents as Array<Record<string, unknown>>) {
      if (entry.status === 'CURRENT') entry.evidenceBinding = value.evidence.evidenceTree.sha256;
    }
    refreshRegistry(value);
    const result = evaluateEvidenceSnapshot(value);
    expect(result).toMatchObject({ integrity: 'PASS', readiness: 'READY', evidenceStatus: 'CURRENT_VERIFIED', reasons: [] });
    expect(releaseEvidenceCommandExitCode(result, 'release-ready')).toBe(0);
  });

  it('rejects coordinated manifest + receipt + marker + registry fabrication while raw artifacts remain unchanged', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.database.policies = 548;
      evidence.regression.tests = 9_999;
      evidence.supplyChain.signedPackages = 9_999;
    });
    const results = value.receipt.results as Record<string, Record<string, unknown>>;
    results.catalog!.policies = 548;
    results.regression!.tests = 9_999;
    results.regression!.passedTests = 9_999;
    results.supplyChain!.signedPackages = 9_999;
    refreshReceipt(value);
    expectFailure(value, 'receipt re-derived from raw artifacts');
    expectFailure(value, 'catalog policies');
    expectFailure(value, 'regression tests');
  });

  it('rejects raw artifact byte tampering even when JSON semantics are unchanged', () => {
    const value = snapshot();
    value.rawArtifacts.regression += '\n';
    expectFailure(value, 'receipt re-derived from raw artifacts');
  });

  it('rejects a source/test tree mutation independently of manifest and receipt claims', () => {
    const value = snapshot();
    value.structural.currentTestedTree.sha256 = 'a'.repeat(64);
    expectFailure(value, 'current tree manifest');
  });

  it('hashes source/test/package content while excluding only generated evidence artifacts', () => {
    const root = mkdtempSync(join(tmpdir(), 'release-tree-test-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: root });
      mkdirSync(join(root, 'server/test'), { recursive: true });
      mkdirSync(join(root, 'docs/testing/evidence-artifacts'), { recursive: true });
      writeFileSync(join(root, 'server/app.ts'), 'export const value = 1;\n');
      writeFileSync(join(root, 'server/test/app.test.ts'), 'test("one", () => {});\n');
      writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
      writeFileSync(join(root, 'docs/testing/current-release-evidence.json'), '{"generated":1}\n');
      writeFileSync(join(root, 'docs/testing/evidence-artifacts/raw.json'), '{"generated":1}\n');
      const initial = computeTestedTree(root);
      writeFileSync(join(root, 'server/test/app.test.ts'), 'test("two", () => {});\n');
      const sourceChanged = computeTestedTree(root);
      expect(sourceChanged.sha256).not.toBe(initial.sha256);
      writeFileSync(join(root, 'docs/testing/current-release-evidence.json'), '{"generated":2}\n');
      writeFileSync(join(root, 'docs/testing/evidence-artifacts/raw.json'), '{"generated":2}\n');
      expect(computeTestedTree(root)).toEqual(sourceChanged);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects coordinated current-tree claims when the raw execution context remains bound to the prior tree', () => {
    const value = snapshot();
    value.evidence.evidenceStatus = 'CURRENT_VERIFIED';
    value.evidence.evidenceTree = structuredClone(value.structural.currentTestedTree);
    value.evidence.verdicts.localEngineeringCandidate = 'CONDITIONAL_GO';
    value.evidence.verdicts.supervisedSyntheticPilot = 'CONDITIONAL_GO';
    value.receipt.testedTree = structuredClone(value.structural.currentTestedTree);
    (value.receipt.provenance as Record<string, unknown>).independentAttestation = false;
    const registry = value.documentRegistry;
    registry.testedTreeSha256 = value.structural.currentTestedTree.sha256;
    registry.evidenceStatus = 'CURRENT_VERIFIED';
    for (const entry of registry.documents as Array<Record<string, unknown>>) {
      if (entry.status === 'CURRENT') entry.evidenceBinding = value.structural.currentTestedTree.sha256;
    }
    coordinatedManifestEdit(value, () => undefined);
    refreshReceipt(value);
    expectFailure(value, 'receipt re-derived from raw artifacts');
  });

  it('rejects coordinated application/protected/exemption edits using source-derived facts', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.database.applicationTables = 140;
      evidence.database.protectedTables = 132;
      evidence.database.exemptApplicationTables = 8;
    });
    expectFailure(value, 'application tables');
    expectFailure(value, 'protected tables');
  });

  it('rejects adapter/function/FK/index/file edits using current-tree structural facts', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.database.directBehavioralAdapters = 129;
      evidence.database.functionOnlyProtectedTables = 2;
      evidence.database.compositeTenantForeignKeys = 124;
      evidence.database.managedIndexes = 155;
      evidence.regression.testFiles = 119;
    });
    expectFailure(value, 'direct behavioral adapters');
    expectFailure(value, 'composite tenant FKs');
    expectFailure(value, 'managed indexes');
    expectFailure(value, 'test files');
  });

  it('rejects receipt generator, version, command, environment, payload, and provenance tampering', () => {
    const value = snapshot();
    value.receipt.schemaVersion = 99;
    (value.receipt.generator as Record<string, unknown>).version = 'forged';
    value.receipt.commands = { regression: ['echo', 'pass'] };
    value.receipt.environmentSchema = {};
    value.receipt.provenance = { kind: 'independent_signature', independentAttestation: true };
    expectFailure(value, 'receipt schema');
    expectFailure(value, 'receipt generator version');
    expectFailure(value, 'receipt commands');
    expectFailure(value, 'receipt environment schema');
    expectFailure(value, 'receipt provenance');
  });

  it('requires the release-blocked verdict while evidence regeneration is pending', () => {
    const value = snapshot();
    value.evidence.verdicts.localEngineeringCandidate = 'CONDITIONAL_GO';
    value.evidence.verdicts.supervisedSyntheticPilot = 'CONDITIONAL_GO';
    value.evidence.scope.deploymentPerformed = true;
    value.evidence.provenance.independentAttestation = true;
    expectFailure(value, 'blocked local verdict');
    expectFailure(value, 'deployment operational statement');
    expectFailure(value, 'independent attestation claim');
  });

  it('rejects a current document omitted from the exact marker even with a coordinated registry hash', () => {
    const value = snapshot();
    const path = 'docs/KNOWN_LIMITATIONS_REGISTER.md';
    value.documents[path] = value.documents[path].replace(buildCurrentMarker(value.evidence), '<!-- marker removed -->');
    refreshRegistry(value);
    expectFailure(value, 'is missing the exact current marker');
  });

  it('semantically rejects stale current prose beyond a short denylist', () => {
    const value = snapshot();
    const path = 'docs/testing/RELEASE_READINESS_REPORT.md';
    value.documents[path] += '\nThe full repository regression currently passes 118 files and 2,154/2,154 tests.\n';
    refreshRegistry(value);
    expectFailure(value, 'current regression tests claim 2154 != 2165');
  });

  it('rejects a Git hash presented as current evidence identity', () => {
    const value = snapshot();
    const path = 'docs/PRODUCTION_READINESS.md';
    value.documents[path] += '\nCurrent evidence parent is `843d083bab302447f7d0bad5bb9374276a917edb`.\n';
    refreshRegistry(value);
    expectFailure(value, 'current Git-hash claim');
  });

  it('rejects newly discovered release documentation missing classification metadata', () => {
    const value = snapshot();
    value.discoveredDocuments.push('docs/UNCLASSIFIED_RELEASE.md');
    value.discoveredDocuments.sort();
    expectFailure(value, 'discovered document registry');
  });

  it('allows explicitly enclosed hash-bound historical evidence', () => {
    const value = snapshot();
    expect(value.documents['docs/completion/MODULE_REGISTRY.md']).toContain('ARCHIVED_EVIDENCE_BEGIN');
    expect(verifyEvidenceSnapshot(value)).toEqual([]);
  });
});
