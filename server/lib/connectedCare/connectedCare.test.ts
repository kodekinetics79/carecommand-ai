import { describe, it, expect } from 'vitest';
import { stediSandboxCheck } from './eligibilityService';
import { maskMemberId, INSURANCE_PROVIDERS, DEVICE_PROVIDERS } from './catalog';
import { normalizeWebhook, verifyWebhookSignature } from './deviceAdapters';
import { computeRpmReadiness } from './rpmReadiness';
import { evaluateSeverity } from '../monitoring';
import { createHmac } from 'node:crypto';

describe('Stedi sandbox eligibility', () => {
  it('returns ACTIVE with benefits for a normal member id', () => {
    const r = stediSandboxCheck({ memberId: 'AET-110293', payerName: 'Aetna' });
    expect(r.normalized.status).toBe('ACTIVE');
    expect(r.normalized.coverageActive).toBe(true);
    expect(r.normalized.copay).toBeGreaterThanOrEqual(0);
    expect(Array.isArray((r.raw as { benefitsInformation: unknown[] }).benefitsInformation)).toBe(true);
  });
  it('returns INACTIVE for ids ending in 00', () => {
    expect(stediSandboxCheck({ memberId: 'AET-1100', payerName: 'Aetna' }).normalized.status).toBe('INACTIVE');
  });
  it('returns NEEDS_REVIEW for ids ending in 99', () => {
    expect(stediSandboxCheck({ memberId: 'AET-1199', payerName: 'Aetna' }).normalized.status).toBe('NEEDS_REVIEW');
  });
  it('returns ERROR for ids starting ERR', () => {
    expect(stediSandboxCheck({ memberId: 'ERR-0001', payerName: 'Aetna' }).normalized.status).toBe('ERROR');
  });
  it('is deterministic for the same member id', () => {
    const a = stediSandboxCheck({ memberId: 'X-12345', payerName: 'P' }).normalized.copay;
    const b = stediSandboxCheck({ memberId: 'X-12345', payerName: 'P' }).normalized.copay;
    expect(a).toBe(b);
  });
});

describe('member id masking', () => {
  it('masks all but the last 4', () => {
    expect(maskMemberId('AET-110293')).toBe('••••0293');
    expect(maskMemberId('123')).toBe('••••');
    expect(maskMemberId(null)).toBeNull();
  });
});

describe('provider catalog', () => {
  it('lists the insurance providers (stedi sandbox-capable, optum/availity not)', () => {
    const stedi = INSURANCE_PROVIDERS.find(p => p.key === 'stedi');
    expect(stedi?.supportsSandbox).toBe(true);
    expect(INSURANCE_PROVIDERS.find(p => p.key === 'optum')?.supportsSandbox).toBe(false);
    expect(INSURANCE_PROVIDERS.find(p => p.key === 'availity')?.supportsSandbox).toBe(false);
  });
  it('lists device providers across all categories incl. manual fallback', () => {
    const cats = new Set(DEVICE_PROVIDERS.map(p => p.category));
    expect(cats.has('DIRECT_API')).toBe(true);
    expect(cats.has('AGGREGATOR')).toBe(true);
    expect(cats.has('RPM_VENDOR')).toBe(true);
    expect(DEVICE_PROVIDERS.find(p => p.key === 'manual')?.category).toBe('MANUAL');
  });
});

describe('device reading normalization', () => {
  it('normalizes a readings array and keeps valid types', () => {
    const { readings } = normalizeWebhook('withings', { readings: [
      { type: 'blood_pressure', value: '128', unit: 'mmHg', capturedAt: '2026-07-20T10:00:00.000Z' },
      { readingType: 'oxygen', value: 96, capturedAt: '2026-07-20T10:00:00.000Z' },
    ] });
    expect(readings).toHaveLength(2);
    expect(readings[0].readingType).toBe('blood_pressure');
    expect(readings[1].numericValue).toBe(96);
  });
  it('accounts for unknown reading types and empty values without retaining raw data', () => {
    const result = normalizeWebhook('terra', { data: [
      { type: 'sleep', value: '7' },        // unknown type
      { type: 'glucose', value: '' },        // empty value
      { type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00.000Z' }, // valid
    ] });
    expect(result.receivedCount).toBe(3);
    expect(result.readings).toHaveLength(1);
    expect(result.readings[0].value).toBe('110');
    expect(result.failures).toEqual([
      { itemIndex: 0, code: 'unknown_reading_type' },
      { itemIndex: 1, code: 'empty_value' },
    ]);
  });
  it('reports malformed and unparseable original items by index', () => {
    const result = normalizeWebhook('terra', { readings: [
      null,
      {},
      { type: 'glucose', value: 'not-a-number', unit: 'mg/dL' },
      { type: 'glucose', value: '110', unit: 'mg/dL', capturedAt: 'not-a-date' },
    ] });
    expect(result).toMatchObject({ receivedCount: 4, readings: [] });
    expect(result.failures).toEqual([
      { itemIndex: 0, code: 'malformed_item' },
      { itemIndex: 1, code: 'empty_item' },
      { itemIndex: 2, code: 'unparseable_value' },
      { itemIndex: 3, code: 'invalid_captured_at' },
    ]);
  });
  it('requires stable timestamps and UUID-form internal patient identities', () => {
    const result = normalizeWebhook('terra', { readings: [
      { patientId: 'not-a-uuid', type: 'glucose', value: '110', unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' },
      { patientId: 42, type: 'glucose', value: '110', unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' },
      { patientExternalRef: 'external-1', type: 'glucose', value: '110', unit: 'mg/dL' },
      { patientExternalRef: 'x'.repeat(121), type: 'glucose', value: '110', unit: 'mg/dL', capturedAt: '2026-07-20T10:00:00.000Z' },
    ] });
    expect(result).toMatchObject({ receivedCount: 4, readings: [] });
    expect(result.failures).toEqual([
      { itemIndex: 0, code: 'invalid_patient_id' },
      { itemIndex: 1, code: 'invalid_patient_id' },
      { itemIndex: 2, code: 'missing_captured_at' },
      { itemIndex: 3, code: 'invalid_external_identifier' },
    ]);
  });
  it('accepts only calendar-valid RFC3339 timestamps with an explicit zone', () => {
    const result = normalizeWebhook('terra', { readings: [
      { type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00' },
      { type: 'glucose', value: '110', capturedAt: '2026-02-30T10:00:00Z' },
      { type: 'glucose', value: '110', capturedAt: '2026-07-20 10:00:00Z' },
      { type: 'glucose', value: '110', capturedAt: 1_785_147_200_000 },
      { type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00.123456Z' },
      { type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00.123Z' },
      { type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00.125-04:30' },
    ] });
    expect(result.failures).toEqual([
      { itemIndex: 0, code: 'invalid_captured_at' },
      { itemIndex: 1, code: 'invalid_captured_at' },
      { itemIndex: 2, code: 'invalid_captured_at' },
      { itemIndex: 3, code: 'invalid_captured_at' },
      { itemIndex: 4, code: 'invalid_captured_at' },
    ]);
    expect(result.readings.map(reading => reading.capturedAt.toISOString())).toEqual([
      '2026-07-20T10:00:00.123Z',
      '2026-07-20T14:30:00.125Z',
    ]);
  });
  it('NFC-normalizes bounded opaque identifiers and rejects Unicode Cc/Cf ambiguity', () => {
    const decomposed = 'Cafe\u0301';
    const postNormalizationBounded = 'e\u0301'.repeat(120);
    const result = normalizeWebhook('terra', { readings: [
      { patientExternalRef: decomposed, externalId: postNormalizationBounded, type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00Z' },
      { patientExternalRef: 'external\u0000ref', type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00Z' },
      { patientExternalRef: 'external\u0085ref', type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00Z' },
      { patientExternalRef: 'external\u200Dref', type: 'glucose', value: '110', capturedAt: '2026-07-20T10:00:00Z' },
    ] });
    expect(result.readings).toHaveLength(1);
    expect(result.readings[0]).toMatchObject({
      patientExternalRef: 'Café',
      externalId: 'é'.repeat(120),
    });
    expect(result.failures).toEqual([
      { itemIndex: 1, code: 'invalid_external_identifier' },
      { itemIndex: 2, code: 'invalid_external_identifier' },
      { itemIndex: 3, code: 'invalid_external_identifier' },
    ]);
  });
  it('accepts a single reading object', () => {
    const { readings } = normalizeWebhook('manual', { type: 'heart_rate', value: 72, capturedAt: '2026-07-20T10:00:00.000Z' });
    expect(readings).toHaveLength(1);
  });
});

describe('webhook signature verification', () => {
  const secret = 'topsecret';
  const body = JSON.stringify({ readings: [{ type: 'glucose', value: '110' }] });
  it('returns null when the provider does not sign', () => {
    expect(verifyWebhookSignature(null, body, null)).toBeNull();
  });
  it('accepts a correct HMAC and rejects a bad one', () => {
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    expect(verifyWebhookSignature(secret, body, sig)).toBe(true);
    expect(verifyWebhookSignature(secret, body, 'deadbeef')).toBe(false);
    expect(verifyWebhookSignature(secret, body, null)).toBe(false);
  });
});

describe('abnormal reading → severity (backend-decided)', () => {
  it('flags a critically high glucose', () => {
    expect(evaluateSeverity('glucose', 320, null).severity).toBe('critical');
  });
  it('flags an out-of-range glucose as high', () => {
    expect(evaluateSeverity('glucose', 210, null).severity).toBe('high');
  });
  it('keeps an in-range glucose normal', () => {
    expect(evaluateSeverity('glucose', 110, null).severity).toBe('normal');
  });
});

describe('RPM evidence-completeness rules', () => {
  const full = { consentGranted: true, enrollmentActive: true, readingDays: 18, reviewMinutes: 22, communicationFlag: true, providerSignoff: true };
  it('is READY when all requirements + signoff are met', () => {
    expect(computeRpmReadiness(full).status).toBe('READY');
  });
  it('is NEEDS_REVIEW when data is complete but signoff is missing', () => {
    expect(computeRpmReadiness({ ...full, providerSignoff: false }).status).toBe('NEEDS_REVIEW');
  });
  it('is MISSING_REQUIREMENTS without consent', () => {
    const r = computeRpmReadiness({ ...full, consentGranted: false });
    expect(r.status).toBe('MISSING_REQUIREMENTS');
    expect(r.missing).toContain('Active RPM consent');
  });
  it('is MISSING_REQUIREMENTS with too few device-days', () => {
    expect(computeRpmReadiness({ ...full, readingDays: 9, providerSignoff: false }).status).toBe('MISSING_REQUIREMENTS');
  });
});
