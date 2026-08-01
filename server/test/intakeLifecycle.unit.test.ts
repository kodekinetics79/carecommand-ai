import { describe, expect, it } from 'vitest';
import {
  INTAKE_ACKNOWLEDGEMENTS, IntakeSectionValidationError,
  readinessScore, validateSectionData,
} from '../lib/intake';

describe('intake canonical section contract', () => {
  const valid: Record<string, Record<string, unknown>> = {
    demographics: { firstName: ' Pat ', lastName: ' Roe ', email: 'pat@example.test' },
    communication_consent: { sms: true, email: false, voice: false, acknowledged: true },
    insurance: { payerName: 'Example Health', memberId: 'MEM-100' },
    insurance_card: { hasFront: true, hasBack: false },
    photo_id: { hasFront: true, hasBack: false },
    payment_policy: { accepted: true, acknowledgementId: INTAKE_ACKNOWLEDGEMENTS.payment_policy.id },
    estimate_acknowledgement: { accepted: true, acknowledgementId: INTAKE_ACKNOWLEDGEMENTS.estimate_acknowledgement.id },
    pre_visit_checklist: { accepted: true },
    consent_forms: { accepted: true, acknowledgementId: INTAKE_ACKNOWLEDGEMENTS.consent_forms.id },
  };

  it.each(Object.entries(valid))('accepts and canonicalizes valid %s data', (sectionType, data) => {
    const result = validateSectionData(sectionType, data);
    expect(result).toBeTypeOf('object');
    expect(Object.keys(result).length).toBeGreaterThan(0);
  });

  it.each([
    ['demographics', {}],
    ['demographics', { firstName: 'Pat', lastName: 'Roe', phone: 555 }],
    ['demographics', { firstName: 'Pat', lastName: 'Roe', email: 'not-email' }],
    ['demographics', { firstName: 'Pat', lastName: 'Roe', phone: '555', diagnosis: 'do-not-store' }],
    ['communication_consent', {}],
    ['communication_consent', { sms: true, email: false, voice: false }],
    ['communication_consent', { sms: 'yes', email: false, voice: false, acknowledged: true }],
    ['insurance', { memberId: 'M1' }],
    ['insurance', { memberId: 'M1', payerName: 'P', deductible: 100 }],
    ['insurance_card', { hasFront: false, hasBack: false }],
    ['payment_policy', { accepted: true, acknowledgementId: 'payment_policy:old' }],
    ['consent_forms', { accepted: true }],
    ['pre_visit_checklist', { accepted: false }],
    ['custom', { accepted: true }],
  ])('rejects empty, unsafe, or non-meaningful %s data', (sectionType, data) => {
    expect(() => validateSectionData(sectionType, data)).toThrow(IntakeSectionValidationError);
  });

  it('does not treat a forged completed timestamp/status as readiness', () => {
    expect(readinessScore([
      { sectionType: 'demographics', status: 'completed', data: {} },
      { sectionType: 'communication_consent', status: 'completed', data: { sms: true } },
      { sectionType: 'pre_visit_checklist', status: 'completed', data: null },
    ])).toBe(0);
    expect(readinessScore([
      { sectionType: 'demographics', status: 'completed', data: valid.demographics },
      { sectionType: 'communication_consent', status: 'completed', data: valid.communication_consent },
      { sectionType: 'pre_visit_checklist', status: 'completed', data: valid.pre_visit_checklist },
    ])).toBe(100);
  });

  it('counts every required planned section and only accepts evidenced staff waivers', () => {
    expect(readinessScore([
      { sectionType: 'demographics', status: 'completed', data: valid.demographics, required: true },
      { sectionType: 'insurance', status: 'pending', data: null, required: true },
      { sectionType: 'photo_id', status: 'pending', data: null, required: false },
    ])).toBe(50);
    expect(readinessScore([
      { sectionType: 'demographics', status: 'completed', data: valid.demographics, required: true },
      { sectionType: 'insurance', status: 'waived', data: null, required: true, waiverReason: 'Patient has no coverage', gapDisposition: 'not_applicable' },
    ])).toBe(100);
    expect(readinessScore([
      { sectionType: 'insurance', status: 'waived', data: null, required: true },
    ])).toBe(0);
  });
});
