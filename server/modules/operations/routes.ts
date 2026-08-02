import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import { env } from '../../config/env';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { assertBranchAccess, branchScope } from '../../lib/scope';
import { runWithTenantContext } from '../../lib/tenantContext';
import { requireFeature } from '../../lib/entitlements';
import { sendMessage, type SendResult } from '../../lib/commsProvider';
import { channelStatus, type CommChannel } from '../../lib/campaigns';
import { getRequestPermissions, requirePermission } from '../../lib/permissions';
import {
  digestMatches, inventoryEvidenceDigest, inventoryKeyDigest, inventoryRequestDigest,
  isHighEntropyIdempotencyKey, parseInventoryKeyring,
} from '../../lib/inventoryIdempotency';
import { configurationCheckResponse, evaluateProviderReadiness, providerRuntimeConfiguration, publicProviderReadiness } from '../../lib/integrationReadiness';
import { recordIntegrationRun } from '../../lib/integrationRunLog';
import { isHighEntropyReviewIdempotencyKey, reviewCreationReferenceHash } from '../../lib/reputationIdempotency';
import {
  REVIEW_REQUEST_SUBJECT,
  reviewRequestContentDigest,
  reviewRequestDestinationDigest,
  reviewRequestQueueDigest,
} from '../../lib/reviewRequestDelivery';
import { enqueueComplianceTenantJob } from '../../workers/queues';

const channel = z.enum(['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'CALL', 'VIDEO']);
const uuid = z.string().uuid();
const listLimit = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
const inventoryCreationSchema = z.object({
  branchId: uuid, name: z.string().trim().min(2).max(160), category: z.string().trim().min(2).max(100),
  currentStock: z.coerce.number().int().min(0), unit: z.string().trim().min(1).max(40), reorderLevel: z.coerce.number().int().min(0),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }).optional(),
  unitCost: z.coerce.number().min(0), usagePerWeek: z.coerce.number().int().min(0), supplier: z.string().trim().min(2).max(160),
});

function inventoryDatabaseCode(error: unknown): string | undefined {
  const queue: unknown[] = [error];
  const seen = new Set<object>();
  for (let inspected = 0; inspected < 30 && queue.length; inspected += 1) {
    const candidate = queue.shift();
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) continue;
    seen.add(candidate);
    const record = candidate as Record<string, unknown>;
    for (const key of ['originalCode', 'sqlState', 'code']) {
      const value = record[key];
      if (typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value) && value !== 'P2010') return value;
    }
    for (const value of Object.values(record)) if (value && typeof value === 'object') queue.push(value);
  }
  return undefined;
}

function sendInventoryDatabaseError(reply: FastifyReply, error: unknown) {
  const code = inventoryDatabaseCode(error);
  if (code === '42501') return reply.code(403).send({ error: 'inventory_authority_rejected' });
  if (code === 'P0002') return reply.code(404).send({ error: 'inventory_not_found' });
  if (code === '40001') return reply.code(409).send({ error: 'inventory_version_conflict', message: 'Inventory changed concurrently; reload and retry.' });
  if (code === '55000') return reply.code(409).send({ error: 'inventory_state_conflict' });
  if (code === '22023' || code === '23514') return reply.code(400).send({ error: 'invalid_inventory_request' });
  if (code === '23503' || code === '23505') return reply.code(409).send({ error: 'inventory_conflict' });
  throw error;
}

function canonicalInventoryCreation(input: z.infer<typeof inventoryCreationSchema>): string {
  return JSON.stringify({
    branchId: input.branchId, name: input.name, category: input.category,
    currentStock: input.currentStock, unit: input.unit, reorderLevel: input.reorderLevel,
    expiryDate: input.expiryDate ?? null, unitCost: input.unitCost,
    usagePerWeek: input.usagePerWeek, supplier: input.supplier,
  });
}

function publicInventoryItem<T extends { writerEpoch: number }>(item: T): Omit<T, 'writerEpoch'> {
  const { writerEpoch, ...publicItem } = item;
  void writerEpoch;
  return publicItem;
}
const externalReviewEvidence = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('provider_receipt'),
    reference: z.string().trim().min(3).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
  }).strict(),
  z.object({
    kind: z.literal('https_url'),
    reference: z.string().trim().url().max(500).refine(value => {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    }, 'Evidence URL must be HTTPS and must not contain credentials'),
  }).strict(),
  z.object({
    kind: z.literal('external_reference'),
    reference: z.string().trim().min(3).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
  }).strict(),
]);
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
    key: 'whatsapp_business',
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
    key: 'twilio',
    name: 'Twilio SMS',
    category: 'Communication',
    description: 'SMS reminder and follow-up adapter placeholder.',
    supportedWorkflows: ['Appointment reminders', 'Missed-call recovery'],
    envVars: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
    providerType: 'placeholder',
  },
  {
    key: 'sendgrid',
    name: 'SendGrid / SMTP',
    category: 'Communication',
    description: 'Email delivery adapter placeholder.',
    supportedWorkflows: ['Review requests', 'Campaign emails'],
    envVars: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'],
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
    key: 'meta',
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
  return patient;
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

function reviewResponse<Row extends {
  sourceReferenceHash?: string | null;
  responseStatus?: string;
}>(row: Row) {
  const { sourceReferenceHash, ...response } = row;
  void sourceReferenceHash;
  return {
    ...response,
    needsReconciliation: response.responseStatus === 'reconciliation_required',
  };
}

function isEnvSet(name: string) {
  return typeof process.env[name] === 'string' && process.env[name]!.length > 0;
}

function integrationModeLabel(mode: 'mock' | 'sandbox' | 'live', configured: boolean) {
  if (!configured && mode === 'live') return 'Live Not Configured';
  if (!configured && mode === 'sandbox') return 'Sandbox Ready';
  if (mode === 'mock') return 'Mock Mode';
  if (mode === 'live') return 'Live Configured';
  return 'Sandbox Configured';
}

async function buildIntegrationStatuses(tenantId: string) {
  type IntegrationRow = { id: string; key: string; status: string; lastSyncAt: Date | null; updatedAt: Date };
  type PaymentConnectionRow = { id: string; providerKey: string; status: string; mode: string; lastSyncAt: Date | null; updatedAt: Date };
  type IntegrationAttestationRow = { provider: string; providerMode: string; operation: string; status: string; createdAt: Date; providerContacted: boolean; verified: boolean; configurationFingerprint: string };

  const [dbIntegrations, paymentConnections, attestations] = await Promise.all([
    db.integration.findMany({ where: { tenantId } }),
    db.paymentProviderConnection.findMany({ where: { tenantId } }),
    db.integrationVerificationAttestation.findMany({
      where: { tenantId },
      orderBy: { sequence: 'desc' },
      take: 100,
    }),
  ]) as [IntegrationRow[], PaymentConnectionRow[], IntegrationAttestationRow[]];

  return integrationCatalog.map(entry => {
    const integrationRow = dbIntegrations.find(row => row.key === entry.key);
    const paymentRow = paymentConnections.find(row => row.providerKey === entry.key);

    const missingEnvVars = entry.envVars.filter((name: string) => !isEnvSet(name));
    const runtime = providerRuntimeConfiguration(entry.key);

    const mode = runtime.mode;
    const readiness = evaluateProviderReadiness({
      provider: entry.key, selected: runtime.selected, credentialMaterial: runtime.credentialMaterial,
      tenantId, mode, implementation: entry.providerType,
      requiredCredentialCount: runtime.requiredCredentialCount,
      durableRow: integrationRow ?? paymentRow,
      latestRun: attestations.find((row: IntegrationAttestationRow) => row.provider === entry.key && row.providerMode === mode && row.operation === 'test-connection'),
      fingerprintSecret: env.INTEGRATION_FINGERPRINT_SECRET,
    });
    const configured = readiness.configured;
    const health = readiness.health === 'unverified' ? 'degraded' : readiness.health;
    const lastSyncAt = readiness.lastContactAt ?? integrationRow?.lastSyncAt?.toISOString() ?? paymentRow?.lastSyncAt?.toISOString() ?? null;
    const label = readiness.operational ? `${mode === 'live' ? 'Live' : 'Sandbox'} Operational` : integrationModeLabel(mode, configured);

    return {
      key: entry.key,
      name: entry.name,
      category: entry.category,
      description: entry.description,
      supportedWorkflows: entry.supportedWorkflows,
      mode,
      modeLabel: label,
      ...publicProviderReadiness(readiness),
      configured,
      health,
      lastSyncAt,
      missingEnvVars,
      riskLevel: !configured ? 'high' : health === 'degraded' ? 'medium' : 'low',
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
    const activeCaseStatuses = ['new', 'open', 'acknowledged', 'escalated'];
    const [cases, reviewRequests, unresolvedCount, pendingReviewRequests, averageRisk] = await Promise.all([
      db.reputationCase.findMany({
        where: { tenantId: request.auth.tenantId, branchId },
        take: query.limit,
        orderBy: [{ badReviewRisk: 'desc' }, { createdAt: 'desc' }],
        include: { branch: { select: { name: true } } },
      }),
      db.reviewRequest.findMany({
        where: { tenantId: request.auth.tenantId, branchId },
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        include: { branch: { select: { name: true } }, deliveryIntent: { select: {
          id: true, state: true, attemptCount: true, maxAttempts: true, nextAttemptAt: true,
          lastFailureCode: true, submittedAt: true, completedAt: true, deadLetteredAt: true, updatedAt: true,
        } } },
      }),
      db.reputationCase.count({ where: { tenantId: request.auth.tenantId, branchId, workflowStatus: { in: activeCaseStatuses } } }),
      db.reviewRequest.count({ where: { tenantId: request.auth.tenantId, branchId, status: { equals: 'PENDING', mode: 'insensitive' } } }),
      db.reputationCase.aggregate({
        where: { tenantId: request.auth.tenantId, branchId },
        _avg: { badReviewRisk: true, npsScore: true },
      }),
    ]);

    return {
      summary: {
        unresolvedCases: unresolvedCount,
        avgBadReviewRisk: averageRisk._avg.badReviewRisk == null ? null : Math.round(Number(averageRisk._avg.badReviewRisk)),
        avgNpsScore: averageRisk._avg.npsScore == null ? null : Math.round(Number(averageRisk._avg.npsScore)),
        pendingReviewRequests,
      },
      cases,
      reviewRequests,
      contracts: {
        caseFieldsAreStoredRecords: true,
        requestDeliveryGovernedChannels: ['sms'],
        requestDeliveryUnsupportedChannels: ['email', 'whatsapp', 'push', 'call', 'video'],
        providerSubmissionIsNotDelivery: true,
        deliveryRequiresAuthenticatedProviderCallback: true,
        externalPublicationPerformed: false,
      },
    };
  });

  app.patch('/reputation/cases/:id', { preHandler: crmWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.enum(['acknowledged', 'escalated', 'resolved']),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.reputationCase.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Reputation case not found');
      assertBranchAccess(request, existing.branchId);
      const changed = await tx.$queryRaw<Array<{ id: string | null }>>`
        SELECT app_transition_reputation_case(${request.auth.tenantId}::uuid,${request.auth.userId}::uuid,${id}::uuid,
          ${new Date(input.expectedUpdatedAt)}::timestamp,${input.status}::text,${input.reason}::text,${request.id}::text,
          ${request.ip}::text,${request.headers['user-agent'] ?? null}::text) AS id`;
      if (!changed[0]?.id) throw app.httpErrors.conflict('Reputation case changed or transition is not allowed; reload before retrying');
      return tx.reputationCase.findUniqueOrThrow({ where: { id } });
    });
  });

  app.post('/reviews/requests/:id/dispatch', { preHandler: crmWrite }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    const rawKey = Array.isArray(request.headers['idempotency-key'])
      ? request.headers['idempotency-key'][0] : request.headers['idempotency-key'];
    if (!rawKey || !isHighEntropyReviewIdempotencyKey(rawKey)) throw app.httpErrors.badRequest('A high-entropy Idempotency-Key is required');
    const queued = await runWithTenantContext(request.auth.tenantId, async tx => {
      const review = await tx.reviewRequest.findFirst({
        where: { id, tenantId: request.auth.tenantId }, include: { patient: { select: {
          id: true, branchId: true, deletedAt: true, phone: true, email: true,
        } }, deliveryIntent: true },
      });
      if (!review) throw app.httpErrors.notFound('Review request not found');
      assertBranchAccess(request, review.branchId);
      if (!review.patient) throw app.httpErrors.conflict('Review request has no active patient destination');
      const normalizedChannel = review.channel === 'SMS' ? 'sms' : null;
      if (!normalizedChannel) throw app.httpErrors.conflict('Only Twilio SMS review requests are supported until email delivery callbacks are governed');
      const destination = review.patient.phone;
      if (!destination) throw app.httpErrors.conflict('Patient destination is unavailable');
      const status = channelStatus(normalizedChannel);
      if (status.setupRequired) throw app.httpErrors.serviceUnavailable('The selected delivery provider is not configured');
      const provider = status.provider;
      if (!['twilio', 'dev_mock'].includes(provider)) throw app.httpErrors.conflict('Provider is not supported for review requests');
      const destinationHash = reviewRequestDestinationDigest(request.auth.tenantId, normalizedChannel, destination);
      const contentHash = reviewRequestContentDigest(request.auth.tenantId, REVIEW_REQUEST_SUBJECT, review.message);
      const idempotencyKey = reviewRequestQueueDigest(request.auth.tenantId, id, rawKey);
      const rows = await tx.$queryRaw<Array<{ result: { id: string; state: string; created: boolean } | null }>>`
        SELECT app_queue_review_request_delivery(${request.auth.tenantId}::uuid,${request.auth.userId}::uuid,${id}::uuid,
          ${new Date(input.expectedUpdatedAt)}::timestamp,${provider}::text,${idempotencyKey}::text,${destinationHash}::text,
          ${contentHash}::text,${input.reason}::text,${request.id}::text,${request.ip}::text,
          ${request.headers['user-agent'] ?? null}::text) AS result`;
      const authorization = rows[0]?.result;
      if (!authorization) throw app.httpErrors.conflict('Review request changed or is not dispatchable; reload before retrying');
      const persisted = await tx.reviewRequestDeliveryIntent.findFirst({ where: {
        id: authorization.id, tenantId: request.auth.tenantId,
      }, select: { id: true, state: true } });
      if (!persisted) throw app.httpErrors.conflict('Review-request delivery state is unavailable');
      return { ...persisted, replayed: !authorization.created };
    });
    if (['QUEUED', 'RETRY_PENDING'].includes(queued.state)) {
      await enqueueComplianceTenantJob('review-request-delivery-dispatch', request.auth.tenantId);
    }
    return reply.code(queued.replayed ? 200 : 202).send({
      intentId: queued.id,
      status: queued.state,
      delivered: queued.state === 'DELIVERED',
      replayed: queued.replayed,
      accepted: !queued.replayed && queued.state === 'QUEUED',
    });
  });

  app.post('/reviews/requests/delivery-intents/:id/disposition', { preHandler: crmWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      expectedUpdatedAt: z.string().datetime(),
      disposition: z.enum(['confirmed_not_sent', 'confirmed_sent', 'outcome_unknown']),
      reasonCode: z.enum(['provider_console_verified', 'carrier_support_verified', 'internal_incident_verified']),
      attested: z.literal(true),
      evidenceReference: z.string().regex(/^(provider|carrier|incident):[A-Za-z0-9_-]{8,160}$/),
    }).strict().parse(request.body);
    const rows = await runWithTenantContext(request.auth.tenantId, tx => tx.$queryRaw<Array<{ result: string }>>`
      SELECT app_dispose_review_request_dlq(${request.auth.tenantId}::uuid,${request.auth.userId}::uuid,${id}::uuid,
        ${new Date(input.expectedUpdatedAt)}::timestamp,${input.disposition}::text,${input.reasonCode}::text,
        'review-delivery-disposition-v1'::text,${input.evidenceReference}::text,${request.id}::text,${request.ip}::text,
        ${request.headers['user-agent'] ?? null}::text) AS result`);
    const result = rows[0]?.result ?? 'stale';
    if (result === 'stale') throw app.httpErrors.conflict('Delivery intent changed or is not in the dead-letter queue; reload before retrying');
    if (result === 'retry_pending') await enqueueComplianceTenantJob('review-request-delivery-dispatch', request.auth.tenantId);
    return { intentId: id, status: result === 'retry_pending' ? 'RETRY_PENDING' : 'FAILED', disposition: input.disposition };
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
    const rows = await db.review.findMany({
      where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) },
      take: query.limit,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(reviewResponse);
  });
  app.post('/reviews', { preHandler: crmWrite }, async (request, reply) => {
    const input = z.object({
      patientId: uuid.optional(), branchId: uuid.optional(), rating: z.coerce.number().int().min(1).max(5),
      text: z.string().trim().min(1).max(4000), platform: z.literal('internal').default('internal'),
      sentiment: z.enum(['positive', 'neutral', 'negative']),
    }).strict().parse(request.body);
    const requestedBranchId = scopedBranch(request, input.branchId);
    if (requestedBranchId) await requireTenantBranch(request, requestedBranchId);
    const patient = input.patientId ? await requireTenantPatient(request, input.patientId, requestedBranchId) : null;
    const branchId = requestedBranchId ?? patient?.branchId;
    if (!branchId) throw app.httpErrors.badRequest('A tenant-owned branch is required for every internal review record');
    await requireTenantBranch(request, branchId);
    const rawIdempotencyKey = Array.isArray(request.headers['idempotency-key'])
      ? request.headers['idempotency-key'][0]
      : request.headers['idempotency-key'];
    const idempotencyKey = z.string().trim().refine(isHighEntropyReviewIdempotencyKey).safeParse(rawIdempotencyKey);
    if (!idempotencyKey.success) throw app.httpErrors.badRequest('A valid Idempotency-Key header is required to create an internal review record');
    const sourceReferenceHash = reviewCreationReferenceHash(request.auth.tenantId, idempotencyKey.data);
    const isSameCreation = (row: {
      patientId: string | null; branchId: string | null; rating: number; text: string; platform: string; sentiment: string;
    }) => row.patientId === (input.patientId ?? null)
      && row.branchId === (branchId ?? null)
      && row.rating === input.rating
      && row.text === input.text
      && row.platform === input.platform
      && row.sentiment === input.sentiment;
    const existing = await db.review.findFirst({
      where: { tenantId: request.auth.tenantId, platform: input.platform, sourceReferenceHash },
    });
    if (existing) {
      if (!isSameCreation(existing)) throw app.httpErrors.conflict('Idempotency-Key was already used for a different review record');
      return reply.code(200).send({ ...reviewResponse(existing), idempotentReplay: true });
    }
    try {
      const row = await runWithTenantContext(request.auth.tenantId, async tx => {
        const created = await tx.review.create({ data: {
          tenantId: request.auth.tenantId, ...input, branchId, sourceReferenceHash,
        } });
        await tx.auditEvent.create({ data: {
          tenantId: request.auth.tenantId,
          actorUserId: request.auth.userId,
          action: 'review.created',
          resource: 'review',
          resourceId: created.id,
          requestId: request.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
          metadata: { platform: input.platform, branchId: branchId ?? null },
        } });
        return created;
      });
      return reply.code(201).send({ ...reviewResponse(row), idempotentReplay: false });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const winner = await db.review.findFirst({
        where: { tenantId: request.auth.tenantId, platform: input.platform, sourceReferenceHash },
      });
      if (!winner || !isSameCreation(winner)) throw app.httpErrors.conflict('Idempotency-Key was already used for a different review record');
      return reply.code(200).send({ ...reviewResponse(winner), idempotentReplay: true });
    }
  });
  app.patch('/reviews/:id/respond', { preHandler: crmWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.discriminatedUnion('action', [
      z.object({
        action: z.literal('save_draft'),
        response: z.string().trim().min(1).max(4000),
        expectedUpdatedAt: z.string().datetime({ offset: true }),
        reason: z.string().trim().min(3).max(500),
      }).strict(),
      z.object({
        action: z.literal('record_external_response'),
        response: z.string().trim().min(1).max(4000),
        expectedUpdatedAt: z.string().datetime({ offset: true }),
        reason: z.string().trim().min(3).max(500),
        evidence: externalReviewEvidence,
        attestation: z.literal(true),
      }).strict(),
    ]).parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.review.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Review not found');
      if (!existing.branchId) {
        if (request.auth.branchId) throw app.httpErrors.forbidden('A branch-scoped account cannot mutate an unbound legacy review');
      } else {
        assertBranchAccess(request, existing.branchId);
      }
      if (existing.responseStatus === 'external_response_attested') {
        throw app.httpErrors.conflict('Response evidence is terminal and cannot be changed');
      }
      const externalAttestation = input.action === 'record_external_response';
      if (externalAttestation && existing.platform.trim().toLowerCase() === 'internal') {
        throw app.httpErrors.badRequest('Internal review records cannot attest an external provider response');
      }
      const evidenceReference = externalAttestation
        ? `${input.evidence.kind}:${input.evidence.reference}`
        : null;
      const changed = await tx.$queryRaw<Array<{ reviewId: string | null }>>`
        SELECT app_record_review_response(
          ${request.auth.tenantId}::uuid,
          ${request.auth.userId}::uuid,
          ${id}::uuid,
          ${new Date(input.expectedUpdatedAt)}::timestamp(3),
          ${input.action},
          ${input.response},
          ${input.reason},
          ${evidenceReference},
          ${externalAttestation},
          ${request.id},
          ${request.ip},
          ${request.headers['user-agent'] ?? null}
        ) AS "reviewId"
      `;
      if (!changed[0]?.reviewId) throw app.httpErrors.conflict('Review changed or became terminal; reload before retrying');
      const review = await tx.review.findUniqueOrThrow({ where: { id } });
      return {
        review: reviewResponse(review),
        externalPublicationPerformed: false,
        externalPublicationAttested: externalAttestation,
        providerVerificationPerformed: false,
      };
    });
  });

  app.patch('/reviews/:id/reconcile', { preHandler: crmWrite }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      resolution: z.enum(['restore_as_draft', 'mark_unresponded']),
      expectedUpdatedAt: z.string().datetime({ offset: true }),
      reason: z.string().trim().min(3).max(500),
    }).strict().parse(request.body);
    return runWithTenantContext(request.auth.tenantId, async tx => {
      const existing = await tx.review.findFirst({ where: { id, tenantId: request.auth.tenantId } });
      if (!existing) throw app.httpErrors.notFound('Review not found');
      if (!existing.branchId) {
        if (request.auth.branchId) throw app.httpErrors.forbidden('A branch-scoped account cannot reconcile an unbound legacy review');
      } else {
        assertBranchAccess(request, existing.branchId);
      }
      if (existing.responseStatus !== 'reconciliation_required') {
        throw app.httpErrors.conflict('Only fail-closed legacy response records can be reconciled');
      }
      const changed = await tx.$queryRaw<Array<{ reviewId: string | null }>>`
        SELECT app_reconcile_review_response(
          ${request.auth.tenantId}::uuid,
          ${request.auth.userId}::uuid,
          ${id}::uuid,
          ${new Date(input.expectedUpdatedAt)}::timestamp(3),
          ${input.resolution},
          ${input.reason},
          ${request.id},
          ${request.ip},
          ${request.headers['user-agent'] ?? null}
        ) AS "reviewId"
      `;
      if (!changed[0]?.reviewId) throw app.httpErrors.conflict('Review changed or was already reconciled; reload before retrying');
      return {
        review: reviewResponse(await tx.review.findUniqueOrThrow({ where: { id } })),
        reconciliationTaskStatus: 'closed',
        externalPublicationPerformed: false,
        providerVerificationPerformed: false,
      };
    });
  });

  app.get('/inventory', { preHandler: inventoryRead }, async request => {
    const query = listLimit.extend({ branchId: uuid.optional() }).parse(request.query);
    const rows = await db.inventoryItem.findMany({ where: { tenantId: request.auth.tenantId, branchId: scopedBranch(request, query.branchId) }, take: query.limit, orderBy: { name: 'asc' } });
    return rows.map(publicInventoryItem);
  });
  app.post('/inventory/:id/legacy-receipt', { preHandler: inventoryManage }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z.object({
      originalCreation: inventoryCreationSchema,
      confirmation: z.literal('BIND_REVIEWED_LEGACY_ITEM_TO_THIS_KEY'),
      stockHistoryReviewed: z.literal(true),
      evidenceReference: z.string().regex(/^[A-Za-z0-9._:-]{8,80}$/),
    }).parse(request.body);
    await requireTenantBranch(request, body.originalCreation.branchId);
    const rawKey = Array.isArray(request.headers['idempotency-key']) ? request.headers['idempotency-key'][0] : request.headers['idempotency-key'];
    if (typeof rawKey !== 'string' || !isHighEntropyIdempotencyKey(rawKey)) {
      return reply.code(400).send({ error: 'inventory_idempotency_key_required' });
    }
    const ring = parseInventoryKeyring(env.INVENTORY_IDEMPOTENCY_KEYRING, env.INVENTORY_IDEMPOTENCY_ACTIVE_VERSION);
    if (ring.length === 0) return reply.code(503).send({ error: 'inventory_idempotency_not_configured' });
    const item = await db.inventoryItem.findFirst({ where: {
      id, tenantId: request.auth.tenantId, branchId: body.originalCreation.branchId,
    } });
    if (!item) throw app.httpErrors.notFound('Inventory item not found');
    const active = ring[0]!;
    const canonical = canonicalInventoryCreation(body.originalCreation);
    try {
      await db.$queryRaw`
        SELECT app_bind_legacy_inventory_receipt(
          ${request.auth.tenantId}::uuid, ${item.branchId}::uuid, ${item.id}::uuid,
          ${body.originalCreation.name}, ${body.originalCreation.category}, ${body.originalCreation.unit},
          ${body.originalCreation.reorderLevel}, ${body.originalCreation.expiryDate ?? null}::date,
          ${body.originalCreation.unitCost}::numeric, ${body.originalCreation.usagePerWeek}, ${body.originalCreation.supplier},
          ${active.version}, ${inventoryKeyDigest(active, request.auth.tenantId, item.branchId, rawKey)},
          ${inventoryRequestDigest(active, request.auth.tenantId, item.branchId, canonical)},
          ${body.stockHistoryReviewed}, ${inventoryEvidenceDigest(active, request.auth.tenantId, item.branchId, body.evidenceReference)}, ${body.confirmation}
        )
      `;
    } catch (error) {
      if (inventoryDatabaseCode(error) === '23505') return reply.code(409).send({ error: 'inventory_legacy_binding_conflict' });
      return sendInventoryDatabaseError(reply, error);
    }
    return reply.code(201).send({ itemId: item.id, state: 'legacy_receipt_bound' });
  });

  app.post('/inventory/cutover/activate', { preHandler: inventoryManage }, async (request, reply) => {
    const body = z.object({
      branchId: uuid,
      confirmation: z.literal('OLD_WRITERS_DRAINED_AND_LEGACY_RETRIES_REQUIRE_EXPLICIT_BINDING'),
    }).parse(request.body);
    await requireTenantBranch(request, body.branchId);
    let rows: Array<{ reconciledRows: number }>;
    try {
      rows = await db.$queryRaw<Array<{ reconciledRows: number }>>`
        SELECT app_activate_inventory_epoch2(${request.auth.tenantId}::uuid, ${body.branchId}::uuid, ${body.confirmation}) AS "reconciledRows"
      `;
    } catch (error) {
      return sendInventoryDatabaseError(reply, error);
    }
    const result = { activated: true, reconciledRows: rows[0]?.reconciledRows ?? 0, state: 'active_with_legacy_ambiguity' };
    return reply.send(result);
  });

  // Inventory creation preserves the former OWNER/ADMIN/MANAGER gate; stock
  // updates preserve the former FRONT_DESK operational membership separately.
  app.post('/inventory', { preHandler: inventoryManage }, async (request, reply) => {
    const input = inventoryCreationSchema.parse(request.body);
    await requireTenantBranch(request, input.branchId);
    const rawIdempotencyKey = Array.isArray(request.headers['idempotency-key'])
      ? request.headers['idempotency-key'][0]
      : request.headers['idempotency-key'];
    if (typeof rawIdempotencyKey !== 'string' || !isHighEntropyIdempotencyKey(rawIdempotencyKey)) {
      return reply.code(400).send({ error: 'inventory_idempotency_key_required', message: 'Idempotency-Key must be a UUIDv4 or canonical unpadded base64url encoding of exactly 32 random bytes.' });
    }
    const ring = parseInventoryKeyring(env.INVENTORY_IDEMPOTENCY_KEYRING, env.INVENTORY_IDEMPOTENCY_ACTIVE_VERSION);
    if (ring.length === 0) return reply.code(503).send({ error: 'inventory_idempotency_not_configured' });
    const canonicalRequest = canonicalInventoryCreation(input);
    const digestCandidates = ring.map(key => ({
      key,
      keyDigest: inventoryKeyDigest(key, request.auth.tenantId, input.branchId, rawIdempotencyKey),
    }));
    const findReceipt = () => db.inventoryCreationReceipt.findFirst({
      where: {
        tenantId: request.auth.tenantId, branchId: input.branchId,
        keyDigest: { in: digestCandidates.map(candidate => candidate.keyDigest) },
      },
      include: { inventoryItem: true },
    });
    const replay = async (): Promise<boolean> => {
      const receipt = await findReceipt();
      if (!receipt) return false;
      const key = ring.find(candidate => candidate.version === receipt.keyVersion);
      if (!key || !digestMatches(receipt.requestDigest, inventoryRequestDigest(key, request.auth.tenantId, input.branchId, canonicalRequest))) {
        reply.code(409).send({ error: 'inventory_idempotency_conflict', message: 'This idempotency key is already bound to a different creation request.' });
        return true;
      }
      reply.code(200).send(publicInventoryItem(receipt.inventoryItem));
      return true;
    };
    if (await replay()) return reply;
    const cutover = await db.inventoryCutoverState.findUnique({
      where: { tenantId_branchId: { tenantId: request.auth.tenantId, branchId: input.branchId } },
    });
    if (cutover?.state === 'RECONCILIATION_REQUIRED') {
      return reply.code(409).send({
        error: 'inventory_cutover_reconciliation_required',
        message: 'Legacy inventory retry ambiguity is quarantined. Bind known legacy retries, drain old writers, then run the explicit activation step.',
      });
    }
    const explicitIntent = Array.isArray(request.headers['x-inventory-intent']) ? request.headers['x-inventory-intent'][0] : request.headers['x-inventory-intent'];
    if (cutover?.legacyAmbiguity && explicitIntent !== 'new') {
      return reply.code(409).send({
        error: 'inventory_explicit_new_intent_required',
        message: 'This branch crossed an unkeyed legacy epoch. Unrecognized keys require X-Inventory-Intent: new so a legacy retry cannot silently duplicate stock.',
      });
    }

    const active = digestCandidates[0]!;
    let row;
    try {
      const created = await db.$queryRaw<Array<{ id: string }>>`
        SELECT app_create_inventory_epoch2(
          ${request.auth.tenantId}::uuid, ${input.branchId}::uuid, ${input.name}, ${input.category},
          ${input.currentStock}, ${input.unit}, ${input.reorderLevel}, ${input.expiryDate ?? null}::date,
          ${input.unitCost}::numeric, ${input.usagePerWeek}, ${input.supplier}, ${active.key.version},
          ${active.keyDigest}, ${inventoryRequestDigest(active.key, request.auth.tenantId, input.branchId, canonicalRequest)},
          ${explicitIntent === 'new'}
        ) AS id
      `;
      row = await db.inventoryItem.findUniqueOrThrow({ where: { id: created[0]!.id } });
    } catch (error) {
      if (inventoryDatabaseCode(error) === '23505') {
        if (await replay()) return reply;
        return reply.code(409).send({ error: 'inventory_idempotency_conflict' });
      }
      return sendInventoryDatabaseError(reply, error);
    }
    return reply.code(201).send(publicInventoryItem(row));
  });
  app.patch('/inventory/:id', { preHandler: inventoryWrite }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    // Either set an absolute stock level or add a restock amount.
    const input = z.object({
      currentStock: z.coerce.number().int().min(0).optional(),
      restockBy: z.coerce.number().int().min(1).optional(),
      reorderLevel: z.coerce.number().int().min(0).optional(),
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
    const existing = await db.inventoryItem.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Inventory item not found');
    assertBranchAccess(request, existing.branchId);
    try {
      await db.$queryRaw`
        SELECT app_update_inventory_stock(
          ${request.auth.tenantId}::uuid, ${existing.branchId}::uuid, ${existing.id}::uuid, ${existing.version},
          ${input.currentStock ?? null}::integer, ${input.restockBy ?? null}::integer, ${input.reorderLevel ?? null}::integer
        )
      `;
    } catch (error) {
      return sendInventoryDatabaseError(reply, error);
    }
    const row = await db.inventoryItem.findUniqueOrThrow({ where: { id } });
    return publicInventoryItem(row);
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
    return db.integration.findMany({
      where: { tenantId: request.auth.tenantId }, orderBy: { name: 'asc' },
      select: { id: true, key: true, name: true, category: true, status: true, lastSyncAt: true, createdAt: true, updatedAt: true },
    });
  });
  app.patch('/integrations/:id', { preHandler: integrationsManage }, async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const input = z.object({
      status: z.enum(['CONNECTED', 'DISCONNECTED', 'ERROR', 'COMING_SOON']),
    }).parse(request.body);
    const existing = await db.integration.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!existing) throw app.httpErrors.notFound('Integration not found');
    const row = await db.integration.update({
      where: { id },
      data: { status: input.status, lastSyncAt: input.status === 'CONNECTED' ? new Date() : existing.lastSyncAt },
    });
    await audit(request, { action: 'integration.statusChanged', resource: 'integration', resourceId: id, metadata: { status: input.status } });
    return row;
  });

  app.get('/integrations/status', { preHandler: integrationsRead }, async request => {
    return buildIntegrationStatuses(request.auth.tenantId);
  });

  app.post('/integrations/:provider/test', { preHandler: integrationsManage }, async (request, reply) => {
    const { provider } = z.object({ provider: z.string().trim().min(1).max(80) }).parse(request.params);
    const statuses = await buildIntegrationStatuses(request.auth.tenantId);
    const selected = statuses.find(entry => entry.key === provider);
    if (!selected) throw app.httpErrors.notFound('Integration provider not found');

    await recordIntegrationRun(db, {
        tenantId: request.auth.tenantId,
        branchId: request.auth.branchId,
        provider: selected.key,
        providerMode: selected.mode,
        operation: 'configuration-check',
        status: selected.configured ? 'configured' : 'not_configured',
        request: {
          provider: selected.key,
          category: selected.category,
        },
        response: {
          mode: selected.modeLabel,
          health: selected.health,
          configured: selected.configured,
          providerContacted: false,
          verified: false,
        },
        errorCode: selected.configured ? null : 'PROVIDER_NOT_CONFIGURED',
        configurationFingerprint: null,
    });

    await audit(request, {
      action: 'integration.configurationChecked',
      resource: 'integration',
      resourceId: selected.integrationId ?? selected.providerConnectionId ?? selected.key,
      metadata: { provider: selected.key, configured: selected.configured, mode: selected.mode },
    });

    return reply.send({
      ...configurationCheckResponse(selected),
      providerKey: selected.key,
      providerName: selected.name,
      category: selected.category,
      mode: selected.mode,
      modeLabel: selected.modeLabel,
      health: selected.health,
      message: selected.configured ? 'Configuration checked; this endpoint did not contact the provider.' : 'Provider is not configured yet.',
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
