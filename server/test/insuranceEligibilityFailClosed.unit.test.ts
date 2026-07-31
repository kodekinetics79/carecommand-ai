import 'dotenv/config';

// Set a syntactically valid but checksum-invalid NPI before env/module import.
// The request boundary (not merely schema parsing) must reject it before fetch.
process.env.INSURANCE_PROVIDER = 'stedi';
process.env.STEDI_TEST_MODE = 'false';
process.env.STEDI_API_KEY = 'test-stedi-key-never-sent';
process.env.STEDI_PROVIDER_ORGANIZATION_NAME = 'Real Test Billing Organization';
process.env.STEDI_PROVIDER_NPI = '1234567890';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const { env } = await import('../config/env');
const {
  StediEligibilityProvider,
  isValidNpi,
  normalizeCoverageDisposition,
} = await import('../modules/revenue-protection');
const { eligibilityProviderStatus } = await import('../lib/insuranceIntelligence');
const {
  eligibilityDecisionMetadata,
  isConfirmedActiveCoverage,
  isSupportedEligibilityServiceType,
  SUPPORTED_ELIGIBILITY_SERVICE_TYPE_CODES,
} = await import('../lib/insuranceValidation');
const { canonicalMemberIdentifier, redactMemberEquivalentReference } = await import('../lib/insurancePrivacy');
const { stediSandboxCheck } = await import('../lib/connectedCare/eligibilityService');

const baseContext = () => ({
  tenantId: randomUUID(),
  branchId: randomUUID(),
  patient: {
    id: randomUUID(), branchId: randomUUID(), firstName: 'Avery', lastName: 'Patient',
    dateOfBirth: new Date('1988-04-12T00:00:00.000Z'), lifecycleStage: 'ACTIVE',
    churnRisk: 0, outstandingBalance: 0, lifetimeValue: 0,
  },
  payer: { id: randomUUID(), name: 'Actual Payer', tradingPartnerServiceId: 'ACTUAL-TP-1', sourceProvider: 'stedi' },
  policy: { id: randomUUID(), planName: 'Actual Plan', memberId: 'MEMBER-48291' },
  serviceType: '30',
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  env.STEDI_PROVIDER_NPI = '1234567890';
  env.STEDI_PROVIDER_ORGANIZATION_NAME = 'Real Test Billing Organization';
});

describe('strict payer coverage normalization', () => {
  it('keeps omitted sandbox benefits unknown while preserving confirmed zero-dollar benefits', () => {
    const omitted = stediSandboxCheck({ memberId: 'inactive-member', payerName: 'Actual Payer' }).normalized;
    expect(omitted).toMatchObject({
      copay: null,
      deductibleRemaining: null,
      coinsurance: null,
      benefitDataIncomplete: true,
      missingBenefitFields: ['copay', 'deductibleRemaining', 'coinsurance'],
    });

    const candidates = Array.from({ length: 100 }, (_, index) => stediSandboxCheck({ memberId: `member-${index}`, payerName: 'Actual Payer' }).normalized);
    const confirmedZero = candidates.find(result => result.status === 'ACTIVE' && (result.deductibleRemaining === 0 || result.coinsurance === 0));
    expect(confirmedZero).toBeDefined();
    expect(confirmedZero?.benefitDataIncomplete).toBe(false);
    expect(confirmedZero?.missingBenefitFields).toEqual([]);
  });

  it('requires exact status/provenance agreement before any consumer treats coverage as active', () => {
    expect(isConfirmedActiveCoverage('active', true, 'live')).toBe(true);
    expect(isConfirmedActiveCoverage('verified', true, 'manual')).toBe(true);
    expect(isConfirmedActiveCoverage('uncertain', true, 'live')).toBe(false);
    expect(isConfirmedActiveCoverage('active', true, 'sandbox')).toBe(false);
    expect(isConfirmedActiveCoverage('verified', true, 'live')).toBe(false);
    expect(isConfirmedActiveCoverage('active', false, 'live')).toBe(false);
  });
  it.each([
    [{ planStatus: [{ status: 'Inactive', statusCode: '6' }] }, 'inactive'],
    [{ planStatus: [{ status: 'Active', statusCode: '1' }] }, 'active'],
    [{ benefitsInformation: [{ code: '1', name: 'Active Coverage' }] }, 'active'],
    [{ benefitsInformation: [{ coverageStatus: 'inactive-but-active' }] }, 'uncertain'],
    [{ benefitsInformation: [{ coverageStatus: 123 }] }, 'uncertain'],
    [{}, 'uncertain'],
  ] as const)('classifies %j as %s without substring/default-active behavior', (payload, expected) => {
    expect(normalizeCoverageDisposition(payload)).toBe(expected);
  });

  it('normalizes the current Stedi planStatus and benefit code/name shape for the requested service', () => {
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['30'] }],
      benefitsInformation: [
        { code: 'B', name: 'Co-Payment', serviceTypeCodes: ['30'], benefitAmount: '35' },
        { code: 'C', name: 'Deductible', serviceTypeCodes: ['30'], timeQualifier: 'Remaining', benefitAmount: '600' },
        { code: 'A', name: 'Co-Insurance', serviceTypeCodes: ['30'], benefitPercent: '0.2' },
      ],
    }, baseContext());
    expect(outcome).toMatchObject({ coverageStatus: 'active', coverageActive: true, copay: 35, deductibleRemaining: 600, coinsurance: 0.2 });
    expect(outcome.missingBenefitFields).toEqual([]);
  });

  it.each([
    { planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['98'] }] },
    { planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['30'] }], errors: [{ code: 'AAA' }] },
    { planStatus: [{ status: 'Active', statusCode: '1' }], benefitsInformation: [{ code: 'V', name: 'Cannot Process' }] },
    { planStatus: [{ status: 'Active', statusCode: '1' }], errors: { code: 'AAA' } },
    { planStatus: [{ status: 'Active', statusCode: '1' }], subscriber: { aaaErrors: [{ rejectReasonCode: '72' }] } },
    { planStatus: [{ status: 'Active', statusCode: '1' }, { status: 'Inactive', statusCode: '6' }] },
  ])('fails closed for wrong service, rejects, malformed errors, AAA, V, and conflicts: %j', payload => {
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse(payload, baseContext());
    expect(outcome.coverageStatus).toBe('uncertain');
    expect(outcome.coverageActive).toBe(false);
  });

  it.each([
    { planStatus: null },
    { planStatus: 'active' },
    { planStatus: { status: 'Active' } },
    { planStatus: [null] },
    { planStatus: [42] },
    { benefitsInformation: null },
    { benefitsInformation: 'active' },
    { benefitsInformation: { code: '1' } },
    { benefitsInformation: [null] },
    { benefitsInformation: [false] },
    { planStatus: [{ status: 'Active', serviceTypeCodes: null }] },
    { benefitsInformation: [{ code: '1', serviceTypeCodes: '30' }] },
  ])('fails closed for malformed/null/non-array coverage structures: %j', payload => {
    expect(normalizeCoverageDisposition(payload, { serviceTypeCode: '30' })).toBe('uncertain');
  });

  it('does not let unscoped coverage evidence authorize a requested service type', () => {
    expect(normalizeCoverageDisposition({
      planStatus: [{ status: 'Active', statusCode: '1' }],
      benefitsInformation: [{ code: 'B', name: 'Co-Payment', benefitAmount: '20' }],
    }, { serviceTypeCode: '30' })).toBe('uncertain');
  });

  it('fails closed when the requested date of service is outside the payer eligibility range', () => {
    const context = { ...baseContext(), dateOfService: new Date('2026-07-31T12:00:00.000Z') };
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      planStatus: [{ status: 'Active', statusCode: '1' }],
      planDateInformation: { eligibility: '20250101-20251231' },
    }, context);
    expect(outcome).toMatchObject({ coverageStatus: 'uncertain', coverageActive: false });
  });

  it.each([
    { eligibility: '20260230-20261231' },
    { eligibility: '20260101-20261301' },
    { eligibility: '20261231-20260101' },
    { planBegin: '20260229' },
    { admission: '20260731-20260730' },
    { service: '2026-07-31' },
    { service: ' 20260731' },
  ])('rejects rolled-over, malformed, and reversed real-calendar payer dates: %j', planDateInformation => {
    expect(normalizeCoverageDisposition({
      planStatus: [{ status: 'Active', serviceTypeCodes: ['30'] }],
      planDateInformation,
    }, { serviceTypeCode: '30', dateOfService: new Date('2026-07-31T12:00:00.000Z') })).toBe('uncertain');
  });

  it.each(['plan', 'eligibility', 'planBegin', 'admission', 'service'] as const)(
    'accepts exact single-date and inclusive-range %s plan qualifiers only when the service date matches', qualifier => {
      const options = { serviceTypeCode: '30', dateOfService: new Date('2026-07-31T18:45:00.000Z') };
      const payload = (value: string) => ({
        planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['30'] }],
        planDateInformation: { [qualifier]: value },
      });
      expect(normalizeCoverageDisposition(payload('20260731'), options)).toBe('active');
      expect(normalizeCoverageDisposition(payload('20260701-20260731'), options)).toBe('active');
      expect(normalizeCoverageDisposition(payload('20260730'), options)).toBe('uncertain');
      expect(normalizeCoverageDisposition(payload('20260801-20260831'), options)).toBe('uncertain');
    },
  );

  it.each(['service', 'admission'] as const)(
    'applies benefit-level %s date single/range as the authoritative override of plan dates', qualifier => {
      const options = { serviceTypeCode: '30', dateOfService: new Date('2026-07-31T12:00:00.000Z') };
      const payload = (benefitDate: string, planDate = '20250101-20251231') => ({
        planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['30'] }],
        planDateInformation: { eligibility: planDate },
        benefitsInformation: [{
          code: 'B', name: 'Co-Payment', serviceTypeCodes: ['30'], benefitAmount: '20',
          benefitsDateInformation: { [qualifier]: benefitDate },
        }],
      });
      expect(normalizeCoverageDisposition(payload('20260731'), options)).toBe('active');
      expect(normalizeCoverageDisposition(payload('20260701-20260731'), options)).toBe('active');
      expect(normalizeCoverageDisposition(payload('20260730', '20260731'), options)).toBe('uncertain');
      expect(normalizeCoverageDisposition(payload('20260230', '20260731'), options)).toBe('uncertain');
    },
  );

  it('ignores a non-applicable benefit date instead of allowing it to override requested-service plan dates', () => {
    expect(normalizeCoverageDisposition({
      planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['30'] }],
      planDateInformation: { service: '20260731' },
      benefitsInformation: [{
        code: 'B', name: 'Co-Payment', serviceTypeCodes: ['35'],
        benefitsDateInformation: { service: '20250101' },
      }],
    }, { serviceTypeCode: '30', dateOfService: new Date('2026-07-31T12:00:00.000Z') })).toBe('active');
  });

  it('uses the submitted transaction time when no date of service is supplied', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-31T15:00:00.000Z'));
    expect(normalizeCoverageDisposition({
      planStatus: [{ status: 'Active' }],
      planDateInformation: { eligibility: '20260701-20260731' },
    })).toBe('active');
    expect(normalizeCoverageDisposition({
      planStatus: [{ status: 'Active' }],
      planDateInformation: { eligibility: '20260801-20261231' },
    })).toBe('uncertain');
  });

  it('does not infer prior authorization from a high deductible or free-text service', () => {
    const context = baseContext();
    context.serviceType = 'surgery consultation';
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      benefitsInformation: [{
        status: 'Active Coverage', serviceTypeCodes: ['SURGERY CONSULTATION'], copay: 20, deductibleRemaining: 5000, coinsurance: 0.2,
      }],
    }, context);
    expect(outcome.priorAuthRequired).toBe(false);
    expect(outcome.needsPriorAuth).toBe(false);
    expect(outcome.benefitDataIncomplete).toBe(false);
    expect(outcome.missingBenefitFields).not.toContain('priorAuthorizationRequirement');
  });

  it('asserts prior authorization only from an exact payer indicator', () => {
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      benefitsInformation: [{
        status: 'Active Coverage', serviceTypeCodes: ['30'], copay: 20, deductibleRemaining: 100, coinsurance: 0.1,
        authorizationRequired: true,
      }],
    }, baseContext());
    expect(outcome.priorAuthRequired).toBe(true);
    expect(outcome.needsPriorAuth).toBe(true);
  });

  it('treats official authOrCertIndicator U as unable to determine and blocks financial action', () => {
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      benefitsInformation: [{
        status: 'Active Coverage', serviceTypeCodes: ['30'], copay: 20, deductibleRemaining: 100, coinsurance: 0.1,
        authOrCertIndicator: 'U',
      }],
    }, baseContext());
    expect(outcome).toMatchObject({
      coverageStatus: 'active', coverageActive: true,
      priorAuthRequired: null, needsPriorAuth: false,
      benefitUncertainty: true, riskLevel: 'MEDIUM', revenueAtRisk: null,
    });
    expect(outcome.eligibilityMessage).toMatch(/could not determine/i);
    expect(outcome.recommendedAction).toMatch(/do not quote, request a deposit, or collect/i);
  });

  it.each([
    ['copay', -1],
    ['copay', Number.POSITIVE_INFINITY],
    ['deductibleRemaining', -0.01],
    ['deductibleRemaining', Number.NaN],
    ['coinsurance', -0.1],
    ['coinsurance', 1.0001],
    ['coinsurance', 'Infinity'],
  ] as const)('rejects out-of-domain/nonfinite %s=%s as unknown and uncertain', (field, invalidValue) => {
    const benefit = { status: 'Active Coverage', serviceTypeCodes: ['30'], copay: 20, deductibleRemaining: 100, coinsurance: 0.1 } as Record<string, unknown>;
    benefit[field] = invalidValue;
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({ benefitsInformation: [benefit] }, baseContext());
    expect(outcome).toMatchObject({
      coverageStatus: 'uncertain', coverageActive: false,
      benefitDataIncomplete: true, benefitUncertainty: true,
      revenueAtRisk: null,
    });
    expect(outcome[field]).toBeNull();
    expect(outcome.invalidBenefitFields).toContain(field);
    expect(outcome.missingBenefitFields).toContain(field);
    expect(outcome.recommendedAction).toMatch(/do not quote, request a deposit, or collect/i);
  });

  it('keeps omitted payer money null and disables monetary recommendations and calculations', () => {
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      planStatus: [{ status: 'Active', statusCode: '1', serviceTypeCodes: ['30'] }],
    }, baseContext());
    expect(outcome).toMatchObject({
      coverageStatus: 'active', coverageActive: true,
      copay: null, deductibleRemaining: null, coinsurance: null,
      benefitDataIncomplete: true, revenueAtRisk: null,
    });
    expect(outcome.missingBenefitFields).toEqual(['copay', 'deductibleRemaining', 'coinsurance']);
    expect(outcome.recommendedAction).toMatch(/do not quote, request a deposit, or collect/i);
  });

  it('preserves explicit legitimate payer zeroes instead of treating them as unknown', () => {
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      benefitsInformation: [{
        status: 'Active Coverage', serviceTypeCodes: ['30'],
        copay: 0, deductibleRemaining: 0, coinsurance: 0,
      }],
    }, baseContext());
    expect(outcome).toMatchObject({
      coverageStatus: 'active', coverageActive: true,
      copay: 0, deductibleRemaining: 0, coinsurance: 0,
      benefitDataIncomplete: false, revenueAtRisk: 0,
    });
    expect(outcome.missingBenefitFields).toEqual([]);
  });

  it('normalizes member equivalence across case, whitespace, and punctuation before redaction', () => {
    expect(canonicalMemberIdentifier(' ab-12 34 ')).toBe('AB1234');
    expect(redactMemberEquivalentReference('AB 12.34', 'ab-1234')).toBeNull();
    expect(redactMemberEquivalentReference('payer-trace-9', 'ab-1234')).toBe('payer-trace-9');
  });

  it('expires decisive live and manual-inactive decisions using the effective review time', () => {
    const now = new Date('2026-07-31T00:00:00.000Z');
    expect(eligibilityDecisionMetadata({
      checkedAt: new Date('2026-01-01T00:00:00.000Z'), coverageStatus: 'inactive', providerMode: 'manual',
      normalizedResponse: { manualOverride: { reviewedAt: '2026-07-15T00:00:00.000Z', reviewedByUserId: 'reviewer-1' } },
    }, now)).toMatchObject({ source: 'manual', reviewedBy: 'reviewer-1', fresh: true });
    expect(eligibilityDecisionMetadata({
      checkedAt: new Date('2026-06-01T00:00:00.000Z'), coverageStatus: 'active', providerMode: 'live',
    }, now).fresh).toBe(false);
  });
});

describe('live Stedi fact gate', () => {
  it('uses one explicit, table-driven service-type allowlist', () => {
    expect(SUPPORTED_ELIGIBILITY_SERVICE_TYPE_CODES).toEqual(['30', '35', '98', 'A6', 'AL', 'MH', 'UC']);
    for (const code of SUPPORTED_ELIGIBILITY_SERVICE_TYPE_CODES) expect(isSupportedEligibilityServiceType(code)).toBe(true);
    for (const code of ['1', '47', 'AA', 'ZZ', '30*', '']) expect(isSupportedEligibilityServiceType(code)).toBe(false);
  });
  it('reports setup required when the configured NPI fails its checksum', () => {
    expect(eligibilityProviderStatus()).toMatchObject({
      configured: false,
      setupRequired: true,
      missing: expect.arrayContaining(['STEDI_PROVIDER_NPI']),
    });
  });

  it('reports live readiness only after the NPI checksum and other provider facts pass', () => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    expect(eligibilityProviderStatus()).toMatchObject({ configured: true, setupRequired: false, mock: false, missing: [] });
  });

  it('rejects a checksum-invalid NPI before any provider fetch', async () => {
    expect(isValidNpi('1234567890')).toBe(false);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = new StediEligibilityProvider();
    await expect(provider.runEligibilityCheck(baseContext())).rejects.toMatchObject({
      name: 'EligibilityFactsError', missing: expect.arrayContaining(['provider.npi']),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects missing patient-sourced DOB before any provider fetch', async () => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    expect(isValidNpi(env.STEDI_PROVIDER_NPI)).toBe(true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const context = baseContext();
    context.patient.dateOfBirth = null as unknown as Date;
    await expect(new StediEligibilityProvider().runEligibilityCheck(context)).rejects.toMatchObject({
      name: 'EligibilityFactsError', missing: expect.arrayContaining(['patient.dateOfBirth']),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects missing member, trading partner, and service facts before fetch', async () => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const context = baseContext();
    context.policy.memberId = 'TEST-123';
    context.payer.tradingPartnerServiceId = null as unknown as string;
    context.serviceType = 'office consultation';
    await expect(new StediEligibilityProvider().runEligibilityCheck(context)).rejects.toMatchObject({
      name: 'EligibilityFactsError',
      missing: expect.arrayContaining(['policy.memberId', 'payer.tradingPartnerServiceId', 'encounter.serviceTypeCode']),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['patient.firstName', (context: ReturnType<typeof baseContext>) => { context.patient.firstName = 'Test'; }],
    ['patient.lastName', (context: ReturnType<typeof baseContext>) => { context.patient.lastName = 'Demo-Patient'; }],
    ['policy.memberId', (context: ReturnType<typeof baseContext>) => { context.policy.memberId = 'SAMPLE-123'; }],
    ['payer.tradingPartnerServiceId', (context: ReturnType<typeof baseContext>) => { context.payer.tradingPartnerServiceId = 'bad partner !'; }],
    ['payer.sourceProvider', (context: ReturnType<typeof baseContext>) => { context.payer.sourceProvider = 'mock'; }],
  ] as const)('rejects placeholder or malformed %s before any provider fetch', async (field, mutate) => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const context = baseContext();
    mutate(context);
    await expect(new StediEligibilityProvider().runEligibilityCheck(context)).rejects.toMatchObject({
      name: 'EligibilityFactsError', missing: expect.arrayContaining([field]),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['patient.firstName', (context: ReturnType<typeof baseContext>) => { context.patient.firstName = 'UNKNOWN123'; }],
    ['patient.lastName', (context: ReturnType<typeof baseContext>) => { context.patient.lastName = 'Demo.Patient'; }],
    ['policy.memberId', (context: ReturnType<typeof baseContext>) => { context.policy.memberId = 'test_123'; }],
    ['policy.memberId', (context: ReturnType<typeof baseContext>) => { context.policy.memberId = 'A'; }],
    ['policy.memberId', (context: ReturnType<typeof baseContext>) => { context.policy.memberId = 'ACTUAL*MEMBER'; }],
    ['payer.name', (context: ReturnType<typeof baseContext>) => { context.payer.name = 'Payer'; }],
    ['payer.name', (context: ReturnType<typeof baseContext>) => { context.payer.name = 'X'; }],
    ['payer.name', (context: ReturnType<typeof baseContext>) => { context.payer.name = 'Actual*Payer'; }],
    ['payer.tradingPartnerServiceId', (context: ReturnType<typeof baseContext>) => { context.payer.tradingPartnerServiceId = 'UNKNOWN-123'; }],
    ['payer.tradingPartnerServiceId', (context: ReturnType<typeof baseContext>) => { context.payer.tradingPartnerServiceId = 'ACTUAL~TP'; }],
    ['encounter.serviceTypeCode', (context: ReturnType<typeof baseContext>) => { context.serviceType = '47'; }],
    ['patient.dateOfBirth', (context: ReturnType<typeof baseContext>) => { context.patient.dateOfBirth = new Date('1899-12-31T00:00:00.000Z'); }],
  ] as const)('rejects compact placeholders, meaningless values, reserved delimiters, and invalid %s with exactly zero fetches', async (field, mutate) => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const context = baseContext();
    mutate(context);
    await expect(new StediEligibilityProvider().runEligibilityCheck(context)).rejects.toMatchObject({
      name: 'EligibilityFactsError', missing: expect.arrayContaining([field]),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it('rejects a placeholder provider organization with exactly zero fetches', async () => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    env.STEDI_PROVIDER_ORGANIZATION_NAME = 'Demo.Clinic';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(new StediEligibilityProvider().runEligibilityCheck(baseContext())).rejects.toMatchObject({
      name: 'EligibilityFactsError', missing: expect.arrayContaining(['provider.organizationName']),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it('uses only validated facts in the mocked live request body', async () => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'payer-trace-1',
        benefitsInformation: [{ status: 'Active Coverage', serviceTypeCodes: ['30'], copay: 20, deductibleRemaining: 100, coinsurance: 0.1, authorizationRequired: false }],
      }),
      text: async () => '',
    } as Response);
    const context = { ...baseContext(), dateOfService: new Date('2026-08-15T14:00:00.000Z') };
    const outcome = await new StediEligibilityProvider().runEligibilityCheck(context);
    expect(outcome.coverageStatus).toBe('active');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body)) as {
      subscriber: { firstName: string; lastName: string; dateOfBirth: string; memberId: string };
      tradingPartnerServiceId: string;
      provider: { organizationName: string; npi: string };
      encounter: { serviceTypeCodes: string[]; dateOfService: string };
    };
    expect(body.subscriber).toEqual({ firstName: 'Avery', lastName: 'Patient', dateOfBirth: '19880412', memberId: 'MEMBER-48291' });
    expect(body.tradingPartnerServiceId).toBe('ACTUAL-TP-1');
    expect(body.provider).toEqual({ organizationName: 'Real Test Billing Organization', npi: '1234567893' });
    expect(body.encounter.serviceTypeCodes).toEqual(['30']);
    expect(body.encounter.dateOfService).toBe('20260815');
    expect(JSON.stringify(body)).not.toMatch(/Jane|Doe|1999999984|19850101|TEST-/);
  });
});
