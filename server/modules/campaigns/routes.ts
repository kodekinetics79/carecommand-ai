import type { FastifyPluginAsync } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { db } from '../../lib/db';
import { integrationRunLogWriter } from '../../lib/integrationRunLog';
import { env } from '../../config/env';
import { audit } from '../../lib/audit';
import { requireRoles } from '../../plugins/roles';
import { requireFeature, isFeatureEnabled } from '../../lib/entitlements';
import { emitBusinessEvent, upsertSignal, createRecommendation, type WorkflowEventType } from '../../lib/intelligence';
import type { Campaign, Prisma } from '../../generated/prisma/client';
import type { UserRole } from '../../generated/prisma/enums';
import {
  CAMPAIGN_TYPES, AUDIENCE_TYPES, STAFF_FACING_AUDIENCES,
  buildAudience, previewAudience, generateDraft, providerReadiness, countOpenSlots,
  campaignProviderIngressLookupKey, channelStatus, maskDestination, isSuppressed,
  campaignApprovalContentHash, campaignChannelBlockReason, effectiveCampaignQuietHours,
  campaignDestinationFenceKey, campaignDestinationHash,
  marketingSmsComplianceReason, normalizeMarketingSmsTemplate,
  providerModeFor,
  isValidE164, setCampaignLockTimeout, toE164,
  type AudienceType, type CommChannel, type CampaignType,
} from '../../lib/campaigns';
import { dispatchCampaign } from '../../lib/campaignDispatch';
import { sendMessage } from '../../lib/commsProvider';
import { aiProviderConfigured, draftWithAI } from '../../lib/campaignAI';
import { RULE_CATALOG, evaluateRule, executeRule } from '../../lib/automationRules';
import { enterTenantContext } from '../../lib/tenantContext';
import { runWithTenantContext } from '../../lib/tenantContext';
import { resolveIngressTenant } from '../../lib/tenantIngressResolvers';
import { hashInboundPayload, processCampaignInboundEvent } from './inbound';
import { campaignApprovalIsCurrent, claimCampaignExecution } from '../../lib/campaignLifecycle';
import { campaignTenantTimezone, isWithinQuietHours } from './jobs';
import { lockSuppressionFences } from '../../lib/receptionist/dncFence';
import { reviewRequestCallbackPayloadDigest } from '../../lib/reviewRequestDelivery';
import { runWithReviewWebhookContext } from '../../lib/reviewDeliveryDb';

// ===========================================================================
// CRM Campaign / Reactivation engine routes (mounted at /v1/crm — distinct from
// the existing analytics /v1/campaigns). Feature-gated by campaign_automation;
// audience sources additionally gated by their own entitlement. Consent +
// suppression enforced; delivery never faked. Mobile-ready responses.
// ===========================================================================

const uuid = z.string().uuid();
const campaignFeature = requireFeature('campaign_automation');
const writeRoles = requireRoles('OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK');
const launchRoles = requireRoles('OWNER', 'ADMIN', 'MANAGER', 'BILLING');
const providerConfigRoles = requireRoles('OWNER', 'ADMIN');
const channelEnum = z.enum(['sms', 'email', 'voice', 'whatsapp']);
const quietHoursSchema = z.object({
  start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
}).refine(value => value.start !== value.end, 'Quiet-hour start and end must differ');
const voicePurpose = z.enum(['CARE_COORDINATION', 'APPOINTMENT_REMINDER', 'PATIENT_REACTIVATION']);
const voiceCaptureMethod = z.enum(['verbal_recorded', 'written', 'staff_attestation', 'import_verified']);
const voiceEvidenceSource = z.enum(['patient_verbal', 'patient_written', 'staff_attested', 'verified_import']);
const opaqueEvidenceReference = z.string().trim().regex(
  /^(?:consent|import|document|form|record):[A-Za-z0-9_-]{8,160}$/,
  'Evidence reference must be an opaque governed record identifier',
);

const VOICE_SOURCE_BY_METHOD: Record<z.infer<typeof voiceCaptureMethod>, z.infer<typeof voiceEvidenceSource>> = {
  verbal_recorded: 'patient_verbal',
  written: 'patient_written',
  staff_attestation: 'staff_attested',
  import_verified: 'verified_import',
};

async function lockIdentitySuppressionBoundary(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identity: { patientId?: string | null; leadId?: string | null },
  channel: CommChannel,
): Promise<{ exists: boolean; destination: string | null }> {
  const row = identity.patientId
    ? await tx.patient.findFirst({ where: { tenantId, id: identity.patientId, deletedAt: null }, select: { phone: true, email: true } })
    : await tx.lead.findFirst({ where: { tenantId, id: identity.leadId!, deletedAt: null }, select: { phone: true, email: true } });
  if (!row) return { exists: false, destination: null };
  const destination = channel === 'email' ? row.email : row.phone;
  if (destination) {
    const hash = campaignDestinationHash(destination, channel);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${campaignDestinationFenceKey(tenantId, channel, hash)}, 0))`;
  }
  await lockSuppressionFences(tx, {
    tenantId, destinations: [destination], patientId: identity.patientId, leadId: identity.leadId,
  });
  return { exists: true, destination: destination ?? null };
}

// Which entitlement each audience source requires (beyond campaign_automation).
const AUDIENCE_FEATURE: Record<AudienceType, string> = {
  inactive_patients: 'patient_crm', no_show_recovery: 'patient_crm', review_request: 'patient_crm',
  unpaid_deposit_followup: 'payments_deposits', failed_payment_recovery: 'payments_deposits',
  insurance_update_request: 'insurance_eligibility', appointment_request_followup: 'ai_receptionist',
};

const CAMPAIGN_WRITE_ROLES = new Set<UserRole>(['OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK']);
const CAMPAIGN_AUTHORIZE_ROLES = new Set<UserRole>(['OWNER', 'ADMIN', 'MANAGER', 'BILLING']);

function campaignPermissions(role: UserRole) {
  return {
    canCreateCampaign: CAMPAIGN_WRITE_ROLES.has(role),
    canEditDrafts: CAMPAIGN_WRITE_ROLES.has(role),
    canAuthorizeCampaigns: CAMPAIGN_AUTHORIZE_ROLES.has(role),
  };
}

function mapCampaign(c: Campaign, role: UserRole) {
  return {
    id: c.id, name: c.name, campaignType: c.campaignType, audienceType: c.audienceType,
    channel: c.campaignChannel, status: c.status, requiresApproval: c.requiresApproval,
    approvedByUserId: c.approvedByUserId, approvedAt: c.approvedAt?.toISOString() ?? null,
    contentRevision: c.contentRevision, approvedRevision: c.approvedRevision,
    approvalCurrent: campaignApprovalIsCurrent(c),
    scheduledAt: c.scheduledAt?.toISOString() ?? null, messageSubject: c.messageSubject,
    messageTemplate: c.messageTemplate, draftSource: c.draftSource, audienceSize: c.audienceSize,
    createdAt: c.createdAt.toISOString(),
    allowedActions: campaignActions(c, role),
    deepLinkTarget: `campaign/${c.id}`,
    requiresApprovalPending: c.requiresApproval && !c.approvedByUserId,
  };
}

function campaignActions(c: Campaign, role: UserRole): string[] {
  const a: string[] = [];
  if (CAMPAIGN_WRITE_ROLES.has(role) && ['DRAFT', 'APPROVAL_REQUIRED'].includes(c.status)) {
    a.push('edit', 'generate_draft');
  }
  if (CAMPAIGN_AUTHORIZE_ROLES.has(role)) {
    if (c.status === 'APPROVAL_REQUIRED') a.push('approve');
    if (['SCHEDULED', 'PAUSED'].includes(c.status)) a.push('launch');
    if (c.status === 'ACTIVE') a.push('pause');
    if (['DRAFT', 'APPROVAL_REQUIRED', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'FAILED'].includes(c.status)) a.push('cancel');
  }
  return a;
}

export const crmRoutes: FastifyPluginAsync = async app => {
  app.addHook('preHandler', campaignFeature);

  // ----- Communications provider readiness (truthful; no secret values) ---
  app.get('/provider-status', async request => ({
    ...providerReadiness(),
    permissions: campaignPermissions(request.auth.role),
  }));

  // Explicit provider-account + inbound-destination ownership. These mappings
  // are the only tenant authority accepted by the public inbound webhook.
  app.get('/provider-ingress-mappings', { preHandler: providerConfigRoles }, async request => {
    return db.campaignProviderIngressMapping.findMany({
      where: { tenantId: request.auth.tenantId },
      select: { id: true, provider: true, providerAccountId: true, inboundDestinationCanonical: true, active: true, createdAt: true, updatedAt: true },
      orderBy: { createdAt: 'desc' }, take: 100,
    });
  });

  app.post('/provider-ingress-mappings', { preHandler: providerConfigRoles }, async (request, reply) => {
    const input = z.object({
      provider: z.enum(['internal_hmac_gateway', 'twilio']),
      providerAccountId: z.string().trim().min(1).max(160),
      inboundDestination: z.string().trim().min(3).max(320),
    }).parse(request.body);
    const inboundDestinationCanonical = toE164(input.inboundDestination);
    if (!isValidE164(inboundDestinationCanonical)) throw app.httpErrors.badRequest('Inbound destination must be a valid E.164 number');
    if (input.provider === 'twilio' && (!env.TWILIO_ACCOUNT_SID || input.providerAccountId !== env.TWILIO_ACCOUNT_SID)) {
      throw app.httpErrors.badRequest('Twilio mappings must use the configured TWILIO_ACCOUNT_SID');
    }
    const lookupKey = campaignProviderIngressLookupKey(input.provider, input.providerAccountId, inboundDestinationCanonical);
    try {
      const row = await runWithTenantContext(request.auth.tenantId, async tx => {
        const created = await tx.campaignProviderIngressMapping.create({ data: {
          tenantId: request.auth.tenantId,
          provider: input.provider,
          providerAccountId: input.providerAccountId,
          inboundDestinationCanonical,
          lookupKey,
        } });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'crm.provider_ingress_mapping.created', resource: 'campaignProviderIngressMapping', resourceId: created.id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { provider: created.provider },
        } });
        return created;
      });
      return reply.code(201).send({ id: row.id, provider: row.provider, providerAccountId: row.providerAccountId, inboundDestinationCanonical, active: row.active });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw app.httpErrors.conflict('This active provider account and inbound destination are already mapped');
      throw error;
    }
  });

  app.patch('/provider-ingress-mappings/:id', { preHandler: providerConfigRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const { active } = z.object({ active: z.boolean() }).parse(request.body);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-provider-mapping:' + id}, 0))`;
      const existing = await tx.campaignProviderIngressMapping.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Provider ingress mapping not found');
      const updated = await tx.campaignProviderIngressMapping.update({ where: { id }, data: { active } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: active ? 'crm.provider_ingress_mapping.activated' : 'crm.provider_ingress_mapping.deactivated',
        resource: 'campaignProviderIngressMapping', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { provider: updated.provider },
      } });
      return updated;
    });
    return { id: row.id, provider: row.provider, providerAccountId: row.providerAccountId, inboundDestinationCanonical: row.inboundDestinationCanonical, active: row.active };
  });

  // ----- Campaigns CRUD ---------------------------------------------------
  app.get('/campaigns', async request => {
    const rows = await db.campaign.findMany({ where: { tenantId: request.auth.tenantId, campaignType: { not: null } }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map(row => mapCampaign(row, request.auth.role));
  });

  app.get('/campaigns/:id', async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const c = await db.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!c) throw app.httpErrors.notFound('Campaign not found');
    const deliveries = await db.campaignDelivery.groupBy({ by: ['status'], where: { tenantId: request.auth.tenantId, campaignId: id }, _count: true });
    return { ...mapCampaign(c, request.auth.role), deliveryCounts: Object.fromEntries(deliveries.map(d => [d.status, d._count])) };
  });

  app.post('/campaigns', { preHandler: writeRoles }, async (request, reply) => {
    const input = z.object({
      name: z.string().trim().min(2).max(160),
      campaignType: z.enum(CAMPAIGN_TYPES),
      audienceType: z.enum(AUDIENCE_TYPES).optional(),
      channel: channelEnum.default('sms'),
      messageSubject: z.string().max(200).optional(),
      messageTemplate: z.string().max(2000).optional(),
      scheduledAt: z.coerce.date().optional(),
      quietHours: quietHoursSchema.optional(),
    }).parse(request.body);
    const channelBlock = campaignChannelBlockReason(input.channel);
    if (channelBlock) throw app.httpErrors.badRequest(channelBlock);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      const created = await tx.campaign.create({ data: {
        tenantId: request.auth.tenantId, name: input.name, goal: input.campaignType, status: 'APPROVAL_REQUIRED', channels: [],
        campaignType: input.campaignType, audienceType: input.audienceType, campaignChannel: input.channel,
        messageSubject: input.messageSubject,
        messageTemplate: input.messageTemplate ? normalizeMarketingSmsTemplate(input.messageTemplate) : undefined,
        requiresApproval: true, scheduledAt: input.scheduledAt, quietHours: effectiveCampaignQuietHours(input.quietHours),
        createdByUserId: request.auth.userId, draftSource: 'rule_based',
      } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.created', resource: 'campaign', resourceId: created.id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { campaignType: input.campaignType },
      } });
      return created;
    });
    await emitBusinessEvent(request.auth.tenantId, { eventType: 'campaign.created', entityType: 'campaign', entityId: row.id, sourceModule: 'crm', payload: { campaignType: input.campaignType } }).catch(() => {});
    return reply.code(201).send(mapCampaign(row, request.auth.role));
  });

  app.patch('/campaigns/:id', { preHandler: writeRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      name: z.string().trim().min(2).max(160).optional(),
      messageSubject: z.string().max(200).optional(),
      messageTemplate: z.string().max(2000).optional(),
      channel: channelEnum.optional(),
      scheduledAt: z.coerce.date().optional(),
      quietHours: quietHoursSchema.optional(),
    }).parse(request.body);
    if (input.channel) {
      const channelBlock = campaignChannelBlockReason(input.channel);
      if (channelBlock) throw app.httpErrors.badRequest(channelBlock);
    }
    const contentChanged = input.messageSubject !== undefined || input.messageTemplate !== undefined
      || input.channel !== undefined || input.scheduledAt !== undefined || input.quietHours !== undefined;
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
      const existing = await tx.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Campaign not found');
      if (!['DRAFT', 'APPROVAL_REQUIRED'].includes(existing.status)) throw app.httpErrors.conflict('Only draft/approval-required campaigns can be edited');
      const updated = await tx.campaign.update({ where: { id }, data: {
        name: input.name,
        messageSubject: input.messageSubject,
        messageTemplate: input.messageTemplate === undefined ? undefined : normalizeMarketingSmsTemplate(input.messageTemplate),
        campaignChannel: input.channel,
        scheduledAt: input.scheduledAt,
        quietHours: input.quietHours,
        ...(contentChanged ? {
          contentRevision: { increment: 1 }, status: 'APPROVAL_REQUIRED' as const,
          approvedByUserId: null, approvedAt: null, approvedRevision: null, approvedContentHash: null,
        } : {}),
      } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.updated', resource: 'campaign', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { contentRevision: updated.contentRevision, approvalCleared: contentChanged },
      } });
      return updated;
    });
    return mapCampaign(row, request.auth.role);
  });

  // ----- Rule-based draft generation (requires approval before launch) ----
  app.post('/campaigns/:id/draft', { preHandler: writeRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const c = await db.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!c) throw app.httpErrors.notFound('Campaign not found');
    if (!['DRAFT', 'APPROVAL_REQUIRED'].includes(c.status)) throw app.httpErrors.conflict('Draft generation is allowed only before approval');
    const campaignType = (c.campaignType ?? 'custom') as CampaignType;
    const channel = (c.campaignChannel ?? 'sms') as CommChannel;
    const draft = generateDraft(campaignType, channel, (c.audienceType ?? 'inactive_patients') as AudienceType);

    // Real LLM drafting only when an AI provider is safely configured; otherwise
    // the rule-based template is used and labeled rule_based (never "AI generated").
    if (aiProviderConfigured()) {
      const ai = await draftWithAI(campaignType, channel);
      if (ai?.body) {
        draft.body = ai.body;
        draft.draftSource = 'ai';
        // Log model/provider only (no PHI, no prompt content with patient data).
        await integrationRunLogWriter(db).create({ data: { tenantId: request.auth.tenantId, provider: ai.provider, providerMode: 'live', operation: 'campaign.ai_draft', status: 'success', requestSummary: { campaignType, channel }, responseSummary: { model: ai.model } } }).catch(() => {});
      }
    }
    const updated = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
      const current = await tx.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!current) throw app.httpErrors.notFound('Campaign not found');
      if (!['DRAFT', 'APPROVAL_REQUIRED'].includes(current.status) || current.contentRevision !== c.contentRevision) {
        throw app.httpErrors.conflict('Campaign changed while the draft was generated; review the latest revision');
      }
      const drafted = await tx.campaign.update({ where: { id }, data: {
        messageSubject: draft.subject, messageTemplate: normalizeMarketingSmsTemplate(draft.body), draftSource: draft.draftSource,
        requiresApproval: true, status: 'APPROVAL_REQUIRED', contentRevision: { increment: 1 },
        approvedByUserId: null, approvedAt: null, approvedRevision: null, approvedContentHash: null,
      } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.draft_generated', resource: 'campaign', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { contentRevision: drafted.contentRevision, draftSource: draft.draftSource },
      } });
      return drafted;
    });
    return { ...draft, campaignId: id, contentRevision: updated.contentRevision };
  });

  // ----- Audience preview (deterministic, consent-gated) ------------------
  app.get('/audiences/:type/preview', async (request, reply) => {
    const { type } = z.object({ type: z.enum(AUDIENCE_TYPES) }).parse(request.params);
    const query = z.object({ channel: channelEnum.default('sms') }).parse(request.query);
    if (!(await isFeatureEnabled(request.auth.tenantId, AUDIENCE_FEATURE[type]))) {
      return reply.code(403).send({ error: 'feature_locked', feature: AUDIENCE_FEATURE[type], message: `Audience source ${type} requires ${AUDIENCE_FEATURE[type]}.` });
    }
    return previewAudience(request.auth.tenantId, type, query.channel);
  });

  // ----- Approve ----------------------------------------------------------
  app.post('/campaigns/:id/approve', { preHandler: launchRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
      const c = await tx.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!c) throw app.httpErrors.notFound('Campaign not found');
      if (c.status !== 'APPROVAL_REQUIRED') throw app.httpErrors.conflict(`Campaign cannot be approved from ${c.status}`);
      if (!c.audienceType || !c.messageTemplate?.trim()) throw app.httpErrors.conflict('Campaign audience and message content are required before approval');
      const channelBlock = campaignChannelBlockReason((c.campaignChannel ?? 'sms') as CommChannel);
      if (channelBlock) throw app.httpErrors.conflict(channelBlock);
      const smsCompliance = marketingSmsComplianceReason(c.messageTemplate);
      if (smsCompliance) throw app.httpErrors.conflict(smsCompliance);
      const approved = await tx.campaign.update({ where: { id }, data: {
        approvedByUserId: request.auth.userId,
        approvedAt: new Date(),
        approvedRevision: c.contentRevision,
        approvedContentHash: campaignApprovalContentHash(c),
        status: 'SCHEDULED',
      } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.approved', resource: 'campaign', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { contentRevision: c.contentRevision },
      } });
      return approved;
    });
    await emitBusinessEvent(request.auth.tenantId, { eventType: 'campaign.approved', entityType: 'campaign', entityId: id, sourceModule: 'crm', payload: {} }).catch(() => {});
    return mapCampaign(row, request.auth.role);
  });

  // ----- Launch (build audience → idempotent deliveries) ------------------
  app.post('/campaigns/:id/launch', { preHandler: launchRoles }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    z.object({}).parse(request.body ?? {}); // legacy `force` is intentionally ignored
    const c = await db.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!c) throw app.httpErrors.notFound('Campaign not found');
    if (!['SCHEDULED', 'PAUSED'].includes(c.status)) throw app.httpErrors.conflict(`Campaign cannot launch from ${c.status}`);
    if (!c.audienceType) throw app.httpErrors.badRequest('Campaign has no audience type');
    if (!campaignApprovalIsCurrent(c)) throw app.httpErrors.conflict('Campaign approval is stale or missing');

    const audienceType = c.audienceType as AudienceType;
    if (!(await isFeatureEnabled(request.auth.tenantId, AUDIENCE_FEATURE[audienceType]))) {
      return reply.code(403).send({ error: 'feature_locked', feature: AUDIENCE_FEATURE[audienceType] });
    }
    if (STAFF_FACING_AUDIENCES.has(audienceType)) throw app.httpErrors.badRequest('This audience is staff-facing and cannot be used for patient outreach');

    const channel = (c.campaignChannel ?? 'sms') as CommChannel;
    const channelBlock = campaignChannelBlockReason(channel);
    if (channelBlock) throw app.httpErrors.conflict(channelBlock);
    const provider = channelStatus(channel);
    if (provider.setupRequired) {
      return reply.code(409).send({ error: 'provider_setup_required', channel, missing: provider.missing });
    }
    const campaignTimezone = await campaignTenantTimezone(request.auth.tenantId);
    if (!campaignTimezone) throw app.httpErrors.conflict('Campaign launch requires one unambiguous active-branch timezone');
    if (isWithinQuietHours(effectiveCampaignQuietHours(c.quietHours), new Date(), campaignTimezone)) {
      throw app.httpErrors.conflict('Campaign launch is blocked by quiet hours or an ambiguous clinic timezone');
    }

    const claim = await claimCampaignExecution(request.auth.tenantId, id, ['SCHEDULED', 'PAUSED'], {
      action: 'campaign.launched', actorUserId: request.auth.userId, requestId: request.id,
      ipAddress: request.ip, userAgent: request.headers['user-agent'],
    });
    if (!claim.ok) {
      if (claim.reason === 'not_found') throw app.httpErrors.notFound('Campaign not found');
      throw app.httpErrors.conflict(claim.detail ?? (claim.reason === 'approval_stale' ? 'Campaign approval is stale or missing' : 'Campaign launch authority has already changed'));
    }

    // Real send via the provider abstraction (dev mock / live / setup_required).
    // Per-recipient delivery events are emitted inside dispatchCampaign.
    let result: Awaited<ReturnType<typeof dispatchCampaign>>;
    try {
      result = await dispatchCampaign(request.auth.tenantId, id);
    } catch (error) {
      await runWithTenantContext(request.auth.tenantId, async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: 'campaign.launch_interrupted', resource: 'campaign', resourceId: id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: { reasonCode: error instanceof Error ? 'dispatch_interrupted' : 'dispatch_failed', recoverable: true },
        } });
      });
      throw error;
    }
    await emitBusinessEvent(request.auth.tenantId, { eventType: 'campaign.launched', entityType: 'campaign', entityId: id, sourceModule: 'crm', payload: { sent: result.sent, suppressed: result.suppressed } }).catch(() => {});
    const finalCampaign = await db.campaign.findFirstOrThrow({ where: { id, tenantId: request.auth.tenantId }, select: { status: true } });

    return reply.send({
      campaignId: id, status: finalCampaign.status, setupRequired: false,
      summary: { total: result.total, sent: result.sent, suppressed: result.suppressed, skipped: result.skipped, setupRequired: result.setupRequired, pending: result.pending, failed: result.failed },
      provider: { channel: result.channel, configured: result.provider.configured, setupRequired: result.provider.setupRequired, missing: result.provider.missing, mode: providerModeFor(result.channel) },
      deepLinkTarget: `campaign/${id}`,
    });
  });

  app.post('/campaigns/:id/pause', { preHandler: launchRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await setCampaignLockTimeout(tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
      const c = await tx.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!c) throw app.httpErrors.notFound('Campaign not found');
      if (c.status !== 'ACTIVE') throw app.httpErrors.conflict(`Campaign cannot pause from ${c.status}`);
      const paused = await tx.campaign.update({ where: { id }, data: { status: 'PAUSED' } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.paused', resource: 'campaign', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
      } });
      return paused;
    });
    return mapCampaign(row, request.auth.role);
  });

  app.post('/campaigns/:id/cancel', { preHandler: launchRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      await setCampaignLockTimeout(tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
      const c = await tx.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!c) throw app.httpErrors.notFound('Campaign not found');
      if (!['DRAFT', 'APPROVAL_REQUIRED', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'FAILED'].includes(c.status)) {
        throw app.httpErrors.conflict(`Campaign cannot cancel from ${c.status}`);
      }
      const cancelled = await tx.campaign.update({ where: { id }, data: { status: 'CANCELLED' } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.cancelled', resource: 'campaign', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
      } });
      return cancelled;
    });
    return mapCampaign(row, request.auth.role);
  });

  // ----- Delete an evidence-free draft only -------------------------------
  app.delete('/campaigns/:id', { preHandler: launchRoles }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'crm-campaign:' + id}, 0))`;
      const c = await tx.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!c) throw app.httpErrors.notFound('Campaign not found');
      if (c.status !== 'DRAFT') throw app.httpErrors.conflict('Only an evidence-free draft campaign can be deleted');
      const deliveryEvidence = await tx.campaignDelivery.count({ where: { tenantId: request.auth.tenantId, campaignId: id } });
      const legacyApprovalEvidence = await tx.campaignLegacyApprovalSnapshot.count({ where: { tenantId: request.auth.tenantId, campaignId: id } });
      if (deliveryEvidence > 0 || legacyApprovalEvidence > 0) {
        throw app.httpErrors.conflict('Campaign evidence is immutable; cancel the campaign instead');
      }
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'campaign.deleted', resource: 'campaign', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { campaignType: c.campaignType, status: c.status },
      } });
      await tx.campaign.delete({ where: { id } });
    });
    return reply.code(204).send();
  });

  // ----- Consent-checked per-lead send (Pipeline CTAs) --------------------
  // Sends a single transactional message to a lead via the real comms provider.
  // Enforces consent/suppression; never fakes a send (returns setup_required if
  // the provider isn't configured). Audited; no message body / PHI in the log.
  const LEAD_SEND_CTAS = ['send_booking_link', 'send_deposit_link', 'send_intake_form', 'send_follow_up', 'confirm_visit'] as const;
  type LeadSendCta = typeof LEAD_SEND_CTAS[number];
  const SEND_TEMPLATE: Record<LeadSendCta, { subject: string; body: (name: string, service: string, clinic: string) => string }> = {
    send_booking_link: { subject: 'Book your appointment', body: (n, s, c) => `Hi ${n}, this is ${c}. Ready to book your ${s || 'appointment'}? Reply BOOK and we'll find a time that suits you.` },
    send_deposit_link: { subject: 'Secure your booking', body: (n, s, c) => `Hi ${n}, ${c} here. To reserve your ${s || 'appointment'}, a small deposit secures your slot. Reply YES and we'll send a secure payment link.` },
    send_intake_form: { subject: 'Complete your intake', body: (n, s, c) => `Hi ${n}, before your ${s || 'visit'} at ${c}, please complete a short intake form. Reply FORM and we'll send it over.` },
    send_follow_up: { subject: 'Following up', body: (n, s, c) => `Hi ${n}, it's ${c} following up about your ${s || 'care'}. Would you like to schedule your next visit? Reply YES to book.` },
    confirm_visit: { subject: 'Confirm your visit', body: (n, s, c) => `Hi ${n}, please confirm your upcoming ${s || 'appointment'} at ${c}. Reply C to confirm or R to reschedule.` },
  };

  function channelFor(leadChannel: string, hasPhone: boolean, hasEmail: boolean): CommChannel | null {
    const c = leadChannel.toUpperCase();
    if (c === 'WHATSAPP' && hasPhone) return 'whatsapp';
    if (c === 'SMS' && hasPhone) return 'sms';
    if (c === 'EMAIL' && hasEmail) return 'email';
    if (hasPhone) return 'sms';
    if (hasEmail) return 'email';
    return null;
  }

  app.post('/leads/:id/send', { preHandler: writeRoles }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ cta: z.enum(LEAD_SEND_CTAS), channel: z.enum(['sms', 'email', 'whatsapp']).optional() }).parse(request.body);
    const idempotencyRaw = request.headers['idempotency-key'];
    const idempotency = z.string().trim().min(8).max(160).regex(/^[A-Za-z0-9._:-]+$/)
      .safeParse(Array.isArray(idempotencyRaw) ? idempotencyRaw[0] : idempotencyRaw);
    if (!idempotency.success) throw app.httpErrors.badRequest('A valid Idempotency-Key header is required for manual outreach');
    const lead = await db.lead.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!lead) throw app.httpErrors.notFound('Lead not found');

    const channel = body.channel ?? channelFor(lead.channel, !!lead.phone, !!lead.email);
    if (!channel) return reply.code(400).send({ status: 'no_destination', message: 'Lead has no phone or email on file.' });
    const channelBlock = campaignChannelBlockReason(channel);
    if (channelBlock) return reply.code(409).send({ status: 'blocked', channel, reason: channelBlock });

    const destination = channel === 'email' ? lead.email : lead.phone;
    if (!destination) return reply.code(400).send({ status: 'no_destination', message: `Lead has no ${channel === 'email' ? 'email' : 'phone'} on file.` });

    // Consent / suppression gate — never message a suppressed/opted-out contact.
    // Passing the destination also honors an AI-receptionist opt-out (ReceptionistOptOut).
    if (await isSuppressed(request.auth.tenantId, { leadId: id, destination }, channel, 'crm_manual')) {
      await audit(request, { action: 'crm.lead.send.blocked', resource: 'lead', resourceId: id, metadata: { cta: body.cta, channel, reason: 'consent_or_suppression' } });
      return reply.code(409).send({ status: 'blocked', reason: 'consent_or_suppression', message: 'This contact is suppressed or has opted out for this channel.' });
    }

    // Provider readiness — truthful; no fake "sent".
    const status = channelStatus(channel);
    if (status.setupRequired) {
      return reply.code(200).send({ status: 'setup_required', channel, provider: status.provider, missing: status.missing, message: `${channel} provider is not configured.` });
    }

    const tenant = await db.tenant.findUnique({ where: { id: request.auth.tenantId }, select: { name: true } });
    const tpl = SEND_TEMPLATE[body.cta];
    const subject = tpl.subject;
    const sender = tenant?.name ?? 'your clinic';
    const message = `Message from ${sender}. ${tpl.body(lead.name.split(' ')[0], lead.service, sender)}\nReply STOP to opt out.`;
    const idempotencyKey = `lead-send:${idempotency.data}`;
    const result = await sendMessage(channel, destination, subject, message, idempotencyKey, {
      tenantId: request.auth.tenantId, purpose: 'crm_manual', leadId: id,
      authorizationAudit: {
        actorUserId: request.auth.userId,
        action: 'crm.lead.send_requested', resource: 'lead', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { cta: body.cta, channel },
      },
    });

    const conflict = result.failureReason === 'idempotency_conflict';
    return reply.code(result.status === 'suppressed' || conflict ? 409 : result.status === 'pending' ? 202 : result.ok ? 200 : 502).send({
      status: result.status, channel, destinationMasked: maskDestination(destination),
      mode: result.mode, providerMessageId: result.providerMessageId ?? null, failureReason: result.failureReason ?? null,
    });
  });

  // ----- Automation Rules (trigger → action engine) ----------------------
  function ruleView(r: { id: string; templateKey: string; name: string; triggerType: string; actionType: string; config: unknown; enabled: boolean; lastRunAt: Date | null; lastMatchCount: number; runCount: number }) {
    return { id: r.id, templateKey: r.templateKey, name: r.name, triggerType: r.triggerType, actionType: r.actionType, config: r.config ?? {}, enabled: r.enabled, lastRunAt: r.lastRunAt?.toISOString() ?? null, lastMatchCount: r.lastMatchCount, runCount: r.runCount };
  }

  app.get('/automation-rules/catalog', async () => RULE_CATALOG);

  app.get('/automation-rules', async request => {
    const rows = await db.automationRule.findMany({ where: { tenantId: request.auth.tenantId }, orderBy: { createdAt: 'asc' } });
    // Live match-count so the UI shows how many records each rule currently hits.
    return Promise.all(rows.map(async r => ({ ...ruleView(r), matchesNow: (await evaluateRule(request.auth.tenantId, r)).matched })));
  });

  app.post('/automation-rules', { preHandler: writeRoles }, async (request, reply) => {
    const body = z.object({ templateKey: z.string().min(2).max(60), enabled: z.boolean().default(false), config: z.record(z.string(), z.number()).optional() }).parse(request.body);
    const tpl = RULE_CATALOG.find(t => t.key === body.templateKey);
    if (!tpl) throw app.httpErrors.badRequest('Unknown rule template');
    const row = await db.automationRule.create({ data: { tenantId: request.auth.tenantId, templateKey: tpl.key, name: tpl.name, triggerType: tpl.triggerType, actionType: tpl.actionType, config: body.config ?? tpl.config, enabled: body.enabled, createdById: request.auth.userId } });
    await audit(request, { action: 'automation.rule.created', resource: 'automationRule', resourceId: row.id, metadata: { templateKey: tpl.key, enabled: body.enabled } });
    return reply.code(201).send(ruleView(row));
  });

  app.patch('/automation-rules/:id', { preHandler: writeRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ enabled: z.boolean().optional(), name: z.string().min(2).max(120).optional(), config: z.record(z.string(), z.number()).optional() }).parse(request.body);
    const existing = await db.automationRule.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Rule not found');
    const row = await db.automationRule.update({ where: { id }, data: { enabled: body.enabled, name: body.name, config: body.config } });
    await audit(request, { action: 'automation.rule.updated', resource: 'automationRule', resourceId: id, metadata: { enabled: row.enabled } });
    return ruleView(row);
  });

  app.delete('/automation-rules/:id', { preHandler: writeRoles }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const existing = await db.automationRule.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Rule not found');
    await db.automationRule.delete({ where: { id } });
    await audit(request, { action: 'automation.rule.deleted', resource: 'automationRule', resourceId: id });
    return reply.code(204).send();
  });

  // Evaluate + execute a rule once. Task-creating actions run for real;
  // module-owned actions return a governed preview. Audited.
  app.post('/automation-rules/:id/run', { preHandler: writeRoles }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const rule = await db.automationRule.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!rule) throw app.httpErrors.notFound('Rule not found');
    const result = await executeRule(request.auth.tenantId, rule, request.auth.userId);
    await db.automationRule.update({ where: { id }, data: { lastRunAt: new Date(), lastMatchCount: result.matched, runCount: { increment: 1 } } });
    await audit(request, { action: 'automation.rule.ran', resource: 'automationRule', resourceId: id, metadata: { matched: result.matched, created: result.created, preview: result.preview } });
    return result;
  });

  // ----- Delivery log (mobile-ready) --------------------------------------
  app.get('/campaigns/:id/deliveries', async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const rows = await db.campaignDelivery.findMany({ where: { tenantId: request.auth.tenantId, campaignId: id }, orderBy: { createdAt: 'desc' }, take: 500 });
    return rows.map(d => ({ deliveryId: d.id, campaignId: d.campaignId, patientId: d.patientId, leadId: d.leadId, channel: d.channel, destinationMasked: d.destinationMasked, status: d.status, provider: d.provider, providerMessageId: d.providerMessageId, failureReason: d.failureReason, sentAt: d.sentAt?.toISOString() ?? null, deepLinkTarget: `campaign/${id}` }));
  });

  // ----- Opportunity scan: connect real audiences → signals + recs --------
  // Rule-based; every recommendation requires human approval before action.
  app.post('/opportunities/scan', { preHandler: writeRoles }, async request => {
    const tenantId = request.auth.tenantId;
    const defs: Array<{ audience: AudienceType; feature: string; signalType: string; recType: string; title: string; event?: WorkflowEventType }> = [
      { audience: 'inactive_patients', feature: 'patient_crm', signalType: 'inactive_patient_opportunity', recType: 'reactivate_inactive_patient', title: 'Reactivate inactive patient', event: 'patient.reactivation.recommended' },
      { audience: 'no_show_recovery', feature: 'patient_crm', signalType: 'no_show_recovery_needed', recType: 'send_no_show_recovery', title: 'Send no-show recovery message', event: 'no_show.recovery.recommended' },
      { audience: 'unpaid_deposit_followup', feature: 'payments_deposits', signalType: 'unpaid_deposit_followup_needed', recType: 'send_unpaid_deposit_reminder', title: 'Send unpaid deposit reminder', event: 'unpaid_deposit.followup.recommended' },
      { audience: 'failed_payment_recovery', feature: 'payments_deposits', signalType: 'failed_payment_followup_needed', recType: 'send_failed_payment_recovery', title: 'Review failed payment', event: 'failed_payment.followup.recommended' },
      { audience: 'insurance_update_request', feature: 'insurance_eligibility', signalType: 'insurance_update_needed', recType: 'request_insurance_update', title: 'Ask patient to update insurance', event: 'insurance_update.followup.recommended' },
      { audience: 'appointment_request_followup', feature: 'ai_receptionist', signalType: 'appointment_request_followup_needed', recType: 'follow_up_receptionist_lead', title: 'Follow up on AI receptionist lead' },
      { audience: 'review_request', feature: 'patient_crm', signalType: 'review_request_opportunity', recType: 'request_review', title: 'Request review after completed appointment', event: 'review_request.recommended' },
    ];
    const scanned: Array<{ audience: string; count: number }> = [];
    for (const d of defs) {
      if (!(await isFeatureEnabled(tenantId, d.feature))) continue;
      const candidates = await buildAudience(tenantId, d.audience);
      if (candidates.length === 0) continue;
      const signal = await upsertSignal(tenantId, { signalType: d.signalType, entityType: 'campaignOpportunity', entityId: d.audience, severity: 'low', score: Math.min(100, candidates.length), reason: `${candidates.length} ${d.audience} candidates` });
      await createRecommendation(tenantId, { signalId: signal.id, title: d.title, recommendationType: d.recType, reason: `${candidates.length} contacts match the ${d.audience} audience.`, expectedImpact: 'Recover/retain patient revenue', confidence: 55, allowedActionType: 'create_campaign', sourceData: { audience: d.audience, count: candidates.length } });
      if (d.event) await emitBusinessEvent(tenantId, { eventType: d.event, entityType: 'campaignOpportunity', entityId: d.audience, sourceModule: 'crm', payload: { count: candidates.length } }).catch(() => {});
      scanned.push({ audience: d.audience, count: candidates.length });
    }

    // Empty-slot fill (rule-based foundation). No availability engine exists, so
    // demand (pending appointment requests) is matched against existing booking
    // gaps only — a recommendation, never automated booking.
    if (await isFeatureEnabled(tenantId, 'patient_crm')) {
      const [pendingRequests, openSlots] = await Promise.all([
        db.appointmentRequest.count({ where: { tenantId, status: { in: ['PENDING_REVIEW', 'MISSING_INFO'] } } }),
        countOpenSlots(tenantId, 7), // real open slots from existing appointment gaps
      ]);
      if (pendingRequests > 0 && openSlots > 0) {
        const matchable = Math.min(pendingRequests, openSlots);
        const signal = await upsertSignal(tenantId, { signalType: 'empty_slot_fill_opportunity', entityType: 'campaignOpportunity', entityId: 'empty_slots', severity: 'low', score: Math.min(100, matchable), reason: `${openSlots} open slots / ${pendingRequests} pending requests over the next 7 days` });
        await createRecommendation(tenantId, { signalId: signal.id, title: 'Fill open appointment slot', recommendationType: 'fill_open_slot', reason: `${openSlots} open slots over the next 7 days; ${pendingRequests} pending requests could fill them (review-only — no auto-booking).`, expectedImpact: 'Increase schedule utilization', confidence: 50, allowedActionType: 'create_campaign', sourceData: { pendingRequests, openSlots } });
        await emitBusinessEvent(tenantId, { eventType: 'empty_slot.fill.recommended', entityType: 'campaignOpportunity', entityId: 'empty_slots', sourceModule: 'crm', payload: { pendingRequests, openSlots } }).catch(() => {});
        scanned.push({ audience: 'empty_slot_fill_opportunity', count: matchable });
      }
    }
    await audit(request, { action: 'campaign.opportunities.scanned', resource: 'campaign', resourceId: tenantId, metadata: { scanned: scanned.length } });
    return { scanned, requiresHumanReview: true };
  });

  // ----- Communication consent + suppression ------------------------------
  app.get('/consent', async request => {
    const q = z.object({ patientId: uuid.optional() }).parse(request.query);
    return db.communicationConsent.findMany({ where: { tenantId: request.auth.tenantId, ...(q.patientId ? { patientId: q.patientId } : {}) }, orderBy: { updatedAt: 'desc' }, take: 200 });
  });

  app.post('/consent', { preHandler: writeRoles }, async (request, reply) => {
    const input = z.object({
      patientId: uuid.optional(), leadId: uuid.optional(), channel: channelEnum,
      status: z.enum(['opted_in', 'opted_out', 'unknown']), source: z.string().trim().max(80).default('staff'),
      purpose: z.union([voicePurpose, z.literal('MARKETING'), z.literal('REPUTATION_REVIEW_REQUEST')]).optional(), policyVersion: z.string().trim().min(1).max(100).optional(),
      disclosureTextHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      evidenceReference: opaqueEvidenceReference.optional(),
      captureMethod: voiceCaptureMethod.optional(), evidenceSource: voiceEvidenceSource.optional(),
      jurisdiction: z.string().trim().min(2).max(100).optional(),
      occurredAt: z.coerce.date().optional(), expiresAt: z.coerce.date().optional(),
    }).parse(request.body);
    if (Boolean(input.patientId) === Boolean(input.leadId)) throw app.httpErrors.badRequest('Exactly one patientId or leadId is required');

    if (input.channel !== 'voice') {
      if (input.status === 'unknown') throw app.httpErrors.badRequest('Marketing consent must be an explicit grant or revocation');
      const granting = input.status === 'opted_in';
      const communicationPurpose = input.purpose === 'REPUTATION_REVIEW_REQUEST' ? input.purpose : 'MARKETING';
      if (communicationPurpose === 'REPUTATION_REVIEW_REQUEST' && (!input.patientId || input.leadId || !['sms', 'email'].includes(input.channel))) {
        throw app.httpErrors.badRequest('Review-request consent requires one patient and an SMS or email channel');
      }
      if (granting && (!['MARKETING', 'REPUTATION_REVIEW_REQUEST'].includes(input.purpose ?? '') || !input.policyVersion || !input.disclosureTextHash
        || !input.evidenceReference || !input.captureMethod || !input.evidenceSource || !input.jurisdiction)) {
        throw app.httpErrors.badRequest('Marketing opt-in requires purpose, policyVersion, disclosureTextHash, evidenceReference, captureMethod, evidenceSource, and jurisdiction');
      }
      if (granting && !['written', 'import_verified'].includes(input.captureMethod!)) {
        throw app.httpErrors.badRequest('Marketing opt-in must be written or a verified import');
      }
      if (granting && VOICE_SOURCE_BY_METHOD[input.captureMethod!] !== input.evidenceSource) {
        throw app.httpErrors.badRequest('Marketing evidence source is incompatible with captureMethod');
      }
      if (granting && input.captureMethod === 'import_verified' && !['OWNER', 'ADMIN'].includes(request.auth.role)) {
        throw app.httpErrors.forbidden('Verified consent imports require OWNER or ADMIN review');
      }
      const result = await runWithTenantContext(request.auth.tenantId, async tx => {
        const [{ databaseNow }] = await tx.$queryRaw<Array<{ databaseNow: Date }>>`SELECT clock_timestamp() AS "databaseNow"`;
        const occurredAt = input.occurredAt ?? databaseNow;
        if (occurredAt > databaseNow || (input.expiresAt && input.expiresAt <= occurredAt)) {
          throw app.httpErrors.badRequest('Marketing evidence timestamps are invalid');
        }
        const identity = await lockIdentitySuppressionBoundary(tx, request.auth.tenantId, input, input.channel);
        if (!identity.exists) throw app.httpErrors.notFound('Consent identity not found in this tenant');
        const evidence = await tx.campaignConsentEvidenceEvent.create({ data: {
          tenantId: request.auth.tenantId, patientId: input.patientId, leadId: input.leadId,
          channel: input.channel, purpose: communicationPurpose, granted: granting,
          policyVersion: granting ? input.policyVersion : null,
          disclosureTextHash: granting ? input.disclosureTextHash : null,
          evidenceReference: granting ? input.evidenceReference : null,
          captureMethod: granting ? input.captureMethod! : 'revocation_request',
          source: granting ? input.evidenceSource! : 'patient_request',
          actorUserId: request.auth.userId, jurisdiction: granting ? input.jurisdiction : null,
          occurredAt, expiresAt: granting ? input.expiresAt : null,
        } });
        const consentWhere = {
          tenantId: request.auth.tenantId, patientId: input.patientId ?? null,
          leadId: input.leadId ?? null, channel: input.channel,
        };
        const existing = await tx.communicationConsent.findFirst({ where: consentWhere, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
        const consentData = {
          status: input.status, source: evidence.source, capturedAt: occurredAt,
          revokedAt: granting ? null : occurredAt,
          metadata: { evidenceEventId: evidence.id, purpose: communicationPurpose, policyVersion: evidence.policyVersion },
        };
        let row = existing;
        if (communicationPurpose === 'MARKETING') {
          if (existing) {
            await tx.communicationConsent.updateMany({ where: consentWhere, data: consentData });
            row = await tx.communicationConsent.findFirstOrThrow({ where: consentWhere, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
          } else {
            row = await tx.communicationConsent.create({ data: {
              tenantId: request.auth.tenantId, patientId: input.patientId, leadId: input.leadId,
              channel: input.channel, ...consentData,
            } });
          }
        }
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
          action: granting ? 'consent.communication_granted' : 'consent.communication_revoked',
          resource: 'campaignConsentEvidenceEvent', resourceId: evidence.id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: { channel: input.channel, purpose: communicationPurpose, policyVersion: evidence.policyVersion, captureMethod: evidence.captureMethod },
        } });
        return { consent: row, evidenceId: evidence.id, purposeEvidenceOnly: communicationPurpose === 'REPUTATION_REVIEW_REQUEST' };
      });
      return reply.code(201).send(result);
    }

    if (input.status === 'unknown') throw app.httpErrors.badRequest('Voice evidence must be an explicit grant or revocation');
    if (!voicePurpose.safeParse(input.purpose).success) throw app.httpErrors.badRequest('Voice evidence requires a supported voice purpose');
    if (!input.purpose || !input.policyVersion || !input.disclosureTextHash || !input.evidenceReference || !input.captureMethod || !input.evidenceSource || !input.jurisdiction) {
      throw app.httpErrors.badRequest('Voice evidence requires purpose, policyVersion, disclosureTextHash, evidenceReference, captureMethod, evidenceSource, and jurisdiction');
    }
    if (VOICE_SOURCE_BY_METHOD[input.captureMethod] !== input.evidenceSource) {
      throw app.httpErrors.badRequest('Voice evidence source is incompatible with captureMethod');
    }
    if (!['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK'].includes(request.auth.role)) {
      throw app.httpErrors.forbidden('This role cannot attest outbound voice-consent evidence');
    }
    if (input.captureMethod === 'import_verified' && !['OWNER', 'ADMIN'].includes(request.auth.role)) {
      throw app.httpErrors.forbidden('Verified consent imports require OWNER or ADMIN review');
    }
    const result = await runWithTenantContext(request.auth.tenantId, async tx => {
      const [{ databaseNow }] = await tx.$queryRaw<Array<{ databaseNow: Date }>>`SELECT clock_timestamp() AS "databaseNow"`;
      const occurredAt = input.occurredAt ?? databaseNow;
      if (occurredAt > databaseNow || (input.expiresAt && input.expiresAt <= occurredAt)) {
        throw app.httpErrors.badRequest('Voice evidence timestamps are invalid');
      }
      const identity = await lockIdentitySuppressionBoundary(tx, request.auth.tenantId, input, 'voice');
      if (!identity.exists) throw app.httpErrors.notFound('Consent identity not found in this tenant');
      const voiceEvent = await tx.receptionistVoiceConsentEvent.create({ data: {
        tenantId: request.auth.tenantId, patientId: input.patientId, leadId: input.leadId,
        purpose: input.purpose!, granted: input.status === 'opted_in', policyVersion: input.policyVersion!,
        disclosureTextHash: input.disclosureTextHash!, evidenceReference: input.evidenceReference!,
        captureMethod: input.captureMethod!, source: input.evidenceSource!, actorUserId: request.auth.userId,
        jurisdiction: input.jurisdiction!, occurredAt, expiresAt: input.expiresAt,
        // Use one database-derived clock for both sides of the immutable time
        // invariant. Application/test clock skew must not create invalid rows.
        createdAt: databaseNow,
      } });
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: input.status === 'opted_in' ? 'receptionist.voiceConsent.granted' : 'receptionist.voiceConsent.revoked',
        resource: 'receptionistVoiceConsentEvent', resourceId: voiceEvent.id, requestId: request.id,
        ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { purpose: input.purpose, policyVersion: input.policyVersion, captureMethod: input.captureMethod },
      } });
      await tx.businessEvent.create({ data: {
        tenantId: request.auth.tenantId,
        eventType: input.status === 'opted_in' ? 'receptionist.voice_consent.granted' : 'receptionist.voice_consent.revoked',
        entityType: 'receptionistVoiceConsentEvent', entityId: voiceEvent.id, sourceModule: 'crm',
        payload: { purpose: input.purpose, policyVersion: input.policyVersion, granted: input.status === 'opted_in' },
      } });
      return { voiceEvent };
    });
    return reply.code(201).send(result);
  });

  app.get('/suppressions', async request => {
    return db.campaignSuppression.findMany({ where: { tenantId: request.auth.tenantId, active: true }, orderBy: { createdAt: 'desc' }, take: 200 });
  });

  app.post('/suppressions', { preHandler: writeRoles }, async (request, reply) => {
    const input = z.object({ patientId: uuid.optional(), leadId: uuid.optional(), channel: channelEnum, reason: z.string().min(2).max(240) }).parse(request.body);
    if (Boolean(input.patientId) === Boolean(input.leadId)) throw app.httpErrors.badRequest('Exactly one patientId or leadId is required');
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      const identity = await lockIdentitySuppressionBoundary(tx, request.auth.tenantId, input, input.channel);
      if (!identity.exists) throw app.httpErrors.notFound('Suppression identity not found in this tenant');
      const suppressionWhere = {
        tenantId: request.auth.tenantId, patientId: input.patientId ?? null,
        leadId: input.leadId ?? null, channel: input.channel, active: true,
      };
      const existing = await tx.campaignSuppression.findFirst({ where: suppressionWhere, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      let suppression;
      if (existing) {
        await tx.campaignSuppression.updateMany({ where: suppressionWhere, data: { reason: input.reason } });
        suppression = await tx.campaignSuppression.findFirstOrThrow({ where: suppressionWhere, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      } else {
        suppression = await tx.campaignSuppression.create({ data: {
          tenantId: request.auth.tenantId, patientId: input.patientId, leadId: input.leadId,
          channel: input.channel, reason: input.reason, active: true,
        } });
      }
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'suppression.created', resource: 'campaignSuppression', resourceId: suppression.id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { channel: input.channel },
      } });
      return suppression;
    });
    return reply.code(201).send(row);
  });
};

// ===== Provider delivery/status webhook (public, no JWT) ===================
// Signature-verified, idempotent. Maps a provider callback to a CampaignDelivery
// by providerMessageId and transitions status truthfully (delivered/failed) —
// never claims delivered without a real, verified provider event. When no signing
// secret is configured (no provider wired) it returns provider_not_integrated.
function verifyCampaignSignature(rawBody: Buffer | undefined, header: string | undefined, secret: string): boolean {
  if (!rawBody || !header) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

const CAMPAIGN_INBOUND_SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

function verifyCampaignInboundSignature(rawBody: Buffer | undefined, timestampHeader: string | undefined, signatureHeader: string | undefined, secret: string): boolean {
  if (!rawBody || !timestampHeader || !signatureHeader || !/^\d{10}$/.test(timestampHeader) || !/^[0-9a-f]{64}$/i.test(signatureHeader)) return false;
  const timestamp = Number(timestampHeader);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > CAMPAIGN_INBOUND_SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(`${timestampHeader}.`).update(rawBody).digest('hex');
  const actualBuffer = Buffer.from(signatureHeader.toLowerCase());
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function verifyTwilioSignature(path: string, params: Record<string, string>, signatureHeader: string | undefined): boolean {
  if (!signatureHeader || !env.TWILIO_AUTH_TOKEN || !env.PUBLIC_API_URL) return false;
  const webhookUrl = new URL(path, env.PUBLIC_API_URL.trim()).toString();
  const signed = Object.keys(params).sort().reduce((value, key) => `${value}${key}${params[key]}`, webhookUrl);
  const expected = createHmac('sha1', env.TWILIO_AUTH_TOKEN.trim()).update(signed).digest('base64');
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(signatureHeader);
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
}

export const crmWebhookRoutes: FastifyPluginAsync = async app => {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = body as Buffer;
    request.rawBody = raw;
    try {
      const params = new URLSearchParams(raw.toString('utf8'));
      const parsed: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [key, value] of params.entries()) {
        if (Object.hasOwn(parsed, key)) return done(app.httpErrors.badRequest('Duplicate form field'), undefined);
        parsed[key] = value;
      }
      done(null, parsed);
    } catch {
      done(app.httpErrors.badRequest('Invalid form body'), undefined);
    }
  });

  // Ambiguous legacy ingress is intentionally blocked. Integrators must choose
  // the native Twilio contract or the explicitly controlled gateway contract.
  app.post('/webhooks/inbound', async (_request, reply) => reply.code(501).send({
    error: 'DIRECT_PROVIDER_INBOUND_NOT_SUPPORTED',
    supportedIngress: ['/v1/crm/webhooks/inbound/twilio', '/v1/crm/webhooks/inbound-gateway'],
  }));

  // Native Twilio Messaging webhook: classic URL + sorted form-parameter
  // HMAC-SHA1 contract, using a configured canonical public URL (never Host or
  // forwarded headers). MessageSid supplies provider-scoped replay protection.
  app.post('/webhooks/inbound/twilio', async (request, reply) => {
    const fields = z.object({
      AccountSid: z.string().regex(/^AC[a-zA-Z0-9]{16,64}$/),
      MessageSid: z.string().regex(/^SM[a-zA-Z0-9]{16,64}$/),
      To: z.string().trim().min(3).max(320),
      From: z.string().trim().min(3).max(320),
      Body: z.string().max(4000),
      OptOutType: z.enum(['STOP', 'START', 'HELP']).optional(),
    }).passthrough().safeParse(request.body ?? {});
    const signatureRaw = request.headers['x-twilio-signature'];
    const signature = Array.isArray(signatureRaw) ? signatureRaw[0] : signatureRaw;
    if (!fields.success || !verifyTwilioSignature('/v1/crm/webhooks/inbound/twilio', request.body as Record<string, string>, signature)) {
      request.log.warn({ ip: request.ip }, 'Twilio inbound webhook signature verification failed');
      return reply.code(401).send({ error: 'INVALID_TWILIO_SIGNATURE' });
    }
    if (!env.TWILIO_ACCOUNT_SID || fields.data.AccountSid !== env.TWILIO_ACCOUNT_SID.trim()) {
      return reply.code(401).send({ error: 'TWILIO_ACCOUNT_MISMATCH' });
    }
    const inboundDestination = toE164(fields.data.To);
    const sender = toE164(fields.data.From);
    if (!isValidE164(inboundDestination) || !isValidE164(sender)) return reply.code(400).send({ error: 'INVALID_DESTINATION' });
    const lookupKey = campaignProviderIngressLookupKey('twilio', fields.data.AccountSid, inboundDestination);
    const resolved = await resolveIngressTenant('campaign_provider_ingress', lookupKey);
    if (!resolved) return reply.code(200).type('text/xml; charset=utf-8').header('cache-control', 'no-store')
      .send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    enterTenantContext({ tenantId: resolved.tenantId, actorId: `webhook:campaign-inbound:${resolved.resourceId}`, actorRole: 'WEBHOOK', source: 'webhook', requestId: request.id });
    await processCampaignInboundEvent({
      tenantId: resolved.tenantId,
      ingressMappingId: resolved.resourceId,
      payload: {
        provider: 'twilio', providerAccountId: fields.data.AccountSid, eventId: fields.data.MessageSid,
        to: inboundDestination, from: sender, body: fields.data.Body, providerOptOutType: fields.data.OptOutType,
      },
      payloadHash: hashInboundPayload(request.rawBody!),
      requestId: request.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
    return reply.code(200).type('text/xml; charset=utf-8').header('cache-control', 'no-store')
      .send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  });

  app.post('/webhooks/inbound-gateway', async (request, reply) => {
    if (!env.CAMPAIGN_WEBHOOK_SECRET) {
      return reply.code(env.NODE_ENV === 'production' ? 503 : 501).send({ error: 'WEBHOOK_NOT_CONFIGURED' });
    }
    const signatureRaw = request.headers['x-provider-signature'];
    const timestampRaw = request.headers['x-provider-timestamp'];
    const signature = Array.isArray(signatureRaw) ? signatureRaw[0] : signatureRaw;
    const timestamp = Array.isArray(timestampRaw) ? timestampRaw[0] : timestampRaw;
    // Authentication precedes parsing, mapping lookup, and tenant context.
    if (!verifyCampaignInboundSignature(request.rawBody, timestamp, signature, env.CAMPAIGN_WEBHOOK_SECRET)) {
      request.log.warn({ ip: request.ip }, 'Campaign inbound webhook signature verification failed');
      return reply.code(401).send({ error: 'INVALID_SIGNATURE' });
    }
    const event = z.object({
      provider: z.literal('internal_hmac_gateway'),
      providerAccountId: z.string().trim().min(1).max(160),
      eventId: z.string().trim().min(1).max(200),
      to: z.string().trim().min(3).max(320),
      from: z.string().trim().min(3).max(320),
      body: z.string().max(4000),
      occurredAt: z.coerce.date().optional(),
    }).safeParse(request.body ?? {});
    if (!event.success) return reply.code(400).send({ error: 'INVALID_EVENT' });
    const inboundDestination = toE164(event.data.to);
    const sender = toE164(event.data.from);
    if (!isValidE164(inboundDestination) || !isValidE164(sender)) return reply.code(400).send({ error: 'INVALID_DESTINATION' });
    const lookupKey = campaignProviderIngressLookupKey(event.data.provider, event.data.providerAccountId, inboundDestination);
    const resolved = await resolveIngressTenant('campaign_provider_ingress', lookupKey);
    if (!resolved) return reply.code(202).send({ received: true, matched: false });
    enterTenantContext({ tenantId: resolved.tenantId, actorId: `webhook:campaign-inbound:${resolved.resourceId}`, actorRole: 'WEBHOOK', source: 'webhook', requestId: request.id });
    try {
      const result = await processCampaignInboundEvent({
        tenantId: resolved.tenantId,
        ingressMappingId: resolved.resourceId,
        payload: { ...event.data, to: inboundDestination, from: sender },
        payloadHash: hashInboundPayload(request.rawBody!),
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
      });
      return reply.code(200).send({ received: true, ...result });
    } catch (error) {
      if (error instanceof Error && error.message === 'campaign_inbound_mapping_mismatch') {
        return reply.code(202).send({ received: true, matched: false });
      }
      throw error;
    }
  });

  // Native Twilio status callback.  Signature validation uses the exact
  // configured public URL and complete form payload; Host/X-Forwarded headers
  // never influence authentication.
  app.post('/webhooks/delivery/twilio', async (request, reply) => {
    const fields = z.object({
      AccountSid: z.string().regex(/^AC[a-zA-Z0-9]{16,64}$/),
      MessageSid: z.string().regex(/^SM[a-zA-Z0-9]{16,64}$/),
      MessageStatus: z.string().trim().min(1).max(80),
    }).passthrough().safeParse(request.body ?? {});
    const signatureRaw = request.headers['x-twilio-signature'];
    const signature = Array.isArray(signatureRaw) ? signatureRaw[0] : signatureRaw;
    if (!fields.success || !verifyTwilioSignature(request.url, request.body as Record<string, string>, signature)) {
      request.log.warn({ ip: request.ip }, 'Twilio delivery callback signature verification failed');
      return reply.code(401).send({ error: 'INVALID_TWILIO_SIGNATURE' });
    }
    if (!env.TWILIO_ACCOUNT_SID || fields.data.AccountSid !== env.TWILIO_ACCOUNT_SID.trim()) {
      return reply.code(401).send({ error: 'TWILIO_ACCOUNT_MISMATCH' });
    }
    const reviewBinding = z.object({ tenantId: uuid, reviewIntentId: uuid }).strict().safeParse(request.query);
    if (reviewBinding.success) {
      enterTenantContext({ tenantId: reviewBinding.data.tenantId, actorId: `webhook:twilio-review-delivery:${reviewBinding.data.reviewIntentId}`, actorRole: 'WEBHOOK', source: 'webhook', requestId: request.id });
      const providerStatus = fields.data.MessageStatus.toLowerCase();
      const statusCode = ['failed', 'undelivered'].includes(providerStatus) ? providerStatus
        : providerStatus === 'delivered' ? 'delivered'
          : providerStatus === 'sent' ? 'sent' : 'accepted';
      const result = await runWithReviewWebhookContext(reviewBinding.data.tenantId, async tx => {
        const rows = await tx.$queryRaw<Array<{ result: string }>>`
          SELECT app_record_review_request_callback(${reviewBinding.data.tenantId}::uuid,${reviewBinding.data.reviewIntentId}::uuid,
            'twilio'::text,${fields.data.AccountSid}::text,${`${fields.data.MessageSid}:${providerStatus}`}::text,
            ${fields.data.MessageSid}::text,${reviewRequestCallbackPayloadDigest(request.rawBody!)}::text,${statusCode}::text,
            ${request.id}::text,${request.ip}::text,${request.headers['user-agent'] ?? null}::text) AS result`;
        return rows[0]?.result ?? 'unmatched';
      });
      if (result === 'collision') return reply.code(409).send({ error: 'CALLBACK_BINDING_COLLISION' });
      return reply.code(200).send({ received: true, matched: result !== 'unmatched', duplicate: result === 'duplicate' });
    }
    if (Object.keys(request.query as object).length > 0) return reply.code(400).send({ error: 'INVALID_CALLBACK_BINDING' });
    const resolved = await resolveIngressTenant('campaign_provider_message', fields.data.MessageSid);
    if (!resolved) return reply.code(200).send({ received: true, matched: false });
    enterTenantContext({ tenantId: resolved.tenantId, actorId: `webhook:twilio-delivery:${resolved.resourceId}`, actorRole: 'WEBHOOK', source: 'webhook', requestId: request.id });
    const statusCode = fields.data.MessageStatus.toLowerCase();
    const mapped = ['delivered', 'sent'].includes(statusCode) ? 'sent'
      : ['failed', 'undelivered'].includes(statusCode) ? 'failed' : null;
    try {
      const callback = await runWithTenantContext(resolved.tenantId, async tx => {
        const delivery = await tx.campaignDelivery.findFirst({ where: {
          id: resolved.resourceId, tenantId: resolved.tenantId,
          provider: 'twilio', providerMessageId: fields.data.MessageSid,
          providerIntents: { some: { provider: 'twilio', providerMessageId: fields.data.MessageSid, state: 'SUBMITTED' } },
        } });
        if (!delivery) return { duplicate: false, matched: false };
        const providerEventId = `${fields.data.MessageSid}:${statusCode}`;
        const payloadHash = hashInboundPayload(request.rawBody!);
        const claims = await tx.$queryRaw<Array<{ result: string }>>`
          SELECT app_claim_campaign_delivery_callback(
            ${resolved.tenantId}::uuid,${delivery.id}::uuid,'twilio'::text,
            ${fields.data.AccountSid}::text,${providerEventId}::text,
            ${fields.data.MessageSid}::text,${payloadHash}::text,${statusCode}::text
          ) AS result`;
        if (claims[0]?.result === 'collision') return { collision: true, duplicate: false, matched: false };
        if (claims[0]?.result === 'duplicate') return { collision: false, duplicate: true, matched: true };
        if (claims[0]?.result !== 'claimed') return { collision: false, duplicate: false, matched: false };
        const completedAt = new Date();
        if (mapped && ['pending', 'setup_required'].includes(delivery.status)) {
          await tx.campaignDelivery.update({ where: { id: delivery.id }, data: {
            status: mapped, failureReason: mapped === 'failed' ? 'provider_delivery_failed' : null,
            sentAt: mapped === 'sent' ? completedAt : null,
          } });
          await tx.campaignProviderIntent.updateMany({ where: {
            tenantId: resolved.tenantId, campaignDeliveryId: delivery.id,
            provider: 'twilio', providerMessageId: fields.data.MessageSid, state: 'SUBMITTED', completedAt: null,
          }, data: {
            resultStatus: mapped, failureReason: mapped === 'failed' ? 'provider_delivery_failed' : null, completedAt,
          } });
        }
        await tx.auditEvent.create({ data: {
          tenantId: resolved.tenantId, action: mapped ? `campaign.delivery.${mapped}` : 'campaign.delivery.callback_received',
          resource: 'campaignDeliveryCallbackEvent', resourceId: delivery.id,
          requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
          metadata: { provider: 'twilio', providerStatusCode: statusCode },
        } });
        return { collision: false, duplicate: false, matched: true };
      });
      if (callback.collision) return reply.code(409).send({ error: 'CALLBACK_BINDING_COLLISION' });
      return reply.code(200).send({ received: true, ...callback });
    } catch (error) {
      if (error instanceof Error && (error.message === 'campaign_callback_binding_collision' || 'code' in error && error.code === 'P2002')) {
        request.log.warn({ ip: request.ip }, 'Twilio delivery callback binding collision rejected');
        return reply.code(409).send({ error: 'CALLBACK_BINDING_COLLISION' });
      }
      throw error;
    }
  });

  app.post('/webhooks/delivery', async (request, reply) => {
    // No provider integrated → acknowledge without mutating any state.
    if (!env.CAMPAIGN_WEBHOOK_SECRET) {
      if (env.NODE_ENV === 'production') return reply.code(503).send({ error: 'WEBHOOK_NOT_CONFIGURED' });
      return reply.code(501).send({ status: 'provider_not_integrated', idempotentBy: 'providerMessageId', signatureReady: true });
    }
    const sigRaw = request.headers['x-provider-signature'];
    const signature = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;
    if (!verifyCampaignSignature(request.rawBody, signature, env.CAMPAIGN_WEBHOOK_SECRET)) {
      request.log.warn({ ip: request.ip }, 'Campaign delivery webhook signature verification failed');
      return reply.code(401).send({ error: 'INVALID_SIGNATURE' });
    }
    const event = z.object({
      eventId: z.string().min(1).max(200),
      providerMessageId: z.string().min(1).max(200),
      status: z.string().min(1).max(80),
    }).safeParse(request.body ?? {});
    if (!event.success) return reply.code(400).send({ error: 'INVALID_EVENT' });

    const resolved = await resolveIngressTenant('campaign_provider_message', event.data.providerMessageId);
    if (!resolved) return reply.code(200).send({ received: true, matched: false });
    enterTenantContext({ tenantId: resolved.tenantId, actorId: `webhook:campaign:${resolved.resourceId}`, actorRole: 'WEBHOOK', source: 'webhook', requestId: request.id });

    const s = event.data.status.toLowerCase();
    const mapped = ['delivered', 'sent'].includes(s) ? 'sent' : ['failed', 'undelivered', 'bounced'].includes(s) ? 'failed' : null;
    const callback = await runWithTenantContext(resolved.tenantId, async tx => {
      const delivery = await tx.campaignDelivery.findFirst({ where: {
        id: resolved.resourceId, tenantId: resolved.tenantId, providerMessageId: event.data.providerMessageId,
      } });
      if (!delivery?.provider) return { collision: false, duplicate: false, matched: false };
      const providerAccountId = delivery.provider === 'twilio'
        ? env.TWILIO_ACCOUNT_SID?.trim()
        : createHmac('sha256', env.CAMPAIGN_WEBHOOK_SECRET!).update(`campaign-gateway:${delivery.provider}`).digest('hex');
      if (!providerAccountId) return { collision: false, duplicate: false, matched: false };
      const payloadHash = hashInboundPayload(request.rawBody!);
      const claims = await tx.$queryRaw<Array<{ result: string }>>`
        SELECT app_claim_campaign_delivery_callback(
          ${resolved.tenantId}::uuid,${delivery.id}::uuid,${delivery.provider}::text,
          ${providerAccountId}::text,${event.data.eventId}::text,
          ${event.data.providerMessageId}::text,${payloadHash}::text,${s}::text
        ) AS result`;
      if (claims[0]?.result === 'collision') return { collision: true, duplicate: false, matched: false };
      if (claims[0]?.result === 'duplicate') return { collision: false, duplicate: true, matched: true };
      if (claims[0]?.result !== 'claimed') return { collision: false, duplicate: false, matched: false };

      // Delivery mutation, intent completion evidence, callback claim, and
      // mandatory AuditEvent share one transaction. Audit failure rolls all of
      // them back so the provider can retry the same event id.
      if (mapped && ['pending', 'setup_required'].includes(delivery.status)) {
        const completedAt = new Date();
        await tx.campaignDelivery.update({ where: { id: delivery.id }, data: {
          status: mapped,
          failureReason: mapped === 'failed' ? 'provider_delivery_failed' : null,
          sentAt: mapped === 'sent' ? (delivery.sentAt ?? completedAt) : delivery.sentAt,
        } });
        await tx.campaignProviderIntent.updateMany({ where: {
          tenantId: resolved.tenantId, campaignDeliveryId: delivery.id,
          providerMessageId: event.data.providerMessageId, state: 'SUBMITTED',
        }, data: {
          resultStatus: mapped,
          failureReason: mapped === 'failed' ? 'provider_delivery_failed' : null,
          completedAt,
        } });
        await tx.auditEvent.create({ data: {
          tenantId: delivery.tenantId,
          action: mapped === 'failed' ? 'campaign.delivery.failed' : 'campaign.delivery.sent',
          resource: 'campaignDelivery', resourceId: delivery.id, ipAddress: request.ip,
          requestId: request.id, userAgent: request.headers['user-agent'],
          metadata: { providerStatusCode: mapped },
        } });
      }
      return { collision: false, duplicate: false, matched: true };
    });
    if (callback.collision) return reply.code(409).send({ error: 'CALLBACK_BINDING_COLLISION' });
    return reply.code(200).send({ received: true, ...callback });
  });
};
