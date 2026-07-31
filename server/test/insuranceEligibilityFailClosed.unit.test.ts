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
const { isConfirmedActiveCoverage } = await import('../lib/insuranceValidation');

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
  env.STEDI_PROVIDER_NPI = '1234567890';
});

describe('strict payer coverage normalization', () => {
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

  it('fails closed when the requested date of service is outside the payer eligibility range', () => {
    const context = { ...baseContext(), dateOfService: new Date('2026-07-31T12:00:00.000Z') };
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      planStatus: [{ status: 'Active', statusCode: '1' }],
      planDateInformation: { eligibility: '20250101-20251231' },
    }, context);
    expect(outcome).toMatchObject({ coverageStatus: 'uncertain', coverageActive: false });
  });

  it('does not infer prior authorization from a high deductible or free-text service', () => {
    const context = baseContext();
    context.serviceType = 'surgery consultation';
    const outcome = new StediEligibilityProvider().normalizeEligibilityResponse({
      benefitsInformation: [{
        status: 'Active Coverage', copay: 20, deductibleRemaining: 5000, coinsurance: 0.2,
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
        status: 'Active Coverage', copay: 20, deductibleRemaining: 100, coinsurance: 0.1,
        authorizationRequired: true,
      }],
    }, baseContext());
    expect(outcome.priorAuthRequired).toBe(true);
    expect(outcome.needsPriorAuth).toBe(true);
  });
});

describe('live Stedi fact gate', () => {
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

  it('uses only validated facts in the mocked live request body', async () => {
    env.STEDI_PROVIDER_NPI = '1234567893';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'payer-trace-1',
        benefitsInformation: [{ status: 'Active Coverage', copay: 20, deductibleRemaining: 100, coinsurance: 0.1, authorizationRequired: false }],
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
