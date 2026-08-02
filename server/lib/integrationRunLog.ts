import { createHmac } from 'node:crypto';
import type { Prisma, PrismaClient } from '../generated/prisma/client';

const SUMMARY_KEYS = new Set([
  'schemaVersion', 'provider', 'category', 'eventType', 'type',
  'status', 'mode', 'health', 'configured', 'verified',
  'providerContacted', 'networkProbe', 'patientTransaction', 'delivered', 'attempt', 'channel',
  'campaignType', 'model', 'quarantined', 'settlementDisposition', 'reasonCode', 'resultCode',
]);

export type IntegrationSummary = Readonly<Record<string, string | number | boolean | null>>;
const PROVIDERS = new Set(['stripe','internal-workflow','stedi','mock','availity','pverify','optum','square','authorize_net','clover','paypal','twilio','twilio_sms','retell','openai','ollama','claude','whatsapp','whatsapp-business','whatsapp_business','sendgrid','sendgrid_smtp','google_business_profile','meta','facebook_meta']);
const MODES = new Set(['mock','sandbox','live','unconfigured','manual']);
const OPERATIONS = new Set(['campaign.ai_draft','checkout.session.expire','configuration-check','connection.test','eligibility.check','payment.link','payment.request','payment.success.workflow_fanout','refund.create','test-connection','test-payment-link','webhook.dispute','webhook.late_settlement','webhook.payment','webhook.refund','webhook.refund_lifecycle']);
const STATUSES = new Set(['success','error','failed','pending','not_configured','configured','simulated','blocked_non_mutating','reconciliation_required','superseded']);
const BOOLEAN_EVIDENCE_KEYS = new Set(['configured','verified','providerContacted','networkProbe','patientTransaction','delivered','quarantined']);
const STRING_EVIDENCE_KEYS = new Set(['provider','category','eventType','type','status','mode','health','channel','campaignType','model','settlementDisposition','reasonCode','resultCode']);

function controlledCode(value: unknown, allowed: Set<string>, fallback: string): string {
  return typeof value === 'string' && allowed.has(value) ? value : fallback;
}

function controlledEvidenceString(key: string, value: string): string {
  if (key === 'status') return controlledCode(value, STATUSES, 'unknown');
  if (key === 'mode') return controlledCode(value, MODES, 'unknown');
  if (key === 'health') return controlledCode(value, new Set(['healthy','degraded','unverified','not_configured','disconnected']), 'unknown');
  if (key === 'channel') return controlledCode(value, new Set(['SMS','EMAIL','WHATSAPP','CALL','PUSH','VIDEO','sms','email','whatsapp']), 'unknown');
  if (key === 'settlementDisposition') return controlledCode(value, new Set(['exact','partial','overpayment','quarantined']), 'unknown');
  if (key === 'eventType' || key === 'type') return /^(payment_intent|checkout\.session|charge|refund|customer|invoice)\.[a-z_]{2,60}$/.test(value) ? value : 'unknown';
  if (key === 'reasonCode' || key === 'resultCode') return /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : 'unknown';
  return 'REDACTED';
}

export function integrationCorrelationDigest(secret: string, tenantId: string, operation: string, opaqueReference: string): string {
  return `v1:${createHmac('sha256', secret)
    .update('carecommand.integration.correlation.v1\0').update(tenantId).update('\0')
    .update(operation).update('\0').update(opaqueReference).digest('hex')}`;
}

export function minimizeIntegrationSummary(value: unknown): Prisma.InputJsonObject | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const output: Record<string, Prisma.InputJsonValue | null> = { schemaVersion: 1 };
  for (const [key, raw] of Object.entries(value)) {
    if (!SUMMARY_KEYS.has(key) || key === 'schemaVersion') continue;
    if (STRING_EVIDENCE_KEYS.has(key) && typeof raw === 'string') output[key] = controlledEvidenceString(key, raw);
    else if (key === 'attempt' && typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 1000) output[key] = raw;
    else if (BOOLEAN_EVIDENCE_KEYS.has(key) && typeof raw === 'boolean') output[key] = raw;
  }
  return output as Prisma.InputJsonObject;
}

export function normalizeIntegrationErrorCode(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const code = value.trim();
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'INTEGRATION_ERROR';
}

type IntegrationRunWriter = Pick<PrismaClient, 'integrationRunLog'> | Prisma.TransactionClient;

export async function recordIntegrationRun(writer: IntegrationRunWriter, input: {
  tenantId: string;
  branchId?: string | null;
  provider: string;
  providerMode: string;
  operation: string;
  status: string;
  request?: IntegrationSummary;
  response?: IntegrationSummary;
  errorCode?: string | null;
  configurationFingerprint?: string | null;
  correlationDigest?: string | null;
}) {
  return writer.integrationRunLog.create({ data: {
    tenantId: input.tenantId,
    branchId: input.branchId ?? undefined,
    provider: controlledCode(input.provider, PROVIDERS, 'redacted'),
    providerMode: controlledCode(input.providerMode, MODES, 'unconfigured'),
    operation: controlledCode(input.operation, OPERATIONS, 'configuration-check'),
    status: controlledCode(input.status, STATUSES, 'error'),
    requestSummary: minimizeIntegrationSummary(input.request),
    responseSummary: minimizeIntegrationSummary(input.response),
    errorMessage: normalizeIntegrationErrorCode(input.errorCode),
    configurationFingerprint: input.configurationFingerprint ?? undefined,
    correlationDigest: input.correlationDigest ?? undefined,
  } });
}

function sanitizeMutationData(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const source = data as Record<string, unknown>;
  return {
    ...source,
    ...(source.provider === undefined ? {} : { provider: controlledCode(source.provider, PROVIDERS, 'redacted') }),
    ...(source.providerMode === undefined ? {} : { providerMode: controlledCode(source.providerMode, MODES, 'unconfigured') }),
    ...(source.operation === undefined ? {} : { operation: controlledCode(source.operation, OPERATIONS, 'configuration-check') }),
    ...(source.status === undefined ? {} : { status: controlledCode(source.status, STATUSES, 'error') }),
    requestSummary: minimizeIntegrationSummary(source.requestSummary),
    responseSummary: minimizeIntegrationSummary(source.responseSummary),
    errorMessage: normalizeIntegrationErrorCode(source.errorMessage),
  };
}

/** Typed delegate seam used by every runtime writer; PostgreSQL independently
 * applies the same minimization for defense in depth. */
export function integrationRunLogWriter(writer: IntegrationRunWriter): Pick<Prisma.TransactionClient['integrationRunLog'], 'create' | 'updateMany'> {
  const delegate = writer.integrationRunLog;
  return new Proxy(delegate, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (property === 'create' && typeof method === 'function') {
        return (args: Record<string, unknown>) => Reflect.apply(method, target, [{ ...args, data: sanitizeMutationData(args.data) }]);
      }
      if (property === 'updateMany' && typeof method === 'function') {
        return (args: Record<string, unknown>) => Reflect.apply(method, target, [{ ...args, data: sanitizeMutationData(args.data) }]);
      }
      return typeof method === 'function' ? method.bind(target) : method;
    },
  }) as Pick<Prisma.TransactionClient['integrationRunLog'], 'create' | 'updateMany'>;
}

export function serializeIntegrationRun(run: {
  id: string; provider: string; providerMode: string; operation: string; status: string;
  requestSummary: unknown; responseSummary: unknown; errorMessage: string | null; createdAt: Date;
}) {
  return {
    id: run.id,
    provider: controlledCode(run.provider, PROVIDERS, 'redacted'),
    providerMode: controlledCode(run.providerMode, MODES, 'unconfigured'),
    operation: controlledCode(run.operation, OPERATIONS, 'configuration-check'),
    status: controlledCode(run.status, STATUSES, 'error'),
    errorCode: normalizeIntegrationErrorCode(run.errorMessage),
    createdAt: run.createdAt.toISOString(),
  };
}
