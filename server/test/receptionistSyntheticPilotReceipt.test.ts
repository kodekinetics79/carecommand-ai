import { describe, expect, it } from 'vitest';
import {
  assertSyntheticReceptionistReceipt,
  buildSyntheticReceptionistReceipt,
  canonicalJson,
  SYNTHETIC_RECEPTIONIST_RECEIPT_SCHEMA,
  type SyntheticReceptionistReceiptPayload,
} from '../scripts/receptionistSyntheticPilotReceipt';

function payload(): SyntheticReceptionistReceiptPayload {
  return {
    schema: SYNTHETIC_RECEPTIONIST_RECEIPT_SCHEMA,
    scenarioVersion: 'v1.0.0',
    mode: { provider: 'mocked_synthetic', data: 'synthetic_only', networkCalls: false, externalWrites: false },
    source: {
      gitCommit: '1'.repeat(40),
      gitTree: '2'.repeat(40),
      scenarioInputSha256: '3'.repeat(64),
    },
    verdict: 'synthetic_offline_pass',
    journeys: { inbound: { completed: true }, outbound: { completed: true } },
    persistedEvidence: { callLogs: 2 },
    safetyChecks: Array.from({ length: 12 }, (_, index) => ({
      control: `synthetic_control_${index + 1}`,
      status: 'passed' as const,
      observed: 'safe aggregate evidence',
    })),
    coverageAssertions: ['signed_callbacks', 'tenant_isolation'],
    redaction: {
      passed: true,
      omitted: [
        'person_identifiers', 'contact_coordinates', 'birth_dates', 'raw_call_text',
        'recording_locations', 'provider_credentials', 'webhook_signatures', 'row_identifiers',
      ],
    },
    externalActivationBlockers: [
      'provider_activation', 'public_ingress', 'jurisdiction_approval',
      'vendor_contracts', 'production_monitoring',
    ],
  };
}

describe('synthetic receptionist pilot receipt', () => {
  it('is canonical-order stable and validates its integrity hash', () => {
    expect(canonicalJson({ z: 1, a: { y: 2, b: 3 } })).toBe('{"a":{"b":3,"y":2},"z":1}');
    expect(() => assertSyntheticReceptionistReceipt(buildSyntheticReceptionistReceipt(payload()))).not.toThrow();
  });

  it('rejects evidence changed after the integrity hash was created', () => {
    const receipt = buildSyntheticReceptionistReceipt(payload());
    receipt.persistedEvidence.callLogs = 3;
    expect(() => assertSyntheticReceptionistReceipt(receipt)).toThrow('integrity hash mismatch');
  });

  it('rejects prohibited identifying keys and values before evidence can be emitted', () => {
    const identifyingKeyPayload = payload() as SyntheticReceptionistReceiptPayload & { patientName?: string };
    identifyingKeyPayload.patientName = 'Synthetic Person';
    expect(() => buildSyntheticReceptionistReceipt(identifyingKeyPayload)).toThrow('prohibited sensitive key');

    const identifyingValuePayload = payload();
    identifyingValuePayload.journeys.inbound.observed = '+12125550123';
    expect(() => buildSyntheticReceptionistReceipt(identifyingValuePayload)).toThrow('prohibited sensitive value');
  });
});
