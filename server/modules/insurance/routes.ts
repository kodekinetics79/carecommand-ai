import type { FastifyPluginAsync } from 'fastify';
import { Prisma } from '../../generated/prisma/client';
import { z } from 'zod';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { requireRoles } from '../../plugins/roles';
import { requireFeature } from '../../lib/entitlements';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { computeDenialRisk, runDenialPreventionForAppointment } from '../../lib/insuranceIntelligence';
import { emitBusinessEvent } from '../../lib/intelligence';
import { encryptSecret } from '../../lib/security';
import { INSURANCE_PROVIDERS } from '../../lib/connectedCare/catalog';
import { maskedMemberIdentifier, redactMemberEquivalentReference } from '../../lib/insurancePrivacy';
import { runStediEligibility, type NormalizedEligibility } from '../../lib/connectedCare/eligibilityService';
import { env } from '../../config/env';
import { createInsuranceProvider, EligibilityFactsError, ProviderOperationError } from '../revenue-protection';
import { ELIGIBILITY_DECISION_VALIDITY_DAYS, eligibilityDecisionMetadata, isConfirmedActiveCoverage, isValidNpi } from '../../lib/insuranceValidation';
import { requirePermission } from '../../lib/permissions';

type EligibilityWithHonesty = Omit<NormalizedEligibility, 'copay' | 'deductibleRemaining' | 'coinsurance'> & {
  copay: number | null;
  deductibleRemaining: number | null;
  coinsurance: number | null;
  benefitDataIncomplete?: boolean;
  missingBenefitFields?: string[];
};

function missingBenefitFields(value: unknown): Set<string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Set();
  const fields = (value as { missingBenefitFields?: unknown }).missingBenefitFields;
  return new Set(Array.isArray(fields) ? fields.filter((field): field is string => typeof field === 'string') : []);
}

function priorAuthRequirement(value: unknown): boolean | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const requirement = (value as { priorAuthRequired?: unknown }).priorAuthRequired;
  return requirement === true || requirement === false ? requirement : null;
}

function safePolicyProjection<T extends {
  memberId: string;
  payerReference?: string | null;
  verifications?: Array<{
    checkedAt: Date;
    coverageStatus: string;
    coverageActive: boolean;
    providerMode: string;
    reviewedAt?: Date | null;
    reviewedByUserId?: string | null;
    decisionSource?: string | null;
    expiresAt?: Date | null;
    normalizedResponse?: unknown;
    rawResponse?: unknown;
    payerReference?: string | null;
    copay?: Prisma.Decimal | number | null;
    deductibleRemaining?: Prisma.Decimal | number | null;
    coinsurance?: Prisma.Decimal | number | null;
    [key: string]: unknown;
  }>;
}>(policy: T) {
  const verifications = policy.verifications?.map(verification => {
    const safe: Record<string, unknown> = { ...verification };
    delete safe.rawResponse;
    delete safe.normalizedResponse;
    const missing = missingBenefitFields(verification.normalizedResponse);
    const decision = eligibilityDecisionMetadata(verification);
    return {
      ...safe,
      coverageStatus: decision.fresh ? verification.coverageStatus : 'EXPIRED',
      coverageActive: decision.fresh && isConfirmedActiveCoverage(verification.coverageStatus, verification.coverageActive, verification.providerMode),
      copay: missing.has('copay') || verification.copay == null ? null : Number(verification.copay),
      deductibleRemaining: missing.has('deductibleRemaining') || verification.deductibleRemaining == null ? null : Number(verification.deductibleRemaining),
      coinsurance: missing.has('coinsurance') || verification.coinsurance == null ? null : Number(verification.coinsurance),
      payerReference: redactMemberEquivalentReference(verification.payerReference, policy.memberId),
      reviewedAt: decision.reviewedAt?.toISOString() ?? null,
      reviewedBy: decision.reviewedBy,
      source: decision.source,
      expiresAt: decision.expiresAt?.toISOString() ?? null,
      expired: !decision.fresh,
      priorAuthRequired: priorAuthRequirement(verification.normalizedResponse),
    };
  });
  return {
    ...policy,
    memberId: maskedMemberIdentifier(policy.memberId),
    payerReference: redactMemberEquivalentReference(policy.payerReference, policy.memberId),
    ...(verifications ? { verifications } : {}),
  };
}

function insStatus(def: { supportsSandbox: boolean }, mode: string, hasRequired: boolean): string {
  if (mode === 'sandbox' && def.supportsSandbox) return 'SANDBOX';
  if (hasRequired) return 'ACTIVE';
  return 'NOT_CONFIGURED';
}

function providerRuntimeCapability(providerKey: string, mode: string) {
  if (providerKey !== 'stedi') return { enabled: false, simulated: false, reason: 'Adapter is not implemented' };
  if (mode === 'sandbox') return { enabled: true, simulated: true, reason: null };
  const enabled = env.INSURANCE_PROVIDER === 'stedi'
    && Boolean(env.STEDI_API_KEY)
    && Boolean(env.STEDI_PROVIDER_ORGANIZATION_NAME?.trim())
    && isValidNpi(env.STEDI_PROVIDER_NPI)
    && !env.STEDI_TEST_MODE;
  return { enabled, simulated: false, reason: enabled ? null : 'Live Stedi requires credentials, an enrolled provider organization, a valid NPI, and live mode' };
}

function isPolicyRangeConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2004' || error.code === 'P2034')) return true;
  return error instanceof Error && error.message.includes('PatientInsurancePolicy_active_order_range_excl');
}

const uuid = z.string().uuid();
const adminRoles = requireRoles('OWNER', 'ADMIN', 'MANAGER');
const deskRoles = requireRoles('OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK');
const insuranceRead = requirePermission('billing:read');

export const insuranceRoutes: FastifyPluginAsync = async app => {
  // Entire insurance surface requires the insurance_eligibility entitlement.
  app.addHook('preHandler', requireFeature('insurance_eligibility'));

  // Eligibility provider configuration status (no secrets exposed).
  app.get('/provider-status', async request => {
    const selected = await db.insuranceProvider.findFirst({
      where: { tenantId: request.auth.tenantId, active: true, status: { in: ['SANDBOX', 'ACTIVE'] } },
      orderBy: { updatedAt: 'desc' },
    });
    if (!selected) return { provider: null, configured: false, mock: false, setupRequired: true, missing: ['tenant_provider_configuration'], mode: 'unconfigured' };
    const capability = providerRuntimeCapability(selected.providerKey, selected.mode);
    return {
      provider: selected.providerKey,
      configured: capability.enabled,
      mock: capability.simulated,
      setupRequired: !capability.enabled,
      missing: capability.enabled ? [] : ['runtime_adapter_capability'],
      mode: capability.simulated ? 'sandbox' : capability.enabled ? 'live' : 'unconfigured',
    };
  });

  // Appointment intake insurance summary + rule-based denial risk (view-only;
  // PROVIDER may read). Mobile-ready fields.
  app.get('/intake/:appointmentId', { preHandler: insuranceRead }, async request => {
    const { appointmentId } = z.object({ appointmentId: uuid }).parse(request.params);
    const appointment = await db.appointment.findFirst({ where: { id: appointmentId, tenantId: request.auth.tenantId, deletedAt: null }, select: { id: true, patientId: true, branchId: true } });
    if (!appointment) throw app.httpErrors.notFound('Appointment not found');
    assertBranchAccess(request, appointment.branchId);
    const assessment = await computeDenialRisk({ tenantId: request.auth.tenantId, appointmentId });
    await audit(request, { action: 'insurance.intake.read', resource: 'appointment', resourceId: appointmentId });
    return assessment;
  });

  // Run rule-based denial prevention for an appointment (creates signals/tasks/
  // alerts/recommendations where warranted). Write roles only.
  app.post('/denial-prevention/:appointmentId', { preHandler: deskRoles }, async (request, reply) => {
    const { appointmentId } = z.object({ appointmentId: uuid }).parse(request.params);
    const appointment = await db.appointment.findFirst({ where: { id: appointmentId, tenantId: request.auth.tenantId, deletedAt: null }, select: { id: true, branchId: true } });
    if (!appointment) throw app.httpErrors.notFound('Appointment not found');
    assertBranchAccess(request, appointment.branchId);
    const assessment = await runDenialPreventionForAppointment(request.auth.tenantId, appointmentId, { actorUserId: request.auth.userId, branchId: appointment.branchId });
    return reply.send({ ...assessment, requiresHumanReview: true });
  });

  // Snapshot of accepted insurances + policy coverage for the practice.
  app.get('/overview', { preHandler: insuranceRead }, async request => {
    const tenantId = request.auth.tenantId;
    const [payers, totalPolicies, verifiedPolicies] = await Promise.all([
      db.insurancePayer.findMany({
        where: { tenantId },
        orderBy: [{ active: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
        include: { _count: { select: { policies: { where: branchScope(request) } } } },
      }),
      db.patientInsurancePolicy.count({ where: { tenantId, ...branchScope(request), active: true } }),
      db.patientInsurancePolicy.count({ where: { tenantId, ...branchScope(request), active: true, verificationStatus: 'verified' } }),
    ]);

    return {
      summary: {
        acceptedPayers: payers.filter(p => p.active).length,
        totalPayers: payers.length,
        totalPolicies,
        verifiedPolicies,
        verifiedPct: totalPolicies > 0 ? Math.round((verifiedPolicies / totalPolicies) * 100) : 0,
      },
      payers: payers.map(p => ({
        id: p.id,
        name: p.name,
        tradingPartnerServiceId: p.tradingPartnerServiceId,
        sourceProvider: p.sourceProvider,
        active: p.active,
        sortOrder: p.sortOrder,
        policyCount: p._count.policies,
      })),
    };
  });

  // Public-safe list of accepted insurances (active only) — for booking widget / marketing.
  app.get('/accepted', async request => {
    const payers = await db.insurancePayer.findMany({
      where: { tenantId: request.auth.tenantId, active: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, sourceProvider: true },
    });
    return payers;
  });

  const payerInput = z.object({
    name: z.string().trim().min(2).max(160),
    tradingPartnerServiceId: z.string().trim().max(60).optional(),
    sourceProvider: z.enum(['stedi', 'mock', 'availity', 'pverify', 'optum']).default('mock'),
    sortOrder: z.number().int().min(0).optional(),
  });

  app.post('/payers', { preHandler: adminRoles }, async (request, reply) => {
    const input = payerInput.parse(request.body);
    const existing = await db.insurancePayer.findFirst({ where: { tenantId: request.auth.tenantId, name: input.name } });
    if (existing) {
      // Re-accepting a previously removed payer simply re-activates it.
      const row = await db.insurancePayer.update({ where: { id: existing.id }, data: { active: true, ...input } });
      await audit(request, { action: 'insurance.payer.reactivated', resource: 'insurancePayer', resourceId: row.id });
      return reply.code(200).send(row);
    }
    const row = await db.insurancePayer.create({ data: { tenantId: request.auth.tenantId, ...input } });
    await audit(request, { action: 'insurance.payer.created', resource: 'insurancePayer', resourceId: row.id, metadata: { name: input.name } });
    return reply.code(201).send(row);
  });

  app.patch('/payers/:id', { preHandler: adminRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      name: z.string().trim().min(2).max(160).optional(),
      tradingPartnerServiceId: z.string().trim().max(60).optional(),
      active: z.boolean().optional(),
      sortOrder: z.number().int().min(0).optional(),
    }).parse(request.body);
    const existing = await db.insurancePayer.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Payer not found');
    const row = await db.insurancePayer.update({ where: { id }, data: input });
    await audit(request, { action: 'insurance.payer.updated', resource: 'insurancePayer', resourceId: id, metadata: input });
    return row;
  });

  // Patient insurance policies (capture at front desk / patient profile).
  app.get('/policies', { preHandler: insuranceRead }, async request => {
    const query = z.object({ patientId: uuid.optional() }).parse(request.query);
    const rows = await db.patientInsurancePolicy.findMany({
      where: { tenantId: request.auth.tenantId, ...branchScope(request), patientId: query.patientId },
      orderBy: { updatedAt: 'desc' },
      include: {
        payer: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
        verifications: { orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }], take: 1 },
      },
    });
    await audit(request, { action: 'insurance.policy.list', resource: 'patientInsurancePolicy', metadata: { count: rows.length, patientScoped: Boolean(query.patientId) } });
    return rows.map(safePolicyProjection);
  });

  app.post('/policies', { preHandler: deskRoles }, async (request, reply) => {
    const input = z.object({
      patientId: uuid,
      payerId: uuid.optional(),
      planName: z.string().trim().min(2).max(160),
      memberId: z.string().trim().min(2).max(80),
      groupNumber: z.string().trim().max(80).optional(),
      relationship: z.string().trim().max(40).optional(),
      subscriberName: z.string().trim().max(160).optional(),
      branchId: uuid.optional(),
      coverageOrder: z.number().int().min(1).max(9).default(1),
      effectiveFrom: z.coerce.date().default(() => new Date()),
      effectiveTo: z.coerce.date().optional(),
    }).parse(request.body);

    if (input.effectiveTo && input.effectiveTo <= input.effectiveFrom) {
      throw app.httpErrors.badRequest('effectiveTo must be later than effectiveFrom');
    }

    const patient = await db.patient.findFirst({
      where: { id: input.patientId, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
    });
    if (!patient) throw app.httpErrors.notFound('Patient not found');
    assertBranchAccess(request, patient.branchId);
    if (input.branchId && input.branchId !== patient.branchId) throw app.httpErrors.badRequest('Policy branch must match the patient branch');

    let row;
    try {
      row = await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${request.auth.tenantId}), hashtext(${input.patientId}))`;
        if (input.payerId) {
          const payer = await tx.insurancePayer.findFirst({ where: { id: input.payerId, tenantId: request.auth.tenantId, active: true } });
          if (!payer) throw app.httpErrors.badRequest('Payer is not active for this practice');
        }
        return tx.patientInsurancePolicy.create({
          data: {
            tenantId: request.auth.tenantId, branchId: patient.branchId, patientId: input.patientId,
            payerId: input.payerId, planName: input.planName, memberId: input.memberId,
            groupNumber: input.groupNumber, relationship: input.relationship,
            subscriberName: input.subscriberName, payerReference: null,
            coverageOrder: input.coverageOrder, effectiveFrom: input.effectiveFrom,
            effectiveTo: input.effectiveTo, verificationStatus: 'pending', active: true,
          },
          include: { payer: { select: { name: true } } },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isPolicyRangeConflict(error)) {
        throw app.httpErrors.conflict('Coverage at this order overlaps an existing active policy; refresh and retry');
      }
      throw error;
    }
    await audit(request, { action: 'insurance.profile.created', resource: 'patientInsurancePolicy', resourceId: row.id, metadata: { coverageOrder: row.coverageOrder } });
    await emitBusinessEvent(request.auth.tenantId, { eventType: 'insurance.profile.created', entityType: 'patientInsurancePolicy', entityId: row.id, sourceModule: 'insurance', payload: { coverageOrder: row.coverageOrder } }).catch(() => {});
    return reply.code(201).send(safePolicyProjection(row));
  });

  app.patch('/policies/:id', { preHandler: deskRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      payerId: uuid.nullable().optional(), planName: z.string().trim().min(2).max(160).optional(),
      memberId: z.string().trim().min(2).max(80).optional(), groupNumber: z.string().trim().max(80).nullable().optional(),
      relationship: z.string().trim().max(40).nullable().optional(), subscriberName: z.string().trim().max(160).nullable().optional(),
      coverageOrder: z.number().int().min(1).max(9).optional(), effectiveFrom: z.coerce.date().optional(),
      effectiveTo: z.coerce.date().nullable().optional(), active: z.boolean().optional(),
    }).parse(request.body);
    const existing = await db.patientInsurancePolicy.findFirst({ where: { id, tenantId: request.auth.tenantId, ...branchScope(request) } });
    if (!existing) throw app.httpErrors.notFound('Policy not found');
    assertBranchAccess(request, existing.branchId);
    const effectiveFrom = input.effectiveFrom ?? existing.effectiveFrom;
    const effectiveTo = input.effectiveTo === undefined ? existing.effectiveTo : input.effectiveTo;
    if (effectiveTo && effectiveTo <= effectiveFrom) throw app.httpErrors.badRequest('effectiveTo must be later than effectiveFrom');
    let row;
    try {
      row = await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${request.auth.tenantId}), hashtext(${existing.patientId}))`;
        if (input.payerId) {
          const payer = await tx.insurancePayer.findFirst({ where: { id: input.payerId, tenantId: request.auth.tenantId, active: true } });
          if (!payer) throw app.httpErrors.badRequest('Payer is not active for this practice');
        }
        return tx.patientInsurancePolicy.update({ where: { id }, data: { ...input, effectiveFrom, effectiveTo, ...(input.memberId ? { payerReference: null, verificationStatus: 'pending', verifiedAt: null } : {}) }, include: { payer: { select: { name: true } } } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isPolicyRangeConflict(error)) throw app.httpErrors.conflict('Coverage at this order overlaps an existing active policy; refresh and retry');
      throw error;
    }
    await audit(request, { action: 'insurance.profile.updated', resource: 'patientInsurancePolicy', resourceId: row.id, metadata: { coverageOrder: row.coverageOrder, active: row.active } });
    return safePolicyProjection(row);
  });

  // ════════════════════════════════════════════════════════════════════════
  // PROVIDER REGISTRY — real configurable eligibility providers (no env flags)
  // ════════════════════════════════════════════════════════════════════════
  const providerKeySchema = z.enum(['stedi', 'optum', 'availity']);

  // List providers (catalog merged with per-tenant DB status). Never returns config.
  app.get('/providers', async request => {
    const rows = await db.insuranceProvider.findMany({ where: { tenantId: request.auth.tenantId } });
    const byKey = new Map(rows.map(r => [r.providerKey, r]));
    return INSURANCE_PROVIDERS.map(def => {
      const row = byKey.get(def.key);
      return {
        key: def.key, displayName: def.displayName, category: def.category, supportsSandbox: def.supportsSandbox, note: def.note,
        configFields: def.configFields.map(f => ({ key: f.key, label: f.label, secret: f.secret, required: f.required })),
        status: row?.status ?? 'NOT_CONFIGURED', mode: row?.mode ?? 'sandbox',
        configured: !!row && (row.status === 'SANDBOX' || row.status === 'ACTIVE') && providerRuntimeCapability(def.key, row.mode).enabled,
        simulated: row?.mode === 'sandbox',
        runtimeAvailable: !!row && providerRuntimeCapability(def.key, row.mode).enabled,
        runtimeReason: row ? providerRuntimeCapability(def.key, row.mode).reason : 'Tenant has not authorized this provider',
        lastHealthCheckAt: row?.lastHealthCheckAt ?? null, lastHealthStatus: row?.lastHealthStatus ?? null, healthMessage: row?.healthMessage ?? null,
      };
    });
  });

  // Configure a provider (encrypted config). Admin only; audited (no secrets logged).
  app.post('/providers/:key/configure', { preHandler: adminRoles }, async (request, reply) => {
    const { key } = z.object({ key: providerKeySchema }).parse(request.params);
    const def = INSURANCE_PROVIDERS.find(p => p.key === key)!;
    const { mode, config } = z.object({ mode: z.enum(['sandbox', 'production']).default('sandbox'), config: z.record(z.string(), z.string()).default({}) }).parse(request.body ?? {});
    const required = def.configFields.filter(f => f.required).map(f => f.key);
    const hasRequired = required.every(k => (config[k] ?? '').trim().length > 0);
    if (mode === 'production' && !hasRequired) throw app.httpErrors.badRequest(`Missing required config: ${required.join(', ')}`);
    const status = insStatus(def, mode, hasRequired);
    const encryptedConfig = Object.keys(config).length ? encryptSecret(JSON.stringify(config)) : null;
    const row = await db.insuranceProvider.upsert({
      where: { tenantId_providerKey: { tenantId: request.auth.tenantId, providerKey: key } },
      create: { tenantId: request.auth.tenantId, providerKey: key, displayName: def.displayName, category: 'INSURANCE', mode, status, encryptedConfig },
      update: { mode, status, ...(encryptedConfig ? { encryptedConfig } : {}) },
      select: { id: true, providerKey: true, status: true, mode: true },
    });
    await audit(request, { action: 'insurance.provider.configured', resource: 'insuranceProvider', resourceId: row.id, metadata: { providerKey: key, mode, status } });
    return reply.send(row);
  });

  // Health check (rate-limited). Verifies configured state; sandbox runs a dry probe.
  app.post('/providers/:key/health-check', { preHandler: deskRoles, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async request => {
    const { key } = z.object({ key: providerKeySchema }).parse(request.params);
    const def = INSURANCE_PROVIDERS.find(p => p.key === key)!;
    const row = await db.insuranceProvider.findFirst({ where: { tenantId: request.auth.tenantId, providerKey: key } });
    let healthStatus = 'error';
    let message = 'Provider is not configured.';
    const capability = row ? providerRuntimeCapability(key, row.mode) : null;
    if (row && (row.status === 'SANDBOX' || row.status === 'ACTIVE') && capability?.enabled) {
      healthStatus = 'healthy';
      message = key === 'stedi'
        ? (row.mode === 'sandbox' ? 'Sandbox reachable — simulated 271 response OK.' : 'Production credentials present.')
        : 'Adapter ready.';
    } else if (capability?.reason) {
      message = capability.reason;
    }
    const updated = await db.insuranceProvider.upsert({
      where: { tenantId_providerKey: { tenantId: request.auth.tenantId, providerKey: key } },
      create: { tenantId: request.auth.tenantId, providerKey: key, displayName: def.displayName, category: 'INSURANCE', status: 'NOT_CONFIGURED', lastHealthCheckAt: new Date(), lastHealthStatus: healthStatus, healthMessage: message },
      update: { lastHealthCheckAt: new Date(), lastHealthStatus: healthStatus, healthMessage: message },
      select: { providerKey: true, status: true, lastHealthStatus: true, healthMessage: true, lastHealthCheckAt: true },
    });
    await audit(request, { action: 'insurance.provider.health_check', resource: 'insuranceProvider', resourceId: row?.id ?? key, metadata: { providerKey: key, healthStatus } });
    return updated;
  });

  // ════════════════════════════════════════════════════════════════════════
  // ELIGIBILITY — backend service abstraction (frontend never decides coverage)
  // ════════════════════════════════════════════════════════════════════════
  app.post('/eligibility/check', { preHandler: deskRoles, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = z.object({
      patientId: uuid,
      payerName: z.string().trim().min(2).max(120),
      memberId: z.string().trim().min(2).max(60),
      planName: z.string().trim().max(120).optional(),
      serviceTypeCode: z.string().trim().regex(/^[A-Za-z0-9]{1,3}$/),
      providerKey: z.enum(['stedi']).default('stedi'),
      policyId: uuid.optional(),
    }).parse(request.body);
    const tenantId = request.auth.tenantId;
    const provider = await db.insuranceProvider.findFirst({ where: { tenantId, providerKey: input.providerKey } });
    if (!provider || (provider.status !== 'SANDBOX' && provider.status !== 'ACTIVE')) {
      throw app.httpErrors.badRequest('Eligibility provider is not configured. Configure Stedi (sandbox is available) first.');
    }
    const capability = providerRuntimeCapability(input.providerKey, provider.mode);
    if (!capability.enabled) throw app.httpErrors.serviceUnavailable(capability.reason ?? 'Eligibility adapter is unavailable');
    const patient = await db.patient.findFirst({
      where: { id: input.patientId, tenantId, deletedAt: null },
      select: { id: true, branchId: true, firstName: true, lastName: true, dateOfBirth: true },
    });
    if (!patient) throw app.httpErrors.notFound('Patient not found');
    assertBranchAccess(request, patient.branchId);

    const now = new Date();
    const policies = await db.patientInsurancePolicy.findMany({
      where: {
        tenantId, patientId: patient.id, branchId: patient.branchId, active: true,
        effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
        ...(input.policyId ? { id: input.policyId } : { memberId: input.memberId, payer: { name: input.payerName } }),
      },
      include: { payer: { select: { id: true, name: true, tradingPartnerServiceId: true, sourceProvider: true } } },
      take: 2,
    });
    if (policies.length !== 1 || !policies[0].payer) throw app.httpErrors.badRequest('Select one active tenant policy with a configured payer');
    const policy = policies[0];
    const policyPayer = policy.payer;
    if (!policyPayer || policy.memberId !== input.memberId || policyPayer.name !== input.payerName) throw app.httpErrors.badRequest('Policy, payer, and member details do not match');

    // Split-brain honesty: /v1/revenue-protection/eligibility/check makes a REAL
    // Stedi call when a live key is configured, while this route historically ran a
    // deterministic sandbox SIMULATOR — and mislabelled it 'production' when the
    // per-tenant provider row was in production mode without a live key. Route to the
    // SAME real Stedi adapter revenue-protection uses when it is genuinely live-
    // configured; otherwise return an explicitly SIMULATED sandbox result so invented
    // copay/deductible is never presented as a real payer (271) response. connectedCare/*
    // is owned elsewhere and is NOT modified — we reuse revenue-protection's provider.
    const liveConfigured = providerRuntimeCapability('stedi', 'production').enabled;
    let n: EligibilityWithHonesty;
    let providerMode: string;
    let raw: unknown;
    let simulated: boolean;

    if (input.providerKey === 'stedi' && provider.mode === 'production' && liveConfigured) {
      // REAL path — identical adapter to revenue-protection's eligibility check.
      let outcome;
      try {
        outcome = await createInsuranceProvider().runEligibilityCheck({
          tenantId, branchId: patient.branchId,
          patient: {
            id: patient.id, branchId: patient.branchId, firstName: patient.firstName, lastName: patient.lastName,
            dateOfBirth: patient.dateOfBirth, lifecycleStage: 'ACTIVE', churnRisk: 0, outstandingBalance: 0, lifetimeValue: 0,
          },
          payer: policyPayer,
          policy: { id: policy.id, planName: policy.planName, memberId: policy.memberId },
          serviceType: input.serviceTypeCode.toUpperCase(),
        });
      } catch (error) {
        if (error instanceof EligibilityFactsError) {
          return reply.code(422).send({
            status: 'input_incomplete', provider: input.providerKey, missing: error.missing,
            message: 'Live eligibility was not submitted because required patient, payer, provider, or service facts are missing or invalid.',
          });
        }
        if (error instanceof ProviderOperationError) {
          return reply.code(503).send({ status: 'provider_unavailable', retryable: true, provider: input.providerKey, message: 'Eligibility provider is temporarily unavailable. No eligibility result was created.' });
        }
        throw error;
      }
      providerMode = outcome.providerMode;
      // Only a genuine 'live' payer response is NOT a simulation.
      simulated = outcome.providerMode !== 'live';
      n = {
        status: outcome.coverageStatus === 'active' ? 'ACTIVE' : outcome.coverageStatus === 'inactive' ? 'INACTIVE' : 'NEEDS_REVIEW',
        coverageActive: outcome.coverageActive, planName: outcome.planName, payerName: outcome.payerName,
        copay: outcome.copay, deductibleRemaining: outcome.deductibleRemaining, coinsurance: outcome.coinsurance,
        message: outcome.eligibilityMessage, payerReference: outcome.payerReference, checkedAt: outcome.checkedAt,
        benefitDataIncomplete: outcome.benefitDataIncomplete,
        missingBenefitFields: outcome.missingBenefitFields,
      };
      raw = outcome.storeRawResponse && outcome.rawResponse ? outcome.rawResponse : { note: 'raw payer response withheld' };
    } else {
      // SIMULATED path — FORCE sandbox labeling; never present 'production' fabricated
      // data as a real result.
      const result = runStediEligibility(
        { memberId: input.memberId, payerName: input.payerName, planName: input.planName, serviceType: input.serviceTypeCode },
        'sandbox',
      );
      n = result.normalized;
      providerMode = 'sandbox';
      simulated = true;
      raw = result.raw;
    }

    const checkedAt = new Date(n.checkedAt);
    const decisive = n.status === 'ACTIVE' || n.status === 'INACTIVE';
    const expiresAt = decisive ? new Date(checkedAt.getTime() + ELIGIBILITY_DECISION_VALIDITY_DAYS * 86_400_000) : null;
    const decisionSource = providerMode === 'live' ? 'payer_live' : providerMode === 'sandbox' ? 'sandbox' : 'mock';
    const verification = await db.$transaction(async tx => {
      const created = await tx.eligibilityVerification.create({ data: {
        tenantId, branchId: patient.branchId, patientId: patient.id, providerMode,
        payerId: policy.payerId, policyId: policy.id,
        coverageStatus: n.status, coverageActive: n.coverageActive, planName: n.planName, payerName: n.payerName,
        copay: n.copay,
        deductibleRemaining: n.deductibleRemaining,
        coinsurance: n.coinsurance,
        eligibilityMessage: n.message, payerReference: n.payerReference,
        checkedAt, decisionSource, expiresAt,
        normalizedResponse: { ...n, simulated } as unknown as object, rawResponse: raw as object,
      }, select: { id: true, checkedAt: true, decisionSource: true, expiresAt: true } });
      const decisiveVerificationAt = n.status === 'NEEDS_REVIEW' ? null : new Date();
      await tx.patientInsurancePolicy.update({
        where: { id: policy.id },
        data: { verificationStatus: n.status === 'ACTIVE' ? 'verified' : n.status === 'INACTIVE' ? 'inactive' : 'needs_review', verifiedAt: decisiveVerificationAt },
      });
      if (policy.coverageOrder === 1) {
        await tx.patient.update({ where: { id: patient.id }, data: { eligibilityStatus: n.status, eligibilityLastVerifiedAt: decisiveVerificationAt } });
      }
      return created;
    });
    // Audit WITHOUT PHI — never log the member ID.
    await audit(request, { action: 'insurance.eligibility.checked', resource: 'eligibilityVerification', resourceId: verification.id, metadata: { providerKey: input.providerKey, status: n.status, mode: providerMode, simulated } });
    await emitBusinessEvent(tenantId, { eventType: 'insurance.eligibility.completed', entityType: 'eligibilityVerification', entityId: verification.id, sourceModule: 'insurance', payload: { status: n.status } }).catch(() => {});

    return reply.code(201).send({
      verificationId: verification.id, status: n.status, coverageActive: n.coverageActive,
      planName: n.planName, payerName: n.payerName,
      copay: n.missingBenefitFields?.includes('copay') ? null : n.copay,
      deductibleRemaining: n.missingBenefitFields?.includes('deductibleRemaining') ? null : n.deductibleRemaining,
      coinsurance: n.missingBenefitFields?.includes('coinsurance') ? null : n.coinsurance,
      benefitDataIncomplete: n.benefitDataIncomplete ?? false,
      missingBenefitFields: n.missingBenefitFields ?? [],
      message: n.message,
      payerReference: redactMemberEquivalentReference(n.payerReference, input.memberId),
      maskedMemberId: maskedMemberIdentifier(input.memberId), providerMode, mode: providerMode, simulated,
      checkedAt: verification.checkedAt, source: verification.decisionSource, expiresAt: verification.expiresAt,
    });
  });

  // Eligibility history (no member IDs are persisted; PHI-minimal).
  app.get('/eligibility/history', { preHandler: insuranceRead }, async request => {
    const q = z.object({ patientId: uuid.optional(), limit: z.coerce.number().min(1).max(100).default(25) }).parse(request.query);
    const rows = await db.eligibilityVerification.findMany({
      where: { tenantId: request.auth.tenantId, ...branchScope(request), ...(q.patientId ? { patientId: q.patientId } : {}) },
      orderBy: [{ checkedAt: 'desc' }, { createdAt: 'desc' }, { updatedAt: 'desc' }], take: q.limit,
      select: { id: true, patientId: true, coverageStatus: true, coverageActive: true, planName: true, payerName: true, copay: true, deductibleRemaining: true, coinsurance: true, eligibilityMessage: true, providerMode: true, checkedAt: true, reviewedAt: true, reviewedByUserId: true, decisionSource: true, expiresAt: true, normalizedResponse: true },
    });
    const pIds = [...new Set(rows.map(r => r.patientId))];
    const patients = pIds.length ? await db.patient.findMany({ where: { id: { in: pIds }, tenantId: request.auth.tenantId }, select: { id: true, firstName: true, lastName: true } }) : [];
    const pmap = new Map(patients.map(p => [p.id, `${p.firstName} ${p.lastName}`]));
    await audit(request, { action: 'insurance.eligibility.history.read', resource: 'eligibilityVerification', metadata: { count: rows.length, patientScoped: Boolean(q.patientId) } });
    return rows.map(r => {
      const missing = missingBenefitFields(r.normalizedResponse);
      const decision = eligibilityDecisionMetadata(r);
      return {
        ...r,
        normalizedResponse: undefined,
        coverageStatus: decision.fresh ? r.coverageStatus : 'EXPIRED',
        coverageActive: decision.fresh && isConfirmedActiveCoverage(r.coverageStatus, r.coverageActive, r.providerMode),
        copay: missing.has('copay') || r.copay == null ? null : Number(r.copay),
        deductibleRemaining: missing.has('deductibleRemaining') || r.deductibleRemaining == null ? null : Number(r.deductibleRemaining),
        coinsurance: missing.has('coinsurance') || r.coinsurance == null ? null : Number(r.coinsurance),
        reviewedAt: decision.reviewedAt?.toISOString() ?? null,
        reviewedBy: decision.reviewedBy,
        source: decision.source,
        expiresAt: decision.expiresAt?.toISOString() ?? null,
        expired: !decision.fresh,
        priorAuthRequired: priorAuthRequirement(r.normalizedResponse),
        patientName: pmap.get(r.patientId) ?? 'Unknown',
      };
    });
  });
};
