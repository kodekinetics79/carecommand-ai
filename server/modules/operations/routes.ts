import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import { env } from '../../config/env';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { runWithTenantContext } from '../../lib/tenantContext';
import { requireFeature } from '../../lib/entitlements';
import { sendMessage, type SendResult } from '../../lib/commsProvider';
import type { CommChannel } from '../../lib/campaigns';
import { getRequestPermissions, requirePermission } from '../../lib/permissions';

const channel = z.enum(['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'CALL', 'VIDEO']);
const uuid = z.string().uuid();
const listLimit = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
// Route guards are classified by data class + action. Avoid a shared "staff"
// role list: it previously made unrelated PHI, revenue, integration, and
// clinical-review surfaces available to every authenticated tenant role.
const operationsRead = requirePermission('operations:read');
const operationsWrite = requirePermission('operations:write');
const crmRead = requirePermission('crm:read');
const crmWrite = requirePermission('crm:write');
const campaignRead = requirePermission('campaign:read');
const campaignManage = requirePermission('campaign:manage');
const revenueRead = requirePermission('revenue:read');
const revenueWrite = requirePermission('revenue:write');
const inventoryRead = requirePermission('inventory:read');
const inventoryWrite = requirePermission('inventory:write');
const inventoryManage = requirePermission('inventory:manage');
const integrationsRead = requirePermission('integrations:read');
const integrationsManage = requirePermission('integrations:manage');
const partnerReportRead = requirePermission('partner-report:read');
const partnerReportWrite = requirePermission('partner-report:write');
const partnerReportReview = requirePermission('partner-report:review');
const partnerReportReconcile = requirePermission('partner-report:reconcile');
const staffTaskRead = requirePermission('staff:read');
const staffTaskWrite = requirePermission('staff:write');

// `doctor-reviewed` is a clinical assertion, not an administrative approval.
// A permission grant alone is therefore insufficient: the persisted actor must
// be an active PROVIDER with an active-branch ProviderProfile and current access
// to that same branch. The database primitive independently enforces the same
// contract so this helper is capability/UI truth, not the security boundary.
async function governedClinicalReviewerBranch(request: FastifyRequest): Promise<string | null> {
  const actor = await db.user.findFirst({
    where: {
      id: request.auth.userId,
      tenantId: request.auth.tenantId,
      active: true,
      role: 'PROVIDER',
    },
    select: {
      branchId: true,
      clinicAccesses: { select: { branchId: true } },
      providerProfile: {
        select: {
          tenantId: true,
          branchId: true,
          branch: { select: { tenantId: true, active: true } },
        },
      },
    },
  });
  const profile = actor?.providerProfile;
  if (!actor || !profile
      || profile.tenantId !== request.auth.tenantId
      || profile.branch.tenantId !== request.auth.tenantId
      || !profile.branch.active) return null;
  const hasBranchAccess = actor.branchId === profile.branchId
    || actor.clinicAccesses.some(access => access.branchId === profile.branchId);
  return hasBranchAccess ? profile.branchId : null;
}

async function requireGovernedClinicalReviewer(request: FastifyRequest, reply: FastifyReply) {
  if (await governedClinicalReviewerBranch(request) === null) {
    return reply.code(403).send({
      error: 'clinical_reviewer_authority_required',
      permission: 'partner-report:review',
      message: 'Final doctor review requires an active provider profile with current branch access.',
    });
  }
}

type IntegrationCatalogEntry = {
  key: string;
  name: string;
  category: string;
  description: string;
  supportedWorkflows: string[];
  envVars: string[];
  providerType: 'integration' | 'insurance' | 'payments' | 'placeholder' | 'ai';
};

const integrationCatalog: IntegrationCatalogEntry[] = [
  {
    key: 'whatsapp-business',
    name: 'WhatsApp Business',
    category: 'Communication',
    description: 'Two-way appointment follow-up and patient outreach.',
    supportedWorkflows: ['Missed-call recovery', 'Appointment reminders', 'Campaign replies'],
    envVars: [],
    providerType: 'integration',
  },
  {
    key: 'stedi',
    name: 'Stedi',
    category: 'Insurance',
    description: 'Eligibility, benefits, and payer verification.',
    supportedWorkflows: ['Eligibility verification', 'Benefit lookup', 'Prior auth prep'],
    envVars: ['INSURANCE_PROVIDER', 'STEDI_API_KEY', 'STEDI_BASE_URL', 'STEDI_TEST_MODE'],
    providerType: 'insurance',
  },
  {
    key: 'availity',
    name: 'Availity',
    category: 'Insurance',
    description: 'Insurance eligibility adapter placeholder.',
    supportedWorkflows: ['Eligibility verification', 'Payer lookup'],
    envVars: ['INSURANCE_PROVIDER'],
    providerType: 'placeholder',
  },
  {
    key: 'pverify',
    name: 'pVerify',
    category: 'Insurance',
    description: 'Insurance eligibility adapter placeholder.',
    supportedWorkflows: ['Eligibility verification', 'Benefit lookup'],
    envVars: ['INSURANCE_PROVIDER'],
    providerType: 'placeholder',
  },
  {
    key: 'optum',
    name: 'Optum / Change',
    category: 'Insurance',
    description: 'Insurance eligibility adapter placeholder.',
    supportedWorkflows: ['Eligibility verification', 'Prior auth prep'],
    envVars: ['INSURANCE_PROVIDER'],
    providerType: 'placeholder',
  },
  {
    key: 'stripe',
    name: 'Stripe',
    category: 'Payments',
    description: 'Payment links and checkout sessions.',
    supportedWorkflows: ['Payment links', 'Checkout sessions', 'Deposit collection'],
    envVars: ['PAYMENT_PROVIDER', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'],
    providerType: 'payments',
  },
  {
    key: 'square',
    name: 'Square',
    category: 'Payments',
    description: 'Payment provider adapter placeholder.',
    supportedWorkflows: ['Payment links', 'Card-on-file'],
    envVars: ['PAYMENT_PROVIDER', 'SQUARE_ACCESS_TOKEN'],
    providerType: 'placeholder',
  },
  {
    key: 'authorize_net',
    name: 'Authorize.Net',
    category: 'Payments',
    description: 'Payment provider adapter placeholder.',
    supportedWorkflows: ['Payment links', 'Card processing'],
    envVars: ['PAYMENT_PROVIDER', 'AUTHORIZE_NET_API_LOGIN_ID', 'AUTHORIZE_NET_TRANSACTION_KEY'],
    providerType: 'placeholder',
  },
  {
    key: 'clover',
    name: 'Clover',
    category: 'Payments',
    description: 'Payment provider adapter placeholder.',
    supportedWorkflows: ['Point-of-sale sync', 'Payments'],
    envVars: ['PAYMENT_PROVIDER'],
    providerType: 'placeholder',
  },
  {
    key: 'paypal',
    name: 'PayPal',
    category: 'Payments',
    description: 'Payment provider adapter placeholder.',
    supportedWorkflows: ['Online payments', 'Deposit links'],
    envVars: ['PAYMENT_PROVIDER'],
    providerType: 'placeholder',
  },
  {
    key: 'twilio_sms',
    name: 'Twilio SMS',
    category: 'Communication',
    description: 'SMS reminder and follow-up adapter placeholder.',
    supportedWorkflows: ['Appointment reminders', 'Missed-call recovery'],
    envVars: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
    providerType: 'placeholder',
  },
  {
    key: 'sendgrid_smtp',
    name: 'SendGrid / SMTP',
    category: 'Communication',
    description: 'Email delivery adapter placeholder.',
    supportedWorkflows: ['Review requests', 'Campaign emails'],
    envVars: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'],
    providerType: 'placeholder',
  },
  {
    key: 'whatsapp',
    name: 'WhatsApp',
    category: 'Communication',
    description: 'WhatsApp provider readiness.',
    supportedWorkflows: ['Patient reminders', 'Campaign replies'],
    envVars: ['WHATSAPP_ACCESS_TOKEN'],
    providerType: 'placeholder',
  },
  {
    key: 'google_business_profile',
    name: 'Google Business Profile',
    category: 'Reputation / Marketing',
    description: 'Review and profile management placeholder.',
    supportedWorkflows: ['Review monitoring', 'Reputation alerts'],
    envVars: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    providerType: 'placeholder',
  },
  {
    key: 'facebook_meta',
    name: 'Facebook / Meta',
    category: 'Reputation / Marketing',
    description: 'Social publishing and marketing placeholder.',
    supportedWorkflows: ['Campaign publishing', 'Lead capture'],
    envVars: ['META_APP_ID', 'META_APP_SECRET'],
    providerType: 'placeholder',
  },
  {
    key: 'ollama',
    name: 'Ollama',
    category: 'AI Providers',
    description: 'Local model adapter for the advisory room.',
    supportedWorkflows: ['Advisory brief', 'Summaries', 'Workflow suggestions'],
    envVars: ['AI_PROVIDER', 'OLLAMA_BASE_URL', 'OLLAMA_MODEL'],
    providerType: 'ai',
  },
  {
    key: 'openai',
    name: 'OpenAI',
    category: 'AI Providers',
    description: 'Hosted LLM adapter for advisory workflows.',
    supportedWorkflows: ['Advisory brief', 'Drafting', 'Summaries'],
    envVars: ['AI_PROVIDER', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL'],
    providerType: 'ai',
  },
  {
    key: 'claude',
    name: 'Claude',
    category: 'AI Providers',
    description: 'Hosted LLM adapter for advisory workflows.',
    supportedWorkflows: ['Advisory brief', 'Drafting', 'Summaries'],
    envVars: ['AI_PROVIDER', 'CLAUDE_API_KEY', 'CLAUDE_BASE_URL', 'CLAUDE_MODEL'],
    providerType: 'ai',
  },
  {
    key: 'retell',
    name: 'Retell AI Voice',
    category: 'AI Voice',
    description: 'Outbound AI receptionist voice calls and webhook handoff.',
    supportedWorkflows: ['Outbound calling', 'Appointment request capture', 'Call webhook handoff'],
    envVars: ['RETELL_API_KEY', 'RETELL_FROM_NUMBER'],
    providerType: 'integration',
  },
] as const;

function scopedBranch(request: FastifyRequest, branchId?: string) {
  return request.auth.branchId ?? branchId;
}

async function requireTenantBranch(request: FastifyRequest, branchId: string) {
  assertBranchAccess(request, branchId);
  const branch = await db.branch.findFirst({
    where: { id: branchId, tenantId: request.auth.tenantId },
    select: { id: true },
  });
  if (!branch) throw request.server.httpErrors.badRequest('Branch must belong to the authenticated tenant');
}

async function requireTenantPatient(request: FastifyRequest, patientId: string, branchId?: string) {
  const patient = await db.patient.findFirst({
    where: { id: patientId, tenantId: request.auth.tenantId, deletedAt: null, ...branchScope(request) },
    select: { id: true, branchId: true },
  });
  if (!patient || (branchId && patient.branchId !== branchId)) {
    throw request.server.httpErrors.badRequest('Patient must belong to the authenticated tenant and branch');
  }
}

async function requireTenantAssignee(request: FastifyRequest, assignedToId: string, branchId?: string) {
  const user = await db.user.findFirst({
    where: {
      id: assignedToId,
      tenantId: request.auth.tenantId,
      active: true,
      ...(branchId ? {
        OR: [
          { branchId },
          { clinicAccesses: { some: { tenantId: request.auth.tenantId, branchId } } },
        ],
      } : {}),
    },
    select: { id: true },
  });
  if (!user) {
    throw request.server.httpErrors.badRequest(
      branchId
        ? 'Assignee must be an active user with access to the task branch in the authenticated tenant'
        : 'Assignee must be an active user in the authenticated tenant',
    );
  }
}

async function requireTenantWideOperationsScope(request: FastifyRequest) {
  if (request.auth.branchId) {
    throw request.server.httpErrors.forbidden('Tenant-wide operational intelligence requires tenant-wide access');
  }
}

// Map a conversation channel + patient contact to a real outbound send target.
// Returns null when no concrete sender/destination exists (PUSH/VIDEO, or a
// missing phone/email) — the caller then records the reply truthfully as
// undelivered instead of claiming an AI recovery.
function resolveReplyTarget(
  channel: string,
  patient: { phone: string | null; email: string | null } | null,
): { channel: CommChannel; destination: string } | null {
  const phone = patient?.phone?.trim() || '';
  const email = patient?.email?.trim() || '';
  switch (channel) {
    case 'SMS':
    case 'CALL': // missed-call recovery is delivered as an SMS follow-up
      return phone ? { channel: 'sms', destination: phone } : null;
    case 'WHATSAPP':
      return phone ? { channel: 'whatsapp', destination: phone } : null;
    case 'EMAIL':
      return email ? { channel: 'email', destination: email } : null;
    default: // PUSH / VIDEO — no concrete outbound sender wired
      return null;
  }
}

function deliveryMessage(delivered: boolean, deliveryStatus: string): string {
  if (delivered) return 'Reply delivered to the patient.';
  switch (deliveryStatus) {
    case 'suppressed': return 'Not sent: recipient has opted out / is suppressed. Nothing was delivered.';
    case 'setup_required': return 'Not sent: this channel has no messaging provider configured yet.';
    case 'no_contact': return 'Not sent: no reachable phone/email on file for this channel.';
    case 'pending': return 'Queued: provider accepted but delivery is not yet confirmed.';
    default: return 'Not sent: delivery failed. Nothing was delivered to the patient.';
  }
}

type InventoryApiRow = {
  creationReferenceHash?: string | null;
  creationLockHash?: string | null;
  expiryDate: Date | null;
  updatedAt: Date;
  branch: { timezone: string };
};

function dateKeyInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function inventoryResponse<Row extends InventoryApiRow>(row: Row, now = new Date()) {
  const { creationReferenceHash, creationLockHash, branch, expiryDate, ...response } = row;
  void creationReferenceHash;
  void creationLockHash;
  const expiryDateKey = expiryDate?.toISOString().slice(0, 10) ?? null;
  const today = dateKeyInTimeZone(now, branch.timezone);
  const horizon = new Date(`${today}T00:00:00.000Z`);
  horizon.setUTCDate(horizon.getUTCDate() + 30);
  const horizonKey = horizon.toISOString().slice(0, 10);
  const expiryStatus = expiryDateKey === null ? null
    : expiryDateKey < today ? 'expired'
      : expiryDateKey <= horizonKey ? 'expiring' : 'current';
  return {
    ...response,
    expiryDate: expiryDateKey,
    expiryStatus,
    branchTimezone: branch.timezone,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function integrationResponse<Row extends { config?: Prisma.JsonValue | null }>(row: Row) {
  const config = row.config && typeof row.config === 'object' && !Array.isArray(row.config)
    ? row.config as Prisma.JsonObject : null;
  return { ...row, config: null, hasConfiguration: Boolean(config && Object.keys(config).length > 0) };
}

const INVENTORY_QUANTITY_MAX = 1_000_000;
const INVENTORY_UNIT_COST_MAX = 9_999_999_999.99;

function inventoryReferencePayload(tenantId: string, branchId: string, key: string) {
  return `inventory.create\0${tenantId}\0${branchId}\0${key}`;
}

function stableInventoryReference(tenantId: string, branchId: string, key: string, secret: string) {
  return `v3:${createHmac('sha256', secret).update(inventoryReferencePayload(tenantId, branchId, key)).digest('hex')}`;
}

function versionTwoInventoryReference(tenantId: string, branchId: string, key: string) {
  return `v2:${createHash('sha256').update(inventoryReferencePayload(tenantId, branchId, key)).digest('hex')}`;
}

export function inventoryAdvisoryLockReference(tenantId: string, branchId: string, key: string) {
  // Deliberately secret-independent: old- and new-secret nodes in a rolling
  // rotation must serialize on the same transaction lock even though their
  // persisted v3 receipt hashes differ.
  return versionTwoInventoryReference(tenantId, branchId, key);
}

function legacyInventoryReference(tenantId: string, branchId: string, key: string, secret: string) {
  return createHmac('sha256', secret).update(inventoryReferencePayload(tenantId, branchId, key)).digest('hex');
}

function legacyInventoryReferences(tenantId: string, branchId: string, key: string) {
  const previousSecrets = env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS
    .split(',').map(value => value.trim()).filter(Boolean);
  return [...new Set([env.JWT_SECRET, ...previousSecrets])]
    .map(secret => legacyInventoryReference(tenantId, branchId, key, secret));
}

function isEnvSet(name: string) {
  return typeof process.env[name] === 'string' && process.env[name]!.length > 0;
}

function integrationModeLabel(mode: 'mock' | 'sandbox' | 'live', configured: boolean) {
  if (!configured && mode === 'live') return 'Live Not Configured';
  if (!configured && mode === 'sandbox') return 'Sandbox Not Configured';
  if (mode === 'mock') return 'Not Configured';
  if (mode === 'live') return 'Live Configured — Not Verified';
  return 'Sandbox Configured — Not Verified';
}

async function buildIntegrationStatuses(tenantId: string) {
  type IntegrationRow = { id: string; key: string; status: string; lastSyncAt: Date | null };
  type PaymentConnectionRow = { id: string; providerKey: string; status: string; mode: string; lastSyncAt: Date | null };
  const [dbIntegrations, paymentConnections] = await Promise.all([
    db.integration.findMany({ where: { tenantId } }),
    db.paymentProviderConnection.findMany({ where: { tenantId } }),
  ]) as [IntegrationRow[], PaymentConnectionRow[]];

  return integrationCatalog.map(entry => {
    const integrationRow = dbIntegrations.find(row => row.key === entry.key);
    const paymentRow = paymentConnections.find(row => row.providerKey === entry.key);
    const missingEnvVars = entry.envVars.filter((name: string) => !isEnvSet(name));

    let mode: 'mock' | 'sandbox' | 'live' = 'mock';
    let configured = false;
    let health: 'degraded' | 'disconnected' | 'not_configured' | 'not_verified' = 'not_configured';
    let lastSyncAt: string | null = null;
    let label: string;

    if (entry.key === 'whatsapp-business') {
      configured = integrationRow?.status === 'CONNECTED';
      mode = configured ? 'live' : 'mock';
      health = integrationRow?.status === 'ERROR' ? 'degraded' : configured ? 'not_verified' : 'disconnected';
      lastSyncAt = integrationRow?.lastSyncAt?.toISOString() ?? null;
    } else if (entry.key === 'stedi') {
      const credentialsReady = env.INSURANCE_PROVIDER === 'stedi' && Boolean(env.STEDI_API_KEY);
      configured = credentialsReady && (!integrationRow || integrationRow.status === 'CONNECTED');
      mode = configured ? (env.STEDI_TEST_MODE ? 'sandbox' : 'live') : 'mock';
      health = credentialsReady && integrationRow && integrationRow.status !== 'CONNECTED' ? 'degraded' : configured ? 'not_verified' : 'not_configured';
      lastSyncAt = integrationRow?.lastSyncAt?.toISOString() ?? null;
    } else if (entry.key === 'stripe') {
      const liveConfigured = env.PAYMENT_PROVIDER === 'stripe' && Boolean(env.STRIPE_SECRET_KEY) && Boolean(env.STRIPE_WEBHOOK_SECRET);
      const expectedMode = env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'sandbox';
      const connectionCurrent = !paymentRow || (paymentRow.status === 'connected' && paymentRow.mode === expectedMode);
      configured = liveConfigured && connectionCurrent;
      mode = configured ? ((env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ?? false) ? 'live' : 'sandbox') : 'mock';
      health = liveConfigured && !connectionCurrent ? 'degraded' : configured ? 'not_verified' : 'not_configured';
      lastSyncAt = paymentRow?.lastSyncAt?.toISOString() ?? null;
    } else if (entry.key === 'ollama') {
      configured = env.AI_PROVIDER === 'ollama' && Boolean(env.OLLAMA_BASE_URL);
      mode = configured ? 'sandbox' : 'mock';
      health = configured ? 'not_verified' : 'not_configured';
    } else if (entry.key === 'openai') {
      configured = env.AI_PROVIDER === 'openai' && Boolean(env.OPENAI_API_KEY);
      mode = configured ? 'live' : 'mock';
      health = configured ? 'not_verified' : 'not_configured';
    } else if (entry.key === 'claude') {
      configured = env.AI_PROVIDER === 'claude' && Boolean(env.CLAUDE_API_KEY);
      mode = configured ? 'live' : 'mock';
      health = configured ? 'not_verified' : 'not_configured';
    } else if (entry.key === 'retell') {
      configured = Boolean(env.RETELL_API_KEY && env.RETELL_FROM_NUMBER);
      mode = !configured ? 'mock' : env.RETELL_API_KEY!.startsWith('mock') ? 'sandbox' : 'live';
      health = configured ? 'not_verified' : 'not_configured';
    } else if (entry.providerType === 'placeholder') {
      configured = false;
      mode = 'mock';
      health = 'not_configured';
      lastSyncAt = null;
    }

    if (entry.providerType === 'payments' && entry.key !== 'stripe') {
      const connection = paymentConnections.find((row: PaymentConnectionRow) => row.providerKey === entry.key);
      configured = Boolean(connection?.status === 'connected');
      mode = configured ? (connection?.mode === 'live' ? 'live' : 'sandbox') : 'mock';
      health = configured ? 'not_verified' : 'not_configured';
      lastSyncAt = connection?.lastSyncAt?.toISOString() ?? null;
    }

    if (!configured && entry.providerType === 'placeholder') {
      label = 'Live Not Configured';
    } else {
      label = integrationModeLabel(mode, configured);
    }

    return {
      key: entry.key,
      name: entry.name,
      category: entry.category,
      description: entry.description,
      supportedWorkflows: entry.supportedWorkflows,
      mode,
      modeLabel: label,
      configured,
      health,
      lastSyncAt,
      missingEnvVars,
      riskLevel: !configured || health === 'degraded' ? 'high' : health === 'not_verified' ? 'medium' : 'low',
      action: 'Check configuration',
      integrationId: integrationRow?.id ?? null,
      providerConnectionId: paymentRow?.id ?? null,
      databaseStatus: integrationRow?.status ?? paymentRow?.status ?? null,
    };
  });
}

export const operationsRoutes: FastifyPluginAsync = async app => {
  app.get('/competitors/radar', { preHandler: operationsRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    return db.competitor.findMany({
      where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) },
      take: query.limit,
      orderBy: [{ googleRating: { sort: 'asc', nulls: 'last' } }, { reviewVolume: 'desc' }],
      include: { branch: { select: { name: true } }, insights: { orderBy: { complaintCount: 'desc' } } },
    });
  });

  app.get('/reputation', { preHandler: crmRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    const branchId = scopedBranch(request, query.branchId);
    const [cases, reviewRequests, unresolvedCount, averageRisk] = await Promise.all([
      db.reputationCase.findMany({
        where: { tenantId: request.auth.tenantId, branchId },
        take: query.limit,
        orderBy: [{ badReviewRisk: 'desc' }, { createdAt: 'desc' }],
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } } },
      }),
      db.reviewRequest.findMany({
        where: { tenantId: request.auth.tenantId, branchId },
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        include: { branch: { select: { name: true } }, patient: { select: { firstName: true, lastName: true } } },
      }),
      db.reputationCase.count({ where: { tenantId: request.auth.tenantId, branchId, workflowStatus: { not: 'resolved' } } }),
      db.reputationCase.aggregate({
        where: { tenantId: request.auth.tenantId, branchId },
        _avg: { badReviewRisk: true, npsScore: true },
      }),
    ]);

    return {
      summary: {
        unresolvedCases: unresolvedCount,
        avgBadReviewRisk: Math.round(Number(averageRisk._avg.badReviewRisk ?? 0)),
        avgNpsScore: Math.round(Number(averageRisk._avg.npsScore ?? 0)),
        pendingReviewRequests: reviewRequests.filter(item => item.status !== 'SENT' && item.status !== 'DELIVERED').length,
      },
      cases,
      reviewRequests,
    };
  });

  // RLS (B-3): RevenueLeak is tenant-isolated — reads/writes run under context.
  app.get('/revenue-leaks', { preHandler: revenueRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    return runWithTenantContext(request.auth.tenantId, tx => tx.revenueLeak.findMany({
      where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) },
      take: query.limit,
      orderBy: { createdAt: 'desc' },
      include: { branch: { select: { name: true } }, ownerUser: { select: { displayName: true } }, patient: { select: { firstName: true, lastName: true } } },
    }));
  });

  app.patch('/revenue-leaks/:id', { preHandler: revenueWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.string().min(2).max(40).optional(),
      workflowStatus: z.string().min(2).max(40).optional(),
    }).parse(request.body);
    const row = await runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.revenueLeak.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Revenue leak not found');
      if (existing.branchId) assertBranchAccess(request, existing.branchId);
      return tx.revenueLeak.update({ where: { id }, data: input });
    });
    await audit(request, { action: 'revenueLeak.workflowUpdated', resource: 'revenueLeak', resourceId: id, metadata: input });
    return row;
  });

  app.get('/opportunities', { preHandler: revenueRead }, async request => {
    const query = listLimit.extend({
      branchId: uuid.optional(),
      status: z.enum(['active', 'deferred', 'dismissed', 'all']).default('active'),
    }).parse(request.query);
    const disposition = query.status === 'active'
      ? { notIn: ['dismissed', 'deferred', 'snoozed', 'completed', 'closed', 'converted', 'executed'] }
      : query.status === 'deferred'
        ? { in: ['deferred', 'snoozed'] }
        : query.status === 'dismissed'
          ? { equals: 'dismissed' }
          : undefined;
    return db.opportunity.findMany({
      where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId), status: disposition },
      take: query.limit,
      orderBy: { createdAt: 'desc' },
      include: { branch: { select: { name: true } }, ownerUser: { select: { displayName: true } }, patient: { select: { firstName: true, lastName: true } } },
    });
  });
  app.patch('/opportunities/:id', { preHandler: revenueWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.enum(['dismissed', 'deferred']),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.opportunity.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Opportunity not found');
      assertBranchAccess(request, existing.branchId);
      if (['dismissed', 'deferred', 'snoozed', 'completed', 'closed', 'converted', 'executed'].includes(existing.status)) {
        throw app.httpErrors.conflict('Opportunity is no longer active and cannot be dispositioned again.');
      }
      const changed = await tx.opportunity.updateMany({
        where: { id, tenantId: request.auth.tenantId, updatedAt: new Date(input.expectedUpdatedAt) },
        data: { status: input.status },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('Opportunity changed; reload before retrying.');
      await tx.auditEvent.create({
        data: {
          tenantId: request.auth.tenantId,
          actorUserId: request.auth.userId,
          action: 'opportunity.dispositionUpdated',
          resource: 'opportunity',
          resourceId: id,
          requestId: request.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          metadata: { status: input.status, reason: input.reason },
        },
      });
      return tx.opportunity.findUniqueOrThrow({
        where: { id },
        include: { branch: { select: { name: true } }, ownerUser: { select: { displayName: true } } },
      });
    });
  });

  app.get('/leads', { preHandler: crmRead }, async request => {
    const { limit } = listLimit.parse(request.query);
    return db.lead.findMany({ where: { tenantId: request.auth.tenantId }, take: limit, orderBy: { createdAt: 'desc' } });
  });
  app.post('/leads', { preHandler: crmWrite }, async (request, reply) => {
    const input = z.object({
      patientId: uuid.optional(), name: z.string().min(2).max(160), phone: z.string().max(40).optional(),
      email: z.string().email().optional(), channel, service: z.string().min(2).max(160),
      stage: z.string().min(2).max(40), source: z.string().min(2).max(120), estimatedValue: z.coerce.number().min(0).default(0),
    }).parse(request.body);
    if (input.patientId) await requireTenantPatient(request, input.patientId);
    const row = await db.lead.create({ data: { tenantId: request.auth.tenantId, ...input } });
    await audit(request, { action: 'lead.created', resource: 'lead', resourceId: row.id });
    return reply.code(201).send(row);
  });
  app.patch('/leads/:id', { preHandler: crmWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      stage: z.string().min(2).max(40).optional(),
      estimatedValue: z.coerce.number().min(0).optional(),
    }).parse(request.body);
    const existing = await db.lead.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Lead not found');
    const row = await db.lead.update({ where: { id }, data: input });
    await audit(request, { action: 'lead.updated', resource: 'lead', resourceId: id, metadata: input });
    return row;
  });

  // Campaign automation is feature-gated (campaign_automation entitlement).
  const campaignFeature = requireFeature('campaign_automation');
  // Before → after: legacy campaign reads were authenticated-only and mutations
  // were OWNER/ADMIN/MANAGER. Dedicated grants now close reads without expanding
  // mutation authority to FRONT_DESK through crm:write.
  app.get('/campaigns', { preHandler: [campaignRead, campaignFeature] }, async request => {
    const { limit } = listLimit.parse(request.query);
    return db.campaign.findMany({ where: { tenantId: request.auth.tenantId }, take: limit, orderBy: { createdAt: 'desc' } });
  });
  app.post('/campaigns', { preHandler: [campaignManage, campaignFeature] }, async (request, reply) => {
    const input = z.object({
      name: z.string().min(2).max(160), goal: z.string().min(2).max(300),
      status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'SCHEDULED']).default('DRAFT'),
      channels: z.array(channel).min(1), audienceSize: z.coerce.number().int().min(0).default(0),
      aiGenerated: z.boolean().default(false), startsAt: z.coerce.date().optional(), endsAt: z.coerce.date().optional(),
    }).parse(request.body);
    const row = await db.campaign.create({ data: { tenantId: request.auth.tenantId, ...input } });
    await audit(request, { action: 'campaign.created', resource: 'campaign', resourceId: row.id });
    return reply.code(201).send(row);
  });
  app.patch('/campaigns/:id', { preHandler: [campaignManage, campaignFeature] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'SCHEDULED']).optional(),
      name: z.string().min(2).max(160).optional(),
      goal: z.string().min(2).max(300).optional(),
    }).parse(request.body);
    const existing = await db.campaign.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Campaign not found');
    const row = await db.campaign.update({ where: { id }, data: input });
    await audit(request, { action: 'campaign.updated', resource: 'campaign', resourceId: id, metadata: input });
    return row;
  });

  app.get('/reviews', { preHandler: crmRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    return db.review.findMany({ where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) }, take: query.limit, orderBy: { createdAt: 'desc' } });
  });
  app.post('/reviews', { preHandler: crmWrite }, async (request, reply) => {
    const input = z.object({
      patientId: uuid.optional(), branchId: uuid.optional(), rating: z.coerce.number().int().min(1).max(5),
      text: z.string().min(1).max(4000), platform: z.string().min(2).max(80), sentiment: z.string().min(2).max(40),
    }).parse(request.body);
    if (input.branchId) await requireTenantBranch(request, input.branchId);
    if (input.patientId) await requireTenantPatient(request, input.patientId, input.branchId);
    const row = await db.review.create({ data: { tenantId: request.auth.tenantId, ...input } });
    await audit(request, { action: 'review.created', resource: 'review', resourceId: row.id });
    return reply.code(201).send(row);
  });
  app.patch('/reviews/:id/respond', { preHandler: crmWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({ response: z.string().min(1).max(4000) }).parse(request.body);
    const existing = await db.review.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Review not found');
    if (existing.branchId) assertBranchAccess(request, existing.branchId);
    const row = await db.review.update({
      where: { id },
      data: { responded: true, aiDraftResponse: input.response },
    });
    await audit(request, { action: 'review.responded', resource: 'review', resourceId: id });
    return row;
  });

  app.get('/inventory', { preHandler: inventoryRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    const rows = await db.inventoryItem.findMany({
      where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) },
      take: query.limit, orderBy: { name: 'asc' }, include: { branch: { select: { timezone: true } } },
    });
    return rows.map(row => inventoryResponse(row));
  });
  // Inventory creation preserves the former OWNER/ADMIN/MANAGER gate; stock
  // updates preserve the former FRONT_DESK operational membership separately.
  app.post('/inventory', { preHandler: inventoryManage }, async (request, reply) => {
    const input = z.object({
      branchId: uuid, name: z.string().trim().min(2).max(160), category: z.string().trim().min(2).max(100),
      currentStock: z.coerce.number().int().min(0).max(INVENTORY_QUANTITY_MAX), unit: z.string().trim().min(1).max(40), reorderLevel: z.coerce.number().int().min(0).max(INVENTORY_QUANTITY_MAX),
      expiryDate: z.coerce.date().optional(),
      unitCost: z.coerce.number().min(0).max(INVENTORY_UNIT_COST_MAX).refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8, 'Unit cost supports at most two decimal places'),
      usagePerWeek: z.coerce.number().int().min(0).max(INVENTORY_QUANTITY_MAX), supplier: z.string().trim().min(2).max(160),
    }).strict().parse(request.body);
    await requireTenantBranch(request, input.branchId);
    const rawKey = Array.isArray(request.headers['idempotency-key']) ? request.headers['idempotency-key'][0] : request.headers['idempotency-key'];
    const key = z.string().trim().min(32).max(160).regex(/^[A-Za-z0-9._:-]+$/).safeParse(rawKey);
    if (!key.success) throw app.httpErrors.badRequest('A valid Idempotency-Key header is required to create an inventory item');
    if (!env.INVENTORY_IDEMPOTENCY_SECRET) {
      return reply.code(503).send({ error: 'inventory_idempotency_not_configured', message: 'Inventory creation is unavailable until its dedicated idempotency secret is configured.' });
    }
    const stableHash = stableInventoryReference(request.auth.tenantId, input.branchId, key.data, env.INVENTORY_IDEMPOTENCY_SECRET);
    const previousStableHashes = env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS
      .split(',').map(value => value.trim()).filter(Boolean)
      .map(secret => stableInventoryReference(request.auth.tenantId, input.branchId, key.data, secret));
    const versionTwoHash = inventoryAdvisoryLockReference(request.auth.tenantId, input.branchId, key.data);
    const legacyHashes = legacyInventoryReferences(request.auth.tenantId, input.branchId, key.data);
    const sameCreation = (row: { branchId: string; name: string; category: string; currentStock: number; unit: string; reorderLevel: number; expiryDate: Date | null; unitCost: unknown; usagePerWeek: number; supplier: string }) =>
      row.branchId === input.branchId && row.name === input.name && row.category === input.category
      && row.currentStock === input.currentStock && row.unit === input.unit && row.reorderLevel === input.reorderLevel
      && (row.expiryDate?.toISOString() ?? null) === (input.expiryDate?.toISOString() ?? null)
      && Number(row.unitCost) === input.unitCost && row.usagePerWeek === input.usagePerWeek && row.supplier === input.supplier;
    const compatibilityHashes = [...previousStableHashes, versionTwoHash, ...legacyHashes];
    const referenceCandidates = [stableHash, ...compatibilityHashes];
    const execute = () => runWithTenantContext(request.auth.tenantId, async tx => {
      // A secret-independent transaction lock serializes old/new nodes during
      // rolling secret rotation as well as normal creates and legacy upgrades.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${versionTwoHash}, 0))`;
      const matches = await tx.inventoryItem.findMany({
        where: { tenantId: request.auth.tenantId, branchId: input.branchId, OR: [
          { creationLockHash: versionTwoHash },
          { creationReferenceHash: { in: referenceCandidates } },
        ] },
        orderBy: { createdAt: 'asc' }, include: { branch: { select: { timezone: true } } },
      });
      if (matches.some(row => !sameCreation(row))) {
        throw app.httpErrors.conflict('Idempotency-Key was already used for a different inventory item');
      }
      if (matches.length > 1) {
        // Multiple historical rows represent an unresolved business-state
        // collision, not an idempotency success. Preserve every receipt and
        // stock row for governed reconciliation; never silently unlink either.
        throw app.httpErrors.conflict('Multiple inventory items are linked to this Idempotency-Key; governed reconciliation is required');
      }
      const stable = matches.find(row => row.creationReferenceHash === stableHash);
      if (stable) {
        if (stable.creationLockHash === versionTwoHash) return { row: stable, created: false };
        const bound = await tx.inventoryItem.update({ where: { id: stable.id }, data: { creationLockHash: versionTwoHash }, include: { branch: { select: { timezone: true } } } });
        await tx.auditEvent.create({ data: { tenantId: request.auth.tenantId, actorUserId: request.auth.userId, action: 'inventory.idempotencyLockBound', resource: 'inventoryItem', resourceId: bound.id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { branchId: input.branchId, idempotencyVersion: 'v3' } } });
        return { row: bound, created: false };
      }
      const compatibility = matches.find(row => row.creationReferenceHash && compatibilityHashes.includes(row.creationReferenceHash));
      if (compatibility) {
        const upgraded = await tx.inventoryItem.update({ where: { id: compatibility.id }, data: { creationReferenceHash: stableHash, creationLockHash: versionTwoHash }, include: { branch: { select: { timezone: true } } } });
        await tx.auditEvent.create({ data: { tenantId: request.auth.tenantId, actorUserId: request.auth.userId, action: 'inventory.idempotencyReferenceUpgraded', resource: 'inventoryItem', resourceId: upgraded.id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { branchId: input.branchId, compatibilityReceiptCount: matches.length, idempotencyVersion: 'v3' } } });
        return { row: upgraded, created: false };
      }
      const rotationWinner = matches.find(row => row.creationLockHash === versionTwoHash);
      if (rotationWinner) return { row: rotationWinner, created: false };
      const created = await tx.inventoryItem.create({ data: { tenantId: request.auth.tenantId, ...input, creationReferenceHash: stableHash, creationLockHash: versionTwoHash }, include: { branch: { select: { timezone: true } } } });
      await tx.auditEvent.create({ data: { tenantId: request.auth.tenantId, actorUserId: request.auth.userId, action: 'inventory.created', resource: 'inventoryItem', resourceId: created.id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { branchId: input.branchId, category: input.category, idempotencyVersion: 'v3' } } });
      return { row: created, created: true };
    }, undefined, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    let result: Awaited<ReturnType<typeof execute>>;
    try {
      result = await execute();
    } catch (error) {
      // Serializable conflicts are retried once after the advisory-lock winner
      // commits. P2002 also covers a rolling deployment with a pre-lock node.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || !['P2002', 'P2034'].includes(error.code)) throw error;
      result = await execute();
    }
    return reply.code(result.created ? 201 : 200).send({ ...inventoryResponse(result.row), idempotentReplay: !result.created });
  });
  app.patch('/inventory/:id', { preHandler: inventoryWrite }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    // Either set an absolute stock level or add a restock amount.
    const input = z.object({
      currentStock: z.coerce.number().int().min(0).max(INVENTORY_QUANTITY_MAX).optional(),
      restockBy: z.coerce.number().int().min(1).max(INVENTORY_QUANTITY_MAX).optional(),
      reorderLevel: z.coerce.number().int().min(0).max(INVENTORY_QUANTITY_MAX).optional(),
      expectedUpdatedAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(3).max(500),
    }).strict().superRefine((value, ctx) => {
      if (value.currentStock === undefined && value.restockBy === undefined && value.reorderLevel === undefined) ctx.addIssue({ code: 'custom', message: 'A stock or reorder policy change is required' });
      if (value.currentStock !== undefined && value.restockBy !== undefined) ctx.addIssue({ code: 'custom', message: 'Set currentStock or restockBy, not both' });
    }).parse(request.body);
    if (input.currentStock !== undefined || input.reorderLevel !== undefined) {
      const permissions = await getRequestPermissions(request);
      if (!permissions.has('inventory:manage')) {
        return reply.code(403).send({
          error: 'insufficient_permission',
          permission: 'inventory:manage',
          message: 'Changing absolute stock or reorder policy requires inventory:manage.',
        });
      }
    }
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.inventoryItem.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Inventory item not found');
      assertBranchAccess(request, existing.branchId);
      const changed = await tx.inventoryItem.updateMany({ where: { id, tenantId: request.auth.tenantId, updatedAt: new Date(input.expectedUpdatedAt), ...(input.restockBy !== undefined ? { currentStock: { lte: INVENTORY_QUANTITY_MAX - input.restockBy } } : {}) }, data: { ...(input.currentStock !== undefined ? { currentStock: input.currentStock } : {}), ...(input.restockBy !== undefined ? { currentStock: { increment: input.restockBy } } : {}), ...(input.reorderLevel !== undefined ? { reorderLevel: input.reorderLevel } : {}) } });
      if (changed.count !== 1) throw app.httpErrors.conflict('Inventory item changed; reload before retrying');
      const row = await tx.inventoryItem.findUniqueOrThrow({ where: { id }, include: { branch: { select: { timezone: true } } } });
      await tx.auditEvent.create({ data: { tenantId: request.auth.tenantId, actorUserId: request.auth.userId, action: input.reorderLevel !== undefined ? 'inventory.stockAndPolicyUpdated' : 'inventory.stockAdjusted', resource: 'inventoryItem', resourceId: id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { reason: input.reason, previousStock: existing.currentStock, currentStock: row.currentStock, stockChange: input.restockBy ?? (input.currentStock !== undefined ? input.currentStock - existing.currentStock : 0), previousReorderLevel: existing.reorderLevel, reorderLevel: row.reorderLevel } } });
      return inventoryResponse(row);
    });
  });

  // Partner-report policy: OWNER/ADMIN/MANAGER/PROVIDER may read and
  // OWNER/ADMIN/MANAGER/FRONT_DESK may register workflow metadata. A final
  // doctor review additionally requires governed active-provider authority.
  // operations:write does not satisfy any of these clinical guards.
  app.get('/partner-reports', { preHandler: partnerReportRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional(), cursor: uuid.optional() }).parse(request.query);
    const where = { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) };
    const permissions = await getRequestPermissions(request);
    const reviewerBranchId = permissions.has('partner-report:review')
      ? await governedClinicalReviewerBranch(request)
      : null;
    const [rows, totalCount, urgentCount, receivedCount, reviewedCount] = await Promise.all([
      db.partnerReport.findMany({
      where,
      take: query.limit + 1,
      cursor: query.cursor ? { id: query.cursor } : undefined,
      skip: query.cursor ? 1 : 0,
      orderBy: [{ orderedAt: 'desc' }, { id: 'desc' }],
      include: {
        branch: { select: { name: true, timezone: true } },
        patient: { select: { firstName: true, lastName: true } },
        reviewedByUser: { select: { displayName: true } },
      },
      }),
      db.partnerReport.count({ where }),
      db.partnerReport.count({ where: { ...where, urgency: { in: ['urgent', 'stat'] } } }),
      db.partnerReport.count({ where: { ...where, status: 'result-received' } }),
      db.partnerReport.count({ where: { ...where, status: 'doctor-reviewed' } }),
    ]);
    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const data = pageRows.map(row => ({
      ...row,
      reviewEligible: reviewerBranchId === row.branchId,
    }));
    return {
      data,
      nextCursor: hasMore ? data.at(-1)?.id : undefined,
      totals: {
        all: totalCount,
        open: totalCount - reviewedCount,
        urgent: urgentCount,
        received: receivedCount,
        reviewed: reviewedCount,
      },
      capabilities: {
        canReview: reviewerBranchId !== null,
        canReconcileLegacy: permissions.has('partner-report:reconcile'),
        reviewIsFinal: true,
        reviewRequiresSourceDocumentAttestation: true,
      },
    };
  });
  app.post('/partner-reports', { preHandler: partnerReportWrite }, async (request, reply) => {
    const input = z.object({
      branchId: uuid,
      patientId: uuid.optional(),
      providerRef: z.string().trim().min(1).max(120).optional(),
      reportType: z.string().trim().min(2).max(160),
      partner: z.string().trim().min(2).max(160),
      urgency: z.enum(['routine', 'urgent', 'stat']),
      // A newly registered report starts at the beginning of the workflow.
      // Clients cannot claim that a document/result was received or reviewed.
      status: z.literal('ordered').optional().default('ordered'),
      summary: z.string().trim().max(4000).optional(),
    }).strict().parse(request.body);
    await requireTenantBranch(request, input.branchId);
    if (input.patientId) await requireTenantPatient(request, input.patientId, input.branchId);
    const result = await db.$queryRaw<Array<{ id: string }>>`
      SELECT app_create_partner_report(
        ${request.auth.tenantId}::uuid, ${request.auth.userId}::uuid,
        ${input.branchId}::uuid, ${input.patientId ?? null}::uuid,
        ${input.providerRef ?? null}::text, ${input.reportType}, ${input.partner},
        ${input.urgency}, ${input.summary ?? null}::text, ${request.id},
        ${request.ip}, ${request.headers['user-agent'] ?? null}::text
      ) AS id
    `;
    const createdId = result[0]?.id;
    if (!createdId) throw request.server.httpErrors.internalServerError('Partner report registration did not complete.');
    const row = await db.partnerReport.findUniqueOrThrow({ where: { id: createdId } });
    return reply.code(201).send(row);
  });

  app.patch('/partner-reports/:id/status', { preHandler: partnerReportWrite }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      status: z.enum(['sample-collected', 'pending-result', 'result-received']),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      evidence: z.object({
        source: z.enum(['staff_observation', 'partner_notification', 'integration']),
        reference: z.string().trim().min(2).max(200),
      }).strict(),
    }).strict().parse(request.body);
    const row = await db.partnerReport.findFirst({ where: { id: params.id, tenantId: request.auth.tenantId } });
    if (!row) throw request.server.httpErrors.notFound('Partner report not found');
    assertBranchAccess(request, row.branchId);
    if (row.reviewedAt || row.status === 'doctor-reviewed') {
      return reply.code(409).send({ error: 'report_already_reviewed', message: 'Reviewed report records are final.' });
    }
    const allowed: Record<string, readonly string[]> = {
      ordered: ['sample-collected', 'pending-result', 'result-received'],
      'sample-collected': ['pending-result', 'result-received'],
      'pending-result': ['result-received'],
    };
    if (!allowed[row.status]?.includes(body.status)) {
      return reply.code(409).send({
        error: 'invalid_report_transition',
        message: `Partner report cannot move from ${row.status} to ${body.status}.`,
      });
    }
    const expectedUpdatedAt = new Date(body.expectedUpdatedAt);
    // References can contain filenames or external identifiers. Only a
    // tenant-bound HMAC reaches the append-only database audit.
    const evidenceReferenceHmac = createHmac('sha256', env.JWT_SECRET)
      .update(`partner-report-evidence:${request.auth.tenantId}:${body.evidence.reference}`)
      .digest('hex');
    const result = await db.$queryRaw<Array<{ id: string | null }>>`
      SELECT app_transition_partner_report_status(
        ${request.auth.tenantId}::uuid, ${request.auth.userId}::uuid, ${row.id}::uuid,
        ${expectedUpdatedAt}::timestamp(3), ${body.status}, ${body.evidence.source},
        ${evidenceReferenceHmac}, ${request.id}, ${request.ip},
        ${request.headers['user-agent'] ?? null}::text
      ) AS id
    `;
    if (!result[0]?.id) throw request.server.httpErrors.conflict('Partner report changed; reload before updating its status.');
    const updated = await db.partnerReport.findUniqueOrThrow({
      where: { id: row.id },
      include: {
        branch: { select: { name: true, timezone: true } },
        patient: { select: { firstName: true, lastName: true } },
        reviewedByUser: { select: { displayName: true } },
      },
    });
    return updated;
  });

  app.patch('/partner-reports/:id/review', { preHandler: [partnerReportReview, requireGovernedClinicalReviewer] }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      status: z.literal('doctor-reviewed').optional().default('doctor-reviewed'),
      summary: z.string().trim().max(4000).optional(),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      attestation: z.object({
        sourceDocumentReviewed: z.literal(true),
        finalityAcknowledged: z.literal(true),
      }).strict(),
    }).strict().parse(request.body);
    const row = await db.partnerReport.findFirst({ where: { id: params.id, tenantId: request.auth.tenantId } });
    if (!row) throw request.server.httpErrors.notFound('Partner report not found');
    assertBranchAccess(request, row.branchId);
    const reviewerBranchId = await governedClinicalReviewerBranch(request);
    if (reviewerBranchId !== row.branchId) {
      return reply.code(403).send({
        error: 'clinical_reviewer_authority_required',
        permission: 'partner-report:review',
        message: 'Final doctor review requires an active provider profile with current access to this branch.',
      });
    }
    if (row.status !== 'result-received' || row.reviewedAt) {
      return reply.code(409).send({
        error: row.status === 'doctor-reviewed' ? 'report_already_reviewed' : 'report_not_ready_for_review',
        message: row.status === 'doctor-reviewed'
          ? 'This report was already reviewed.'
          : 'Only a report recorded as received can be marked reviewed.',
      });
    }
    const expectedUpdatedAt = new Date(body.expectedUpdatedAt);
    const result = await db.$queryRaw<Array<{ id: string | null }>>`
      SELECT app_review_partner_report(
        ${request.auth.tenantId}::uuid, ${request.auth.userId}::uuid, ${row.id}::uuid,
        ${expectedUpdatedAt}::timestamp(3), ${body.summary ?? null}::text,
        ${body.attestation.sourceDocumentReviewed}, ${body.attestation.finalityAcknowledged},
        ${request.id}, ${request.ip}, ${request.headers['user-agent'] ?? null}::text
      ) AS id
    `;
    if (!result[0]?.id) throw request.server.httpErrors.conflict('Partner report changed or was already reviewed; reload before retrying.');
    const updated = await db.partnerReport.findUniqueOrThrow({
      where: { id: row.id },
      include: {
        branch: { select: { name: true, timezone: true } },
        patient: { select: { firstName: true, lastName: true } },
        reviewedByUser: { select: { displayName: true } },
      },
    });
    return updated;
  });

  app.post('/partner-reports/:id/reconcile-legacy', { preHandler: partnerReportReconcile }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      status: z.literal('ordered'),
      urgency: z.enum(['routine', 'urgent', 'stat']),
      evidence: z.object({
        sourceRecordChecked: z.literal(true),
        reasonCode: z.enum(['source_record_verified', 'partner_confirmed', 'administrative_correction']),
      }).strict(),
    }).strict().parse(request.body);
    const existing = await db.partnerReport.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw request.server.httpErrors.notFound('Partner report not found');
    assertBranchAccess(request, existing.branchId);
    if (existing.status !== 'legacy-quarantined') {
      return reply.code(409).send({ error: 'report_not_quarantined', message: 'Only a quarantined legacy report can be reconciled.' });
    }
    const expectedUpdatedAt = new Date(body.expectedUpdatedAt);
    const result = await db.$queryRaw<Array<{ id: string | null }>>`
      SELECT app_reconcile_partner_report_legacy(
        ${request.auth.tenantId}::uuid, ${request.auth.userId}::uuid, ${id}::uuid,
        ${expectedUpdatedAt}::timestamp(3), ${body.urgency}, ${body.evidence.sourceRecordChecked},
        ${body.evidence.reasonCode}, ${request.id}, ${request.ip},
        ${request.headers['user-agent'] ?? null}::text
      ) AS id
    `;
    if (!result[0]?.id) throw request.server.httpErrors.conflict('Partner report changed; reload before reconciling.');
    const updated = await db.partnerReport.findUniqueOrThrow({ where: { id } });
    return updated;
  });

  app.get('/integrations', { preHandler: integrationsRead }, async request => {
    const rows = await db.integration.findMany({ where: { tenantId: request.auth.tenantId }, orderBy: { name: 'asc' } });
    return rows.map(integrationResponse);
  });
  app.patch('/integrations/:id', { preHandler: integrationsManage }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.literal('DISCONNECTED'), expectedUpdatedAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.integration.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Integration not found');
      if (existing.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime()) throw app.httpErrors.conflict('Integration changed; reload before retrying');
      if (existing.status === input.status) return { ...integrationResponse(existing), idempotent: true };
      const changed = await tx.integration.updateMany({ where: { id, tenantId: request.auth.tenantId, updatedAt: new Date(input.expectedUpdatedAt) }, data: { status: input.status } });
      if (changed.count !== 1) throw app.httpErrors.conflict('Integration changed; reload before retrying');
      const row = await tx.integration.findUniqueOrThrow({ where: { id } });
      await tx.auditEvent.create({ data: { tenantId: request.auth.tenantId, actorUserId: request.auth.userId, action: 'integration.disconnected', resource: 'integration', resourceId: id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { previousStatus: existing.status, status: input.status, reason: input.reason } } });
      return integrationResponse(row);
    });
  });

  app.get('/integrations/status', { preHandler: integrationsRead }, async request => {
    return buildIntegrationStatuses(request.auth.tenantId);
  });

  app.post('/integrations/:provider/test', { preHandler: integrationsManage }, async (request, reply) => {
    const { provider } = z.object({ provider: z.string().trim().min(1).max(80) }).parse(request.params);
    const statuses = await buildIntegrationStatuses(request.auth.tenantId);
    const selected = statuses.find(entry => entry.key === provider);
    if (!selected) throw app.httpErrors.notFound('Integration provider not found');

    await runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.integrationRunLog.create({ data: {
        tenantId: request.auth.tenantId,
        branchId: request.auth.branchId ?? undefined,
        provider: selected.key,
        providerMode: selected.mode,
        operation: 'configuration.readiness', status: selected.configured ? 'configuration_ready' : 'not_configured',
        requestSummary: {
          provider: selected.key,
          category: selected.category,
        },
        responseSummary: {
          mode: selected.modeLabel,
          health: selected.health,
          configured: selected.configured, providerContacted: false,
        },
        errorMessage: selected.configured ? null : 'Provider not configured',
      } });
      await tx.auditEvent.create({ data: { tenantId: request.auth.tenantId, actorUserId: request.auth.userId, action: 'integration.configurationReadinessChecked', resource: 'integration', resourceId: selected.integrationId ?? selected.providerConnectionId ?? selected.key, requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'], metadata: { provider: selected.key, configured: selected.configured, mode: selected.mode, providerContacted: false } } });
    });

    return reply.send({
      providerKey: selected.key,
      providerName: selected.name,
      category: selected.category,
      mode: selected.mode,
      modeLabel: selected.modeLabel,
      configured: selected.configured,
      health: selected.health,
      checkType: 'configuration_readiness', providerContacted: false,
      message: selected.configured ? 'Required local configuration is present. No provider connection was attempted or verified.' : 'Required local configuration is incomplete. No provider connection was attempted.',
      lastCheckedAt: new Date().toISOString(),
      supportedWorkflows: selected.supportedWorkflows,
      missingEnvVars: selected.missingEnvVars,
      riskLevel: selected.riskLevel,
    });
  });

  app.get('/tasks', { preHandler: staffTaskRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    const branchId = scopedBranch(request, query.branchId);
    const rows = await db.staffTask.findMany({
      where: { tenantId: request.auth.tenantId, branchId },
      take: query.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        branch: { select: { name: true } },
        assignedTo: { select: { displayName: true } },
      },
    });
    const permissions = await getRequestPermissions(request);
    const canReadReceptionistArtifacts = permissions.has('receptionist:call-artifacts:read');
    await audit(request, { action: 'task.list', resource: 'staffTask', metadata: { count: rows.length, branchScoped: Boolean(branchId) } });
    return rows.map(row => {
      const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
        ? row.metadata as Record<string, unknown>
        : null;
      if (canReadReceptionistArtifacts || metadata?.workflow !== 'receptionist_safety') return row;
      return {
        ...row,
        metadata: {
          workflow: 'receptionist_safety',
          kind: metadata.kind ?? 'restricted',
          requiresAcknowledgement: metadata.requiresAcknowledgement === true,
          restricted: true,
        },
      };
    });
  });
  app.post('/tasks', { preHandler: staffTaskWrite }, async (request, reply) => {
    const input = z.object({
      branchId: uuid.optional(), assignedToId: uuid.optional(), title: z.string().min(2).max(240),
      priority: z.string().min(2).max(40), dueAt: z.coerce.date().optional(),
    }).parse(request.body);
    if (input.branchId) await requireTenantBranch(request, input.branchId);
    const branchId = scopedBranch(request, input.branchId);
    if (branchId && !input.branchId) await requireTenantBranch(request, branchId);
    if (input.assignedToId) await requireTenantAssignee(request, input.assignedToId, branchId);
    const row = await db.staffTask.create({
      data: { tenantId: request.auth.tenantId, ...input, ...(branchId ? { branchId } : {}) },
    });
    await audit(request, { action: 'task.created', resource: 'staffTask', resourceId: row.id });
    return reply.code(201).send(row);
  });

  app.get('/revenue-snapshots', { preHandler: revenueRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    return db.revenueSnapshot.findMany({ where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) }, take: query.limit, orderBy: { period: 'desc' } });
  });

  app.get('/conversations', { preHandler: crmRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    return db.conversation.findMany({
      where: { tenantId: request.auth.tenantId, ...branchScope(request), branchId: scopedBranch(request, query.branchId) },
      take: query.limit,
      orderBy: { updatedAt: 'desc' },
      include: {
        branch: { select: { name: true } },
        patient: { select: { firstName: true, lastName: true } },
      },
    });
  });

  // HONEST outbound reply. Previously this fabricated an "AI recovery": it wrote
  // lastAgentMessage + aiHandled:true and set status 'ai-recovered' while sending
  // NOTHING to the patient. Now the reply is actually delivered through the
  // governed comms provider (consent/suppression gate + E.164/email validation),
  // and ONLY a genuinely-sent message may mark the conversation aiHandled /
  // recovered — the metric that keys off those fields therefore counts real sends.
  const replyResponseInclude = {
    branch: { select: { name: true } },
    patient: { select: { firstName: true, lastName: true } },
  } as const;

  app.post('/conversations/:id/reply', { preHandler: crmWrite }, async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      message: z.string().min(1).max(2000),
      status: z.enum(['replied', 'ai-recovered', 'escalated', 'pending']).default('replied'),
    }).parse(request.body);
    const row = await db.conversation.findFirst({
      where: { id: params.id, tenantId: request.auth.tenantId },
      include: { patient: { select: { id: true, phone: true, email: true } } },
    });
    if (!row) throw request.server.httpErrors.notFound('Conversation not found');
    if (row.branchId) assertBranchAccess(request, row.branchId);

    // Escalation is an internal hand-off to a human — never an outbound patient
    // message, so it must not send and must not inflate AI-recovery metrics.
    if (body.status === 'escalated') {
      const escalated = await db.conversation.update({
        where: { id: row.id },
        data: { status: 'escalated' },
        include: replyResponseInclude,
      });
      await audit(request, { action: 'conversation.escalated', resource: 'conversation', resourceId: row.id });
      return reply.send({ conversation: escalated, delivered: false, deliveryStatus: 'escalated', providerMode: null, message: 'Escalated to a human. No patient message was sent.' });
    }

    const target = resolveReplyTarget(row.channel, row.patient);
    let send: SendResult | null = null;
    if (target) {
      const idempotencyRaw = request.headers['idempotency-key'];
      const idempotencyHeader = z.string().trim().min(8).max(160).regex(/^[A-Za-z0-9._:-]+$/).safeParse(Array.isArray(idempotencyRaw) ? idempotencyRaw[0] : idempotencyRaw);
      if (!idempotencyHeader.success) throw request.server.httpErrors.badRequest('A valid Idempotency-Key header is required for outbound replies');
      send = await sendMessage(
        target.channel,
        target.destination,
        'Reply from your care team',
        body.message,
        `conv-reply-${row.id}-${idempotencyHeader.data}`,
        { tenantId: request.auth.tenantId, purpose: 'care_operations', patientId: row.patientId ?? undefined },
      );
    }

    const delivered = Boolean(send?.ok && send.status === 'sent');
    const deliveryStatus = target ? (send?.status ?? 'failed') : 'no_contact';

    // Only a real, delivered send records an AI reply / recovery. An undelivered
    // draft (suppressed, unconfigured provider, no contact, or failure) records
    // nothing that would imply outreach happened.
    const updated = await db.conversation.update({
      where: { id: row.id },
      data: delivered
        ? { lastAgentMessage: body.message, lastAgentMessageAt: new Date(), status: body.status, aiHandled: true }
        : {},
      include: replyResponseInclude,
    });
    await audit(request, {
      action: delivered ? 'conversation.replied' : 'conversation.replyNotDelivered',
      resource: 'conversation',
      resourceId: row.id,
      metadata: { delivered, deliveryStatus, channel: target?.channel ?? null, providerMode: send?.mode ?? null },
    });
    return reply.send({
      conversation: updated,
      delivered,
      deliveryStatus,
      providerMode: send?.mode ?? null,
      message: deliveryMessage(delivered, deliveryStatus),
    });
  });

  // ===== AI-ready operational briefing (RULE-BASED — no LLM) ===============
  // Real data only: pending requests, unpaid deposits, failed/expired payments,
  // receptionist handoffs, revenue alerts/tasks, and top rule-based recs.
  // Aggregate-sensitive grant: this response intentionally combines counts from
  // appointments, payments, receptionist, insurance, CRM, and intake. It is not
  // available merely because a caller has one narrower read permission.
  app.get('/briefing', { preHandler: [operationsRead, requireTenantWideOperationsScope] }, async request => {
    const tenantId = request.auth.tenantId;
    const [
      appointmentRequestsPending, receptionistHandoffPending, unpaidDeposits,
      failedPayments, expiredPayments, revenueAlertsOpen, openTasks, recommendations, openSignals,
      insuranceGaps, priorAuthAttention, highResponsibilityEstimates, ineligibleVerifications,
      patientsWithoutRecentVisit, noShowAppointments, completedAppointments, campaignDeliveryFailures, pendingCampaignApprovals,
      intakePacketsPending, intakePacketsNeedingReview, intakeConsentMissing, intakeInsuranceCardReview, intakeEstimateAckMissing, intakeHighRiskGaps,
    ] = await Promise.all([
      db.appointmentRequest.count({ where: { tenantId, status: 'PENDING_REVIEW' } }),
      db.appointmentRequest.count({ where: { tenantId, source: 'ai_receptionist', status: { in: ['PENDING_REVIEW', 'MISSING_INFO'] } } }),
      db.depositRequirement.count({ where: { tenantId, status: { in: ['required', 'requested', 'link_sent'] } } }),
      db.paymentRequest.count({ where: { tenantId, status: 'failed' } }),
      db.paymentRequest.count({ where: { tenantId, status: 'expired' } }),
      runWithTenantContext(tenantId, tx => tx.revenueProtectionAlert.count({ where: { tenantId, status: 'open' } })),
      db.staffTask.count({ where: { tenantId, status: 'OPEN' } }),
      db.aIRecommendation.findMany({ where: { tenantId, status: 'pending' }, orderBy: [{ confidence: 'desc' }, { createdAt: 'desc' }], take: 8 }),
      db.operationalSignal.count({ where: { tenantId, status: 'open' } }),
      // Insurance gaps surfaced to the briefing — real data only.
      db.operationalSignal.count({ where: { tenantId, status: 'open', signalType: 'denial_risk' } }),
      db.priorAuthorization.count({ where: { tenantId, status: { in: ['required', 'pending', 'denied', 'expired'] } } }),
      db.patientResponsibilityEstimate.count({ where: { tenantId, estimatedPatientResponsibility: { gte: 200 } } }),
      db.eligibilityVerification.count({ where: { tenantId, coverageActive: false } }),
      // CRM campaign opportunities — real data only.
      db.patient.count({ where: { tenantId, deletedAt: null, lifecycleStage: { not: 'LOST' }, OR: [{ lastVisitAt: { lt: new Date(Date.now() - 180 * 86400000) } }, { lastVisitAt: null, createdAt: { lt: new Date(Date.now() - 180 * 86400000) } }] } }),
      db.appointment.count({ where: { tenantId, status: 'NO_SHOW', deletedAt: null } }),
      db.appointment.count({ where: { tenantId, status: 'COMPLETED', deletedAt: null } }),
      db.campaignDelivery.count({ where: { tenantId, status: 'failed' } }),
      db.campaign.count({ where: { tenantId, campaignType: { not: null }, requiresApproval: true, approvedByUserId: null, status: { in: ['DRAFT', 'APPROVAL_REQUIRED'] } } }),
      // Patient intake gaps — real counts only.
      db.patientIntakePacket.count({ where: { tenantId, status: { in: ['draft', 'sent', 'in_progress'] } } }),
      db.patientIntakePacket.count({ where: { tenantId, status: { in: ['submitted', 'needs_review'] } } }),
      db.operationalSignal.count({ where: { tenantId, status: 'open', signalType: 'consent_missing' } }),
      db.operationalSignal.count({ where: { tenantId, status: 'open', signalType: 'insurance_card_missing' } }),
      db.operationalSignal.count({ where: { tenantId, status: 'open', signalType: 'estimate_ack_missing' } }),
      db.operationalSignal.count({ where: { tenantId, status: 'open', signalType: { in: ['previsit_risk', 'intake_needs_review'] } } }),
    ]);
    // Rolling 24–48 hour window with no intake packet (not a clinic-local
    // calendar "tomorrow" count). Naming the actual window prevents a
    // scheduling operator from interpreting the count as a full clinic day.
    const briefingGeneratedAt = new Date();
    const window24HoursStart = new Date(briefingGeneratedAt.getTime() + 86400000);
    const window48HoursEnd = new Date(briefingGeneratedAt.getTime() + 2 * 86400000);
    const appointments24To48Hours = await db.appointment.findMany({ where: { tenantId, deletedAt: null, status: { notIn: ['CANCELED', 'NO_SHOW', 'COMPLETED'] }, startsAt: { gte: window24HoursStart, lt: window48HoursEnd } }, select: { id: true } });
    let appointments24To48HoursMissingIntake = 0;
    if (appointments24To48Hours.length > 0) {
      const withIntake = new Set((await db.patientIntakePacket.findMany({ where: { tenantId, appointmentId: { in: appointments24To48Hours.map(a => a.id) } }, select: { appointmentId: true } })).map(p => p.appointmentId));
      appointments24To48HoursMissingIntake = appointments24To48Hours.filter(a => !withIntake.has(a.id)).length;
    }
    return {
      label: 'Rule-based morning briefing',
      generatedAt: briefingGeneratedAt.toISOString(),
      generation: { method: 'deterministic_rules', aiExecutionPerformed: false },
      summary: {
        appointmentRequestsPending,
        receptionistHandoffPending,
        unpaidDeposits,
        failedPayments,
        expiredPayments,
        revenueAlertsOpen,
        openTasks,
        openSignals,
        insuranceGaps,
        priorAuthAttention,
        highResponsibilityEstimates,
        ineligibleVerifications,
        patientsWithoutRecentVisit,
        noShowAppointments,
        completedAppointments,
        campaignDeliveryFailures,
        pendingCampaignApprovals,
        intakePacketsPending,
        intakePacketsNeedingReview,
        appointments24To48HoursMissingIntake,
        intakeConsentMissing,
        intakeInsuranceCardReview,
        intakeEstimateAckMissing,
        intakeHighRiskGaps,
      },
      // Reports 360 hooks (lightweight pre-visit readiness summary — real data only).
      reports360Hooks: {
        intakePending: intakePacketsPending,
        intakeNeedingReview: intakePacketsNeedingReview,
        appointments24To48HoursMissingIntake,
        consentMissing: intakeConsentMissing,
        insuranceCardReview: intakeInsuranceCardReview,
        estimateAckMissing: intakeEstimateAckMissing,
        preVisitHighRiskGaps: intakeHighRiskGaps,
      },
      topRecommendations: recommendations.map(r => ({
        id: r.id, title: r.title, recommendationType: r.recommendationType, reason: r.reason,
        expectedImpact: r.expectedImpact, confidence: r.confidence, requiresHumanReview: r.requiresHumanReview,
        allowedActionType: r.allowedActionType, createdBy: r.createdBy, status: r.status,
        deepLinkTarget: `recommendation/${r.id}`,
      })),
    };
  });

  // ===== Operational signals + AI recommendations (read + triage) =========
  app.get('/signals', { preHandler: [operationsRead, requireTenantWideOperationsScope] }, async request => {
    const query = z.object({ status: z.enum(['open', 'acknowledged', 'resolved', 'dismissed']).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(request.query);
    return db.operationalSignal.findMany({ where: { tenantId: request.auth.tenantId, ...(query.status ? { status: query.status } : {}) }, orderBy: [{ severity: 'desc' }, { createdAt: 'desc' }], take: query.limit });
  });

  app.get('/recommendations', { preHandler: [operationsRead, requireTenantWideOperationsScope] }, async request => {
    const query = z.object({ status: z.enum(['pending', 'accepted', 'rejected', 'dismissed', 'executed']).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(request.query);
    return db.aIRecommendation.findMany({ where: { tenantId: request.auth.tenantId, ...(query.status ? { status: query.status } : {}) }, orderBy: [{ confidence: 'desc' }, { createdAt: 'desc' }], take: query.limit });
  });

  app.patch('/recommendations/:id', { preHandler: [operationsWrite, requireTenantWideOperationsScope] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    // This endpoint records a human triage decision only. It must never mint an
    // "executed" outcome: execution requires a separate allowlisted domain
    // handler with its own immutable evidence (Autopilot uses that contract).
    const input = z.object({
      status: z.enum(['accepted', 'rejected', 'dismissed']),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-recommendation:${id}`}, 0))`;
      const existing = await tx.aIRecommendation.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Recommendation not found');
      if (existing.status !== 'pending') {
        throw app.httpErrors.conflict('Recommendation has already received a terminal triage decision');
      }
      const updated = await tx.aIRecommendation.updateMany({
        where: {
          id,
          tenantId: request.auth.tenantId,
          status: 'pending',
          updatedAt: new Date(input.expectedUpdatedAt),
        },
        data: { status: input.status },
      });
      if (updated.count !== 1) throw app.httpErrors.conflict('Recommendation changed; reload before retrying.');
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'aiRecommendation.triaged', resource: 'aiRecommendation', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: {
          previousStatus: existing.status,
          status: input.status,
          reason: input.reason,
          executionPerformed: false,
        },
      } });
      const row = await tx.aIRecommendation.findUniqueOrThrow({ where: { id } });
      return { ...row, executionPerformed: false };
    });
  });

  app.patch('/signals/:id', { preHandler: [operationsWrite, requireTenantWideOperationsScope] }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.enum(['acknowledged', 'resolved', 'dismissed']),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.operationalSignal.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Signal not found');
      const allowed = existing.status === 'open'
        || (existing.status === 'acknowledged' && input.status !== 'acknowledged');
      if (!allowed) throw app.httpErrors.conflict('Signal is already terminal or cannot make that transition.');
      const changed = await tx.operationalSignal.updateMany({
        where: { id, tenantId: request.auth.tenantId, status: existing.status, updatedAt: new Date(input.expectedUpdatedAt) },
        data: { status: input.status },
      });
      if (changed.count !== 1) throw app.httpErrors.conflict('Signal changed; reload before retrying.');
      await tx.auditEvent.create({ data: {
        tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'operationalSignal.triaged', resource: 'operationalSignal', resourceId: id,
        requestId: request.id, ipAddress: request.ip, userAgent: request.headers['user-agent'],
        metadata: { previousStatus: existing.status, status: input.status, reason: input.reason },
      } });
      return tx.operationalSignal.findUniqueOrThrow({ where: { id } });
    });
  });
};
