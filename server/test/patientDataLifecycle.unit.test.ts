import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DATA_LIFECYCLE_INVENTORY,
  validateDataLifecycleCoverage,
} from '../lib/dataLifecycleInventory';
import {
  collectPatientExportDomain,
  patientExportInlineLimitExceeded,
  PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES,
  PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN,
  PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS,
} from '../lib/patientDataExport';

describe('patient data lifecycle inventory and fail-closed export bounds', () => {
  it('maps every Prisma model exactly once and never advertises broad erasure automation', () => {
    const schema = readFileSync(new URL('../../prisma/schema.prisma', import.meta.url), 'utf8');
    const result = validateDataLifecycleCoverage(schema);
    expect(result).toMatchObject({ missing: [], extra: [], duplicates: [] });
    expect(result.models).toBe(result.entries);
    expect(DATA_LIFECYCLE_INVENTORY.filter(entry => entry.automation !== 'none').map(entry => entry.model)).toEqual(['ReceptionistCallLog']);
    expect(DATA_LIFECYCLE_INVENTORY.find(entry => entry.model === 'Patient')).toMatchObject({
      action: 'ARCHIVE_PATIENT_IDENTITY_ONLY',
      patientErasureDisposition: 'review_required',
    });
    expect(DATA_LIFECYCLE_INVENTORY.find(entry => entry.model === 'IntegrationVerificationAttestation')).toMatchObject({
      action: 'POLICY_REQUIRED_NO_AUTOMATION',
      automation: 'none',
      legalHoldEnforcement: 'not_implemented',
      patientErasureDisposition: 'not_directly_patient_scoped',
    });
    expect(DATA_LIFECYCLE_INVENTORY.find(entry => entry.model === 'ReviewRequestDeliveryDisposition')).toMatchObject({
      policyClasses: ['patient', 'audit', 'evidence'],
      action: 'APPEND_ONLY_PRESERVE',
      automation: 'none',
      patientErasureDisposition: 'review_required',
    });
  });

  it('returns a blocked result instead of partial data above the inline domain limit', async () => {
    const total = PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1;
    const result = await collectPatientExportDomain({
      key: 'syntheticLargeDomain',
      cursor: row => row.id as string,
      fetch: async (cursor, take) => {
        const start = cursor ? Number(cursor) + 1 : 0;
        return Array.from({ length: Math.max(0, Math.min(take, total - start)) }, (_, offset) => ({ id: String(start + offset) }));
      },
    });
    expect(Array.isArray(result)).toBe(false);
    if (Array.isArray(result)) throw new Error('expected blocked export');
    expect(result).toMatchObject({
      code: 'patient_export_requires_secure_async_delivery',
      domain: 'syntheticLargeDomain',
      maximumInlineRecordsPerDomain: PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN,
      storageAvailable: false,
      deliveryAvailable: false,
    });
    expect(result.observedAtLeast).toBe(PATIENT_DATA_EXPORT_MAX_RECORDS_PER_DOMAIN + 1);
  });

  it('bounds aggregate rows and canonical serialized bytes in addition to each domain', () => {
    expect(patientExportInlineLimitExceeded(PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS, PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES)).toBe(false);
    expect(patientExportInlineLimitExceeded(PATIENT_DATA_EXPORT_MAX_TOTAL_RECORDS + 1, 1)).toBe(true);
    expect(patientExportInlineLimitExceeded(1, PATIENT_DATA_EXPORT_MAX_SERIALIZED_BYTES + 1)).toBe(true);
  });
});
