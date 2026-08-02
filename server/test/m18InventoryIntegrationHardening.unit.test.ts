import { describe, expect, it } from 'vitest';
import {
  digestMatches, inventoryEvidenceDigest, inventoryKeyDigest, inventoryRequestDigest,
  isHighEntropyIdempotencyKey, parseInventoryKeyring,
} from '../lib/inventoryIdempotency';
import { configurationCheckResponse, evaluateProviderReadiness, providerRuntimeConfiguration, publicProviderReadiness } from '../lib/integrationReadiness';
import { minimizeIntegrationSummary, serializeIntegrationRun } from '../lib/integrationRunLog';

const key = (seed: number) => Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + seed) % 256)).toString('base64url');
const now = new Date('2026-08-02T12:00:00.000Z');

describe('M18 inventory receipt cryptography', () => {
  it('validates a versioned 256-bit ring and rejects weak, duplicate, or malformed entries', () => {
    expect(parseInventoryKeyring(`v2:${key(2)},v3:${key(3)}`, 'v3').map(item => item.version)).toEqual(['v3', 'v2']);
    for (const [invalid, active] of [[`v0:${key(1)}`, 'v0'], ['v1:d2Vhaw', 'v1'], [`v1:${key(1)},v1:${key(2)}`, 'v1'], [`v1:${key(1)},v2:${key(1)}`, 'v2'], [` v1:${key(1)}`, 'v1'], [`v1:${key(1)}`, 'v2']] as const) {
      expect(() => parseInventoryKeyring(invalid, active), invalid).toThrow();
    }
    expect(() => parseInventoryKeyring([1, 2, 3, 4, 5].map(v => `v${v}:${key(v)}`).join(','), 'v5')).toThrow(/at most four/);
  });

  it('uses separate keyed domains for key and immutable request receipts', () => {
    const [active] = parseInventoryKeyring(`v7:${key(7)}`, 'v7');
    const keyDigest = inventoryKeyDigest(active!, 'tenant', 'branch', '4bc01e83-091e-4d9f-8994-a7d13f4353a2');
    const requestDigest = inventoryRequestDigest(active!, 'tenant', 'branch', '{"name":"Gloves"}');
    const evidenceDigest = inventoryEvidenceDigest(active!, 'tenant', 'branch', 'CHANGE-2026-0001');
    expect(keyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(requestDigest).not.toBe(keyDigest);
    expect(evidenceDigest).not.toBe(keyDigest);
    expect(evidenceDigest).not.toContain('CHANGE-2026-0001');
    expect(digestMatches(requestDigest, requestDigest)).toBe(true);
    expect(isHighEntropyIdempotencyKey('4bc01e83-091e-4d9f-8994-a7d13f4353a2')).toBe(true);
    expect(isHighEntropyIdempotencyKey('a'.repeat(40))).toBe(false);
    expect(isHighEntropyIdempotencyKey(key(9))).toBe(true);
    expect(isHighEntropyIdempotencyKey('4bc01e83-091e-1d9f-8994-a7d13f4353a2')).toBe(false);
  });
});

describe('M18 truthful provider readiness', () => {
  const fingerprintSecret = `v1:${key(11)}`;
  const binding = { tenantId: 'tenant-a', mode: 'sandbox', implementation: 'payments.v1' };

  it('distinguishes credential/config/contact/fresh verification and keeps fingerprint internal', () => {
    const first = evaluateProviderReadiness({
      provider: 'stripe', selected: true, credentialMaterial: ['sk_test_one', 'whsec_one'], requiredCredentialCount: 2,
      fingerprintSecret, now, ...binding,
    });
    expect(first).toMatchObject({ credentialPresent: true, configured: true, providerContacted: false, verified: false, operational: false, health: 'unverified' });
    const verified = evaluateProviderReadiness({
      provider: 'stripe', selected: true, credentialMaterial: ['sk_test_one', 'whsec_one'], requiredCredentialCount: 2,
      fingerprintSecret, now, ...binding,
      latestRun: { status: 'success', createdAt: new Date(now.getTime() - 60_000), configurationFingerprint: first.configurationFingerprint, responseSummary: { providerContacted: true, verified: true } },
    });
    expect(verified).toMatchObject({ verified: true, operational: true, health: 'healthy' });
    expect(publicProviderReadiness(verified)).not.toHaveProperty('configurationFingerprint');
  });

  it('invalidates stale or rotated evidence and degrades failures without erasing configuration', () => {
    const old = evaluateProviderReadiness({ provider: 'stripe', selected: true, credentialMaterial: ['old'], fingerprintSecret, now, ...binding }).configurationFingerprint;
    const latestRun = { status: 'success', createdAt: new Date(now.getTime() - 60_000), configurationFingerprint: old, responseSummary: { providerContacted: true, verified: true } };
    expect(evaluateProviderReadiness({ provider: 'stripe', selected: true, credentialMaterial: ['new'], fingerprintSecret, now, latestRun, ...binding }).verified).toBe(false);
    expect(evaluateProviderReadiness({ provider: 'stripe', selected: true, credentialMaterial: ['new'], fingerprintSecret, now, latestRun: { ...latestRun, status: 'error' }, ...binding })).toMatchObject({ configured: true, health: 'unverified' });
    expect(evaluateProviderReadiness({ provider: 'stripe', selected: true, credentialMaterial: ['old'], fingerprintSecret, now, durableRow: { status: 'ERROR' }, latestRun, ...binding })).toMatchObject({ configured: true, operational: false, health: 'degraded' });
    const connectedRow = { id: 'connection', status: 'CONNECTED', updatedAt: new Date('2026-08-02T11:00:00.000Z') };
    const connectedFingerprint = evaluateProviderReadiness({ provider: 'stripe', selected: true, credentialMaterial: ['old'], fingerprintSecret, now, durableRow: connectedRow, ...binding }).configurationFingerprint;
    expect(evaluateProviderReadiness({ provider: 'stripe', selected: true, credentialMaterial: ['old'], fingerprintSecret, now, durableRow: connectedRow, latestRun: { ...latestRun, status: 'disconnected', configurationFingerprint: connectedFingerprint }, ...binding })).toMatchObject({ configured: true, operational: false, health: 'degraded' });
  });

  it('uses the same canonical configuration contract for every status surface', () => {
    const variables = {
      PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_same', STRIPE_WEBHOOK_SECRET: 'whsec_same',
      RETELL_API_KEY: 'key_same', RETELL_FROM_NUMBER: '+15555550123',
      TWILIO_ACCOUNT_SID: 'ACsame', TWILIO_AUTH_TOKEN: 'token', TWILIO_FROM_NUMBER: '+15555550124',
    } as NodeJS.ProcessEnv;
    for (const provider of ['stripe', 'retell', 'twilio']) {
      const canonical = providerRuntimeConfiguration(provider, variables);
      const surfaces = ['operations', 'control-plane', 'revenue'].map(() => evaluateProviderReadiness({
        tenantId: 'tenant-a', provider, implementation: provider === 'stripe' ? 'payments' : 'communications',
        fingerprintSecret, now, ...canonical,
      }));
      expect(surfaces[1]).toEqual(surfaces[0]);
      expect(surfaces[2]).toEqual(surfaces[0]);
      expect(surfaces[0]).toMatchObject({ configured: true, verified: false, operational: false });
    }
  });

  it('separates a configuration-only check result from prior operational readiness', () => {
    const response = configurationCheckResponse({
      key: 'retell', configured: true, credentialPresent: true, operational: true,
      verified: true, providerContacted: true, health: 'healthy',
    });
    expect(response.checkResult).toMatchObject({
      configured: true, providerContacted: false, verified: false, operational: false, status: 'configured',
    });
    expect(response.currentReadiness).toMatchObject({ operational: true, verified: true, providerContacted: true });
  });
});

describe('M18 IntegrationRunLog public and at-rest shape', () => {
  it('allowlists bounded scalar evidence and never serializes arbitrary legacy content', () => {
    expect(minimizeIntegrationSummary({ provider: 'stripe', configured: true, note: 'secret patient text', nested: { secret: true }, model: 'x'.repeat(300) })).toEqual({
      schemaVersion: 1, provider: 'REDACTED', configured: true, model: 'REDACTED',
    });
    const publicRun = serializeIntegrationRun({
      id: 'run', provider: 'stripe', providerMode: 'live', operation: 'test-connection', status: 'error',
      requestSummary: { note: 'legacy PHI', provider: 'stripe' }, responseSummary: { configurationFingerprint: 'must-not-leak', verified: false },
      errorMessage: 'network error: patient@example.com', createdAt: now,
    });
    expect(JSON.stringify(publicRun)).not.toMatch(/patient|fingerprint/i);
    expect(publicRun).not.toHaveProperty('requestSummary');
    expect(publicRun).not.toHaveProperty('responseSummary');
    expect(publicRun.errorCode).toBe('INTEGRATION_ERROR');
    expect(minimizeIntegrationSummary({ status: 'patient@example.com', provider: 'stripe live' })).toEqual({ schemaVersion: 1, status: 'unknown', provider: 'REDACTED' });
    expect(minimizeIntegrationSummary({
      attempt: 3, configured: true, verified: false,
      providerContacted: 15551234567, networkProbe: 42, delivered: 'yes',
      category: 8675309, schemaVersion: 99, quarantined: null,
    })).toEqual({ schemaVersion: 1, attempt: 3, configured: true, verified: false });
    expect(minimizeIntegrationSummary({ attempt: 1.5 })).toEqual({ schemaVersion: 1 });
    expect(minimizeIntegrationSummary({ attempt: 1001 })).toEqual({ schemaVersion: 1 });
    const adversarial = serializeIntegrationRun({
      id: 'legacy', provider: 'patient@example.com', providerMode: '+15551234567',
      operation: 'https://evil.example/patient', status: '4bc01e83-091e-4d9f-8994-a7d13f4353a2',
      requestSummary: null, responseSummary: null, errorMessage: null, createdAt: now,
    });
    expect(adversarial).toMatchObject({ provider: 'redacted', providerMode: 'unconfigured', operation: 'configuration-check', status: 'error' });
    for (const provider of ['sendgrid','whatsapp_business','google_business_profile','meta','twilio_sms','facebook_meta']) {
      expect(serializeIntegrationRun({
        id: 'catalog', provider, providerMode: 'live', operation: 'configuration-check', status: 'configured',
        requestSummary: null, responseSummary: null, errorMessage: null, createdAt: now,
      }).provider).toBe(provider);
    }
  });
});
