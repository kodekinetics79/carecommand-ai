import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertReceptionistBackendRehearsalReceipt,
  BACKEND_REHEARSAL_CONTROLS,
  BACKEND_REHEARSAL_COVERAGE,
  buildReceptionistBackendRehearsalReceipt,
  canonicalJson,
  EXTERNAL_BLOCKED_VOICE_CAPABILITIES,
  readReceptionistBackendRehearsalReceipt,
  RECEPTIONIST_BACKEND_REHEARSAL_SCHEMA,
  RECEPTIONIST_BACKEND_REHEARSAL_VERSION,
  REDACTED_EVIDENCE_CLASSES,
  writeReceptionistBackendRehearsalReceipt,
  type ReceptionistBackendRehearsalPayload,
} from '../scripts/receptionistBackendControlRehearsalReceipt';
import { assertReceptionistBackendControlRehearsalSourceBindings } from '../scripts/verifyReceptionistBackendControlRehearsalReceipt';

const temporaryDirectories: string[] = [];

function payload(): ReceptionistBackendRehearsalPayload {
  const digest = (character: string) => character.repeat(64);
  return {
    schema: RECEPTIONIST_BACKEND_REHEARSAL_SCHEMA,
    scenarioVersion: RECEPTIONIST_BACKEND_REHEARSAL_VERSION,
    rehearsalKind: 'SYNTHETIC_BACKEND_RECEPTIONIST_CONTROL_REHEARSAL',
    mode: {
      provider: 'MOCKED_PROVIDER_SEAM', data: 'SYNTHETIC_ONLY',
      network: 'EXTERNAL_BLOCKED_LOOPBACK_DATABASE_ONLY', externalWrites: false,
    },
    source: {
      gitCommit: '1'.repeat(40), gitTree: '2'.repeat(40), scenarioInputSha256: digest('3'),
      runNonceSha256: digest('4'), evidenceBindingSaltSha256: digest('5'),
    },
    verdict: 'BACKEND_CONTROL_REHEARSAL_PASSED',
    autonomousPilotReady: false,
    checksumMeaning: 'INTEGRITY_CHECKSUM_NOT_INDEPENDENT_ATTESTATION',
    externalBlockedCapabilities: [...EXTERNAL_BLOCKED_VOICE_CAPABILITIES],
    journeyResults: {
      inboundBackendControls: 'PASSED', outboundBackendControls: 'PASSED', providerVoiceRuntime: 'EXTERNAL_BLOCKED',
    },
    evidenceCounts: {
      callLogs: 2, canonicalAppointments: 1, bookingRequests: 1, recordingConsentEvents: 1,
      voiceConsentEvents: 1, providerIntents: 1, providerSubmissions: 1, callbackClaims: 2,
      auditEvents: 3, businessEvents: 3, staffTasks: 1, operationalSignals: 1,
      usageRecords: 2, suppressionRecords: 1,
    },
    evidenceBindings: {
      callLogsSha256: digest('a'), canonicalAppointmentsSha256: digest('b'), bookingRequestsSha256: digest('c'),
      recordingConsentEventsSha256: digest('d'), voiceConsentEventsSha256: digest('e'), providerIntentsSha256: digest('f'),
      providerSubmissionsSha256: digest('1'), callbackClaimsSha256: digest('2'), auditEventsSha256: digest('3'),
      businessEventsSha256: digest('4'), staffTasksSha256: digest('5'), operationalSignalsSha256: digest('6'),
      usageRecordsSha256: digest('7'), suppressionRecordsSha256: digest('8'),
    },
    safetyControls: [...BACKEND_REHEARSAL_CONTROLS],
    coverage: [...BACKEND_REHEARSAL_COVERAGE],
    redaction: {
      status: 'PASSED', omittedClasses: [...REDACTED_EVIDENCE_CLASSES],
      adversarialNotePersistence: 'DATABASE_ONLY_NOT_RECEIPT',
    },
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('synthetic backend receptionist control rehearsal receipt', () => {
  it('uses canonical ordering and validates a strict integrity checksum', () => {
    expect(canonicalJson({ z: 1, a: { y: 2, b: 3 } })).toBe('{"a":{"b":3,"y":2},"z":1}');
    expect(() => assertReceptionistBackendRehearsalReceipt(buildReceptionistBackendRehearsalReceipt(payload()))).not.toThrow();
  });

  it('rejects post-hash changes, unknown free-text fields, and autonomous readiness claims', () => {
    const receipt = buildReceptionistBackendRehearsalReceipt(payload());
    receipt.evidenceCounts.callLogs += 1;
    expect(() => assertReceptionistBackendRehearsalReceipt(receipt)).toThrow('integrity hash mismatch');

    expect(() => buildReceptionistBackendRehearsalReceipt({ ...payload(), freeText: 'unallowlisted' } as never)).toThrow();
    expect(() => buildReceptionistBackendRehearsalReceipt({ ...payload(), autonomousPilotReady: true } as never)).toThrow();
    expect(() => buildReceptionistBackendRehearsalReceipt({
      ...payload(), externalBlockedCapabilities: EXTERNAL_BLOCKED_VOICE_CAPABILITIES.slice(1),
    } as never)).toThrow();
  });

  it('rejects stale or substituted source bindings independently of receipt integrity', () => {
    const receipt = buildReceptionistBackendRehearsalReceipt(payload());
    expect(() => assertReceptionistBackendControlRehearsalSourceBindings(receipt, receipt.source)).not.toThrow();
    for (const key of ['gitCommit', 'gitTree', 'scenarioInputSha256', 'runNonceSha256'] as const) {
      expect(() => assertReceptionistBackendControlRehearsalSourceBindings(receipt, {
        ...receipt.source,
        [key]: key.startsWith('git') ? '9'.repeat(40) : '9'.repeat(64),
      })).toThrow(`Receipt source binding mismatch: ${key}`);
    }
  });

  it('atomically replaces a stale receipt and enforces owner-only file mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'receptionist-backend-rehearsal-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'receipt.json');
    const first = buildReceptionistBackendRehearsalReceipt(payload());
    await writeReceptionistBackendRehearsalReceipt(path, first);
    const second = buildReceptionistBackendRehearsalReceipt({ ...payload(), source: { ...payload().source, runNonceSha256: '9'.repeat(64) } });
    await writeReceptionistBackendRehearsalReceipt(path, second);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(['receipt.json']);
    expect((await readReceptionistBackendRehearsalReceipt(path)).source.runNonceSha256).toBe('9'.repeat(64));
  });
});
