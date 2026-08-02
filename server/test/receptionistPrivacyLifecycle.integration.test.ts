import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fixtureDb as db } from './helpers/fixtureDb';
import {
  disclosureEvidenceHash,
  ingestCallArtifacts,
  purgeDueReceptionistArtifacts,
  recordRecordingConsent,
} from '../lib/receptionist/privacyLifecycle';
import { runWithWebhookTenantContext } from '../lib/tenantContext';
import { acquireReceptionistCallLifecycleLock } from '../lib/receptionist/callLifecycleLock';

function trustedWebhook<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
  return runWithWebhookTenantContext(tenantId, () => work(), 'webhook:test-retell-privacy');
}

async function tenant(label: string) {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: label, slug: `${label}-${id.slice(0, 8)}` } });
  return id;
}

describe('receptionist privacy lifecycle', () => {
  it('fails closed, preserves immutable evidence, honors holds, and never fabricates vendor deletion', async () => {
    const tenantA = await tenant('privacy-a');
    const tenantB = await tenant('privacy-b');
    const privacyOfficer = await db.user.create({ data: { tenantId: tenantA, role: 'ADMIN', active: true, email: `privacy-${tenantA}@test.invalid`, displayName: 'Privacy Officer' } });
    const refused = await db.receptionistCallLog.create({ data: { tenantId: tenantA, retellCallId: `refused-${randomUUID()}` } });
    await trustedWebhook(tenantA, () => recordRecordingConsent({
      tenantId: tenantA, callLogId: refused.id, decision: 'REFUSED',
      disclosureTextHash: disclosureEvidenceHash('versioned-disclosure'),
    }));
    expect(await trustedWebhook(tenantA, () => ingestCallArtifacts({ tenantId: tenantA, callLogId: refused.id, recordingUrl: 'https://artifact.test/audio', transcriptSummary: 'sensitive summary' })))
      .toMatchObject({ recordingStored: false, transcriptStored: false, reason: 'consent_not_granted' });
    expect(await db.receptionistCallLog.findUnique({ where: { id: refused.id } })).toMatchObject({ recordingUrl: null, transcriptSummary: null });

    const evidence = await db.receptionistRecordingConsentEvent.findFirstOrThrow({ where: { tenantId: tenantA, callLogId: refused.id } });
    await expect(db.receptionistRecordingConsentEvent.update({ where: { id: evidence.id }, data: { source: 'rewritten' } })).rejects.toThrow();
    await expect(db.receptionistRecordingConsentEvent.create({
      data: {
        tenantId: tenantB, callLogId: refused.id, decision: 'REFUSED', source: 'test',
        policyVersion: 'test', disclosureTextHash: disclosureEvidenceHash('test'),
        providerStorageSetting: 'basic_attributes_only', idempotencyKey: randomUUID(),
      },
    })).rejects.toThrow();

    const held = await db.receptionistCallLog.create({ data: { tenantId: tenantA, retellCallId: `held-${randomUUID()}` } });
    await trustedWebhook(tenantA, () => recordRecordingConsent({ tenantId: tenantA, callLogId: held.id, decision: 'GRANTED', disclosureTextHash: disclosureEvidenceHash('versioned-disclosure') }));
    await trustedWebhook(tenantA, () => ingestCallArtifacts({ tenantId: tenantA, callLogId: held.id, recordingUrl: 'https://artifact.test/held', transcriptSummary: 'held summary' }));
    const past = new Date(Date.now() - 60_000);
    await db.receptionistCallLog.update({ where: { id: held.id }, data: { recordingRetentionExpiresAt: past, transcriptRetentionExpiresAt: past } });
    const hold = await db.receptionistCallLegalHold.create({ data: { tenantId: tenantA, callLogId: held.id, reason: 'Litigation preservation', authority: 'privacy-officer', policyVersion: 'LEGAL-HOLD-1' } });
    expect((await trustedWebhook(tenantA, () => purgeDueReceptionistArtifacts({ now: new Date(), limit: 20 }))).localPurges).toBe(0);
    expect(await db.receptionistCallLog.findUnique({ where: { id: held.id } })).toMatchObject({ recordingUrl: 'https://artifact.test/held', transcriptSummary: 'held summary' });

    await db.receptionistCallLegalHold.update({ where: { id: hold.id }, data: { status: 'RELEASED', releasedAt: new Date(), releasedByUserId: privacyOfficer.id, releaseReason: 'Authority released hold' } });
    const purges = await Promise.all(Array.from({ length: 4 }, () => trustedWebhook(tenantA, () => purgeDueReceptionistArtifacts({ now: new Date(), limit: 20 }))));
    expect(purges.reduce((sum, row) => sum + row.localPurges, 0)).toBe(2);
    expect(purges.reduce((sum, row) => sum + row.vendorConfirmed, 0)).toBe(0);
    expect(await db.receptionistCallLog.findUnique({ where: { id: held.id } })).toMatchObject({ recordingUrl: null, transcriptSummary: null, vendorDeletionConfirmedAt: null });
    expect(await db.receptionistArtifactLifecycleEvent.count({ where: { callLogId: held.id, action: 'VENDOR_DELETE_FAILED' } })).toBe(2);
    expect(await db.receptionistArtifactLifecycleEvent.count({ where: { callLogId: held.id, action: 'VENDOR_DELETE_REQUESTED' } })).toBe(1);
    expect(await db.receptionistArtifactLifecycleEvent.count({ where: { callLogId: held.id, action: 'PURGED' } })).toBe(2);

    // Exact hold-vs-purge race: hold transaction owns the same lifecycle lock;
    // purge waits, then must re-read the committed hold and preserve artifacts.
    const raced = await db.receptionistCallLog.create({ data: {
      tenantId: tenantA, retellCallId: `hold-race-${randomUUID()}`, recordingUrl: 'https://artifact.test/race',
      transcriptSummary: 'race summary', recordingRetentionExpiresAt: past, transcriptRetentionExpiresAt: past,
    } });
    let locked!: () => void;
    const lockAcquired = new Promise<void>(resolve => { locked = resolve; });
    let release!: () => void;
    const mayCommit = new Promise<void>(resolve => { release = resolve; });
    const place = trustedWebhook(tenantA, () => db.$transaction(async tx => {
      await acquireReceptionistCallLifecycleLock(tx, { tenantId: tenantA, providerCallId: raced.retellCallId!, participant: 'legal_hold' });
      await tx.receptionistCallLegalHold.create({ data: { tenantId: tenantA, callLogId: raced.id, reason: 'Concurrent preservation request', authority: 'privacy-officer', policyVersion: 'LEGAL-HOLD-1' } });
      locked();
      await mayCommit;
    }));
    await lockAcquired;
    const racingPurge = trustedWebhook(tenantA, () => purgeDueReceptionistArtifacts({ now: new Date(), limit: 20 }));
    release();
    await Promise.all([place, racingPurge]);
    expect(await db.receptionistCallLog.findUniqueOrThrow({ where: { id: raced.id } })).toMatchObject({ recordingUrl: 'https://artifact.test/race', transcriptSummary: 'race summary' });
    expect(await db.receptionistArtifactLifecycleEvent.count({ where: { callLogId: raced.id, action: 'PURGED' } })).toBe(0);
  }, 60_000);
});
