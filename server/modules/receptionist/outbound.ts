import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { env } from '../../config/env';
import {
  retellConfigStatus,
  createPhoneCall,
  findRetellCallsByMetadata,
  stopPhoneCall,
} from '../../lib/retell';
import { isDestinationOptedOut, isSuppressed, isValidE164, toE164 } from '../../lib/campaigns';
import { requireRoles } from '../../plugins/roles';
import {
  hasReceptionistPermission,
  RECEPTIONIST_PERMISSIONS,
  requireAnyReceptionistPermission,
  requireReceptionistPermission,
} from '../../lib/receptionist/accessControl';
import { agentReadinessReason } from '../../lib/receptionist/agentReadiness';
import { runWithTenantContext } from '../../lib/tenantContext';
import { Prisma } from '../../generated/prisma/client';
import { fingerprintJson } from './intakeContract';
import {
  authorizeOutboundProviderIntentTx,
  compatibleVoiceConsentEventTx,
  isChannelSuppressedTx,
} from '../../lib/receptionist/dncFence';
import {
  issueProviderIntentCorrelation,
  PROVIDER_INTENT_METADATA,
  providerIntentMetadataForRetell,
} from '../../lib/receptionist/providerIntentCorrelation';
import { validateProviderTerminalAttestation } from '../../lib/receptionist/providerReconciliation';
import { stopTenantOutboundEmergency } from '../../lib/receptionist/outboundEmergencyStop';
import { resolveReceptionistProviderCallOwner } from '../../lib/tenantIngressResolvers';
import { promoteProviderIntentUncertainty } from '../../lib/receptionist/providerReconciliationFence';
import {
  assertBookingRequestBranchAccess,
  bookingRequestEvidenceSummary,
  bookingRequestBranchEvidenceInclude,
  denyBookingRequestAccess,
  hydrateBookingRequestEvidence,
  lockBookingRequestLifecycle,
  normalizeBookingRequestMutationError,
  resolveBookingRequestBranch,
  type BookingRequestBranchEvidence,
} from '../../lib/receptionist/bookingRequestBranch';

const uuid = z.string().uuid();
const idParam = z.object({ id: uuid });
const writeRoles = requireReceptionistPermission(RECEPTIONIST_PERMISSIONS.MANAGE);
const bookingReviewRoles = requireReceptionistPermission(RECEPTIONIST_PERMISSIONS.BOOKING_REVIEW);
const callArtifactRead = requireReceptionistPermission(RECEPTIONIST_PERMISSIONS.CALL_ARTIFACTS_READ);
const reconciliationRoles = requireReceptionistPermission(RECEPTIONIST_PERMISSIONS.RECONCILE);
const contextRead = requireAnyReceptionistPermission(
  RECEPTIONIST_PERMISSIONS.MANAGE,
  RECEPTIONIST_PERMISSIONS.BOOKING_REVIEW,
  RECEPTIONIST_PERMISSIONS.CALL_ARTIFACTS_READ,
);
const ownerAdminRoles = requireRoles('OWNER', 'ADMIN');
const REQUIRED_FIELD_KEYS = ['firstName', 'lastName', 'phone', 'email', 'preferredBranch', 'preferredService', 'preferredDateTime'] as const;
const RUNNABLE_CAMPAIGN_STATUS = 'RUNNING';
const DIALABLE_TARGET_STATUS = 'PENDING';
const OUTBOUND_PURPOSES = ['CARE_COORDINATION', 'APPOINTMENT_REMINDER', 'PATIENT_REACTIVATION'] as const;
const OUTBOUND_LEGAL_BASES = ['EXPLICIT_CONSENT', 'TREATMENT_OPERATIONS'] as const;
const STRICT_HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const CLIENT_LAUNCH_ATTEMPT_SCOPE = 'receptionist.outbound-client-attempt';
export const MAX_TENANT_ACTIVE_CALLS = 3;
export const DEFAULT_VOICE_MINUTES_LIMIT = 500;

type ProviderBoundaryTestStage = 'before_suppression_fence' | 'suppression_fence_acquired' | 'provider_intent_committed' | 'before_provider_binding_lock' | 'provider_binding_committed';
let providerBoundaryTestHook: ((stage: ProviderBoundaryTestStage) => Promise<void>) | null = null;

/** Deterministic interleaving support for integration tests only. */
export function setProviderBoundaryTestHookForTests(hook: ((stage: ProviderBoundaryTestStage) => Promise<void>) | null) {
  if (env.NODE_ENV === 'production') throw new Error('provider boundary test hooks are disabled in production');
  providerBoundaryTestHook = hook;
}

function sameOptionalIdentity(provided: string | undefined, stored: string | null): boolean {
  if (provided === undefined) return true;
  return provided.trim().toLocaleLowerCase() === (stored ?? '').trim().toLocaleLowerCase();
}

type OutboundAuthorityFingerprintInput = {
  id: string;
  bookingMode: string;
  purpose: string | null;
  legalBasis: string | null;
  policyVersion: string | null;
  agentId: string | null;
  receptionistCampaignId: string | null;
  defaultBranchId: string | null;
  defaultService: string | null;
  script: string;
  requiredFields: string[];
  customQuestions: unknown;
  consentText: string | null;
  humanHandoffInstruction: string | null;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  maxRetryAttempts: number;
  receptionistCampaign?: {
    intakeSchemaRevision: number;
    intakeSchemaAttestedRevision: number | null;
    intakeSchemaFingerprint: string | null;
    intakeToolFingerprint: string | null;
  } | null;
  agent?: { providerAgentId: string | null; providerVersion: number | null } | null;
};

function outboundAuthorityFingerprint(campaign: OutboundAuthorityFingerprintInput): string {
  return fingerprintJson({
    outboundCampaignId: campaign.id,
    bookingMode: campaign.bookingMode,
    purpose: campaign.purpose,
    legalBasis: campaign.legalBasis,
    policyVersion: campaign.policyVersion,
    agentId: campaign.agentId,
    receptionistCampaignId: campaign.receptionistCampaignId,
    defaultBranchId: campaign.defaultBranchId,
    defaultService: campaign.defaultService,
    script: campaign.script,
    requiredFields: campaign.requiredFields,
    customQuestions: campaign.customQuestions,
    consentText: campaign.consentText,
    humanHandoffInstruction: campaign.humanHandoffInstruction,
    quietHoursStart: campaign.quietHoursStart,
    quietHoursEnd: campaign.quietHoursEnd,
    maxRetryAttempts: campaign.maxRetryAttempts,
    receptionistCampaignRevision: campaign.receptionistCampaign?.intakeSchemaRevision ?? null,
    receptionistCampaignAttestedRevision: campaign.receptionistCampaign?.intakeSchemaAttestedRevision ?? null,
    receptionistCampaignFingerprint: campaign.receptionistCampaign?.intakeSchemaFingerprint ?? null,
    toolFingerprint: campaign.receptionistCampaign?.intakeToolFingerprint ?? null,
    providerAgentId: campaign.agent?.providerAgentId ?? null,
    providerVersion: campaign.agent?.providerVersion ?? null,
  });
}

export function isTargetDialable(status: string, attempts: number, maxRetryAttempts: number): boolean {
  return status === DIALABLE_TARGET_STATUS && attempts <= maxRetryAttempts;
}

export function targetStatusAfterOutcome(
  outcome: string,
  attempts: number,
  maxRetryAttempts: number,
): 'PENDING' | 'COMPLETED' | 'FAILED' | 'OPTED_OUT' | null {
  if (outcome === 'OPTED_OUT') return 'OPTED_OUT';
  if (['BOOKED', 'NOT_INTERESTED', 'ESCALATED'].includes(outcome)) return 'COMPLETED';
  if (['NO_ANSWER', 'VOICEMAIL', 'FAILED'].includes(outcome)) {
    return attempts <= maxRetryAttempts ? 'PENDING' : 'FAILED';
  }
  return null;
}

async function outboundStopped(tenantId: string): Promise<boolean> {
  const usage = await db.tenantAiUsage.findUnique({ where: { tenantId }, select: { killSwitch: true } });
  return usage?.killSwitch === true;
}

async function targetIdentityIsBound(
  tenantId: string,
  target: { patientId?: string | null; leadId?: string | null },
  destination: string,
): Promise<boolean> {
  if (Boolean(target.patientId) === Boolean(target.leadId)) return false;
  return runWithTenantContext(tenantId, async tx => {
    const identity = target.patientId
      ? await tx.patient.findFirst({ where: { id: target.patientId, tenantId, deletedAt: null }, select: { phone: true } })
      : await tx.lead.findFirst({ where: { id: target.leadId!, tenantId }, select: { phone: true } });
    return Boolean(identity && isValidE164(toE164(identity.phone ?? '')) && toE164(identity.phone ?? '') === destination);
  });
}

async function lockOutboundConfiguration(tx: Prisma.TransactionClient, tenantId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-config:${tenantId}`}::text, 0))::text AS locked`;
}

async function lockOutboundDispatch(tx: Prisma.TransactionClient, tenantId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-outbound-dispatch:${tenantId}`}::text, 0))::text AS locked`;
}

async function auditOutboundMutation(
  tx: Prisma.TransactionClient,
  request: FastifyRequest,
  event: { action: string; resource: string; resourceId: string; metadata?: Prisma.InputJsonObject },
) {
  await tx.auditEvent.create({ data: {
    tenantId: request.auth.tenantId,
    actorUserId: request.auth.userId,
    action: event.action,
    resource: event.resource,
    resourceId: event.resourceId,
    requestId: request.id,
    ipAddress: request.ip,
    userAgent: request.headers['user-agent'],
    metadata: event.metadata,
  } });
}

async function validateOutboundAssignments(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    clinicId: string;
    agentId: string | null | undefined;
    branchId: string | null | undefined;
    requireReady: boolean;
    bookingMode: 'APPOINTMENT_REQUEST_ONLY' | 'DIRECT_BOOKING_IF_SLOT_AVAILABLE';
    receptionistCampaignId: string | null | undefined;
    defaultService: string | null | undefined;
    purpose: string | null | undefined;
    legalBasis: string | null | undefined;
    policyVersion: string | null | undefined;
    quietHoursStart: string | null | undefined;
    quietHoursEnd: string | null | undefined;
  },
) {
  const clinic = await tx.receptionistClinic.findFirst({
    where: { id: input.clinicId, tenantId: input.tenantId, active: true },
    select: { id: true, timezone: true },
  });
  if (!clinic) throw new Error('clinic_inactive_or_foreign');
  const quietHoursReason = quietHoursConfigurationReason(
    input.quietHoursStart,
    input.quietHoursEnd,
    clinic.timezone,
    input.requireReady,
  );
  if (quietHoursReason) throw new Error(quietHoursReason);
  if (input.branchId) {
    const branch = await tx.branch.findFirst({ where: { id: input.branchId, tenantId: input.tenantId, active: true }, select: { id: true } });
    if (!branch) throw new Error('branch_inactive_or_foreign');
    const mappedLocation = await tx.receptionistLocation.findFirst({
      where: { tenantId: input.tenantId, clinicId: input.clinicId, branchId: input.branchId, active: true },
      select: { id: true },
    });
    if (!mappedLocation) throw new Error('branch_not_mapped_to_clinic');
  }
  if (!input.purpose?.trim() || !input.legalBasis?.trim() || !input.policyVersion?.trim()) {
    if (input.requireReady || input.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE') throw new Error('outbound_purpose_or_legal_basis_missing');
  }
  if (!input.agentId) {
    if (input.requireReady || input.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE') throw new Error('agent_unlinked');
    return;
  }
  const agent = await tx.receptionistAgent.findFirst({ where: { id: input.agentId, tenantId: input.tenantId, clinicId: input.clinicId } });
  if (!agent) throw new Error('agent_scope_mismatch');
  if (!agent.active) throw new Error('agent_inactive');
  if (input.requireReady || input.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE') {
    const reason = agentReadinessReason(agent);
    if (reason) throw new Error(reason);
  }
  if (input.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE') {
    if (!input.receptionistCampaignId) throw new Error('direct_booking_authority_unlinked');
    if (!input.branchId) throw new Error('direct_booking_branch_missing');
    if (!input.defaultService?.trim()) throw new Error('direct_booking_service_missing');
    const authority = await tx.receptionistCampaign.findFirst({
      where: {
        id: input.receptionistCampaignId,
        tenantId: input.tenantId,
        clinicId: input.clinicId,
        status: 'ACTIVE',
      },
      select: {
        id: true, agentId: true, appointmentType: true, eligibleLocationIds: true,
        intakeSchemaRevision: true, intakeSchemaAttestedRevision: true,
        intakeSchemaSnapshot: true, intakeSchemaFingerprint: true, intakeToolFingerprint: true,
        intakeSchemaProviderAgentId: true, intakeSchemaProviderVersion: true,
        intakeSchemaResponseEngineId: true, intakeSchemaResponseEngineVersion: true,
      },
    });
    if (!authority) throw new Error('direct_booking_authority_inactive_or_foreign');
    if (authority.agentId !== agent.id) throw new Error('direct_booking_agent_mismatch');
    const snapshotValid = authority.intakeSchemaSnapshot
      && typeof authority.intakeSchemaSnapshot === 'object'
      && !Array.isArray(authority.intakeSchemaSnapshot)
      && authority.intakeSchemaFingerprint === fingerprintJson(authority.intakeSchemaSnapshot);
    const deploymentValid = snapshotValid
      && authority.intakeSchemaAttestedRevision === authority.intakeSchemaRevision
      && authority.intakeToolFingerprint === agent.providerBookToolFingerprint
      && authority.intakeSchemaProviderAgentId === agent.providerAgentId
      && authority.intakeSchemaProviderVersion === agent.providerVersion
      && authority.intakeSchemaResponseEngineId === agent.providerResponseEngineId
      && authority.intakeSchemaResponseEngineVersion === agent.providerResponseEngineVersion;
    if (!deploymentValid) throw new Error('direct_booking_authority_unattested');
    if (authority.appointmentType.trim() !== input.defaultService.trim()) throw new Error('direct_booking_service_mismatch');
    const mapped = await tx.receptionistLocation.findFirst({
      where: {
        tenantId: input.tenantId, clinicId: input.clinicId, branchId: input.branchId,
        active: true, id: { in: authority.eligibleLocationIds },
      },
      select: { id: true },
    });
    if (!mapped) throw new Error('direct_booking_branch_not_eligible');
  }
}

function outboundAssignmentReason(error: unknown) {
  const reason = error instanceof Error ? error.message : '';
  return [
    'clinic_inactive_or_foreign', 'branch_inactive_or_foreign', 'branch_not_mapped_to_clinic', 'agent_unlinked', 'agent_scope_mismatch',
    'agent_inactive', 'agent_unverified', 'agent_configuration_changed', 'agent_verification_stale',
    'outbound_purpose_or_legal_basis_missing', 'direct_booking_authority_unlinked', 'direct_booking_branch_missing',
    'direct_booking_service_missing', 'direct_booking_authority_inactive_or_foreign', 'direct_booking_agent_mismatch',
    'direct_booking_authority_unattested', 'direct_booking_service_mismatch', 'direct_booking_branch_not_eligible',
    'direct_booking_authority_immutable', 'outbound_authority_immutable', 'outbound_authority_approval_required',
    'quiet_hours_missing', 'quiet_hours_incomplete', 'quiet_hours_invalid', 'quiet_hours_equal', 'quiet_hours_timezone_invalid',
  ].includes(reason) ? reason : null;
}

function providerIntentBlockReason(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  // Prisma includes the source invocation in some database error messages. A
  // broad substring check can therefore mistake a different trigger failure
  // for a known compliance rejection merely because the nearby source names
  // one of our sentinel errors. Match direct application sentinels exactly,
  // and database-raised messages only in Prisma/Postgres message fields.
  const direct = (sentinel: string) => message === sentinel;
  const raised = (phrase: string) => {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:ERROR:\\s*|message:\\s*["'])${escaped}(?:["'\\n]|$)`, 'i').test(message);
  };
  if (direct('outbound_provider_intent_suppressed')
    || raised('Outbound provider intent is suppressed at the linearization point')
    || raised('Outbound provider intent is denied by latest legacy patient consent')) return 'shared_suppression_gate';
  if (direct('outbound_provider_intent_consent_missing')
    || raised('Outbound provider intent requires immutable compatible voice consent evidence')
    || raised('Outbound provider intent voice consent is stale, revoked, expired, or incompatible')) return 'positive_voice_consent_missing';
  if (direct('outbound_provider_intent_target_missing')
    || direct('outbound_provider_intent_destination_mismatch')
    || raised('Outbound provider intent target is not the exact claimed destination')) return 'target_identity_changed';
  if (raised('Outbound provider intent campaign authority/purpose/policy is not current')
    || raised('Outbound provider intent is missing exact authority evidence')) return 'campaign_authority_invalid';
  return null;
}

// --- Quiet-hours enforcement (per outbound campaign, clinic timezone) --------
function parseHm(value?: string | null): number | null {
  if (!value) return null;
  const normalized = value.trim();
  if (!STRICT_HH_MM.test(normalized)) return null;
  const [hour, minute] = normalized.split(':');
  const h = Number(hour);
  const min = Number(minute);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function timezoneIsValid(timezone: string): boolean {
  if (!timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function quietHoursConfigurationReason(
  start: string | null | undefined,
  end: string | null | undefined,
  timezone: string,
  required: boolean,
): 'quiet_hours_missing' | 'quiet_hours_incomplete' | 'quiet_hours_invalid' | 'quiet_hours_equal' | 'quiet_hours_timezone_invalid' | null {
  const hasStart = typeof start === 'string' && start.trim().length > 0;
  const hasEnd = typeof end === 'string' && end.trim().length > 0;
  if (!hasStart && !hasEnd) return required ? 'quiet_hours_missing' : null;
  if (hasStart !== hasEnd) return 'quiet_hours_incomplete';
  const parsedStart = parseHm(start);
  const parsedEnd = parseHm(end);
  if (parsedStart === null || parsedEnd === null) return 'quiet_hours_invalid';
  if (parsedStart === parsedEnd) return 'quiet_hours_equal';
  if (!timezoneIsValid(timezone)) return 'quiet_hours_timezone_invalid';
  return null;
}

function nowMinutesInTz(timezone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    const h = Number(parts.find(p => p.type === 'hour')?.value);
    const min = Number(parts.find(p => p.type === 'minute')?.value);
    if (Number.isNaN(h) || Number.isNaN(min)) return null;
    return (h % 24) * 60 + min;
  } catch {
    return null;
  }
}

// True when "now" (in the clinic timezone) falls inside the campaign's quiet
// window. Handles overnight windows (e.g. 21:00–08:00 wraps midnight). Invalid
// configuration is treated as quiet so callers fail closed.
export function isWithinQuietHours(start: string | null | undefined, end: string | null | undefined, timezone: string): boolean {
  const s = parseHm(start);
  const e = parseHm(end);
  if (s === null || e === null || s === e || !timezoneIsValid(timezone)) return true;
  const now = nowMinutesInTz(timezone);
  if (now === null) return true;
  return s < e ? now >= s && now < e : now >= s || now < e;
}

// Registered INSIDE receptionistRoutes, so it inherits the ai_receptionist
// feature gate and the authenticated scope.
export const outboundRoutes: FastifyPluginAsync = async app => {
  // Tenant operators can stop outbound immediately without waiting for a
  // platform operator. This intentionally reuses the existing tenant-wide AI
  // kill switch so there is one authoritative emergency control. The platform
  // control-tower endpoint remains an independent administrative path.
  app.get('/outbound-control', { preHandler: contextRead }, async request => {
    const usage = await db.tenantAiUsage.findUnique({
      where: { tenantId: request.auth.tenantId },
      select: { killSwitch: true, killSwitchReason: true, updatedAt: true },
    });
    return {
      stopped: usage?.killSwitch === true,
      reason: usage?.killSwitch ? usage.killSwitchReason : null,
      changedAt: usage?.killSwitch ? usage.updatedAt : null,
    };
  });

  app.post('/outbound-control', { preHandler: ownerAdminRoles }, async request => {
    // Tenant operators may always fail safe. Only the independent platform
    // control-tower can clear the global AI kill switch, preventing a tenant
    // session from overriding a platform-imposed safety stop.
    const body = z.object({ stopped: z.literal(true), reason: z.string().trim().min(5).max(500) }).parse(request.body);
    // Tenant and platform control planes share one serialized state machine, so
    // a bound call is claimed before provider I/O and can be stopped at most
    // once across concurrent requests from either plane.
    const activeCancellation = await stopTenantOutboundEmergency({
      tenantId: request.auth.tenantId,
      reason: body.reason,
      actor: { id: request.auth.userId, role: request.auth.role, requestId: request.id },
      source: 'tenant',
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
    return {
      stopped: true,
      activeCancellation,
    };
  });

  // ----- Retell setup status (no secrets exposed) -------------------------
  app.get('/retell-status', { preHandler: writeRoles }, async request => {
    const status = retellConfigStatus();
    const linkedAgents = await db.receptionistAgent.findMany({
      where: { tenantId: request.auth.tenantId, active: true },
      select: {
        active: true, providerAgentId: true, providerVersion: true, providerStatus: true,
        providerConfigRevision: true, providerVerifiedRevision: true, providerVerifiedAt: true,
        providerVerificationExpiresAt: true,
      },
    });
    const readyAgents = linkedAgents.filter(agent => !agentReadinessReason(agent)).length;
    return {
      configured: status.configured && readyAgents > 0,
      mock: status.mock,
      missing: [...status.missing, ...(readyAgents ? [] : ['AGENT_DEPLOYMENT'])],
      readyAgents,
      adhocTestCallsAllowed: status.mock && env.NODE_ENV !== 'production',
      checklist: [
        { key: 'RETELL_API_KEY', label: 'Retell API key', set: !status.missing.includes('RETELL_API_KEY') },
        { key: 'RETELL_FROM_NUMBER', label: 'Outbound caller number', set: !status.missing.includes('RETELL_FROM_NUMBER') },
        { key: 'AGENT_DEPLOYMENT', label: 'Published agent deployment', set: readyAgents > 0 },
      ],
    };
  });

  // ----- Outbound campaigns ----------------------------------------------
  const campaignCreate = z.object({
    clinicId: uuid,
    agentId: uuid.optional().nullable(),
    receptionistCampaignId: uuid.optional().nullable(),
    name: z.string().trim().min(2).max(160),
    script: z.string().trim().min(2).max(4000),
    purpose: z.enum(OUTBOUND_PURPOSES).optional().nullable(),
    legalBasis: z.enum(OUTBOUND_LEGAL_BASES).optional().nullable(),
    policyVersion: z.string().trim().min(3).max(80).optional().nullable(),
    requiredFields: z.array(z.enum(REQUIRED_FIELD_KEYS)).default(['firstName', 'lastName', 'phone']),
    customQuestions: z.any().optional(),
    consentText: z.string().max(2000).optional().nullable(),
    humanHandoffInstruction: z.string().max(1000).optional().nullable(),
    bookingMode: z.enum(['APPOINTMENT_REQUEST_ONLY', 'DIRECT_BOOKING_IF_SLOT_AVAILABLE']).default('APPOINTMENT_REQUEST_ONLY'),
    defaultBranchId: uuid.optional().nullable(),
    defaultService: z.string().max(160).optional().nullable(),
    quietHoursStart: z.string().trim().regex(STRICT_HH_MM).optional().nullable(),
    quietHoursEnd: z.string().trim().regex(STRICT_HH_MM).optional().nullable(),
    maxRetryAttempts: z.number().int().min(0).max(10).default(1),
  });
  const campaignUpdate = campaignCreate.partial().omit({ clinicId: true }).extend({
    status: z.enum(['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED']).optional(),
  });

  app.get('/outbound-campaigns', { preHandler: contextRead }, async request => {
    const query = z.object({ clinicId: uuid.optional() }).parse(request.query);
    return db.receptionistOutboundCampaign.findMany({
      where: { tenantId: request.auth.tenantId, ...(query.clinicId ? { clinicId: query.clinicId } : {}) },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { targets: true, callLogs: true } } },
    });
  });

  app.get('/outbound-campaigns/:id', { preHandler: callArtifactRead }, async request => {
    const { id } = idParam.parse(request.params);
    const row = await db.receptionistOutboundCampaign.findFirst({ where: { id, tenantId: request.auth.tenantId }, include: { targets: { orderBy: { createdAt: 'asc' } } } });
    if (!row) throw app.httpErrors.notFound('Campaign not found');
    return row;
  });

  app.post('/outbound-campaigns', { preHandler: writeRoles }, async (request, reply) => {
    const input = campaignCreate.parse(request.body);
    try {
      const row = await runWithTenantContext(request.auth.tenantId, async tx => {
        await lockOutboundConfiguration(tx, request.auth.tenantId);
        await validateOutboundAssignments(tx, {
          tenantId: request.auth.tenantId, clinicId: input.clinicId, agentId: input.agentId, branchId: input.defaultBranchId,
          bookingMode: input.bookingMode, receptionistCampaignId: input.receptionistCampaignId,
          defaultService: input.defaultService, purpose: input.purpose, legalBasis: input.legalBasis, policyVersion: input.policyVersion,
          quietHoursStart: input.quietHoursStart, quietHoursEnd: input.quietHoursEnd,
          requireReady: false,
        });
        const { customQuestions, defaultBranchId, agentId, receptionistCampaignId, ...rest } = input;
        const created = await tx.receptionistOutboundCampaign.create({
          data: {
            tenantId: request.auth.tenantId, ...rest, agentId: agentId ?? undefined,
            receptionistCampaignId: receptionistCampaignId ?? undefined,
            defaultBranchId: defaultBranchId ?? undefined, customQuestions: customQuestions ?? undefined,
          },
        });
        await auditOutboundMutation(tx, request, {
          action: 'receptionist.campaign.created', resource: 'receptionistOutboundCampaign', resourceId: created.id,
          metadata: { name: created.name, bookingMode: created.bookingMode, agentId: created.agentId, status: created.status },
        });
        return created;
      });
      return reply.code(201).send(row);
    } catch (error) {
      const reason = outboundAssignmentReason(error);
      if (reason) throw app.httpErrors.conflict(`Outbound campaign configuration is not deployable: ${reason}.`);
      throw error;
    }
  });

  app.patch('/outbound-campaigns/:id', { preHandler: writeRoles }, async request => {
    const { id } = idParam.parse(request.params);
    const input = campaignUpdate.parse(request.body);
    try {
      return await runWithTenantContext(request.auth.tenantId, async tx => {
        await lockOutboundConfiguration(tx, request.auth.tenantId);
        const existing = await tx.receptionistOutboundCampaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
        if (!existing) throw app.httpErrors.notFound('Campaign not found');
        const nextStatus = input.status ?? existing.status;
        if (input.status === 'SCHEDULED' || input.status === 'RUNNING') {
          throw new Error('outbound_authority_approval_required');
        }
        const nextBookingMode = input.bookingMode ?? existing.bookingMode;
        const authorityChanged = [
          input.agentId !== undefined && input.agentId !== existing.agentId,
          input.receptionistCampaignId !== undefined && input.receptionistCampaignId !== existing.receptionistCampaignId,
          input.bookingMode !== undefined && input.bookingMode !== existing.bookingMode,
          input.defaultBranchId !== undefined && input.defaultBranchId !== existing.defaultBranchId,
          input.defaultService !== undefined && input.defaultService !== existing.defaultService,
          input.script !== undefined && input.script !== existing.script,
          input.purpose !== undefined && input.purpose !== existing.purpose,
          input.legalBasis !== undefined && input.legalBasis !== existing.legalBasis,
          input.policyVersion !== undefined && input.policyVersion !== existing.policyVersion,
          input.consentText !== undefined && input.consentText !== existing.consentText,
          input.humanHandoffInstruction !== undefined && input.humanHandoffInstruction !== existing.humanHandoffInstruction,
          input.quietHoursStart !== undefined && input.quietHoursStart !== existing.quietHoursStart,
          input.quietHoursEnd !== undefined && input.quietHoursEnd !== existing.quietHoursEnd,
          input.maxRetryAttempts !== undefined && input.maxRetryAttempts !== existing.maxRetryAttempts,
          input.requiredFields !== undefined && fingerprintJson(input.requiredFields) !== fingerprintJson(existing.requiredFields),
          input.customQuestions !== undefined && fingerprintJson(input.customQuestions) !== fingerprintJson(existing.customQuestions),
        ].some(Boolean);
        const hasCalls = authorityChanged
          ? await tx.receptionistCallLog.count({ where: { tenantId: request.auth.tenantId, outboundCampaignId: existing.id } }) > 0
          : false;
        if ((existing.status === 'SCHEDULED' || existing.status === 'RUNNING' || hasCalls) && authorityChanged) {
          throw new Error('outbound_authority_immutable');
        }
        await validateOutboundAssignments(tx, {
          tenantId: request.auth.tenantId,
          clinicId: existing.clinicId,
          agentId: input.agentId === undefined ? existing.agentId : input.agentId,
          branchId: input.defaultBranchId === undefined ? existing.defaultBranchId : input.defaultBranchId,
          bookingMode: nextBookingMode,
          receptionistCampaignId: input.receptionistCampaignId === undefined ? existing.receptionistCampaignId : input.receptionistCampaignId,
          defaultService: input.defaultService === undefined ? existing.defaultService : input.defaultService,
          purpose: input.purpose === undefined ? existing.purpose : input.purpose,
          legalBasis: input.legalBasis === undefined ? existing.legalBasis : input.legalBasis,
          policyVersion: input.policyVersion === undefined ? existing.policyVersion : input.policyVersion,
          quietHoursStart: input.quietHoursStart === undefined ? existing.quietHoursStart : input.quietHoursStart,
          quietHoursEnd: input.quietHoursEnd === undefined ? existing.quietHoursEnd : input.quietHoursEnd,
          requireReady: nextStatus === 'SCHEDULED' || nextStatus === 'RUNNING',
        });
        const { customQuestions, ...rest } = input;
        const row = await tx.receptionistOutboundCampaign.update({ where: { id }, data: {
          ...rest,
          ...(customQuestions !== undefined ? { customQuestions: customQuestions ?? undefined } : {}),
          ...(authorityChanged ? {
            authorityApprovedAt: null, authorityApprovedById: null, authorityFingerprint: null,
          } : {}),
        } });
        await auditOutboundMutation(tx, request, {
          action: 'receptionist.campaign.updated', resource: 'receptionistOutboundCampaign', resourceId: id,
          metadata: { status: row.status, agentId: row.agentId },
        });
        return row;
      });
    } catch (error) {
      const reason = outboundAssignmentReason(error);
      if (reason) throw app.httpErrors.conflict(`Outbound campaign configuration is not deployable: ${reason}.`);
      throw error;
    }
  });

  app.post('/outbound-campaigns/:id/approve', { preHandler: [ownerAdminRoles, writeRoles] }, async request => {
    const { id } = idParam.parse(request.params);
    const body = z.object({
      approvalConfirmed: z.literal(true),
      status: z.enum(['SCHEDULED', 'RUNNING']),
    }).strict().parse(request.body);
    try {
      return await runWithTenantContext(request.auth.tenantId, async tx => {
        await lockOutboundConfiguration(tx, request.auth.tenantId);
        const campaign = await tx.receptionistOutboundCampaign.findFirst({
          where: { id, tenantId: request.auth.tenantId },
          include: { receptionistCampaign: true, agent: true },
        });
        if (!campaign) throw app.httpErrors.notFound('Campaign not found');
        await validateOutboundAssignments(tx, {
          tenantId: request.auth.tenantId,
          clinicId: campaign.clinicId,
          agentId: campaign.agentId,
          branchId: campaign.defaultBranchId,
          bookingMode: campaign.bookingMode,
          receptionistCampaignId: campaign.receptionistCampaignId,
          defaultService: campaign.defaultService,
          purpose: campaign.purpose,
          legalBasis: campaign.legalBasis,
          policyVersion: campaign.policyVersion,
          quietHoursStart: campaign.quietHoursStart,
          quietHoursEnd: campaign.quietHoursEnd,
          requireReady: true,
        });
        const authorityFingerprint = outboundAuthorityFingerprint(campaign);
        const approved = await tx.receptionistOutboundCampaign.update({ where: { id }, data: {
          status: body.status,
          authorityApprovedAt: new Date(),
          authorityApprovedById: request.auth.userId,
          authorityFingerprint,
        } });
        await auditOutboundMutation(tx, request, {
          action: 'receptionist.outbound.authorityApproved',
          resource: 'receptionistOutboundCampaign',
          resourceId: id,
          metadata: {
            status: approved.status,
            policyVersion: approved.policyVersion,
            authorityFingerprint,
          },
        });
        return approved;
      });
    } catch (error) {
      const reason = outboundAssignmentReason(error);
      if (reason) throw app.httpErrors.conflict(`Outbound campaign authority cannot be approved: ${reason}.`);
      throw error;
    }
  });

  // ----- Targets ----------------------------------------------------------
  app.get('/outbound-target-candidates', { preHandler: callArtifactRead }, async request => {
    const { q, campaignId } = z.object({ campaignId: uuid, q: z.string().trim().max(120).optional() }).parse(request.query);
    const query = q?.trim();
    const campaign = await db.receptionistOutboundCampaign.findFirst({
      where: { id: campaignId, tenantId: request.auth.tenantId },
      select: { purpose: true, policyVersion: true, legalBasis: true },
    });
    if (!campaign) throw app.httpErrors.notFound('Outbound campaign not found');
    if (!campaign.purpose || !campaign.policyVersion || !campaign.legalBasis) {
      throw app.httpErrors.conflict('Outbound campaign purpose, policy version, and legal basis are required before selecting targets.');
    }
    const [patients, leads] = await runWithTenantContext(request.auth.tenantId, async tx => {
      const patients = await tx.patient.findMany({
        where: {
          tenantId: request.auth.tenantId, deletedAt: null, phone: { not: null },
          ...(query ? { OR: [
            { firstName: { contains: query, mode: 'insensitive' } },
            { lastName: { contains: query, mode: 'insensitive' } },
            { phone: { contains: query } },
          ] } : {}),
        },
        select: { id: true, firstName: true, lastName: true, phone: true }, take: 50,
      });
      const leads = await tx.lead.findMany({
        where: {
          tenantId: request.auth.tenantId, phone: { not: null },
          ...(query ? { OR: [{ name: { contains: query, mode: 'insensitive' } }, { phone: { contains: query } }] } : {}),
        },
        select: { id: true, name: true, phone: true }, take: 50,
      });
      return [patients, leads] as const;
    });
    const identities = [
      ...patients.map(patient => ({ type: 'patient' as const, id: patient.id, name: `${patient.firstName} ${patient.lastName}`, phone: toE164(patient.phone ?? '') })),
      ...leads.map(lead => ({ type: 'lead' as const, id: lead.id, name: lead.name, phone: toE164(lead.phone ?? '') })),
    ].filter(identity => isValidE164(identity.phone));
    const requiresImmutableConsent = campaign.legalBasis === 'EXPLICIT_CONSENT' || campaign.purpose === 'PATIENT_REACTIVATION';
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const candidates: Array<(typeof identities)[number] & {
        voiceAuthorizationReady: boolean;
        voiceAuthorizationReason: 'suppressed' | 'compatible_immutable_consent' | 'consent_missing_or_incompatible' | 'treatment_operations';
      }> = [];
      for (const identity of identities) {
        const targetIdentity = identity.type === 'patient'
          ? { patientId: identity.id, leadId: null }
          : { patientId: null, leadId: identity.id };
        const suppressed = await isChannelSuppressedTx(tx, {
          tenantId: request.auth.tenantId,
          destination: identity.phone,
          channel: 'voice',
          ...targetIdentity,
        });
        const consent = !suppressed && requiresImmutableConsent
          ? await compatibleVoiceConsentEventTx(tx, {
            tenantId: request.auth.tenantId,
            ...targetIdentity,
            purpose: campaign.purpose as (typeof OUTBOUND_PURPOSES)[number],
            policyVersion: campaign.policyVersion!,
          })
          : null;
        const voiceAuthorizationReason = suppressed
          ? 'suppressed' as const
          : requiresImmutableConsent
            ? consent ? 'compatible_immutable_consent' as const : 'consent_missing_or_incompatible' as const
            : 'treatment_operations' as const;
        candidates.push({
          ...identity,
          voiceAuthorizationReady: !suppressed && (!requiresImmutableConsent || consent !== null),
          voiceAuthorizationReason,
        });
      }
      return candidates;
    });
  });

  app.get('/outbound-campaigns/:id/targets', { preHandler: callArtifactRead }, async request => {
    const { id } = idParam.parse(request.params);
    return db.receptionistCallTarget.findMany({ where: { tenantId: request.auth.tenantId, campaignId: id }, orderBy: { createdAt: 'asc' } });
  });

  app.post('/outbound-campaigns/:id/targets', { preHandler: writeRoles }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = z.object({
      targets: z.array(z.object({
        phone: z.string().trim().min(3).max(40),
        firstName: z.string().trim().max(120).optional(),
        lastName: z.string().trim().max(120).optional(),
        email: z.string().trim().max(160).optional(),
        patientId: uuid.optional(),
        leadId: uuid.optional(),
      })).min(1).max(500),
    }).parse(request.body);
    const campaign = await db.receptionistOutboundCampaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!campaign) throw app.httpErrors.notFound('Campaign not found');
    const normalized = await runWithTenantContext(request.auth.tenantId, async tx => {
      const rows: Array<(typeof body.targets)[number] & { phone: string }> = [];
      const seenDestinations = new Set<string>();
      for (const target of body.targets) {
        if (Boolean(target.patientId) === Boolean(target.leadId)) throw new Error('target_exact_identity_required');
        const phone = toE164(target.phone);
        if (!isValidE164(phone)) throw new Error('target_phone_invalid');
        if (seenDestinations.has(phone)) throw new Error('target_destination_duplicate');
        seenDestinations.add(phone);
        if (await tx.receptionistCallTarget.count({ where: { tenantId: request.auth.tenantId, campaignId: id, phone } })) {
          throw new Error('target_destination_duplicate');
        }
        const identity = target.patientId
          ? await tx.patient.findFirst({ where: { id: target.patientId, tenantId: request.auth.tenantId, deletedAt: null }, select: { phone: true } })
          : await tx.lead.findFirst({ where: { id: target.leadId!, tenantId: request.auth.tenantId }, select: { phone: true } });
        if (!identity) throw new Error('target_identity_foreign_or_inactive');
        const identityPhone = toE164(identity.phone ?? '');
        if (!isValidE164(identityPhone) || identityPhone !== phone) throw new Error('target_phone_identity_mismatch');
        rows.push({ ...target, phone });
      }
      return rows;
    }).catch(error => {
      const reason = error instanceof Error ? error.message : 'target_invalid';
      throw app.httpErrors.conflict(`Outbound target is not deployable: ${reason}.`);
    });
    let created;
    try {
      created = await db.receptionistCallTarget.createMany({
        data: normalized.map(t => ({ tenantId: request.auth.tenantId, campaignId: id, phone: t.phone, firstName: t.firstName, lastName: t.lastName, email: t.email, patientId: t.patientId, leadId: t.leadId })),
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw app.httpErrors.conflict('An outbound target for this destination already exists in the campaign.');
      }
      throw error;
    }
    return reply.code(201).send({ added: created.count });
  });

  app.delete('/outbound-campaigns/:campaignId/targets/:id', { preHandler: writeRoles }, async (request, reply) => {
    const params = z.object({ campaignId: uuid, id: uuid }).parse(request.params);
    const target = await db.receptionistCallTarget.findFirst({
      where: { id: params.id, tenantId: request.auth.tenantId, campaignId: params.campaignId },
    });
    if (!target) throw app.httpErrors.notFound('Target not found');
    await db.receptionistCallTarget.delete({ where: { id: params.id } });
    await audit(request, {
      action: 'receptionist.target.deleted',
      resource: 'receptionistCallTarget',
      resourceId: params.id,
      metadata: { campaignId: params.campaignId, phone: target.phone },
    });
    return reply.code(204).send();
  });

  // ----- Launch a single outbound call (test call or to a target) ---------
  app.post('/outbound-campaigns/:id/launch-attempts', { preHandler: writeRoles }, async request => {
    const { id } = idParam.parse(request.params);
    const { token } = z.object({ token: uuid }).strict().parse(request.body);
    const campaign = await db.receptionistOutboundCampaign.findFirst({ where: { id, tenantId: request.auth.tenantId }, select: { id: true } });
    if (!campaign) throw app.httpErrors.notFound('Campaign not found');
    const key = `${request.auth.tenantId}:${id}:${token}`;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-client-attempt:${key}`}::text, 0))::text AS locked`;
      await tx.idempotencyKey.upsert({
        where: { scope_key: { scope: CLIENT_LAUNCH_ATTEMPT_SCOPE, key } },
        update: { tenantId: request.auth.tenantId },
        create: { tenantId: request.auth.tenantId, scope: CLIENT_LAUNCH_ATTEMPT_SCOPE, key },
      });
    });
    return { status: 'registered' as const, token };
  });

  app.post('/outbound-campaigns/:id/launch-attempts/:token/verify-clear', { preHandler: writeRoles }, async request => {
    const { id, token } = z.object({ id: uuid, token: uuid }).parse(request.params);
    const key = `${request.auth.tenantId}:${id}:${token}`;
    return runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-client-attempt:${key}`}::text, 0))::text AS locked`;
      const attempt = await tx.idempotencyKey.findUnique({ where: { scope_key: { scope: CLIENT_LAUNCH_ATTEMPT_SCOPE, key } } });
      if (!attempt || attempt.tenantId !== request.auth.tenantId) throw app.httpErrors.notFound('Launch attempt not found');
      if (attempt.resultId === null) {
        await tx.idempotencyKey.update({ where: { id: attempt.id }, data: { resultId: 'cancelled_before_dispatch' } });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'receptionist.outbound.clientAttempt.cancelledBeforeDispatch',
          resource: 'receptionistOutboundCampaign', resourceId: id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: { clientAttemptToken: token },
        } });
        return { cleared: true as const, proof: 'non_submission_fenced' as const };
      }
      if (attempt.resultId === 'cancelled_before_dispatch' || attempt.resultId.startsWith('blocked:') || attempt.resultId.startsWith('reconciled:')) {
        return { cleared: true as const, proof: attempt.resultId };
      }
      if (attempt.resultId === 'dispatching') return { cleared: false as const, proof: 'dispatch_in_progress' as const };
      const call = uuid.safeParse(attempt.resultId).success
        ? await tx.receptionistCallLog.findFirst({
          where: { id: attempt.resultId, tenantId: request.auth.tenantId, outboundCampaignId: id },
          include: { target: { select: { status: true } } },
        })
        : null;
      if (!call) return { cleared: false as const, proof: 'durable_call_status_unresolved' as const };
      const terminal = call.outcome !== 'IN_PROGRESS' && call.endedAt !== null;
      const targetReleased = !call.target || call.target.status !== 'CALLING';
      if (!terminal || !targetReleased || call.providerReconciliationStatus === 'REQUIRED') {
        return {
          cleared: false as const,
          proof: call.providerReconciliationStatus === 'REQUIRED'
            ? 'unresolved_provider_reconciliation' as const
            : 'call_not_terminal' as const,
          callLogId: call.id, providerCallId: call.retellCallId,
        };
      }
      await tx.idempotencyKey.update({ where: { id: attempt.id }, data: { resultId: `reconciled:${call.id}` } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'receptionist.outbound.clientAttempt.reconciled',
        resource: 'receptionistCallLog', resourceId: call.id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { clientAttemptToken: token, outcome: call.outcome, targetReleased },
      } });
      return { cleared: true as const, proof: 'durable_terminal_reconciliation' as const, callLogId: call.id, providerCallId: call.retellCallId };
    });
  });

  app.post('/outbound-campaigns/:id/reconciliations/:callLogId/resolve', { preHandler: reconciliationRoles }, async (request, reply) => {
    const { id, callLogId } = z.object({ id: uuid, callLogId: uuid }).parse(request.params);
    const { reason } = z.object({ reason: z.string().trim().min(5).max(500) }).strict().parse(request.body);
    await runWithTenantContext(request.auth.tenantId, tx => promoteProviderIntentUncertainty(tx, request.auth.tenantId, id));
    const initial = await db.receptionistOutboundProviderIntent.findFirst({
      where: {
        tenantId: request.auth.tenantId,
        outboundCampaignId: id,
        callLogId,
      },
      include: {
        callLog: { select: { providerReconciliationStatus: true, retellCallId: true } },
        outboundCampaign: { include: { agent: true } },
      },
    });
    if (!initial) throw app.httpErrors.notFound('Provider reconciliation not found');
    if (initial.callLog.providerReconciliationStatus === 'RESOLVED') {
      return { status: 'resolved' as const, callLogId, providerCallId: initial.callLog.retellCallId, alreadyResolved: true };
    }
    if (initial.callLog.providerReconciliationStatus !== 'REQUIRED') {
      return reply.code(409).send({ status: 'blocked', reason: 'provider_reconciliation_not_required' });
    }

    // The client supplies only an operator reason. Provider identity, state,
    // deployment and correlation facts come directly from Retell.
    const lookup = await findRetellCallsByMetadata(PROVIDER_INTENT_METADATA.intentId, initial.id);
    if (!lookup.ok) {
      return reply.code(503).send({ status: 'blocked', reason: 'provider_attestation_unavailable', error: lookup.error });
    }
    if (lookup.calls.length === 0) {
      const markers = await db.$queryRaw<Array<{ started_at: Date }>>`
        SELECT started_at FROM app_receptionist_provider_submission_markers(${initial.id}::uuid)
      `;
      // A committed submission marker proves only that provider I/O began. A
      // list API miss has no configured consistency SLA and is not terminal
      // evidence, so this path deliberately remains fail closed.
      if (markers.length > 0) return reply.code(409).send({
        status: 'blocked', reason: 'provider_submission_unconfirmed',
        activationBlocker: 'terminal_provider_evidence_required',
      });
    }
    if (lookup.calls.length !== 1) {
      return reply.code(409).send({
        status: 'blocked',
        reason: lookup.calls.length === 0 ? 'provider_call_missing' : 'provider_call_collision',
      });
    }
    const attestation = lookup.calls[0]!;
    const validation = validateProviderTerminalAttestation(attestation, initial);
    if (!validation.ok) return reply.code(409).send({ status: 'blocked', reason: validation.reason });
    const attestedBinding = await resolveReceptionistProviderCallOwner(attestation.callId);
    if (attestedBinding && (attestedBinding.tenantId !== request.auth.tenantId
      || attestedBinding.resourceId !== callLogId)) {
      return reply.code(409).send({ status: 'blocked', reason: 'provider_call_collision' });
    }

    const resolved = await runWithTenantContext(request.auth.tenantId, async tx => {
      // Serialize with both launch admission and emergency-stop/binding state.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-capacity:${request.auth.tenantId}`})::bigint)`;
      await lockOutboundDispatch(tx, request.auth.tenantId);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-provider-call:${attestation.callId}`}::text, 0))::text AS locked`;
      const globalOwners = await tx.$queryRaw<Array<{ tenant_id: string; resource_id: string }>>`
        SELECT tenant_id, resource_id FROM app_receptionist_provider_call_owner(${attestation.callId}::text)
      `;
      const globalOwner = globalOwners[0];
      if (globalOwner && (globalOwner.tenant_id !== request.auth.tenantId || globalOwner.resource_id !== callLogId)) {
        throw app.httpErrors.conflict('Provider call is already bound to another local call');
      }
      const current = await tx.receptionistOutboundProviderIntent.findFirst({
        where: { id: initial.id, tenantId: request.auth.tenantId, outboundCampaignId: id, callLogId },
        include: {
          callLog: true,
          outboundCampaign: { include: { agent: true } },
        },
      });
      if (!current) throw app.httpErrors.notFound('Provider reconciliation not found');
      if (current.callLog.providerReconciliationStatus === 'RESOLVED') {
        return { alreadyResolved: true, providerCallId: current.callLog.retellCallId };
      }
      if (current.callLog.providerReconciliationStatus !== 'REQUIRED') {
        throw app.httpErrors.conflict('Provider reconciliation is not required');
      }
      const currentValidation = validateProviderTerminalAttestation(attestation, current);
      if (!currentValidation.ok) throw app.httpErrors.conflict(`Provider attestation rejected: ${currentValidation.reason}`);
      const collision = await tx.receptionistCallLog.findFirst({
        where: { tenantId: request.auth.tenantId, retellCallId: attestation.callId, id: { not: callLogId } },
        select: { id: true },
      });
      if (collision) throw app.httpErrors.conflict('Provider call is already bound to another local call');
      if (current.callLog.retellCallId && current.callLog.retellCallId !== attestation.callId) {
        throw app.httpErrors.conflict('Provider call binding does not match the attested call');
      }
      const reconciledAt = new Date();
      const changed = await tx.receptionistCallLog.updateMany({
        where: {
          id: callLogId,
          tenantId: request.auth.tenantId,
          providerReconciliationStatus: 'REQUIRED',
          OR: [{ retellCallId: null }, { retellCallId: attestation.callId }],
        },
        data: {
          retellCallId: attestation.callId,
          outcome: current.callLog.outcome === 'IN_PROGRESS' ? 'ESCALATED' : current.callLog.outcome,
          endedAt: current.callLog.endedAt ?? reconciledAt,
          providerReconciliationStatus: 'RESOLVED',
          providerReconciledAt: reconciledAt,
          providerReconciliationEvidence: {
            source: 'retell_api_attestation',
            providerIntentId: current.id,
            providerCallId: attestation.callId,
            providerAgentId: attestation.agentId,
            providerAgentVersion: attestation.agentVersion,
            providerStatus: attestation.callStatus,
            providerEndTimestamp: attestation.endTimestamp,
            attestedAt: reconciledAt.toISOString(),
          },
        },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('Provider reconciliation changed concurrently');
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        action: 'receptionist.outbound.providerReconciliation.resolved',
        resource: 'receptionistCallLog',
        resourceId: callLogId,
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
        occurredAt: reconciledAt,
        metadata: {
          reason,
          providerIntentId: current.id,
          providerCallId: attestation.callId,
          providerStatus: attestation.callStatus,
          source: 'retell_api_attestation',
        },
      } });
      await tx.businessEvent.create({ data: {
        tenantId: request.auth.tenantId,
        eventType: 'receptionist.outbound.provider_reconciliation_resolved',
        entityType: 'receptionistCallLog',
        entityId: callLogId,
        sourceModule: 'receptionist',
        occurredAt: reconciledAt,
        payload: {
          reason,
          actorUserId: request.auth.userId,
          providerIntentId: current.id,
          providerCallId: attestation.callId,
          providerStatus: attestation.callStatus,
          source: 'retell_api_attestation',
        },
      } });
      return { alreadyResolved: false, providerCallId: attestation.callId };
    });
    return {
      status: 'resolved' as const,
      callLogId,
      providerCallId: resolved.providerCallId,
      alreadyResolved: resolved.alreadyResolved,
    };
  });

  app.post('/outbound-campaigns/:id/call', { preHandler: writeRoles }, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = z.object({
      phone: z.string().trim().min(3).max(40),
      firstName: z.string().trim().max(120).optional(),
      lastName: z.string().trim().max(120).optional(),
      email: z.string().trim().max(160).optional(),
      targetId: uuid.optional(),
      clientAttemptToken: uuid,
    }).parse(request.body);

    const campaign = await db.receptionistOutboundCampaign.findFirst({
      where: { id, tenantId: request.auth.tenantId },
      include: {
        clinic: { select: { name: true, complianceDisclosure: true, timezone: true } },
        agent: true,
        receptionistCampaign: { select: { id: true, offerScript: true, appointmentType: true } },
      },
    });
    if (!campaign) throw app.httpErrors.notFound('Campaign not found');

    if (campaign.status !== RUNNABLE_CAMPAIGN_STATUS) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: 'campaign_not_running', status: campaign.status } });
      return reply.code(409).send({ status: 'blocked', reason: 'campaign_not_running' });
    }
    if (!campaign.authorityApprovedAt || !campaign.authorityApprovedById || !campaign.policyVersion) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: 'outbound_authority_unapproved' } });
      return reply.code(409).send({ status: 'blocked', reason: 'outbound_authority_unapproved' });
    }

    try {
      await runWithTenantContext(request.auth.tenantId, tx => validateOutboundAssignments(tx, {
        tenantId: request.auth.tenantId,
        clinicId: campaign.clinicId,
        agentId: campaign.agentId,
        branchId: campaign.defaultBranchId,
        bookingMode: campaign.bookingMode,
        receptionistCampaignId: campaign.receptionistCampaignId,
        defaultService: campaign.defaultService,
        purpose: campaign.purpose,
        legalBasis: campaign.legalBasis,
        policyVersion: campaign.policyVersion,
        quietHoursStart: campaign.quietHoursStart,
        quietHoursEnd: campaign.quietHoursEnd,
        requireReady: true,
      }));
    } catch (error) {
      const reason = outboundAssignmentReason(error) ?? 'campaign_authority_invalid';
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason } });
      return reply.code(409).send({ status: 'blocked', reason });
    }

    const initialAgentReadiness = campaign.agent ? agentReadinessReason(campaign.agent) : 'agent_unlinked';
    if (initialAgentReadiness) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: initialAgentReadiness } });
      return reply.code(409).send({ status: 'blocked', reason: initialAgentReadiness });
    }

    if (await outboundStopped(request.auth.tenantId)) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: 'outbound_stopped' } });
      return reply.code(423).send({ status: 'blocked', reason: 'outbound_stopped' });
    }

    // A target id is an ownership and identity assertion, not merely metadata.
    // Bind the provider payload to the stored target and reject a body that
    // tries to substitute another person or destination.
    const target = body.targetId
      ? await db.receptionistCallTarget.findFirst({ where: { id: body.targetId, tenantId: request.auth.tenantId, campaignId: campaign.id } })
      : null;
    if (body.targetId && !target) throw app.httpErrors.notFound('Target not found for this campaign');
    const canonicalDialDestination = toE164(body.phone);
    if (!isValidE164(canonicalDialDestination)) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: 'invalid_e164_destination' } });
      return reply.code(400).send({ status: 'blocked', reason: 'invalid_e164_destination' });
    }
    if (!target && !(retellConfigStatus().mock && env.NODE_ENV !== 'production')) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: 'adhoc_call_not_authorized' } });
      return reply.code(403).send({ status: 'blocked', reason: 'adhoc_call_not_authorized' });
    }
    if (target && !(await targetIdentityIsBound(request.auth.tenantId, target, canonicalDialDestination))) {
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistCallTarget', resourceId: target.id, metadata: { campaignId: campaign.id, reason: 'target_identity_unbound' } });
      return reply.code(409).send({ status: 'blocked', reason: 'target_identity_unbound' });
    }
    if (target) {
      const identityMatches = toE164(body.phone) === toE164(target.phone)
        && sameOptionalIdentity(body.firstName, target.firstName)
        && sameOptionalIdentity(body.lastName, target.lastName)
        && sameOptionalIdentity(body.email, target.email);
      if (!identityMatches) {
        await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistCallTarget', resourceId: target.id, metadata: { campaignId: campaign.id, reason: 'target_identity_mismatch' } });
        return reply.code(409).send({ status: 'blocked', reason: 'target_identity_mismatch' });
      }
      if (!isTargetDialable(target.status, target.attempts, campaign.maxRetryAttempts)) {
        await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistCallTarget', resourceId: target.id, metadata: { campaignId: campaign.id, reason: 'target_not_dialable', targetStatus: target.status } });
        return reply.code(409).send({ status: 'blocked', reason: 'target_not_dialable' });
      }
    }

    const dialIdentity = target ?? body;

    if (await isSuppressed(request.auth.tenantId, {
      patientId: target?.patientId ?? null,
      leadId: target?.leadId ?? null,
      destination: canonicalDialDestination,
    }, 'voice', 'care_operations')) {
      await audit(request, { action: 'receptionist.call.suppressed', resource: target ? 'receptionistCallTarget' : 'receptionistOutboundCampaign', resourceId: target?.id ?? campaign.id, metadata: { campaignId: campaign.id, reason: 'shared_suppression_gate' } });
      return reply.code(200).send({ status: 'skipped', reason: 'opted_out' });
    }

    // ---- Compliance gate: NEVER dial an opted-out number ------------------
    // Consult ReceptionistOptOut (voice channel; ALL/VOICE suppress it), tenant-
    // scoped. This closes gap (c): outbound targets are queued without a filter,
    // so suppression MUST be enforced here at the dial. Record + skip, no dial.
    if (await isDestinationOptedOut(request.auth.tenantId, dialIdentity.phone, 'voice')) {
      const callLog = await db.receptionistCallLog.create({
        data: {
          tenantId: request.auth.tenantId, clinicId: campaign.clinicId, outboundCampaignId: campaign.id, targetId: body.targetId,
          callerName: [dialIdentity.firstName, dialIdentity.lastName].filter(Boolean).join(' ') || null, callerPhone: dialIdentity.phone,
          direction: 'outbound', outcome: 'OPTED_OUT', startedAt: new Date(), endedAt: new Date(),
        },
      });
      if (body.targetId) await db.receptionistCallTarget.updateMany({ where: { id: body.targetId, tenantId: request.auth.tenantId }, data: { status: 'OPTED_OUT', lastOutcome: 'OPTED_OUT', lastCallLogId: callLog.id } });
      await audit(request, { action: 'receptionist.call.suppressed', resource: 'receptionistCallLog', resourceId: callLog.id, metadata: { campaignId: campaign.id, reason: 'opted_out' } });
      return reply.code(200).send({ status: 'skipped', reason: 'opted_out', callLogId: callLog.id });
    }

    // ---- Quiet-hours gate: never dial during the campaign's quiet window ----
    // Invalid/missing configuration is a deployment error, never an implicit
    // authorization to dial. A valid active window is a temporary skip and the
    // target remains PENDING for a later retry.
    const quietHoursReason = quietHoursConfigurationReason(
      campaign.quietHoursStart,
      campaign.quietHoursEnd,
      campaign.clinic.timezone,
      true,
    );
    if (quietHoursReason) {
      await audit(request, {
        action: 'receptionist.call.blocked',
        resource: 'receptionistOutboundCampaign',
        resourceId: campaign.id,
        metadata: { reason: quietHoursReason, targetId: body.targetId ?? null },
      });
      return reply.code(409).send({ status: 'blocked', reason: quietHoursReason });
    }
    if (isWithinQuietHours(campaign.quietHoursStart, campaign.quietHoursEnd, campaign.clinic.timezone)) {
      await audit(request, { action: 'receptionist.call.skipped', resource: 'receptionistOutboundCampaign', resourceId: campaign.id, metadata: { reason: 'quiet_hours', targetId: body.targetId ?? null } });
      return reply.code(200).send({ status: 'skipped', reason: 'quiet_hours' });
    }

    // Do NOT fake a call: if Retell isn't configured, return setup_required.
    const status = retellConfigStatus();
    if (!status.configured) {
      return reply.code(200).send({ status: 'setup_required', missing: status.missing });
    }

    // Atomically enforce tenant concurrency and the voice-minute budget, then
    // claim a stored target and create its attempt log. The tenant advisory lock
    // makes concurrent launch requests observe one another before any provider
    // request can escape.
    const callLogData = {
      tenantId: request.auth.tenantId,
      clinicId: campaign.clinicId,
      campaignId: campaign.receptionistCampaignId,
      outboundCampaignId: campaign.id,
      targetId: body.targetId,
      callerName: [dialIdentity.firstName, dialIdentity.lastName].filter(Boolean).join(' ') || null,
      callerPhone: canonicalDialDestination,
      direction: 'outbound',
      outcome: 'IN_PROGRESS' as const,
      startedAt: new Date(),
    };
    const reservation = await db.$transaction(async tx => {
          const clientAttemptKey = `${request.auth.tenantId}:${campaign.id}:${body.clientAttemptToken}`;
          const finishClientAttempt = async (resultId: string) => {
            await tx.idempotencyKey.update({
              where: { scope_key: { scope: CLIENT_LAUNCH_ATTEMPT_SCOPE, key: clientAttemptKey } },
              data: { resultId },
            });
          };
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-client-attempt:${clientAttemptKey}`}::text, 0))::text AS locked`;
          const attempt = await tx.idempotencyKey.findUnique({
            where: { scope_key: { scope: CLIENT_LAUNCH_ATTEMPT_SCOPE, key: clientAttemptKey } },
            select: { tenantId: true, resultId: true },
          });
          if (!attempt || attempt.tenantId !== request.auth.tenantId || attempt.resultId !== null) {
            return { blocked: 'client_attempt_not_claimable' as const };
          }
          await finishClientAttempt('dispatching');
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-capacity:${request.auth.tenantId}`})::bigint)`;
          await promoteProviderIntentUncertainty(tx, request.auth.tenantId);
          const unresolvedProviderReconciliations = await tx.receptionistCallLog.count({
            where: {
              tenantId: request.auth.tenantId,
              OR: [
                { providerReconciliationStatus: 'REQUIRED' },
                {
                  // Rolling-upgrade writers may have committed the v1 intent
                  // before the reconciliation column existed. Treat this exact
                  // provider-acceptance crash window as a fence even if a
                  // one-shot migration backfill has already completed.
                  outcome: 'IN_PROGRESS', endedAt: null, retellCallId: null,
                  outboundProviderIntent: { is: { boundaryVersion: 1, preSubmissionCancellable: false } },
                },
              ],
            },
          });
          // A provider-acceptance uncertainty is conservatively an active call
          // until trusted terminal attestation resolves it. Block the whole
          // tenant under the same capacity lock so a second API process cannot
          // create a duplicate or exceed provider capacity.
          if (unresolvedProviderReconciliations > 0) {
            await finishClientAttempt('blocked:unresolved_provider_reconciliation');
            return { blocked: 'unresolved_provider_reconciliation' as const };
          }
          const aiUsage = await tx.tenantAiUsage.upsert({
            where: { tenantId: request.auth.tenantId },
            update: {},
            create: { tenantId: request.auth.tenantId },
            select: { receptionistMinutes: true, overageAllowed: true },
          });
          const voiceUsage = await tx.tenantUsageLimit.upsert({
            where: { tenantId_key: { tenantId: request.auth.tenantId, key: 'voice_minutes' } },
            update: {},
            create: {
              tenantId: request.auth.tenantId,
              key: 'voice_minutes',
              limitValue: DEFAULT_VOICE_MINUTES_LIMIT,
              used: aiUsage.receptionistMinutes,
            },
            select: { used: true, limitValue: true },
          });
          const activeCalls = await tx.receptionistCallLog.count({
            where: { tenantId: request.auth.tenantId, outcome: 'IN_PROGRESS', endedAt: null },
          });
          if (activeCalls >= MAX_TENANT_ACTIVE_CALLS) {
            await finishClientAttempt('blocked:concurrency_limit_reached');
            return { blocked: 'concurrency_limit_reached' as const };
          }
          const usedMinutes = Math.max(voiceUsage.used, aiUsage.receptionistMinutes);
          // Each in-progress call reserves at least one billable minute. This
          // prevents parallel launches from consuming the final minute twice.
          if (!aiUsage.overageAllowed && voiceUsage.limitValue !== null && usedMinutes + activeCalls >= voiceUsage.limitValue) {
            await finishClientAttempt('blocked:voice_minutes_limit_reached');
            return { blocked: 'voice_minutes_limit_reached' as const };
          }
          if (target) {
          const claim = await tx.receptionistCallTarget.updateMany({
            where: {
              id: target.id,
              tenantId: request.auth.tenantId,
              campaignId: campaign.id,
              patientId: target.patientId,
              leadId: target.leadId,
              phone: canonicalDialDestination,
              status: DIALABLE_TARGET_STATUS,
              attempts: { lte: campaign.maxRetryAttempts },
            },
            data: { status: 'CALLING', attempts: { increment: 1 } },
          });
            if (claim.count !== 1) {
              await finishClientAttempt('blocked:target_not_dialable');
              return { blocked: 'target_not_dialable' as const };
            }
          }
          const reservedCall = await tx.receptionistCallLog.create({ data: callLogData });
          await finishClientAttempt(reservedCall.id);
          return { callLog: reservedCall };
        });

    if ('blocked' in reservation) {
      const statusCode = reservation.blocked === 'concurrency_limit_reached' ? 429
        : reservation.blocked === 'voice_minutes_limit_reached' ? 402
          : 409;
      await audit(request, {
        action: 'receptionist.call.blocked',
        resource: target ? 'receptionistCallTarget' : 'receptionistOutboundCampaign',
        resourceId: target?.id ?? campaign.id,
        metadata: { campaignId: campaign.id, reason: reservation.blocked },
      });
      return reply.code(statusCode).send({ status: 'blocked', reason: reservation.blocked });
    }
    const { callLog } = reservation;
    const releaseReservedAttempt = async (lastOutcome: string) => db.$transaction(async tx => {
      const released = await tx.receptionistCallLog.updateMany({
        where: {
          id: callLog.id,
          tenantId: request.auth.tenantId,
          outcome: 'IN_PROGRESS',
          endedAt: null,
          retellCallId: null,
        },
        data: { outcome: 'FAILED', endedAt: new Date() },
      });
      if (released.count === 1 && target) {
        await tx.receptionistCallTarget.updateMany({
          where: {
            id: target.id,
            tenantId: request.auth.tenantId,
            campaignId: campaign.id,
            status: 'CALLING',
            attempts: { gt: 0 },
          },
          data: { status: 'PENDING', attempts: { decrement: 1 }, lastOutcome, lastCallLogId: callLog.id },
        });
      }
      return released.count === 1;
    });

    // Re-check immediately before the irreversible provider boundary. This
    // closes the window where an operator stops outbound or pauses a campaign
    // while preflight work is in progress.
    const [stoppedAtBoundary, currentCampaign, currentTarget] = await Promise.all([
      outboundStopped(request.auth.tenantId),
      db.receptionistOutboundCampaign.findFirst({
        where: { id: campaign.id, tenantId: request.auth.tenantId },
        include: { agent: true, receptionistCampaign: true },
      }),
      target ? db.receptionistCallTarget.findFirst({ where: { id: target.id, tenantId: request.auth.tenantId, campaignId: campaign.id } }) : null,
    ]);
    let boundaryAuthorityReason: string | null = null;
    if (currentCampaign) {
      const frozenAuthorityMatches = currentCampaign.receptionistCampaignId === campaign.receptionistCampaignId
        && currentCampaign.agentId === campaign.agentId
        && currentCampaign.bookingMode === campaign.bookingMode
        && currentCampaign.defaultBranchId === campaign.defaultBranchId
        && currentCampaign.defaultService === campaign.defaultService
        && currentCampaign.policyVersion === campaign.policyVersion
        && currentCampaign.authorityApprovedAt?.getTime() === campaign.authorityApprovedAt?.getTime()
        && currentCampaign.authorityApprovedById === campaign.authorityApprovedById;
      if (!frozenAuthorityMatches) boundaryAuthorityReason = 'campaign_authority_changed';
      else {
        const currentAuthorityFingerprint = outboundAuthorityFingerprint(currentCampaign);
        if (currentCampaign.authorityFingerprint !== currentAuthorityFingerprint) boundaryAuthorityReason = 'campaign_authority_fingerprint_changed';
      }
      if (!boundaryAuthorityReason) {
        try {
          await runWithTenantContext(request.auth.tenantId, tx => validateOutboundAssignments(tx, {
            tenantId: request.auth.tenantId,
            clinicId: currentCampaign.clinicId,
            agentId: currentCampaign.agentId,
            branchId: currentCampaign.defaultBranchId,
            bookingMode: currentCampaign.bookingMode,
            receptionistCampaignId: currentCampaign.receptionistCampaignId,
            defaultService: currentCampaign.defaultService,
            purpose: currentCampaign.purpose,
            legalBasis: currentCampaign.legalBasis,
            policyVersion: currentCampaign.policyVersion,
            quietHoursStart: currentCampaign.quietHoursStart,
            quietHoursEnd: currentCampaign.quietHoursEnd,
            requireReady: true,
          }));
        } catch (error) {
          boundaryAuthorityReason = outboundAssignmentReason(error) ?? 'campaign_authority_invalid';
        }
      }
    }
    if (!boundaryAuthorityReason && target && (!currentTarget
      || currentTarget.patientId !== target.patientId
      || currentTarget.leadId !== target.leadId
      || currentTarget.phone !== canonicalDialDestination
      || currentTarget.status !== 'CALLING')) boundaryAuthorityReason = 'target_identity_changed';
    if (!boundaryAuthorityReason && currentTarget && !(await targetIdentityIsBound(request.auth.tenantId, currentTarget, canonicalDialDestination))) {
      boundaryAuthorityReason = 'target_identity_unbound';
    }
    if (!boundaryAuthorityReason && await isSuppressed(request.auth.tenantId, {
      patientId: currentTarget?.patientId ?? null,
      leadId: currentTarget?.leadId ?? null,
      destination: canonicalDialDestination,
    }, 'voice', 'care_operations')) boundaryAuthorityReason = 'shared_suppression_gate';
    if (stoppedAtBoundary || currentCampaign?.status !== RUNNABLE_CAMPAIGN_STATUS || boundaryAuthorityReason) {
      await releaseReservedAttempt('BLOCKED');
      const reason = stoppedAtBoundary ? 'outbound_stopped'
        : currentCampaign?.status !== RUNNABLE_CAMPAIGN_STATUS ? 'campaign_not_running'
          : boundaryAuthorityReason!;
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistCallLog', resourceId: callLog.id, metadata: { campaignId: campaign.id, reason: `${reason}_pre_provider` } });
      if (stoppedAtBoundary) return reply.code(423).send({ status: 'blocked', reason, callLogId: callLog.id });
      return reply.code(409).send({ status: 'blocked', reason, callLogId: callLog.id });
    }

    await providerBoundaryTestHook?.('before_suppression_fence');
    const providerIntentId = randomUUID();
    const providerCorrelation = issueProviderIntentCorrelation({
      tenantId: request.auth.tenantId,
      intentId: providerIntentId,
      callLogId: callLog.id,
      outboundCampaignId: campaign.id,
      targetId: target?.id ?? null,
      purpose: campaign.purpose!,
      policyVersion: campaign.policyVersion!,
    });
    const providerIntentAttempt = await db.$transaction(async tx => {
      // Canonical multi-domain lock order is configuration then suppression.
      // Studio pause/configuration writes take the same configuration lock, so
      // either their mutation commits first and this launch observes it, or the
      // provider intent commits first and the mutation is ordered afterward.
      await lockOutboundConfiguration(tx, request.auth.tenantId);
      const finalUsage = await tx.tenantAiUsage.findUnique({ where: { tenantId: request.auth.tenantId }, select: { killSwitch: true } });
      const finalCampaign = await tx.receptionistOutboundCampaign.findFirst({
          where: { id: campaign.id, tenantId: request.auth.tenantId },
          include: { agent: true, receptionistCampaign: true, clinic: { select: { timezone: true } } },
        });
      const finalTarget = target
        ? await tx.receptionistCallTarget.findFirst({ where: { id: target.id, tenantId: request.auth.tenantId, campaignId: campaign.id } })
        : null;
      if (finalUsage?.killSwitch) return { blocked: 'outbound_stopped' as const };
      if (!finalCampaign || finalCampaign.status !== RUNNABLE_CAMPAIGN_STATUS) return { blocked: 'campaign_not_running' as const };
      if (!finalCampaign.authorityApprovedAt || !finalCampaign.authorityApprovedById
        || finalCampaign.authorityFingerprint !== outboundAuthorityFingerprint(finalCampaign)) {
        return { blocked: 'outbound_authority_unapproved' as const };
      }
      const finalAuthorityMatches = finalCampaign.receptionistCampaignId === campaign.receptionistCampaignId
        && finalCampaign.agentId === campaign.agentId
        && finalCampaign.bookingMode === campaign.bookingMode
        && finalCampaign.defaultBranchId === campaign.defaultBranchId
        && finalCampaign.defaultService === campaign.defaultService
        && finalCampaign.policyVersion === campaign.policyVersion
        && finalCampaign.authorityApprovedAt?.getTime() === campaign.authorityApprovedAt?.getTime()
        && finalCampaign.authorityApprovedById === campaign.authorityApprovedById;
      if (!finalAuthorityMatches) return { blocked: 'campaign_authority_changed' as const };
      try {
        await validateOutboundAssignments(tx, {
          tenantId: request.auth.tenantId,
          clinicId: finalCampaign.clinicId,
          agentId: finalCampaign.agentId,
          branchId: finalCampaign.defaultBranchId,
          bookingMode: finalCampaign.bookingMode,
          receptionistCampaignId: finalCampaign.receptionistCampaignId,
          defaultService: finalCampaign.defaultService,
          purpose: finalCampaign.purpose,
          legalBasis: finalCampaign.legalBasis,
          policyVersion: finalCampaign.policyVersion,
          quietHoursStart: finalCampaign.quietHoursStart,
          quietHoursEnd: finalCampaign.quietHoursEnd,
          requireReady: true,
        });
      } catch (error) {
        return { blocked: (outboundAssignmentReason(error) ?? 'campaign_authority_invalid') as string };
      }
      const finalQuietHoursReason = quietHoursConfigurationReason(
        finalCampaign.quietHoursStart,
        finalCampaign.quietHoursEnd,
        finalCampaign.clinic.timezone,
        true,
      );
      if (finalQuietHoursReason) return { blocked: finalQuietHoursReason };
      if (isWithinQuietHours(finalCampaign.quietHoursStart, finalCampaign.quietHoursEnd, finalCampaign.clinic.timezone)) {
        return { blocked: 'quiet_hours' as const };
      }
      if (target && (!finalTarget
        || finalTarget.patientId !== target.patientId
        || finalTarget.leadId !== target.leadId
        || finalTarget.phone !== canonicalDialDestination
        || finalTarget.status !== 'CALLING')) return { blocked: 'target_identity_changed' as const };

      const durableIntent = await authorizeOutboundProviderIntentTx(tx, {
        id: providerIntentId,
        correlationNonceHash: providerCorrelation.nonceHash,
        tenantId: request.auth.tenantId,
        callLogId: callLog.id,
        outboundCampaignId: finalCampaign.id,
        targetId: finalTarget?.id,
        destination: canonicalDialDestination,
        purpose: finalCampaign.purpose as (typeof OUTBOUND_PURPOSES)[number],
        policyVersion: finalCampaign.policyVersion!,
        legalBasis: finalCampaign.legalBasis as (typeof OUTBOUND_LEGAL_BASES)[number],
      });
      await providerBoundaryTestHook?.('suppression_fence_acquired');

      const linearizedAt = new Date();
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'receptionist.outbound.providerIntent.authorized', resource: 'receptionistCallLog', resourceId: callLog.id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], occurredAt: linearizedAt,
        metadata: { campaignId: campaign.id, targetId: body.targetId ?? null, providerIntentId: durableIntent.id, suppressionFence: 'held_at_commit' },
      } });
      await tx.businessEvent.create({ data: {
        tenantId: request.auth.tenantId, eventType: 'receptionist.outbound.provider_intent_authorized',
        entityType: 'receptionistCallLog', entityId: callLog.id, sourceModule: 'receptionist', occurredAt: linearizedAt,
        payload: { campaignId: campaign.id, targetId: body.targetId ?? null, providerIntentId: durableIntent.id, suppressionFence: 'held_at_commit' },
      } });
      return { campaign: finalCampaign, providerIntentId: durableIntent.id };
    }).then(value => ({ ok: true as const, value })).catch(error => ({ ok: false as const, error }));

    if (!providerIntentAttempt.ok) {
      const blockedReason = providerIntentBlockReason(providerIntentAttempt.error);
      await releaseReservedAttempt(blockedReason ? 'BLOCKED' : 'PROVIDER_INTENT_EVIDENCE_FAILED');
      // An expected compliance rejection is not an observability outage. An
      // unexpected mandatory evidence failure is degraded even when the
      // separate cleanup audit succeeds.
      const trackingDegraded = blockedReason === null;
      let cleanupAuditRecorded = false;
      try {
        await audit(request, {
          action: 'receptionist.call.blocked',
          resource: 'receptionistCallLog',
          resourceId: callLog.id,
          metadata: { campaignId: campaign.id, reason: blockedReason ?? 'provider_intent_evidence_failed' },
        });
        cleanupAuditRecorded = true;
      } catch {
        // The false initializer is the truthful cleanup-audit result.
      }
      if (blockedReason) {
        request.log.warn({ callLogId: callLog.id, campaignId: campaign.id, reason: blockedReason }, 'Outbound provider intent blocked before provider submission');
      } else {
        request.log.error({
          err: providerIntentAttempt.error,
          callLogId: callLog.id,
          campaignId: campaign.id,
        }, 'Outbound provider intent evidence failed before provider submission');
      }
      return reply.code(blockedReason ? 409 : 503).send({
        status: 'blocked',
        reason: blockedReason ?? 'provider_intent_evidence_failed',
        callLogId: callLog.id,
        trackingDegraded,
        cleanupAuditRecorded,
      });
    }
    const providerIntent = providerIntentAttempt.value;

    if ('blocked' in providerIntent) {
      await releaseReservedAttempt('BLOCKED');
      await audit(request, { action: 'receptionist.call.blocked', resource: 'receptionistCallLog', resourceId: callLog.id, metadata: { campaignId: campaign.id, reason: `${providerIntent.blocked}_at_provider_intent` } });
      const code = providerIntent.blocked === 'outbound_stopped' ? 423 : 409;
      return reply.code(code).send({ status: 'blocked', reason: providerIntent.blocked, callLogId: callLog.id });
    }

    // The committed intent is the linearization point. Any opt-out that held a
    // matching fence first prevented this commit; a later opt-out is ordered
    // after this already-authorized call and suppresses every future attempt.
    await providerBoundaryTestHook?.('provider_intent_committed');
    const authorizedCampaign = providerIntent.campaign;
    const [intentCall, stoppedAfterIntent, campaignAfterIntent] = await Promise.all([
      db.receptionistCallLog.findFirst({ where: { id: callLog.id, tenantId: request.auth.tenantId }, select: { outcome: true, endedAt: true } }),
      outboundStopped(request.auth.tenantId),
      db.receptionistOutboundCampaign.findFirst({ where: { id: campaign.id, tenantId: request.auth.tenantId }, select: { status: true } }),
    ]);
    if (!intentCall || intentCall.outcome !== 'IN_PROGRESS' || intentCall.endedAt || stoppedAfterIntent || campaignAfterIntent?.status !== RUNNABLE_CAMPAIGN_STATUS) {
      const released = await releaseReservedAttempt('PROVIDER_INTENT_CANCELLED');
      let trackingDegraded = false;
      try {
        await audit(request, {
          action: 'receptionist.call.cancelledBeforeProvider', resource: 'receptionistCallLog', resourceId: callLog.id,
          metadata: { campaignId: campaign.id, reason: stoppedAfterIntent ? 'outbound_stopped_after_intent' : 'provider_intent_cancelled', released },
        });
      } catch {
        trackingDegraded = true;
      }
      return reply.code(423).send({
        status: 'cancelled',
        reason: stoppedAfterIntent ? 'outbound_stopped' : 'provider_intent_cancelled',
        callLogId: callLog.id,
        trackingDegraded,
      });
    }
    const submissionRows = await runWithTenantContext(request.auth.tenantId, tx => tx.$queryRaw<Array<{ started: boolean }>>`
      SELECT app_mark_receptionist_provider_submission_started(${providerIntent.providerIntentId}::uuid) AS started
    `);
    if (submissionRows[0]?.started !== true) {
      const released = await releaseReservedAttempt('PROVIDER_INTENT_CANCELLED');
      return reply.code(423).send({
        status: 'cancelled', reason: 'outbound_stopped', callLogId: callLog.id,
        trackingDegraded: !released,
      });
    }
    const result = await createPhoneCall({
      toNumber: canonicalDialDestination,
      agentId: authorizedCampaign.agent!.providerAgentId!,
      agentVersion: authorizedCampaign.agent!.providerVersion!,
      webhookUrl: `${env.PUBLIC_API_URL}/v1/receptionist/webhooks/retell?clinicId=${campaign.clinicId}&campaignId=${campaign.receptionistCampaignId ?? ''}`,
      dynamicVariables: {
        clinic_name: campaign.clinic.name,
        agent_name: campaign.agent?.name ?? 'Riley',
        disclosure: campaign.clinic.complianceDisclosure,
        consent_text: campaign.consentText ?? '',
        human_handoff: campaign.humanHandoffInstruction ?? '',
        script: campaign.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE'
          ? authorizedCampaign.receptionistCampaign!.offerScript
          : campaign.script,
        required_fields: campaign.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE'
          ? ''
          : campaign.requiredFields.join(', '),
        first_name: dialIdentity.firstName ?? '',
        booking_mode: campaign.bookingMode,
        appointment_type: campaign.bookingMode === 'DIRECT_BOOKING_IF_SLOT_AVAILABLE'
          ? authorizedCampaign.receptionistCampaign!.appointmentType
          : campaign.defaultService ?? '',
      },
      metadata: {
        tenantId: request.auth.tenantId, outboundCampaignId: campaign.id,
        receptionistCampaignId: campaign.receptionistCampaignId,
        callLogId: callLog.id, targetId: body.targetId ?? null,
        ...providerIntentMetadataForRetell(providerCorrelation),
      },
      // No verified prior recording consent is attached to this launch. Retell
      // must retain metadata only; an in-call grant cannot upgrade this setting.
      dataStorageSetting: 'basic_attributes_only',
    });

    const cancelAcceptedCall = async (providerCallId: string) => {
      // Claim provider cancellation before I/O. REQUIRED + this provider id is
      // the durable ownership marker used by the shared emergency-stop path;
      // observing it means another request owns the sole provider mutation.
      const claim = await db.$transaction(async tx => {
        await lockOutboundDispatch(tx, request.auth.tenantId);
        const existing = await tx.receptionistCallLog.findFirstOrThrow({
          where: { id: callLog.id, tenantId: request.auth.tenantId },
          select: {
            outcome: true, endedAt: true, retellCallId: true,
            providerReconciliationStatus: true, providerReconciliationRequiredAt: true,
            outboundProviderIntent: { select: { id: true } },
          },
        });
        const durableTargetStop = target
          ? await tx.receptionistCallTarget.findFirst({
            where: {
              id: target.id, tenantId: request.auth.tenantId, campaignId: campaign.id,
              status: 'FAILED', lastOutcome: 'OUTBOUND_STOPPED', lastCallLogId: callLog.id,
            },
            select: { id: true },
          })
          : null;
        const alreadyConfirmed = existing.outcome === 'FAILED'
          && existing.endedAt !== null
          && existing.retellCallId === providerCallId
          && durableTargetStop !== null;
        if (alreadyConfirmed || (existing.providerReconciliationStatus === 'RESOLVED'
          && existing.retellCallId === providerCallId)) {
          return { kind: 'confirmed' as const };
        }
        if (existing.providerReconciliationStatus === 'REQUIRED'
          && existing.retellCallId === providerCallId) {
          return {
            kind: existing.outcome === 'IN_PROGRESS' && existing.endedAt === null
              ? 'pending' as const
              : 'reconciliation_required' as const,
          };
        }
        if (existing.retellCallId && existing.retellCallId !== providerCallId) {
          throw new Error('provider_call_binding_collision');
        }
        const requiredAt = existing.providerReconciliationRequiredAt ?? new Date();
        await tx.receptionistCallLog.update({
          where: { id: callLog.id },
          data: {
            retellCallId: existing.retellCallId ?? providerCallId,
            ...(existing.providerReconciliationStatus === 'NONE' ? {
              providerReconciliationStatus: 'REQUIRED' as const,
              providerReconciliationRequiredAt: requiredAt,
            } : {}),
          },
        });
        return {
          kind: 'claimed' as const,
          providerIntentId: existing.outboundProviderIntent?.id ?? null,
        };
      });

      if (claim.kind === 'pending') {
        return reply.code(202).send({
          status: 'provider_stop_pending', reason: 'outbound_stopped',
          callLogId: callLog.id, callId: providerCallId, providerStopApplied: false,
          reviewRecorded: false, signalRecorded: false,
        });
      }
      if (claim.kind === 'reconciliation_required') {
        return reply.code(202).send({
          status: 'reconciliation_required', reason: 'outbound_stopped',
          callLogId: callLog.id, callId: providerCallId, providerStopApplied: false,
        });
      }
      if (claim.kind === 'confirmed') {
        return reply.code(200).send({
          status: 'cancelled', reason: 'outbound_stopped',
          callLogId: callLog.id, callId: providerCallId, providerStopApplied: true,
        });
      }

      const providerStop = await stopPhoneCall(providerCallId);
      const providerStopApplied = providerStop.ok && providerStop.applied;
      // Primary safety state is isolated from review/audit dependencies. Once
      // provider acceptance is known, the call id and non-dialable terminal
      // state must survive even if every observability table is unavailable.
      const primaryState = await db.$transaction(async tx => {
        await lockOutboundDispatch(tx, request.auth.tenantId);
        const existing = await tx.receptionistCallLog.findFirstOrThrow({
          where: { id: callLog.id, tenantId: request.auth.tenantId },
          select: { outcome: true, endedAt: true, providerReconciliationStatus: true },
        });
        const reconciledAt = new Date();
        if (providerStopApplied && existing.providerReconciliationStatus === 'REQUIRED') {
          await tx.receptionistCallLog.update({
            where: { id: callLog.id },
            data: {
              outcome: existing.outcome === 'IN_PROGRESS' ? 'FAILED' : existing.outcome,
              endedAt: existing.endedAt ?? reconciledAt,
              providerReconciliationStatus: 'RESOLVED', providerReconciledAt: reconciledAt,
              providerReconciliationEvidence: {
                source: 'provider_stop_confirmation', providerCallId,
                providerStatus: 'manual_stopped', observedAt: reconciledAt.toISOString(),
                ...(claim.providerIntentId ? { providerIntentId: claim.providerIntentId } : {}),
                initiatedBy: 'launch_handler',
              },
            },
          });
        } else if (!providerStopApplied) {
          await tx.receptionistCallLog.update({
            where: { id: callLog.id },
            data: { outcome: 'ESCALATED', endedAt: existing.endedAt ?? reconciledAt },
          });
        }
        if (target) await tx.receptionistCallTarget.updateMany({
          where: { id: target.id, tenantId: request.auth.tenantId, campaignId: campaign.id },
          data: {
            status: 'FAILED',
            lastOutcome: providerStopApplied ? 'OUTBOUND_STOPPED' : 'RECONCILIATION_REQUIRED',
            lastCallLogId: callLog.id,
          },
        });
        return { effectiveProviderStopApplied: providerStopApplied };
      });

      const { effectiveProviderStopApplied } = primaryState;

      let signalId: string | null = null;
      let reviewTaskId: string | null = null;
      if (!effectiveProviderStopApplied) {
        try {
          const signal = await runWithTenantContext(request.auth.tenantId, tx => tx.operationalSignal.upsert({
            where: { tenantId_signalType_entityType_entityId: {
              tenantId: request.auth.tenantId,
              signalType: 'receptionist_outbound_stop_unconfirmed_after_acceptance',
              entityType: 'receptionistCallLog', entityId: callLog.id,
            } },
            update: { severity: 'critical', score: 100, status: 'open', reason: 'Provider accepted an outbound call after a stop request, but provider cancellation was not confirmed.' },
            create: {
              tenantId: request.auth.tenantId,
              signalType: 'receptionist_outbound_stop_unconfirmed_after_acceptance',
              entityType: 'receptionistCallLog', entityId: callLog.id,
              severity: 'critical', score: 100,
              reason: 'Provider accepted an outbound call after a stop request, but provider cancellation was not confirmed.',
            },
          }));
          signalId = signal.id;
        } catch {
          signalId = null;
        }
        try {
          const task = await runWithTenantContext(request.auth.tenantId, tx => tx.staffTask.create({ data: {
            tenantId: request.auth.tenantId, branchId: campaign.defaultBranchId,
            title: 'Urgent: reconcile outbound call accepted after stop', priority: 'CRITICAL',
            metadata: {
              workflow: 'receptionist_outbound_stop_reconciliation', callLogId: callLog.id,
              providerCallId, providerStopApplied: false,
              providerStopError: providerStop.ok ? 'provider_stop_unconfirmed' : providerStop.error,
            },
          } }));
          reviewTaskId = task.id;
        } catch {
          reviewTaskId = null;
        }
      }

      const auditRecorded = await (async () => {
        try {
        await runWithTenantContext(request.auth.tenantId, tx => tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: effectiveProviderStopApplied ? 'receptionist.call.cancelledAfterProviderAcceptance' : 'receptionist.call.reconciliationRequiredAfterProviderAcceptance',
          resource: 'receptionistCallLog', resourceId: callLog.id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: { campaignId: campaign.id, providerStopApplied: effectiveProviderStopApplied, reviewTaskId, signalId },
        } }));
          return true;
        } catch {
          return false;
        }
      })();
      const businessEventRecorded = await (async () => {
        try {
        await runWithTenantContext(request.auth.tenantId, tx => tx.businessEvent.create({ data: {
          tenantId: request.auth.tenantId,
          eventType: effectiveProviderStopApplied ? 'receptionist.outbound.accepted_call_cancelled' : 'receptionist.outbound.accepted_call_reconciliation_required',
          entityType: 'receptionistCallLog', entityId: callLog.id, sourceModule: 'receptionist',
          payload: { campaignId: campaign.id, providerStopApplied: effectiveProviderStopApplied, reviewTaskId, signalId },
        } }));
          return true;
        } catch {
          return false;
        }
      })();
      if (effectiveProviderStopApplied) {
        return reply.code(200).send({
          status: 'cancelled', reason: 'outbound_stopped', callLogId: callLog.id, callId: providerCallId,
          providerStopApplied: true, auditRecorded, businessEventRecorded,
        });
      }
      return reply.code(202).send({
        status: 'reconciliation_required', reason: 'outbound_stopped', callLogId: callLog.id,
        callId: providerCallId, providerStopApplied: false, error: providerStop.ok ? 'provider_stop_unconfirmed' : providerStop.error,
        reviewRecorded: reviewTaskId !== null, signalRecorded: signalId !== null,
        reviewTaskId, signalId, auditRecorded, businessEventRecorded,
      });
    };

    const terminalCallbackResult = async (providerCallId: string, terminalCall: {
      outcome: string;
      endedAt: Date | null;
      retellCallId: string | null;
    }) => {
      if (terminalCall.retellCallId !== providerCallId
          || terminalCall.outcome === 'IN_PROGRESS'
          || terminalCall.endedAt === null) return null;
      const canonicalTarget = target
        ? await db.receptionistCallTarget.findFirst({
          where: { id: target.id, tenantId: request.auth.tenantId, campaignId: campaign.id },
          select: { status: true, lastOutcome: true, lastCallLogId: true },
        })
        : null;
      return {
        status: 'completed',
        callId: providerCallId,
        callLogId: callLog.id,
        outcome: terminalCall.outcome,
        endedAt: terminalCall.endedAt.toISOString(),
        targetStatus: canonicalTarget?.status ?? null,
        recoveredByCallback: true,
      } as const;
    };

    if (result.ok) {
      const [callAfterProvider, stoppedDuringProvider] = await Promise.all([
        db.receptionistCallLog.findFirst({
          where: { id: callLog.id, tenantId: request.auth.tenantId },
          select: { outcome: true, endedAt: true, retellCallId: true },
        }),
        outboundStopped(request.auth.tenantId),
      ]);
      if (callAfterProvider) {
        const terminalResult = await terminalCallbackResult(result.callId, callAfterProvider);
        if (terminalResult) return reply.code(200).send(terminalResult);
      }
      if (!callAfterProvider || callAfterProvider.outcome !== 'IN_PROGRESS' || callAfterProvider.endedAt || stoppedDuringProvider) {
        return await cancelAcceptedCall(result.callId);
      }
    }

    if (!result.ok) {
      const acceptanceUnknown = result.acceptance === 'unknown';
      // Safety state is committed independently from review/audit plumbing.
      // A broken task/signal/audit dependency must never roll a mismatched
      // deployment back to VERIFIED or make its campaigns runnable again.
      const safetyState = await runWithTenantContext(request.auth.tenantId, async tx => {
        // Deployment safety mutations share the same canonical configuration
        // lock as Studio/outbound edits and provider-intent authorization. A
        // concurrent re-verification or campaign activation must therefore be
        // ordered either before this circuit trip (and then be invalidated) or
        // after it (and observe INVALID/PAUSED state).
        if (result.error === 'retell_deployment_mismatch') {
          await lockOutboundConfiguration(tx, request.auth.tenantId);
        }
        const reconciliationRequiredAt = new Date();
        const current = await tx.receptionistCallLog.findFirstOrThrow({
          where: { id: callLog.id, tenantId: request.auth.tenantId },
          select: {
            providerReconciliationStatus: true,
            outboundProviderIntent: { select: { id: true } },
          },
        });
        const definitiveRejectionResolvesClaim = !acceptanceUnknown
          && current.providerReconciliationStatus === 'REQUIRED'
          && current.outboundProviderIntent !== null
          && !result.callId;
        if (definitiveRejectionResolvesClaim) {
          const rows = await tx.$queryRaw<Array<{ resolved: boolean }>>`
            SELECT app_resolve_receptionist_provider_submission_rejected(
              ${callLog.id}::uuid,
              ${current.outboundProviderIntent!.id}::uuid,
              ${providerCorrelation.nonce}::text,
              ${result.error}::text
            ) AS resolved
          `;
          if (rows[0]?.resolved !== true) {
            throw new Error('provider_rejection_resolution_not_authorized');
          }
        } else {
          await tx.receptionistCallLog.update({
            where: { id: callLog.id },
            data: {
              outcome: acceptanceUnknown ? 'ESCALATED' : 'FAILED',
              endedAt: reconciliationRequiredAt,
              ...(result.callId ? { retellCallId: result.callId } : {}),
              ...(acceptanceUnknown && current.providerReconciliationStatus === 'NONE' ? {
                providerReconciliationStatus: 'REQUIRED',
                providerReconciliationRequiredAt: reconciliationRequiredAt,
              } : {}),
            },
          });
        }
        if (body.targetId) {
          await tx.receptionistCallTarget.updateMany({
            where: { id: body.targetId, tenantId: request.auth.tenantId, campaignId: campaign.id, status: 'CALLING' },
            data: {
              status: acceptanceUnknown ? 'FAILED' : (targetStatusAfterOutcome('FAILED', (target?.attempts ?? 0) + 1, campaign.maxRetryAttempts) ?? 'FAILED'),
              lastOutcome: acceptanceUnknown ? 'RECONCILIATION_REQUIRED' : 'FAILED', lastCallLogId: callLog.id,
            },
          });
        }
        if (result.error === 'retell_deployment_mismatch') {
          const trippedAt = new Date();
          const agentId = currentCampaign!.agent!.id;
          await tx.receptionistAgent.updateMany({
            where: { id: agentId, tenantId: request.auth.tenantId },
            data: {
              providerStatus: 'INVALID',
              providerVerifiedRevision: null,
              providerVerifiedAt: null,
              providerVerificationExpiresAt: null,
              providerLastAttemptAt: trippedAt,
              providerLastAttemptStatus: 'FAILED',
              providerLastErrorCode: 'provider_deployment_mismatch',
            },
          });
          const pausedOutbound = await tx.receptionistOutboundCampaign.updateMany({
            where: { tenantId: request.auth.tenantId, agentId, status: { in: ['SCHEDULED', 'RUNNING'] } },
            data: { status: 'PAUSED' },
          });
          const pausedStudio = await tx.receptionistCampaign.updateMany({
            where: { tenantId: request.auth.tenantId, agentId, status: 'ACTIVE' },
            data: { status: 'PAUSED' },
          });
          return { agentId, pausedOutboundCampaigns: pausedOutbound.count, pausedStudioCampaigns: pausedStudio.count };
        }
        return { agentId: null, pausedOutboundCampaigns: 0, pausedStudioCampaigns: 0 };
      });

      let reviewTaskId: string | null = null;
      let reviewRecorded = false;
      let signalId: string | null = null;
      if (acceptanceUnknown) {
        try {
          signalId = await runWithTenantContext(request.auth.tenantId, async tx => {
            const signal = await tx.operationalSignal.create({ data: {
              tenantId: request.auth.tenantId,
              signalType: 'receptionist_outbound_provider_acceptance_unknown',
              entityType: 'receptionistCallLog', entityId: callLog.id,
              severity: 'critical', score: 100,
              reason: 'The outbound provider may have accepted a call, so automatic retry is disabled pending reconciliation.',
            } });
            const task = await tx.staffTask.create({ data: {
              tenantId: request.auth.tenantId, branchId: campaign.defaultBranchId,
              title: 'Reconcile outbound call with provider before any retry', priority: 'CRITICAL',
              metadata: { workflow: 'receptionist_outbound_reconciliation', callLogId: callLog.id, providerCallId: result.callId ?? null, errorCode: result.error },
            } });
            reviewTaskId = task.id;
            return signal.id;
          });
          reviewRecorded = true;
        } catch {
          // ESCALATED/non-dialable state remains the primary fail-safe.
        }
      }
      if (!acceptanceUnknown && result.error === 'retell_deployment_mismatch' && safetyState.agentId) {
        // Operational review records are deliberately outside the core safety
        // transaction. Their failure is reported truthfully but can never
        // restore the invalid deployment or paused campaigns.
        try {
          signalId = await runWithTenantContext(request.auth.tenantId, async tx => {
            const signal = await tx.operationalSignal.create({
              data: {
                tenantId: request.auth.tenantId,
                signalType: 'receptionist_provider_deployment_mismatch',
                entityType: 'receptionistCallLog',
                entityId: callLog.id,
                severity: 'critical',
                score: 100,
                reason: 'Provider started a call with an agent deployment different from the verified immutable binding; campaigns were paused for staff review.',
              },
            });
            return signal.id;
          });
        } catch {
          signalId = null;
        }
        const taskData = (reviewPersistenceDegraded: boolean) => ({
          tenantId: request.auth.tenantId,
          branchId: campaign.defaultBranchId,
          title: 'Critical: review AI receptionist provider deployment mismatch',
          priority: 'CRITICAL',
          metadata: {
            workflow: 'receptionist_provider_deployment_review',
            requiresAcknowledgement: true,
            agentId: safetyState.agentId,
            campaignId: campaign.id,
            callLogId: callLog.id,
            providerStopApplied: result.providerStopApplied ?? false,
            providerStopFailed: Boolean(result.providerStopError),
            reviewPersistenceDegraded,
            signalPersistencePending: signalId === null,
          },
        });
        try {
          reviewTaskId = await runWithTenantContext(request.auth.tenantId, async tx => {
            const task = await tx.staffTask.create({ data: taskData(false) });
            await auditOutboundMutation(tx, request, {
              action: 'receptionist.agentDeploymentSafetyCircuitTripped',
              resource: 'staffTask',
              resourceId: task.id,
              metadata: {
                agentId: safetyState.agentId,
                callLogId: callLog.id,
                pausedOutboundCampaigns: safetyState.pausedOutboundCampaigns,
                pausedStudioCampaigns: safetyState.pausedStudioCampaigns,
                providerStopApplied: result.providerStopApplied ?? false,
                providerStopError: result.providerStopError ?? null,
              },
            });
            await auditOutboundMutation(tx, request, {
              action: 'receptionist.call.providerDeploymentMismatch',
              resource: 'receptionistCallLog',
              resourceId: callLog.id,
              metadata: {
                error: result.error,
                operationalReviewRequired: true,
                providerStopApplied: result.providerStopApplied ?? false,
                providerStopError: result.providerStopError ?? null,
              },
            });
            return task.id;
          });
          reviewRecorded = true;
        } catch {
          // Best-effort degraded task: if signal/audit persistence is the
          // failing dependency, staff still receives a truthful review item.
          // If task persistence itself is down, durable INVALID/PAUSED state
          // and providerLastErrorCode remain the fail-closed retry evidence.
          try {
            const fallback = await runWithTenantContext(request.auth.tenantId, tx => tx.staffTask.create({ data: taskData(true) }));
            reviewTaskId = fallback.id;
            reviewRecorded = true;
          } catch {
            reviewTaskId = null;
          }
        }
      } else if (!acceptanceUnknown) {
        try {
          await runWithTenantContext(request.auth.tenantId, tx => auditOutboundMutation(tx, request, {
            action: 'receptionist.call.failed',
            resource: 'receptionistCallLog',
            resourceId: callLog.id,
            metadata: { error: result.error },
          }));
        } catch {
          // The FAILED call state is already durable and must not be rolled back
          // because the secondary audit dependency is unavailable.
        }
      }
      return reply.code(acceptanceUnknown ? 202 : 502).send({
        status: acceptanceUnknown ? 'reconciliation_required' : 'failed',
        error: result.error,
        callLogId: callLog.id,
        reviewTaskId,
        reviewRecorded,
        signalRecorded: signalId !== null,
        signalId,
      });
    }

    // retellCallId is globally unique. Resolve its existing owner through the
    // minimal SECURITY DEFINER ingress mapping so RLS cannot hide a cross-
    // tenant collision and turn the bind into an ambiguous unique-key 500.
    const existingProviderBinding = await resolveReceptionistProviderCallOwner(result.callId);
    try {
      await providerBoundaryTestHook?.('before_provider_binding_lock');
      const binding = await db.$transaction(async tx => {
        await lockOutboundDispatch(tx, request.auth.tenantId);
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receptionist-provider-call:${result.callId}`}::text, 0))::text AS locked`;
        const providerOwners = await tx.$queryRaw<Array<{ tenant_id: string; resource_id: string }>>`
          SELECT tenant_id, resource_id FROM app_receptionist_provider_call_owner(${result.callId}::text)
        `;
        const providerOwner = providerOwners[0];
        const usage = await tx.tenantAiUsage.findUnique({ where: { tenantId: request.auth.tenantId }, select: { killSwitch: true } });
        const latestCampaign = await tx.receptionistOutboundCampaign.findFirst({ where: { id: campaign.id, tenantId: request.auth.tenantId }, select: { status: true } });
        const latestCall = await tx.receptionistCallLog.findFirst({
          where: { id: callLog.id, tenantId: request.auth.tenantId },
          select: { outcome: true, endedAt: true, retellCallId: true },
        });
        if (latestCall?.retellCallId === result.callId
            && latestCall.outcome !== 'IN_PROGRESS'
            && latestCall.endedAt !== null) {
          return { cancelled: false as const, terminal: true as const, call: latestCall };
        }
        if ((existingProviderBinding
          && (existingProviderBinding.tenantId !== request.auth.tenantId
            || existingProviderBinding.resourceId !== callLog.id))
          || (providerOwner
            && (providerOwner.tenant_id !== request.auth.tenantId
              || providerOwner.resource_id !== callLog.id))) {
          throw new Error('provider_call_global_binding_collision');
        }
        if (usage?.killSwitch || latestCampaign?.status !== RUNNABLE_CAMPAIGN_STATUS
          || !latestCall || latestCall.outcome !== 'IN_PROGRESS' || latestCall.endedAt) {
          return { cancelled: true as const };
        }
        // A signed provider callback may recover and bind the exact call while
        // this request is resuming after provider acceptance. Treat that as
        // the same successful linearized binding; a different id is never
        // interchangeable and falls into the fail-closed reconciliation path.
        if (latestCall.retellCallId === result.callId) {
          return { cancelled: false as const, terminal: false as const, bound: 1, recoveredByCallback: true as const };
        }
        if (latestCall.retellCallId !== null) throw new Error('provider_call_binding_collision');
        const bound = await tx.receptionistCallLog.updateMany({
          where: { id: callLog.id, tenantId: request.auth.tenantId, retellCallId: null, outcome: 'IN_PROGRESS', endedAt: null },
          data: { retellCallId: result.callId },
        });
        return { cancelled: false as const, terminal: false as const, bound: bound.count };
      });
      if (binding.cancelled) return await cancelAcceptedCall(result.callId);
      if (binding.terminal) {
        const terminalResult = await terminalCallbackResult(result.callId, binding.call);
        if (terminalResult) return reply.code(200).send(terminalResult);
        throw new Error('provider_terminal_binding_mismatch');
      }
      if (binding.bound !== 1) throw new Error('provider_call_binding_lost');
      await providerBoundaryTestHook?.('provider_binding_committed');
      if (await outboundStopped(request.auth.tenantId)) {
        const stoppedCall = await db.receptionistCallLog.findFirst({
          where: { id: callLog.id, tenantId: request.auth.tenantId }, select: { outcome: true, endedAt: true },
        });
        if (stoppedCall?.outcome === 'FAILED' && stoppedCall.endedAt) {
          return reply.code(200).send({ status: 'cancelled', reason: 'outbound_stopped', callLogId: callLog.id, callId: result.callId, providerStopApplied: true });
        }
        return await cancelAcceptedCall(result.callId);
      }
    } catch (error) {
      const globalCollision = error instanceof Error && error.message === 'provider_call_global_binding_collision';
      // Never mutate a provider id durably owned by another tenant. The local
      // intent is quarantined for investigation, but stopping that id could
      // terminate the other tenant's legitimate call.
      const stopped = globalCollision
        ? { ok: false as const, applied: false, error: 'provider_call_global_binding_collision' as const }
        : await stopPhoneCall(result.callId).catch(() => ({ ok: false as const, applied: false, error: 'provider_stop_failed' as const }));
      await db.$transaction(async tx => {
        await lockOutboundDispatch(tx, request.auth.tenantId);
        const current = await tx.receptionistCallLog.findFirstOrThrow({
          where: { id: callLog.id, tenantId: request.auth.tenantId },
          select: { providerReconciliationStatus: true },
        });
        const requiredAt = new Date();
        await tx.receptionistCallLog.update({
          where: { id: callLog.id },
          data: {
            outcome: 'ESCALATED',
            endedAt: requiredAt,
            ...(current.providerReconciliationStatus === 'NONE' ? {
              providerReconciliationStatus: 'REQUIRED' as const,
              providerReconciliationRequiredAt: requiredAt,
            } : {}),
          },
        });
        if (target) await tx.receptionistCallTarget.updateMany({
          where: { id: target.id, tenantId: request.auth.tenantId, campaignId: campaign.id },
          data: { status: 'FAILED', lastOutcome: 'RECONCILIATION_REQUIRED', lastCallLogId: callLog.id },
        });
      });
      let reviewRecorded = false;
      try {
        await runWithTenantContext(request.auth.tenantId, async tx => {
          await tx.operationalSignal.create({ data: {
            tenantId: request.auth.tenantId, signalType: 'receptionist_outbound_local_binding_failed',
            entityType: 'receptionistCallLog', entityId: callLog.id, severity: 'critical', score: 100,
            reason: 'Provider accepted the call but local binding failed; provider stop was attempted and staff reconciliation is required.',
          } });
          await tx.staffTask.create({ data: {
            tenantId: request.auth.tenantId, branchId: campaign.defaultBranchId,
            title: 'Reconcile provider-accepted outbound call', priority: 'CRITICAL',
            metadata: { workflow: 'receptionist_outbound_reconciliation', callLogId: callLog.id, providerCallId: result.callId, providerStopApplied: stopped.ok && stopped.applied },
          } });
        });
        reviewRecorded = true;
      } catch {
        // ESCALATED and non-dialable state are the primary durable controls.
      }
      return reply.code(202).send({
        status: 'reconciliation_required', callId: result.callId, callLogId: callLog.id,
        providerStopApplied: stopped.ok && stopped.applied, reviewRecorded,
      });
    }
    let trackingDegraded = false;
    if (body.targetId) {
      const linked = await db.receptionistCallTarget.updateMany({
        where: { id: body.targetId, tenantId: request.auth.tenantId, campaignId: campaign.id, status: 'CALLING' },
        data: { lastCallLogId: callLog.id },
      }).catch(() => ({ count: 0 }));
      trackingDegraded ||= linked.count !== 1;
    }
    try {
      await audit(request, { action: 'receptionist.call.launched', resource: 'receptionistCallLog', resourceId: callLog.id, metadata: { campaignId: campaign.id, mock: result.mock } });
    } catch {
      trackingDegraded = true;
    }
    return reply.code(201).send({ status: 'launched', callId: result.callId, callLogId: callLog.id, mock: result.mock, trackingDegraded });
  });

  app.get('/outbound-campaigns/:id/call-logs', { preHandler: callArtifactRead }, async request => {
    const { id } = idParam.parse(request.params);
    const rows = await db.receptionistCallLog.findMany({ where: { tenantId: request.auth.tenantId, outboundCampaignId: id }, orderBy: { createdAt: 'desc' }, take: 100 });
    const canReadRecordings = await hasReceptionistPermission(request, RECEPTIONIST_PERMISSIONS.RECORDINGS_READ);
    await audit(request, {
      action: 'receptionistCallLog.outboundListRead',
      resource: 'receptionistOutboundCampaign',
      resourceId: id,
      metadata: { count: rows.length, recordingsDisclosed: canReadRecordings },
    });
    return rows.map(row => ({
      ...row,
      recordingAvailable: Boolean(row.recordingUrl),
      recordingUrl: canReadRecordings ? row.recordingUrl : null,
    }));
  });

  // ----- Appointment request (booking) queue ------------------------------
  app.get('/booking-requests', { preHandler: callArtifactRead }, async request => {
    const query = z.object({ status: z.enum(['PENDING_REVIEW', 'BOOKED', 'REJECTED', 'MISSING_INFO', 'DUPLICATE']).optional() }).parse(request.query);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const visible: BookingRequestBranchEvidence[] = [];
      let cursor: string | undefined;
      do {
        const batch = await tx.appointmentRequest.findMany({
          where: {
            tenantId: request.auth.tenantId,
            ...(request.auth.branchId ? { OR: [{ branchId: request.auth.branchId }, { branchId: null }] } : {}),
            ...(query.status ? { status: query.status } : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: request.auth.branchId ? 200 : 200 - visible.length,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          include: bookingRequestBranchEvidenceInclude,
        });
        for (const baseRow of batch) {
          const row = await hydrateBookingRequestEvidence(tx, request.auth.tenantId, baseRow);
          if (!request.auth.branchId) {
            visible.push(row);
          } else {
            const resolution = await resolveBookingRequestBranch(tx, request.auth.tenantId, row);
            if (resolution.ok && resolution.branchId === request.auth.branchId) visible.push(row);
          }
          if (visible.length === 200) break;
        }
        cursor = batch.at(-1)?.id;
        if (batch.length < 200 || !request.auth.branchId || visible.length === 200) break;
      } while (cursor);

      return visible.map(row => {
        const {
          patient: _patient,
          callLog: _callLog,
          requestOutboundCampaign: _requestOutboundCampaign,
          bookedAppointment,
          ...requestRow
        } = row;
        void _patient;
        void _callLog;
        void _requestOutboundCampaign;
        if (!bookedAppointment) return { ...requestRow, bookedAppointment: null };
        const {
          branchId: _appointmentBranchId,
          patientId: _appointmentPatientId,
          receptionistCallLogId: _appointmentCallLogId,
          patient: _appointmentPatient,
          providerProfile,
          ...appointmentRow
        } = bookedAppointment;
        void _appointmentBranchId;
        void _appointmentPatientId;
        void _appointmentCallLogId;
        void _appointmentPatient;
        return {
          ...requestRow,
          bookedAppointment: {
            ...appointmentRow,
            providerProfile: providerProfile ? { user: providerProfile.user } : null,
          },
        };
      });
    });
  });

  app.patch('/booking-requests/:id', { preHandler: bookingReviewRoles }, async request => {
    const { id } = idParam.parse(request.params);
    // A staff status patch is review workflow only. BOOKED can be asserted only
    // by the canonical atomic booking service with an actual Appointment FK.
    const input = z.object({
      status: z.literal('REJECTED'),
      outcomeReason: z.string().trim().min(1).max(1000).optional(),
    }).strict().parse(request.body);
    try {
      return await runWithTenantContext(request.auth.tenantId, async tx => {
        const existing = await lockBookingRequestLifecycle(tx, request.auth.tenantId, id);
        if (!existing) denyBookingRequestAccess('request_not_found');
        assertBookingRequestBranchAccess(
          request,
          await resolveBookingRequestBranch(tx, request.auth.tenantId, existing),
        );
        if (existing.status === 'REJECTED') {
          if (input.outcomeReason && input.outcomeReason !== existing.outcomeReason) {
            throw app.httpErrors.conflict('A terminal appointment request decision cannot be changed');
          }
          return existing;
        }
        if (!['PENDING_REVIEW', 'MISSING_INFO'].includes(existing.status)) {
          throw app.httpErrors.conflict('A terminal appointment request cannot be reopened or changed through the review endpoint');
        }
        const updated = await tx.appointmentRequest.update({ where: { id }, data: input });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'receptionist.appointmentRequest.reviewTransitioned', resource: 'appointmentRequest', resourceId: id,
          metadata: { fromStatus: existing.status, toStatus: updated.status },
        } });
        await tx.businessEvent.create({ data: {
          tenantId: request.auth.tenantId, eventType: 'receptionist.appointmentRequest.reviewTransitioned',
          entityType: 'appointmentRequest', entityId: id, sourceModule: 'receptionist',
          payload: { fromStatus: existing.status, toStatus: updated.status },
        } });
        return updated;
      });
    } catch (error) {
      return normalizeBookingRequestMutationError(request, id, error);
    }
  });

  app.post('/booking-requests/:id/branch-remediation', { preHandler: ownerAdminRoles }, async request => {
    const { id } = idParam.parse(request.params);
    const input = z.object({
      branchId: uuid,
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(10).max(500),
    }).strict().parse(request.body);
    try {
      return await runWithTenantContext(request.auth.tenantId, async tx => {
        const existing = await lockBookingRequestLifecycle(tx, request.auth.tenantId, id);
        if (!existing) denyBookingRequestAccess('request_not_found');
        if (existing.branchId) throw app.httpErrors.conflict('Booking request branch is already established.');
        if (existing.updatedAt.toISOString() !== new Date(input.expectedUpdatedAt).toISOString()) {
          throw app.httpErrors.conflict('Booking request changed; refresh before retrying remediation.');
        }
        if (request.auth.branchId && request.auth.branchId !== input.branchId) {
          denyBookingRequestAccess('branch_access_denied');
        }

        await tx.$queryRaw`SELECT id FROM "Branch" WHERE id = ${input.branchId}::uuid AND "tenantId" = ${request.auth.tenantId}::uuid AND active = TRUE FOR SHARE`;
        const branch = await tx.branch.findFirst({
          where: { id: input.branchId, tenantId: request.auth.tenantId, active: true },
          select: { id: true },
        });
        if (!branch) denyBookingRequestAccess('branch_access_denied');

        const repairedResolution = await resolveBookingRequestBranch(tx, request.auth.tenantId, {
          ...existing,
          branchId: branch.id,
        });
        if (!repairedResolution.ok || repairedResolution.branchId !== branch.id) {
          denyBookingRequestAccess(repairedResolution.ok ? 'branch_access_denied' : repairedResolution.reason);
        }

        const changed = await tx.appointmentRequest.updateMany({
          where: { id, tenantId: request.auth.tenantId, branchId: null, updatedAt: existing.updatedAt },
          data: { branchId: branch.id },
        });
        if (changed.count !== 1) throw app.httpErrors.conflict('Booking request changed; refresh before retrying remediation.');
        const updated = await tx.appointmentRequest.findUniqueOrThrow({ where: { id } });
        const evidenceSummary = bookingRequestEvidenceSummary(existing);
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId,
          actorUserId: request.auth.userId,
          action: 'receptionist.appointmentRequest.branchRemediated',
          resource: 'appointmentRequest',
          resourceId: id,
          requestId: request.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          metadata: {
            branchId: branch.id,
            reasonRecorded: Boolean(input.reason),
            reasonHash: fingerprintJson({ reason: input.reason }),
            evidenceSummary,
          },
        } });
        return {
          status: 'BRANCH_BOUND' as const,
          requestId: id,
          branchId: branch.id,
          updatedAt: updated.updatedAt,
          evidenceSummary,
        };
      });
    } catch (error) {
      return normalizeBookingRequestMutationError(request, id, error);
    }
  });
};
