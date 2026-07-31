import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { stableStringify } from '../scripts/captureCurrentReleaseEvidence';
import {
  buildCurrentMarker,
  loadEvidenceSnapshot,
  verifyEvidenceSnapshot,
  type Evidence,
  type EvidenceSnapshot,
} from '../scripts/verifyCurrentReleaseEvidence';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const snapshot = () => structuredClone(loadEvidenceSnapshot());

function refreshRegistry(snapshotValue: EvidenceSnapshot): void {
  const registry = snapshotValue.documentRegistry;
  const entries = registry.documents as Array<Record<string, unknown>>;
  for (const entry of entries) entry.contentSha256 = sha256(snapshotValue.documents[String(entry.path)]);
  const payload = Object.fromEntries(Object.entries(registry).filter(([key]) => key !== 'payloadSha256'));
  registry.payloadSha256 = sha256(stableStringify(payload));
}

function coordinatedManifestEdit(snapshotValue: EvidenceSnapshot, edit: (evidence: Evidence) => void): void {
  const oldMarker = buildCurrentMarker(snapshotValue.evidence);
  edit(snapshotValue.evidence);
  const newMarker = buildCurrentMarker(snapshotValue.evidence);
  for (const [path, content] of Object.entries(snapshotValue.documents)) {
    snapshotValue.documents[path] = content.replace(oldMarker, newMarker);
  }
  refreshRegistry(snapshotValue);
}

function expectFailure(snapshotValue: EvidenceSnapshot, fragment: string): void {
  expect(verifyEvidenceSnapshot(snapshotValue).join('\n')).toContain(fragment);
}

describe('current release evidence independent verification', () => {
  it('accepts the checked-in derived facts, receipts, lineage, and document registry', () => {
    expect(verifyEvidenceSnapshot(snapshot())).toEqual([]);
  });

  it('rejects coordinated application/protected/exemption table edits using schema-derived facts', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.database.applicationTables = 140;
      evidence.database.protectedTables = 132;
      evidence.database.exemptApplicationTables = 8;
    });
    expectFailure(value, 'application tables');
    expectFailure(value, 'protected tables');
  });

  it('rejects coordinated RLS/policy/runtime posture edits using the catalog receipt', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.database.rlsEnabled = 132;
      evidence.database.rlsForced = 132;
      evidence.database.policies = 548;
      evidence.database.runtimeRole = 'schema_owner';
      evidence.database.runtimeRoleSafe = false;
    });
    expectFailure(value, 'catalog policies');
    expectFailure(value, 'runtime role');
  });

  it('rejects coordinated adapter/function/assertion edits using source facts and behavioral receipt', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.database.directBehavioralAdapters = 129;
      evidence.database.functionOnlyProtectedTables = 2;
      evidence.database.behavioralAssertions = 1053;
    });
    expectFailure(value, 'direct behavioral adapters');
    expectFailure(value, 'behavior assertions');
  });

  it('rejects coordinated regression file/test edits using filesystem facts and execution receipt', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.regression.testFiles += 1;
      evidence.regression.tests += 1;
    });
    expectFailure(value, 'test files');
    expectFailure(value, 'regression tests');
  });

  it('rejects coordinated vulnerability/signature/attestation edits using supply-chain receipts', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.supplyChain.productionVulnerabilities = 1;
      evidence.supplyChain.signedPackages = 625;
      evidence.supplyChain.attestations = 210;
    });
    expectFailure(value, 'production vulnerabilities');
    expectFailure(value, 'signed packages');
    expectFailure(value, 'attestations');
  });

  it('rejects lineage, tag, remote-state, verdict, and scope mutations', () => {
    const value = snapshot();
    coordinatedManifestEdit(value, evidence => {
      evidence.candidateLineage.evidenceBaseCommit = '0'.repeat(40);
      evidence.candidateLineage.tagAtCandidate = 'rc/fake';
      evidence.candidateLineage.remotePushOrDeployment = true;
      evidence.verdicts.productionPhiOrUnattendedAutonomy = 'GO';
      evidence.scope.data = 'real_phi';
      evidence.scope.externalProviderTransactions = true;
      evidence.scope.complianceCertification = true;
    });
    value.git.baseIsAncestor = false;
    expectFailure(value, 'evidence base commit is not an ancestor');
    expectFailure(value, 'production verdict');
    expectFailure(value, 'data scope');
  });

  it('rejects receipt payload, generator, command, schema, base, and raw-digest tampering', () => {
    const value = snapshot();
    value.receipt.schemaVersion = 2;
    value.receipt.evidenceBaseCommit = 'f'.repeat(40);
    (value.receipt.generator as Record<string, unknown>).sha256 = '0'.repeat(64);
    value.receipt.commands = { regression: 'echo pass' };
    value.receipt.rawOutputSha256 = { regression: 'not-a-digest' };
    expectFailure(value, 'receipt schema');
    expectFailure(value, 'receipt payload hash');
    expectFailure(value, 'receipt generator hash');
    expectFailure(value, 'receipt commands');
    expectFailure(value, 'invalid raw-output receipt digest');
  });

  it('rejects a current document omitted from the exact marker even if its registry hash is coordinated', () => {
    const value = snapshot();
    const path = 'docs/KNOWN_LIMITATIONS_REGISTER.md';
    value.documents[path] = value.documents[path].replace(buildCurrentMarker(value.evidence), '<!-- marker removed -->');
    refreshRegistry(value);
    expectFailure(value, 'is missing the exact current marker');
  });

  it('rejects an unarchived stale contradiction even when the document hash is coordinated', () => {
    const value = snapshot();
    const path = 'docs/ARCHITECTURE_ROADMAP.md';
    value.documents[path] += '\nCurrent release has 69 migrations.\n';
    refreshRegistry(value);
    expectFailure(value, 'contains an unarchived stale current claim');
  });

  it('rejects newly discovered release-language documentation missing classification metadata', () => {
    const value = snapshot();
    value.discoveredDocuments.push('docs/UNCLASSIFIED_RELEASE.md');
    value.discoveredDocuments.sort();
    expectFailure(value, 'discovered document registry');
  });

  it('allows explicitly enclosed hash-bound historical evidence without treating it as current', () => {
    const value = snapshot();
    const path = 'docs/completion/MODULE_REGISTRY.md';
    expect(value.documents[path]).toContain('ARCHIVED_EVIDENCE_BEGIN');
    expect(value.documents[path]).toContain('69-migration/119-table baseline');
    expect(verifyEvidenceSnapshot(value)).toEqual([]);
  });
});
