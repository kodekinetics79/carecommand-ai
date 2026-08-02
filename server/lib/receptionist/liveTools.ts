import { db } from '../db';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client';
import { toE164, isValidE164 } from '../campaigns';
import { getOpenSlots, parseSlot, speakTime, SLOT_MIN } from './availability';
import { clinicLocalDateRange, computeProviderSlots, findSlotConflict, formatClinicInstant, getLockedSchedulingPolicy, getSchedulingPolicy, isDoubleBookConflictError, resolveSchedulingService, unmetPreVisitRequirements, validateIanaTimezone } from '../scheduling';
import { cancelAppointmentWithFinancialFence, evaluateDepositForAppointment } from '../deposits';
import {
  bookAppointmentToolFingerprint,
  fingerprintJson,
  MAX_INTAKE_FIELDS,
  normalizeBookAppointmentToolContract,
  type IntakeContractSnapshot,
} from '../../modules/receptionist/intakeContract';
import {
  disclosureEvidenceHash,
  recordRecordingConsent,
  renderRecordingDisclosure,
} from './privacyLifecycle';
import { restrictCallToBasicAttributes } from '../retell';
import { CONFIRMATION_OUTBOX_SOURCE, processAppointmentConfirmations } from './confirmationOutbox';
import { recordActiveDncRequestTx } from './dncFence';
import { acquireReceptionistCallLifecycleLock } from './callLifecycleLock';
import { lockActivePatient } from '../patientLifecycle';
import { findPatientIdentityCollision, lockPatientIdentities } from '../patientIdentity';
import { env } from '../../config/env';

// Real-time tools the AI receptionist invokes DURING a call (Retell custom
// functions). Each returns a JSON result with a `message` the agent can speak.
// Tenant-scoped, audited, idempotent. No PHI is logged.
//
// Caller input is UNTRUSTED: a caller (or an attacker who guessed a clinic id)
// controls every arg. So every free-text field that is persisted or interpolated
// into an SMS is length-capped and stripped of control chars / URLs, phones are
// coerced/validated to E.164, and the confirmation SMS is bound to the VERIFIED
// call number (never an arbitrary args phone). Bookings run inside a slot-scoped
// advisory-locked transaction so two concurrent callers can never take one slot.

export interface TrustedBookingContext {
  callLogId: string;
  campaignId: string;
  clinicId: string;
  locationId: string | null;
  branchId: string | null;
  branchTimezone: string | null;
  observedPhone: string | null;
  providerAgentId: string;
  providerAgentVersion: number;
  intakeSnapshot: IntakeContractSnapshot;
}

export interface ToolContext {
  tenantId: string;
  callId: string | null;
  callerPhone?: string | null;
  trustedBooking?: TrustedBookingContext;
}

// Bounded caps for caller-supplied free text.
const MAX_NAME = 80;
const MAX_SHORT = 40;
const MAX_MESSAGE = 500;
const MAX_IDENTITY_ATTEMPTS = 3;
const IDENTITY_LOCK_MINUTES = 15;
const CHANGE_CONFIRMATION_TTL_MS = 5 * 60_000;
const BOOKING_SLOT_TOKEN_TTL_MS = 5 * 60_000;
const BOOKING_TRANSACTION_TIMEOUT_MS = 10_000;
const BOOKING_STATEMENT_TIMEOUT_MS = 7_000;
const MAX_BOOKING_PROVIDER_OPTIONS = 20;
const RECEPTIONIST_CALL_LEASE_MS = 4 * 60 * 60_000;
const MAX_CANONICAL_ANSWER_BYTES = 16 * 1024;
const MAX_BOOKING_SCHEMA_PROPERTIES = 57;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VOICE_MUTABLE_STATUSES = ['CONFIRMED', 'RISKY', 'WAITLIST'] as const;

function isBookingContentionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: string; meta?: { code?: string }; message?: string };
  const databaseCode = candidate.meta?.code ?? candidate.code;
  return ['55P03', '40P01', '40001', '57014', 'P2028'].includes(databaseCode ?? '')
    || /lock timeout|deadlock detected|serialization failure|transaction.*(?:closed|timeout)|statement timeout/i.test(candidate.message ?? '');
}

async function boundBookingTransaction(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT set_config('statement_timeout', ${`${BOOKING_STATEMENT_TIMEOUT_MS}ms`}, true)`;
}

function str(v: unknown, max = MAX_SHORT): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length ? s.slice(0, max) : null;
}

// Strip control characters + URLs, collapse whitespace, cap length. Applied to
// any caller-supplied text persisted or interpolated into an SMS body (defense
// against SMS-injection and smuggled links via the live agent tools).
function sanitizeText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  // Drop control characters (0x00-0x1F and 0x7F) without a control-char regex.
  let stripped = '';
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 0;
    stripped += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  const cleaned = stripped
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')       // URLs
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

// Coerce a caller-provided phone to E.164; null when it is not a valid number.
function validPhone(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const e164 = toE164(v);
  return isValidE164(e164) ? e164 : null;
}

async function auditLive(
  tenantId: string,
  action: string,
  resourceId: string | null,
  metadata: Record<string, unknown>,
  client: typeof db | Prisma.TransactionClient = db,
) {
  await client.auditEvent.create({ data: { tenantId, actorUserId: null, action, resource: 'receptionistLiveAgent', resourceId: resourceId ?? undefined, userAgent: 'retell-webhook', metadata: metadata as Prisma.InputJsonValue } });
}
async function resolveBranch(tenantId: string): Promise<{ id: string; timezone: string } | null> {
  const branches = await db.branch.findMany({ where: { tenantId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true, timezone: true }, take: 2 });
  return branches.length === 1 ? branches[0] : null;
}

type BookingProvider = {
  id: string;
  specialty: string;
  user: { displayName: string };
  branch: { name: string; location: string };
};

type BookingProviderOption = {
  provider_id: string;
  provider_name: string;
  specialty: string;
  display_label: string;
};

type BookingSlotEvidence = {
  version: 1;
  tenantId: string;
  callLogId: string;
  campaignId: string;
  locationId: string;
  branchId: string;
  providerProfileId: string;
  serviceCatalogItemId: string | null;
  service: string;
  durationMin: number;
  date: string;
  time: string;
  timezone: string;
  intakeToolFingerprint: string;
  providerAgentId: string;
  providerAgentVersion: number;
  expiresAt: string;
};

type BookingSlotEnvelope = {
  evidence: BookingSlotEvidence;
  mac: string;
};

function providerOption(provider: BookingProvider): BookingProviderOption {
  const providerName = provider.user.displayName.trim();
  const specialty = provider.specialty.trim();
  return {
    provider_id: provider.id,
    provider_name: providerName,
    specialty,
    display_label: specialty ? `${providerName} — ${specialty}` : providerName,
  };
}

function providerCollision(providers: BookingProvider[]): boolean {
  const labels = providers.map(provider => `${provider.user.displayName.trim()}\u0000${provider.specialty.trim()}`.toLocaleLowerCase('en-US'));
  return new Set(labels).size !== labels.length;
}

async function activeBookingProviders(
  tenantId: string,
  branchId: string,
  client: typeof db | Prisma.TransactionClient = db,
): Promise<{ providers: BookingProvider[]; overflow: boolean; indistinguishable: boolean }> {
  const providers = await client.providerProfile.findMany({
    where: { tenantId, branchId, user: { active: true } },
    select: {
      id: true,
      specialty: true,
      user: { select: { displayName: true } },
      branch: { select: { name: true, location: true } },
    },
    orderBy: [{ user: { displayName: 'asc' } }, { specialty: 'asc' }, { id: 'asc' }],
    take: MAX_BOOKING_PROVIDER_OPTIONS + 1,
  });
  return {
    providers: providers.slice(0, MAX_BOOKING_PROVIDER_OPTIONS),
    overflow: providers.length > MAX_BOOKING_PROVIDER_OPTIONS,
    indistinguishable: providerCollision(providers),
  };
}

function bookingSlotMac(token: string, evidence: BookingSlotEvidence): string {
  const secret = env.RECEPTIONIST_BOOKING_TOKEN_SECRET ?? env.JWT_REFRESH_SECRET;
  return createHmac('sha256', secret)
    .update('carecommand:receptionist:booking-slot:v1\0')
    .update(token)
    .update('\0')
    .update(fingerprintJson(evidence))
    .digest('hex');
}

function validBookingSlotMac(token: string, evidence: BookingSlotEvidence, mac: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(mac)) return false;
  const actual = Buffer.from(mac, 'hex');
  const expected = Buffer.from(bookingSlotMac(token, evidence), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseBookingSlotEvidence(value: string | null, token: string): BookingSlotEvidence | null {
  if (!value) return null;
  try {
    const envelope = JSON.parse(value) as Partial<BookingSlotEnvelope>;
    if (!envelope.evidence || typeof envelope.evidence !== 'object' || Array.isArray(envelope.evidence)
      || typeof envelope.mac !== 'string') return null;
    const parsed = envelope.evidence as Partial<BookingSlotEvidence>;
    if (parsed.version !== 1 || !parsed.tenantId || !parsed.callLogId || !parsed.campaignId || !parsed.locationId
      || !parsed.branchId || !parsed.providerProfileId
      || (parsed.serviceCatalogItemId !== null && typeof parsed.serviceCatalogItemId !== 'string') || !parsed.service
      || !Number.isSafeInteger(parsed.durationMin) || !parsed.date || !parsed.time || !parsed.timezone
      || !parsed.intakeToolFingerprint || !parsed.providerAgentId || !Number.isSafeInteger(parsed.providerAgentVersion)
      || !parsed.expiresAt) return null;
    const evidence = parsed as BookingSlotEvidence;
    return validBookingSlotMac(token, evidence, envelope.mac) ? evidence : null;
  } catch {
    return null;
  }
}

async function patientsByCanonicalPhone(
  tenantId: string,
  phone: string,
  client: typeof db | Prisma.TransactionClient = db,
): Promise<Array<{ id: string; dateOfBirth: Date | null }>> {
  return client.$queryRaw<Array<{ id: string; dateOfBirth: Date | null }>>`
    SELECT id, "dateOfBirth"
    FROM "Patient"
    WHERE "tenantId" = ${tenantId}::uuid
      AND "deletedAt" IS NULL
      AND "phone" IS NOT NULL
      AND CASE
        WHEN "phone" LIKE '+%' THEN '+' || regexp_replace("phone", '[^0-9]', '', 'g')
        WHEN length(regexp_replace("phone", '[^0-9]', '', 'g')) = 10 THEN '+1' || regexp_replace("phone", '[^0-9]', '', 'g')
        ELSE '+' || regexp_replace("phone", '[^0-9]', '', 'g')
      END = ${phone}
    ORDER BY id
    LIMIT 2
  `;
}
function speakList(times: string[]): string {
  const labels = times.map(speakTime);
  if (labels.length <= 2) return labels.join(' or ');
  return `${labels.slice(0, -1).join(', ')}, or ${labels.slice(-1)}`;
}

type ContractValidation =
  | { ok: true; answers: Prisma.InputJsonObject }
  | { ok: false; answers: Prisma.InputJsonObject | null; issues: string[] };

function jsonScalarEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function stringFormatValid(format: unknown, value: string): boolean {
  if (format === undefined) return true;
  if (format === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (format === 'date') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;
    const probe = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return probe.toISOString().slice(0, 10) === value;
  }
  if (format === 'time') return /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value);
  if (format === 'date-time') return !Number.isNaN(new Date(value).getTime());
  return false;
}

const COMPILER_OWNED_BOOKING_PATTERNS = new Set([
  '^\\+[1-9]\\d{7,14}$',
  '^\\d{4}-\\d{2}-\\d{2}$',
  '^(?:[01]\\d|2[0-3]):[0-5]\\d$',
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
]);

function validateContractProperty(key: string, value: unknown, schemaValue: unknown): string[] {
  if (!schemaValue || typeof schemaValue !== 'object' || Array.isArray(schemaValue)) return [`${key}:invalid_schema`];
  const schema = schemaValue as Record<string, unknown>;
  const issues: string[] = [];
  const allowedKeywords = new Set(['type', 'description', 'minLength', 'maxLength', 'pattern', 'readOnly', 'format', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);
  if (Object.keys(schema).some(keyword => !allowedKeywords.has(keyword))) issues.push(`${key}:unsupported_schema_keyword`);
  const type = schema.type;
  const typeMatches = type === 'string' ? typeof value === 'string'
    : type === 'boolean' ? typeof value === 'boolean'
      : type === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value)
        : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
          : type === 'null' ? value === null
            : false;
  if (!typeMatches) return [`${key}:wrong_type`];
  if ('const' in schema && !jsonScalarEqual(value, schema.const)) issues.push(`${key}:const`);
  if (Array.isArray(schema.enum) && !schema.enum.some(item => jsonScalarEqual(item, value))) issues.push(`${key}:enum`);
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) issues.push(`${key}:minLength`);
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) issues.push(`${key}:maxLength`);
    if (schema.pattern !== undefined) {
      if (typeof schema.pattern !== 'string' || !COMPILER_OWNED_BOOKING_PATTERNS.has(schema.pattern)) issues.push(`${key}:invalid_pattern`);
      else {
        try { if (!new RegExp(schema.pattern, 'u').test(value)) issues.push(`${key}:pattern`); }
        catch { issues.push(`${key}:invalid_pattern`); }
      }
    }
    if (!stringFormatValid(schema.format, value)) issues.push(`${key}:format`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) issues.push(`${key}:minimum`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) issues.push(`${key}:maximum`);
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) issues.push(`${key}:exclusiveMinimum`);
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) issues.push(`${key}:exclusiveMaximum`);
  }
  return issues;
}

function boundedCanonicalObject(value: Record<string, unknown>): Prisma.InputJsonObject | null {
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  const canonical = Object.fromEntries(entries) as Prisma.InputJsonObject;
  try {
    return Buffer.byteLength(JSON.stringify(canonical), 'utf8') <= MAX_CANONICAL_ANSWER_BYTES ? canonical : null;
  } catch {
    return null;
  }
}

function validateAttestedBookingArgs(snapshot: IntakeContractSnapshot, args: Record<string, unknown>): ContractValidation {
  const issues: string[] = [];
  if (!Array.isArray(snapshot.fields) || snapshot.fields.length > MAX_INTAKE_FIELDS) issues.push('contract:configured_field_limit');
  const normalizedTool = normalizeBookAppointmentToolContract(snapshot.bookAppointmentToolContract);
  if (!normalizedTool || bookAppointmentToolFingerprint(normalizedTool) !== snapshot.bookAppointmentToolFingerprint) {
    issues.push('contract:fingerprint');
  }
  const parameters = normalizedTool?.parameters as Record<string, unknown> | undefined;
  const properties = parameters?.properties && typeof parameters.properties === 'object' && !Array.isArray(parameters.properties)
    ? parameters.properties as Record<string, unknown>
    : null;
  if (!properties || parameters?.type !== 'object' || parameters.additionalProperties !== false) issues.push('contract:root_schema');
  if (parameters && Object.keys(parameters).some(keyword => !['type', 'additionalProperties', 'properties', 'required'].includes(keyword))) issues.push('contract:unsupported_root_keyword');
  if (properties && Object.keys(properties).length > MAX_BOOKING_SCHEMA_PROPERTIES) issues.push('contract:property_limit');
  const required = Array.isArray(parameters?.required) && parameters.required.every(item => typeof item === 'string')
    ? parameters.required as string[]
    : null;
  if (!required) issues.push('contract:required_schema');

  const recognizedValid: Record<string, unknown> = {};
  if (properties && required) {
    const allowed = new Set(Object.keys(properties));
    for (const key of Object.keys(args)) if (!allowed.has(key)) issues.push(`${key}:unknown`);
    for (const key of required) if (!(key in args)) issues.push(`${key}:missing`);
    for (const [key, value] of Object.entries(args)) {
      if (allowed.has(key)) {
        const propertyIssues = validateContractProperty(key, value, properties[key]);
        issues.push(...propertyIssues);
        if (!propertyIssues.length && (value === null || ['string', 'number', 'boolean'].includes(typeof value))) recognizedValid[key] = value;
      }
    }
    if (!required.includes('booking_confirmed') || args.booking_confirmed !== true) issues.push('booking_confirmed:required');
    for (const field of snapshot.fields ?? []) {
      if (field.fieldType !== 'PHONE' && !allowed.has(field.key)) issues.push(`${field.key}:missing_schema`);
      if (field.confirmationRequired) {
        const confirmationKey = `${field.key}_confirmed`;
        if (!allowed.has(confirmationKey) || !required.includes(confirmationKey) || args[confirmationKey] !== true) {
          issues.push(`${confirmationKey}:required`);
        }
      }
    }
  }
  const answers = boundedCanonicalObject(recognizedValid);
  if (!answers) issues.push('answers:maximum_bytes');
  return issues.length ? { ok: false, answers, issues: [...new Set(issues)].sort() } : { ok: true, answers: answers! };
}

type SafetyWorkflow = 'human_handoff' | 'message' | 'emergency';

const SAFETY_TASK: Record<SafetyWorkflow, { title: string; priority: string; dueMinutes: number }> = {
  human_handoff: { title: 'AI receptionist human handoff requested', priority: 'high', dueMinutes: 15 },
  message: { title: 'AI receptionist callback requested', priority: 'high', dueMinutes: 30 },
  emergency: { title: 'URGENT: AI receptionist emergency mention', priority: 'high', dueMinutes: 0 },
};

// Creates the existing, staff-visible acknowledgment primitive before the
// agent promises follow-up or attempts a transfer. Caller content stays in the
// task only; the audit row contains classifications and identifiers, not names,
// phone numbers, or message text. A stable call id makes Retell retries safe.
async function createSafetyTask(ctx: ToolContext, workflow: SafetyWorkflow, args: Record<string, unknown>) {
  const branch = await resolveBranch(ctx.tenantId);
  const callbackPhone = validPhone(ctx.callerPhone) ?? validPhone(args.callback_phone);
  const callerName = sanitizeText(args.caller_name, MAX_NAME);
  const message = sanitizeText(args.message, MAX_MESSAGE);
  const reasonCategory = sanitizeText(args.reason_category, MAX_SHORT) ?? 'other';
  const config = SAFETY_TASK[workflow];
  const safeCallId = sanitizeText(ctx.callId, 128);
  // Retell normally supplies call_id. For a malformed/replayed callback without
  // one, hash minimum-necessary inputs into a short time bucket: no caller
  // content leaks into the key, while immediate provider retries remain safe.
  const fallbackDigest = createHash('sha256')
    .update(JSON.stringify({ tenantId: ctx.tenantId, workflow, callbackPhone, callerName, message, reasonCategory, bucket: Math.floor(Date.now() / 600_000) }))
    .digest('hex');
  const idemKey = safeCallId ? `${ctx.tenantId}:${safeCallId}:${workflow}` : `${ctx.tenantId}:fallback:${fallbackDigest}`;
  const lockKey = `receptionist-safety:${idemKey}`;

  const result = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`;
    const prior = await tx.idempotencyKey.findUnique({
      where: { scope_key: { scope: 'receptionist.live-safety', key: idemKey } },
      select: { id: true, resultId: true },
    });
    if (prior?.resultId) {
      const task = await tx.staffTask.findFirst({
        where: { id: prior.resultId, tenantId: ctx.tenantId },
        select: { id: true },
      });
      if (task) return { taskId: task.id, duplicate: true };
    }
    if (prior) await tx.idempotencyKey.delete({ where: { id: prior.id } });

    const task = await tx.staffTask.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: branch?.id,
        title: config.title,
        priority: config.priority,
        dueAt: new Date(Date.now() + config.dueMinutes * 60_000),
        metadata: {
          workflow: 'receptionist_safety',
          kind: workflow,
          callId: safeCallId,
          callbackPhone,
          callerName,
          message,
          reasonCategory,
          requiresAcknowledgement: true,
          source: 'retell_live_call',
        },
      },
      select: { id: true },
    });
    await tx.idempotencyKey.create({
      data: { tenantId: ctx.tenantId, scope: 'receptionist.live-safety', key: idemKey, resultId: task.id },
    });
    await tx.auditEvent.create({
      data: {
        tenantId: ctx.tenantId,
        actorUserId: null,
        action: `receptionist.safety.${workflow}.created`,
        resource: 'staffTask',
        resourceId: task.id,
        userAgent: 'retell-webhook',
        // Minimum necessary: caller content is deliberately excluded.
        metadata: { workflow, branchId: branch?.id ?? null, hasCallbackPhone: Boolean(callbackPhone), callIdPresent: Boolean(safeCallId) },
      },
    });
    if (workflow === 'emergency') {
      await tx.operationalSignal.create({
        data: {
          tenantId: ctx.tenantId,
          signalType: 'receptionist_emergency_mention',
          entityType: 'staffTask',
          entityId: task.id,
          severity: 'critical',
          score: 100,
          reason: 'Emergency language was reported during an AI receptionist call; staff acknowledgment is required.',
        },
      });
    }
    await tx.businessEvent.create({
      data: {
        tenantId: ctx.tenantId,
        eventType: `receptionist.safety.${workflow}.created`,
        entityType: 'staffTask',
        entityId: task.id,
        sourceModule: 'receptionist',
        payload: { workflow, acknowledgmentRequired: true },
      },
    });
    return { taskId: task.id, duplicate: false };
  });
  return result;
}

/** Records an acknowledgment-required handoff before Retell attempts transfer. */
export async function requestHumanHandoff(ctx: ToolContext, args: Record<string, unknown>) {
  const task = await createSafetyTask(ctx, 'human_handoff', args);
  return {
    handoff_recorded: true,
    transfer_completed: false,
    duplicate: task.duplicate,
    task_id: task.taskId,
    message: 'I created a request in the front desk queue. Staff have not acknowledged it yet. If a transfer option is available, I can try it next; no transfer has occurred yet, and the callback request remains open.',
  };
}

/** Persists a bounded callback message as a staff task with explicit acknowledgment status. */
export async function takeMessage(ctx: ToolContext, args: Record<string, unknown>) {
  const task = await createSafetyTask(ctx, 'message', args);
  return {
    message_recorded: true,
    acknowledgment_pending: true,
    duplicate: task.duplicate,
    task_id: task.taskId,
    message: 'Thank you. I have recorded a callback request for the front desk. A team member still needs to review and acknowledge it.',
  };
}

/** Creates a critical staff signal without delaying immediate emergency advice. */
export async function reportEmergency(ctx: ToolContext, args: Record<string, unknown>) {
  const task = await createSafetyTask(ctx, 'emergency', args);
  return {
    emergency_recorded: true,
    acknowledgment_pending: true,
    duplicate: task.duplicate,
    task_id: task.taskId,
    message: 'If you may be experiencing an emergency, hang up and call 911 now, or go to the nearest emergency room. Do not wait for a callback from this office.',
  };
}

/**
 * Verifies possession of the provider call number plus one approved demographic
 * factor. The result is server-side call state; a model-supplied boolean can
 * never assert identity. Responses are deliberately non-enumerating.
 */
export async function verifyPatientIdentity(ctx: ToolContext, args: Record<string, unknown>) {
  const callId = sanitizeText(ctx.callId, 128);
  const phone = validPhone(ctx.callerPhone);
  const dobText = str(args.date_of_birth, 10);
  if (!callId || !phone || !dobText || !/^\d{4}-\d{2}-\d{2}$/.test(dobText)) {
    return { verified: false, needs_human: true, message: 'I cannot complete secure verification on this call. I can connect you with the front desk.' };
  }
  const since = new Date(Date.now() - IDENTITY_LOCK_MINUTES * 60_000);
  const failedAttempts = await db.auditEvent.count({
    where: {
      tenantId: ctx.tenantId,
      action: 'receptionist.identity.failed',
      resource: 'receptionistCall',
      resourceId: callId,
      occurredAt: { gte: since },
    },
  });
  if (failedAttempts >= MAX_IDENTITY_ATTEMPTS) {
    await db.auditEvent.create({ data: { tenantId: ctx.tenantId, action: 'receptionist.identity.locked', resource: 'receptionistCall', resourceId: callId, metadata: { lockMinutes: IDENTITY_LOCK_MINUTES } } });
    return { verified: false, locked: true, needs_human: true, message: 'I cannot continue identity verification on this call. Please contact the front desk.' };
  }

  const matches = (await patientsByCanonicalPhone(ctx.tenantId, phone)).filter(patient =>
    patient.dateOfBirth?.toISOString().slice(0, 10) === dobText,
  );
  if (matches.length !== 1) {
    await db.auditEvent.create({ data: { tenantId: ctx.tenantId, action: 'receptionist.identity.failed', resource: 'receptionistCall', resourceId: callId, metadata: { attempt: failedAttempts + 1 } } });
    return { verified: false, remaining_attempts: Math.max(0, MAX_IDENTITY_ATTEMPTS - failedAttempts - 1), message: 'I could not verify those details. Please try again or ask for the front desk.' };
  }

  const key = `${ctx.tenantId}:${callId}`;
  await db.idempotencyKey.upsert({
    where: { scope_key: { scope: 'receptionist.voice-identity', key } },
    update: { resultId: matches[0].id },
    create: { tenantId: ctx.tenantId, scope: 'receptionist.voice-identity', key, resultId: matches[0].id },
  });
  await db.auditEvent.create({ data: { tenantId: ctx.tenantId, action: 'receptionist.identity.verified', resource: 'receptionistCall', resourceId: callId, metadata: { method: 'caller_number_plus_dob' } } });
  return { verified: true, message: 'Thank you. Your identity is verified for this call.' };
}

async function verifiedPatientForCall(ctx: ToolContext): Promise<string | null> {
  const callId = sanitizeText(ctx.callId, 128);
  const phone = validPhone(ctx.callerPhone);
  if (!callId || !phone) return null;
  const proof = await db.idempotencyKey.findUnique({
    where: { scope_key: { scope: 'receptionist.voice-identity', key: `${ctx.tenantId}:${callId}` } },
    select: { resultId: true },
  });
  if (!proof?.resultId) return null;
  const patient = await db.patient.findFirst({
    where: { id: proof.resultId, tenantId: ctx.tenantId, phone: { not: null }, deletedAt: null },
    select: { id: true, phone: true },
  });
  return patient && validPhone(patient.phone) === phone ? patient.id : null;
}

function localAppointmentLabel(startsAt: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(startsAt);
}

/** Return minimum-necessary upcoming appointments only after server-side identity proof. */
export async function listUpcomingAppointments(ctx: ToolContext) {
  const patientId = await verifiedPatientForCall(ctx);
  if (!patientId) return { verified: false, needs_human: true, appointments: [], message: 'Please verify your identity before I access an existing appointment.' };
  const rows = await db.appointment.findMany({
    where: { tenantId: ctx.tenantId, patientId, deletedAt: null, startsAt: { gt: new Date() }, status: { in: [...VOICE_MUTABLE_STATUSES] } },
    orderBy: { startsAt: 'asc' }, take: 5,
    select: { id: true, startsAt: true, service: true, branch: { select: { timezone: true } } },
  });
  await auditLive(ctx.tenantId, 'receptionist.appointments.listed', ctx.callId, { count: rows.length, via: 'verified_live_call' });
  const appointments = rows.map(row => ({ appointment_id: row.id, service: row.service, starts_at: row.startsAt.toISOString(), spoken_time: localAppointmentLabel(row.startsAt, row.branch.timezone) }));
  return { verified: true, appointments, message: appointments.length ? `I found ${appointments.length} upcoming appointment${appointments.length === 1 ? '' : 's'}.` : 'I do not see an upcoming appointment that can be changed automatically.' };
}

type PendingAppointmentChange = {
  action: 'cancel' | 'reschedule';
  patientId: string;
  appointmentId: string;
  appointmentDate?: string;
  appointmentTime?: string;
  timezone?: string;
};

function pendingChangeKey(ctx: ToolContext, token: string) {
  return `${ctx.tenantId}:${ctx.callId ?? 'missing'}:${token}`;
}

async function loadPendingAppointmentChange(ctx: ToolContext, args: Record<string, unknown>, expectedAction: PendingAppointmentChange['action']) {
  const token = str(args.confirmation_token, 80);
  if (args.confirmed !== true || !token || !ctx.callId) return null;
  const row = await db.idempotencyKey.findUnique({
    where: { scope_key: { scope: 'receptionist.voice-change-confirmation', key: pendingChangeKey(ctx, token) } },
    select: { resultId: true, createdAt: true },
  });
  if (!row?.resultId || row.createdAt.getTime() < Date.now() - CHANGE_CONFIRMATION_TTL_MS) return null;
  try {
    const parsed = JSON.parse(row.resultId) as PendingAppointmentChange;
    return parsed.action === expectedAction ? { token, change: parsed } : null;
  } catch {
    return null;
  }
}

/**
 * Create a short-lived, call-bound pending operation only after the server has
 * revalidated ownership, notice policy, and (for reschedule) current capacity.
 * The mutation tools refuse to act without this nonce plus `confirmed: true`.
 */
export async function prepareAppointmentChange(ctx: ToolContext, args: Record<string, unknown>) {
  const patientId = await verifiedPatientForCall(ctx);
  const appointmentId = str(args.appointment_id, 40);
  const action = str(args.action, 20)?.toLowerCase();
  if (!patientId || !ctx.callId || !appointmentId || !UUID_RE.test(appointmentId) || !['cancel', 'reschedule'].includes(action ?? '')) {
    return { prepared: false, needs_human: true, message: 'I cannot securely prepare that appointment change. I can connect you with the front desk.' };
  }
  const appt = await db.appointment.findFirst({
    where: { id: appointmentId, tenantId: ctx.tenantId, patientId, deletedAt: null, status: { in: [...VOICE_MUTABLE_STATUSES] } },
    include: { branch: { select: { timezone: true, active: true } } },
  });
  if (!appt) return { prepared: false, needs_human: true, message: 'That appointment cannot be changed automatically. I can connect you with the front desk.' };
  if (!appt.branch.active) return { prepared: false, needs_human: true, message: 'That clinic location is inactive. I can connect you with the front desk.' };
  try { validateIanaTimezone(appt.branch.timezone); }
  catch { return { prepared: false, needs_human: true, message: 'That clinic location needs timezone configuration. I can connect you with the front desk.' }; }
  const policy = await getSchedulingPolicy(ctx.tenantId);
  if (policy.minNoticeHours > 0 && Date.now() > appt.startsAt.getTime() - policy.minNoticeHours * 3_600_000) {
    return { prepared: false, needs_human: true, message: `Changes require at least ${policy.minNoticeHours} hours notice. I can connect you with the front desk.` };
  }

  const change: PendingAppointmentChange = { action: action as PendingAppointmentChange['action'], patientId, appointmentId };
  let spokenChange = 'cancel this appointment';
  if (action === 'reschedule') {
    const appointmentDate = str(args.appointment_date) ?? '';
    const appointmentTime = str(args.appointment_time) ?? '';
    const startsAt = parseSlot(appointmentDate, appointmentTime, appt.branch.timezone);
    if (!startsAt || !appt.providerProfileId) return { prepared: false, needs_human: true, message: 'I cannot validate that new time. I can connect you with the front desk.' };
    const durationMin = Math.max(5, Math.round((appt.endsAt.getTime() - appt.startsAt.getTime()) / 60_000));
    const conflict = await findSlotConflict({ tenantId: ctx.tenantId, providerProfileId: appt.providerProfileId, startsAt, durationMin, excludeAppointmentId: appointmentId });
    if (conflict) return { prepared: false, message: 'That time is no longer available. Please choose another.' };
    const exactSlots = await computeProviderSlots({ tenantId: ctx.tenantId, providerProfileId: appt.providerProfileId, dateISO: appointmentDate, durationMin, excludeAppointmentId: appointmentId });
    if (!exactSlots.some(slot => slot.startsAt.getTime() === startsAt.getTime())) return { prepared: false, message: 'That time is not an available appointment slot. Please choose another.' };
    change.appointmentDate = appointmentDate;
    change.appointmentTime = appointmentTime;
    change.timezone = appt.branch.timezone;
    spokenChange = `reschedule it to ${localAppointmentLabel(startsAt, appt.branch.timezone)}`;
  }

  const token = randomUUID();
  await db.$transaction(async tx => {
    await tx.idempotencyKey.deleteMany({ where: { tenantId: ctx.tenantId, scope: 'receptionist.voice-change-confirmation', key: { startsWith: `${ctx.tenantId}:${ctx.callId}:` } } });
    await tx.idempotencyKey.create({ data: { tenantId: ctx.tenantId, scope: 'receptionist.voice-change-confirmation', key: pendingChangeKey(ctx, token), resultId: JSON.stringify(change) } });
  });
  return {
    prepared: true,
    confirmation_token: token,
    expires_in_seconds: CHANGE_CONFIRMATION_TTL_MS / 1_000,
    message: `Please confirm: you want to ${spokenChange}. Is that correct?`,
  };
}

/** Cancel only the verified patient's own mutable appointment. */
export async function cancelAppointment(ctx: ToolContext, args: Record<string, unknown>) {
  const patientId = await verifiedPatientForCall(ctx);
  const appointmentId = str(args.appointment_id, 40);
  if (!patientId || !appointmentId || !UUID_RE.test(appointmentId)) return { cancelled: false, needs_human: true, message: 'I cannot securely identify that appointment. I can connect you with the front desk.' };
  const current = await db.appointment.findFirst({ where: { id: appointmentId, tenantId: ctx.tenantId, patientId, deletedAt: null }, select: { id: true, startsAt: true, status: true } });
  if (!current) return { cancelled: false, needs_human: true, message: 'I cannot securely identify that appointment. I can connect you with the front desk.' };
  if (current.status === 'CANCELED') return { cancelled: true, duplicate: true, appointment_id: current.id, message: 'That appointment is already cancelled.' };
  const pending = await loadPendingAppointmentChange(ctx, args, 'cancel');
  if (!pending || pending.change.patientId !== patientId || pending.change.appointmentId !== appointmentId) {
    return { cancelled: false, confirmation_required: true, message: 'I need to prepare this exact cancellation and receive your explicit confirmation before I can make the change.' };
  }
  if (!VOICE_MUTABLE_STATUSES.includes(current.status as (typeof VOICE_MUTABLE_STATUSES)[number])) return { cancelled: false, needs_human: true, message: 'That appointment can no longer be changed automatically. I can connect you with the front desk.' };
  const policy = await getSchedulingPolicy(ctx.tenantId);
  if (policy.minNoticeHours > 0 && Date.now() > current.startsAt.getTime() - policy.minNoticeHours * 3_600_000) {
    return { cancelled: false, needs_human: true, message: `Cancellations require at least ${policy.minNoticeHours} hours notice. I can connect you with the front desk.` };
  }
  const reason = sanitizeText(args.reason, 240);
  try {
    const outcome = await cancelAppointmentWithFinancialFence(ctx.tenantId, appointmentId, {
      patientId,
      expectedAppointmentStatuses: [...VOICE_MUTABLE_STATUSES],
      auditAction: 'receptionist.appointment.cancelled',
      reason,
      userAgent: 'retell-webhook',
      source: 'verified_live_call',
      sourceModule: 'receptionist',
      finalize: tx => tx.idempotencyKey.delete({ where: { scope_key: { scope: 'receptionist.voice-change-confirmation', key: pendingChangeKey(ctx, pending.token) } } }).then(() => undefined),
    });
    return {
      cancelled: true,
      appointment_id: appointmentId,
      needs_manual_refund: outcome.needsManualRefund,
      needs_provider_reconciliation: outcome.needsProviderReconciliation,
      message: outcome.needsManualRefund
        ? 'The appointment is cancelled. A payment was previously collected, so staff must review any refund; I have not promised or issued one.'
        : outcome.needsProviderReconciliation
          ? 'The appointment is cancelled and local checkout access is closed. Staff must confirm the external payment session is closed; I have not claimed that provider action succeeded.'
          : 'Your appointment is cancelled.',
    };
  } catch (error) {
    if ((error as Error).message === 'appointment_changed_concurrently') return { cancelled: false, needs_human: true, message: 'That appointment changed while we were speaking. I can connect you with the front desk.' };
    throw error;
  }
}

/** Reschedule only the verified patient's own appointment into a canonical open slot. */
export async function rescheduleAppointment(ctx: ToolContext, args: Record<string, unknown>) {
  const patientId = await verifiedPatientForCall(ctx);
  const appointmentId = str(args.appointment_id, 40);
  if (!patientId || !appointmentId || !UUID_RE.test(appointmentId)) return { rescheduled: false, needs_human: true, message: 'I cannot securely identify that appointment. I can connect you with the front desk.' };
  const appt = await db.appointment.findFirst({ where: { id: appointmentId, tenantId: ctx.tenantId, patientId, deletedAt: null }, include: { branch: { select: { timezone: true, active: true } } } });
  if (!appt || !VOICE_MUTABLE_STATUSES.includes(appt.status as (typeof VOICE_MUTABLE_STATUSES)[number])) return { rescheduled: false, needs_human: true, message: 'That appointment cannot be changed automatically. I can connect you with the front desk.' };
  const date = str(args.appointment_date) ?? '';
  const time = str(args.appointment_time) ?? '';
  const pending = await loadPendingAppointmentChange(ctx, args, 'reschedule');
  if (!pending || pending.change.patientId !== patientId || pending.change.appointmentId !== appointmentId || pending.change.appointmentDate !== date || pending.change.appointmentTime !== time || pending.change.timezone !== appt.branch.timezone) {
    return { rescheduled: false, confirmation_required: true, message: 'I need to prepare this exact new time and receive your explicit confirmation before I can make the change.' };
  }
  const startsAt = parseSlot(date, time, appt.branch.timezone);
  if (!startsAt) return { rescheduled: false, message: 'I did not get a valid date and time. Please choose one of the times returned by availability.' };
  const policy = await getSchedulingPolicy(ctx.tenantId);
  const now = Date.now();
  if (!policy.selfBookEnabled || (policy.minNoticeHours > 0 && now > appt.startsAt.getTime() - policy.minNoticeHours * 3_600_000)) return { rescheduled: false, needs_human: true, message: 'This change requires the front desk.' };
  if (startsAt.getTime() < now + policy.minNoticeHours * 3_600_000 || startsAt.getTime() > now + policy.maxHorizonDays * 86_400_000) return { rescheduled: false, message: 'That time is outside the clinic scheduling window. Please choose another.' };
  const service = await resolveSchedulingService({ tenantId: ctx.tenantId, serviceCatalogItemId: appt.serviceCatalogItemId, service: appt.service, fallbackDurationMin: Math.max(5, Math.round((appt.endsAt.getTime() - appt.startsAt.getTime()) / 60_000)) });
  if (!service || !appt.providerProfileId) return { rescheduled: false, needs_human: true, message: 'A staff member needs to confirm the service or provider for this change.' };
  try {
    const moved = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-reschedule:${ctx.tenantId}:${appointmentId}`})::bigint)`;
      const current = await tx.appointment.findFirst({
        where: { id: appointmentId, tenantId: ctx.tenantId, patientId, deletedAt: null },
        include: { branch: { select: { active: true, timezone: true } } },
      });
      if (!current || !VOICE_MUTABLE_STATUSES.includes(current.status as (typeof VOICE_MUTABLE_STATUSES)[number]) || !current.providerProfileId) return { conflict: 'configuration_changed' as const };
      if (!current.branch.active || current.branch.timezone !== pending.change.timezone) return { conflict: 'configuration_changed' as const };
      try { validateIanaTimezone(current.branch.timezone); }
      catch { return { conflict: 'configuration_changed' as const }; }
      const transactionStartsAt = parseSlot(date, time, current.branch.timezone);
      if (!transactionStartsAt || transactionStartsAt.getTime() !== startsAt.getTime()) return { conflict: 'configuration_changed' as const };
      const currentService = await resolveSchedulingService({ tenantId: ctx.tenantId, serviceCatalogItemId: current.serviceCatalogItemId, service: current.service, fallbackDurationMin: Math.max(5, Math.round((current.endsAt.getTime() - current.startsAt.getTime()) / 60_000)) }, tx);
      if (!currentService) return { conflict: 'configuration_changed' as const };
      const conflict = await findSlotConflict({ tenantId: ctx.tenantId, providerProfileId: current.providerProfileId, startsAt: transactionStartsAt, durationMin: currentService.durationMin, excludeAppointmentId: appointmentId }, tx);
      if (conflict) return { conflict } as const;
      const exactSlots = await computeProviderSlots({ tenantId: ctx.tenantId, providerProfileId: current.providerProfileId, dateISO: date, durationMin: currentService.durationMin, excludeAppointmentId: appointmentId }, tx);
      if (!exactSlots.some(slot => slot.startsAt.getTime() === transactionStartsAt.getTime())) return { conflict: 'outside_availability' as const };
      const transactionEndsAt = new Date(transactionStartsAt.getTime() + currentService.durationMin * 60_000);
      const changed = await tx.appointment.updateMany({ where: { id: appointmentId, tenantId: ctx.tenantId, patientId, status: current.status, deletedAt: null }, data: { startsAt: transactionStartsAt, endsAt: transactionEndsAt, service: currentService.name, serviceCatalogItemId: currentService.id } });
      if (changed.count !== 1) return { conflict: 'already_booked' as const };
      await tx.auditEvent.create({ data: { tenantId: ctx.tenantId, actorUserId: null, action: 'receptionist.appointment.rescheduled', resource: 'appointment', resourceId: appointmentId, userAgent: 'retell-webhook', metadata: { startsAt: startsAt.toISOString(), via: 'verified_live_call' } } });
      await tx.businessEvent.create({ data: { tenantId: ctx.tenantId, eventType: 'appointment.rescheduled', entityType: 'appointment', entityId: appointmentId, sourceModule: 'receptionist', payload: { startsAt: startsAt.toISOString() } } });
      await tx.idempotencyKey.delete({ where: { scope_key: { scope: 'receptionist.voice-change-confirmation', key: pendingChangeKey(ctx, pending.token) } } });
      return { conflict: null } as const;
    });
    if (moved.conflict) return { rescheduled: false, conflict: moved.conflict, message: 'That time is no longer available. Please choose another.' };
  } catch (error) {
    if (isDoubleBookConflictError(error)) return { rescheduled: false, conflict: 'already_booked', message: 'That time was just taken. Please choose another.' };
    throw error;
  }
  const depositEvaluation = await evaluateDepositForAppointment(ctx.tenantId, appointmentId, { actorUserId: null }).catch(() => null);
  return {
    rescheduled: true,
    appointment_id: appointmentId,
    starts_at: startsAt.toISOString(),
    deposit_review_pending: depositEvaluation === null,
    message: `Your appointment is rescheduled to ${localAppointmentLabel(startsAt, appt.branch.timezone)}.${depositEvaluation === null ? ' Staff will review the deposit requirement separately.' : ''}`,
  };
}

/** Persist an immediate voice/ALL suppression before the agent ends the call. */
export async function recordDoNotCall(ctx: ToolContext, args: Record<string, unknown>) {
  void args;
  const phone = validPhone(ctx.callerPhone);
  const callId = sanitizeText(ctx.callId, 128);
  if (!phone || !callId) {
    return { recorded: false, needs_human: true, message: 'I cannot safely save that preference automatically. I will end outreach on this call and route it to the front desk.' };
  }
  const key = `${ctx.tenantId}:${callId}`;
  const result = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-dnc:${key}`})::bigint)`;
    const recorded = await recordActiveDncRequestTx(tx, {
      tenantId: ctx.tenantId,
      contactPhone: phone,
      channel: 'ALL',
      reason: 'Requested during AI call',
      source: 'retell_live_tool',
      idempotency: { scope: 'receptionist.voice-optout', key },
    });
    return { id: recorded.row.id, duplicate: recorded.duplicate };
  });
  return { recorded: true, duplicate: result.duplicate, opt_out_id: result.id, message: 'I recorded your request. We will not make further outreach calls to this number.' };
}

async function trustedBookingLocationIsActive(
  ctx: ToolContext,
  trusted: TrustedBookingContext,
  client: typeof db | Prisma.TransactionClient = db,
): Promise<boolean> {
  if (!trusted.locationId || !trusted.branchId || !trusted.branchTimezone) return false;
  const authority = await client.receptionistLocation.findFirst({
    where: {
      id: trusted.locationId, tenantId: ctx.tenantId, clinicId: trusted.clinicId,
      branchId: trusted.branchId, active: true, branch: { active: true, timezone: trusted.branchTimezone },
      clinic: { campaigns: { some: { id: trusted.campaignId, status: 'ACTIVE' } } },
    },
    select: { id: true },
  });
  return Boolean(authority && trusted.intakeSnapshot.eligibleLocationIds.includes(trusted.locationId));
}

/**
 * Canonical booking lock order after the per-call lifecycle lock:
 * campaign -> location/branch -> scheduling policy -> service catalog ->
 * provider/user -> provider slot -> patient lifecycle/identity.
 *
 * These shared row locks make an offered token one coherent configuration
 * snapshot. Configuration writers naturally wait on PostgreSQL row locks;
 * booking takes the same order so availability rotation cannot deadlock it.
 */
async function lockBookingConfiguration(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    campaignId: string;
    clinicId: string;
    locationId: string;
    branchId: string;
    serviceName: string;
  },
): Promise<boolean> {
  const campaigns = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM "ReceptionistCampaign"
    WHERE id = ${input.campaignId}::uuid
      AND "tenantId" = ${input.tenantId}::uuid
      AND "clinicId" = ${input.clinicId}::uuid
    FOR SHARE
  `;
  const locations = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT l.id
    FROM "ReceptionistLocation" l
    JOIN "Branch" b ON b.id = l."branchId"
    WHERE l.id = ${input.locationId}::uuid
      AND l."tenantId" = ${input.tenantId}::uuid
      AND l."clinicId" = ${input.clinicId}::uuid
      AND l."branchId" = ${input.branchId}::uuid
      AND b."tenantId" = ${input.tenantId}::uuid
    FOR SHARE OF l, b
  `;
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM "SchedulingPolicy"
    WHERE "tenantId" = ${input.tenantId}::uuid
    FOR SHARE
  `;
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM "ServiceCatalogItem"
    WHERE "tenantId" = ${input.tenantId}::uuid
      AND lower(btrim(name)) = lower(btrim(${input.serviceName}))
    ORDER BY id
    FOR SHARE
  `;
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT p.id
    FROM "ProviderProfile" p
    JOIN "User" u ON u.id = p."userId"
    WHERE p."tenantId" = ${input.tenantId}::uuid
      AND p."branchId" = ${input.branchId}::uuid
      AND u."tenantId" = ${input.tenantId}::uuid
    ORDER BY lower(btrim(u."displayName")), lower(btrim(p.specialty)), p.id
    LIMIT ${MAX_BOOKING_PROVIDER_OPTIONS + 1}
    FOR SHARE OF p, u
  `;
  return campaigns.length === 1 && locations.length === 1;
}

async function lockBookingCampaign(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; campaignId: string; clinicId: string },
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM "ReceptionistCampaign"
    WHERE id = ${input.campaignId}::uuid
      AND "tenantId" = ${input.tenantId}::uuid
      AND "clinicId" = ${input.clinicId}::uuid
    FOR SHARE
  `;
  return rows.length === 1;
}

function validAppointmentDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const probe = new Date(Date.UTC(year!, month! - 1, day!));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month! - 1 && probe.getUTCDate() === day
    ? value
    : null;
}

/** list_booking_providers() → current active providers for the attested branch. */
export async function listBookingProviders(ctx: ToolContext) {
  const trusted = ctx.trustedBooking;
  if (!trusted || !await trustedBookingLocationIsActive(ctx, trusted)) {
    return { available: false, needs_human: true, providers: [], message: 'I cannot verify the active clinic location and provider roster.' };
  }
  const roster = await activeBookingProviders(ctx.tenantId, trusted.branchId!);
  if (!roster.providers.length || roster.overflow || roster.indistinguishable) {
    const reason = !roster.providers.length ? 'provider_unavailable' : roster.overflow ? 'provider_roster_too_large' : 'provider_names_indistinguishable';
    await auditLive(ctx.tenantId, 'receptionist.providerDiscovery.needsReview', trusted.branchId, { reason, campaignId: trusted.campaignId });
    return {
      available: false,
      needs_human: true,
      providers: [],
      message: roster.indistinguishable
        ? 'I cannot safely distinguish the available providers by name and specialty. A team member needs to help choose.'
        : 'A team member needs to confirm the available provider roster before I continue.',
    };
  }
  const providers = roster.providers.map(providerOption);
  await auditLive(ctx.tenantId, 'receptionist.providerDiscovery.listed', trusted.branchId, {
    campaignId: trusted.campaignId,
    providerCount: providers.length,
  });
  return {
    available: true,
    needs_provider_selection: providers.length > 1,
    providers,
    message: providers.length === 1
      ? `${providers[0]!.display_label} is available for this booking.`
      : `Please choose ${providers.map(provider => provider.display_label).join(', ')}.`,
  };
}

/** check_availability(appointment_date, provider_id?) → provider-bound real slots. */
export async function checkAvailability(ctx: ToolContext, args: Record<string, unknown>) {
  const trusted = ctx.trustedBooking;
  if (!trusted?.locationId || !trusted.branchId || !trusted.branchTimezone || !ctx.callId) {
    return { available: false, needs_review: true, slots: [], message: "I need a team member to confirm which attested clinic location you want before I offer a time." };
  }
  const date = validAppointmentDate(args.appointment_date);
  try {
    return await db.$transaction(async tx => {
    await acquireReceptionistCallLifecycleLock(tx, {
      tenantId: ctx.tenantId,
      providerCallId: ctx.callId!,
      participant: 'availability_offer',
    });
    await boundBookingTransaction(tx);

    const rotateAuthority = async (tokenRows: Array<{ token: string; evidence: BookingSlotEvidence }> = []) => {
    // IdempotencyKey intentionally sits outside tenant RLS. Keep this scoped,
    // MAC-authenticated credential set short-lived and bounded: retire all
    // prior offers for the call and prune at most 100 expired rows per check.
    const stale = await tx.idempotencyKey.findMany({
      where: {
        tenantId: ctx.tenantId,
        scope: 'receptionist.voice-booking-slot',
        createdAt: { lt: new Date(Date.now() - BOOKING_SLOT_TOKEN_TTL_MS) },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    await tx.idempotencyKey.deleteMany({
      where: {
        tenantId: ctx.tenantId,
        scope: 'receptionist.voice-booking-slot',
        OR: [
          { key: { startsWith: `${ctx.tenantId}:${trusted.callLogId}:` } },
          ...(stale.length ? [{ id: { in: stale.map(row => row.id) } }] : []),
        ],
      },
    });
    await tx.idempotencyKey.createMany({
      data: tokenRows.map(({ token, evidence }) => ({
        tenantId: ctx.tenantId,
        scope: 'receptionist.voice-booking-slot',
        key: `${ctx.tenantId}:${trusted.callLogId}:${token}`,
        resultId: JSON.stringify({ evidence, mac: bookingSlotMac(token, evidence) } satisfies BookingSlotEnvelope),
      })),
    });
    };

    const call = await tx.receptionistCallLog.findFirst({
      where: { id: trusted.callLogId, tenantId: ctx.tenantId, retellCallId: ctx.callId },
      select: { outcome: true, endedAt: true, startedAt: true, createdAt: true, campaignId: true, clinicId: true },
    });
    const activeSince = call?.startedAt ?? call?.createdAt;
    if (!call || call.outcome !== 'IN_PROGRESS' || call.endedAt
      || call.campaignId !== trusted.campaignId || call.clinicId !== trusted.clinicId
      || !activeSince || activeSince.getTime() < Date.now() - RECEPTIONIST_CALL_LEASE_MS) {
      await rotateAuthority();
      return { available: false, needs_review: true, slots: [], message: 'This call is no longer authorized to offer appointment times.' };
    }
    if (!date) {
      await rotateAuthority();
      return { available: false, needs_review: true, slots: [], message: 'Please provide one valid appointment date in YYYY-MM-DD format.' };
    }
    const configurationLocked = await lockBookingConfiguration(tx, {
      tenantId: ctx.tenantId,
      campaignId: trusted.campaignId,
      clinicId: trusted.clinicId,
      locationId: trusted.locationId!,
      branchId: trusted.branchId!,
      serviceName: trusted.intakeSnapshot.appointmentType,
    });
    if (!configurationLocked || !await trustedBookingLocationIsActive(ctx, trusted, tx)) {
      await rotateAuthority();
      return { available: false, needs_review: true, slots: [], message: "I cannot verify this location against the active booking campaign." };
    }
    const policy = await getLockedSchedulingPolicy(ctx.tenantId, tx);
    if (!policy.selfBookEnabled) {
      await rotateAuthority();
      return { available: false, needs_review: true, slots: [], message: 'This clinic requires staff review before offering self-booking times.' };
    }
    const now = new Date();
    let dayRange: { start: Date; end: Date };
    try {
      dayRange = clinicLocalDateRange(date, trusted.branchTimezone!);
    } catch {
      await rotateAuthority();
      return { available: false, needs_review: true, slots: [], message: 'Please provide one valid appointment date in the clinic timezone.' };
    }
    const earliest = new Date(now.getTime() + policy.minNoticeHours * 3_600_000);
    const latest = new Date(now.getTime() + policy.maxHorizonDays * 86_400_000);
    if (dayRange.end <= earliest || dayRange.start > latest) {
      await rotateAuthority();
      return { available: false, needs_review: true, slots: [], message: 'That date is outside this clinic’s current self-booking window. A team member can help with another date.' };
    }

    const roster = await activeBookingProviders(ctx.tenantId, trusted.branchId!, tx);
    if (!roster.providers.length || roster.overflow || roster.indistinguishable) {
      await rotateAuthority();
      await auditLive(ctx.tenantId, 'receptionist.availability.needsReview', trusted.branchId, {
        reason: !roster.providers.length ? 'provider_unavailable' : roster.overflow ? 'provider_roster_too_large' : 'provider_names_indistinguishable',
      }, tx);
      return { available: false, needs_human: true, slots: [], message: 'I cannot safely resolve the active provider roster. A team member needs to help.' };
    }
    const requestedProviderId = str(args.provider_id, 36);
    if (args.provider_id !== undefined && (!requestedProviderId || !UUID_RE.test(requestedProviderId))) {
      await rotateAuthority();
      return { available: false, needs_human: true, slots: [], message: 'I cannot verify that provider selection. A team member needs to help.' };
    }
    if (!requestedProviderId && roster.providers.length > 1) {
      await rotateAuthority();
      const providers = roster.providers.map(providerOption);
      return {
        available: false, needs_provider_selection: true, providers, slots: [],
        message: `Please choose a provider before I offer times: ${providers.map(provider => provider.display_label).join(', ')}.`,
      };
    }
    const provider = requestedProviderId
      ? roster.providers.find(candidate => candidate.id === requestedProviderId)
      : roster.providers[0];
    if (!provider) {
      await rotateAuthority();
      await auditLive(ctx.tenantId, 'receptionist.availability.needsReview', trusted.branchId, { reason: 'provider_selector_out_of_scope' }, tx);
      return { available: false, needs_human: true, slots: [], message: 'That provider is not currently bookable at this clinic location.' };
    }
    const providerProfileId = provider.id;
    const service = await resolveSchedulingService({
      tenantId: ctx.tenantId,
      service: trusted.intakeSnapshot.appointmentType,
      fallbackDurationMin: SLOT_MIN,
    }, tx);
    if (!service) {
      await rotateAuthority();
      await auditLive(ctx.tenantId, 'receptionist.availability.needsReview', trusted.branchId, { reason: 'service_ambiguous' }, tx);
      return { available: false, needs_review: true, slots: [], message: "I need a team member to confirm the service before I offer a time." };
    }
    const slots = (await getOpenSlots(ctx.tenantId, trusted.branchId!, date, service.durationMin, 6, providerProfileId, tx))
      .filter(slot => slot.startsAt >= earliest && slot.startsAt <= latest);
    await auditLive(ctx.tenantId, 'receptionist.availability.checked', trusted.branchId, {
      date, count: slots.length, campaignId: trusted.campaignId, providerProfileId,
    }, tx);
    if (slots.length === 0) {
      await rotateAuthority();
      return {
        available: false, provider: providerOption(provider), slots: [],
        message: `I don't see any openings with ${provider.user.displayName.trim()} on ${date}. Would a different day work?`,
      };
    }
    const expiresAt = new Date(now.getTime() + BOOKING_SLOT_TOKEN_TTL_MS).toISOString();
    const tokenRows = slots.map(slot => {
      const token = randomUUID();
      const evidence: BookingSlotEvidence = {
        version: 1, tenantId: ctx.tenantId, callLogId: trusted.callLogId,
        campaignId: trusted.campaignId, locationId: trusted.locationId!, branchId: trusted.branchId!,
        providerProfileId, serviceCatalogItemId: service.id, service: service.name,
        durationMin: service.durationMin, date, time: slot.time, timezone: trusted.branchTimezone!,
        intakeToolFingerprint: trusted.intakeSnapshot.bookAppointmentToolFingerprint,
        providerAgentId: trusted.providerAgentId, providerAgentVersion: trusted.providerAgentVersion,
        expiresAt,
      };
      return { slot, token, evidence };
    });
    await rotateAuthority(tokenRows);
    const selectedProvider = providerOption(provider);
    return {
      available: true,
      provider: selectedProvider,
      slots: tokenRows.map(({ slot, token }) => ({
        provider_id: providerProfileId, provider_name: selectedProvider.provider_name,
        specialty: selectedProvider.specialty, time: slot.time, label: speakTime(slot.time),
        availability_token: token, expires_at: expiresAt,
      })),
      message: `With ${selectedProvider.display_label} on ${date} I have ${speakList(slots.map(slot => slot.time))}. Which works best for you?`,
    };
    }, { timeout: BOOKING_TRANSACTION_TIMEOUT_MS });
  } catch (error) {
    if (!isBookingContentionError(error)) throw error;
    return {
      available: false,
      needs_review: true,
      retryable: true,
      slots: [],
      message: 'I could not safely refresh appointment availability because the clinic configuration is being updated. Please try again or ask the front desk.',
    };
  }
}

type BookingTransactionResult =
  | { kind: 'booked'; tenantId: string; appointmentId: string; requestId: string; patientId: string; firstName: string; email: string | null; phone: string | null; service: string; startsAt: Date; timezone: string; locationName: string; locationAddress: string | null; providerName: string | null; smsEnabled: boolean; emailEnabled: boolean; messagingConsent: boolean | null; duplicate: boolean }
  | { kind: 'provider_selection'; providers: BookingProviderOption[]; message: string }
  | { kind: 'review'; requestId: string; duplicate: boolean; message: string }
  | { kind: 'rejected'; message: string };

/** book_appointment(...) → exact attestation validation + one call-scoped outcome. */
export async function bookAppointment(ctx: ToolContext, args: Record<string, unknown>) {
  const trusted = ctx.trustedBooking;
  if (!trusted || !ctx.callId || trusted.callLogId.length === 0) {
    return { booked: false, needs_human: true, message: 'I cannot bind this request to the exact active call and booking configuration. Please contact the front desk.' };
  }
  const validation = validateAttestedBookingArgs(trusted.intakeSnapshot, args);
  // Typed review columns are derived only from schema-recognized, valid scalar
  // answers. Raw provider arguments are never allowed to bypass the attested
  // contract merely because the overall request is being routed to review.
  const recognizedAnswers = validation.answers ?? {};
  const firstName = sanitizeText(recognizedAnswers.first_name, MAX_NAME);
  const lastName = sanitizeText(recognizedAnswers.last_name, MAX_NAME);
  const email = typeof recognizedAnswers.email === 'string' ? recognizedAnswers.email.trim() : null;
  const messagingConsent = typeof recognizedAnswers.messaging_consent === 'boolean'
    ? recognizedAnswers.messaging_consent
    : null;
  const service = trusted.intakeSnapshot.appointmentType;
  const phone = validPhone(trusted.observedPhone);
  const persistableAnswers = validation.answers
    ? Object.fromEntries(Object.entries(validation.answers).filter(([key]) => key !== 'availability_token'))
    : null;
  const persistedAnswers = validation.answers
    ? boundedCanonicalObject({ ...persistableAnswers, observed_phone: phone })
    : null;
  const answerIssues = persistedAnswers ? [] : ['answers:maximum_bytes_with_provenance'];
  const rawAnswers: Prisma.InputJsonValue = persistedAnswers
    ?? { observed_phone: phone, unpersisted: true, reason: 'invalid_or_oversized_contract_answers' };
  const date = typeof recognizedAnswers.appointment_date === 'string' ? recognizedAnswers.appointment_date : '';
  const time = typeof recognizedAnswers.appointment_time === 'string' ? recognizedAnswers.appointment_time : '';
  const requestedProviderId = typeof recognizedAnswers.provider_id === 'string' ? recognizedAnswers.provider_id : null;
  const providerSelectionConfirmed = recognizedAnswers.provider_selection_confirmed === true;
  const availabilityToken = typeof recognizedAnswers.availability_token === 'string' ? recognizedAnswers.availability_token : null;
  const startsAt = trusted.branchTimezone ? parseSlot(date, time, trusted.branchTimezone) : null;
  const idempotencyKey = `${ctx.tenantId}:${trusted.callLogId}`;

  const execute = async (forcedReviewReason?: string): Promise<BookingTransactionResult> => db.$transaction(async tx => {
    // Lock ordering is an invariant: the source call always precedes any slot.
    await acquireReceptionistCallLifecycleLock(tx, {
      tenantId: ctx.tenantId,
      providerCallId: ctx.callId!,
      participant: 'autonomous_booking',
    });
    await boundBookingTransaction(tx);
    if (!await lockBookingCampaign(tx, {
      tenantId: ctx.tenantId,
      campaignId: trusted.campaignId,
      clinicId: trusted.clinicId,
    })) {
      return { kind: 'rejected', message: 'I cannot revalidate the active clinic booking configuration. Please contact the front desk.' };
    }
    const call = await tx.receptionistCallLog.findFirst({
      where: { id: trusted.callLogId, tenantId: ctx.tenantId },
      select: {
        id: true, retellCallId: true, campaignId: true, clinicId: true, callerPhone: true,
        outcome: true, recordingConsentStatus: true, startedAt: true, createdAt: true, endedAt: true,
      },
    });
    const campaign = await tx.receptionistCampaign.findFirst({
      where: { id: trusted.campaignId, tenantId: ctx.tenantId, clinicId: trusted.clinicId, status: 'ACTIVE' },
      select: {
        id: true, clinicId: true, appointmentType: true, smsConfirmation: true, emailConfirmation: true,
        intakeSchemaRevision: true, intakeSchemaSnapshot: true, intakeSchemaFingerprint: true,
        intakeSchemaAttestedRevision: true, intakeSchemaProviderAgentId: true, intakeSchemaProviderVersion: true,
      },
    });
    const dbSnapshot = campaign?.intakeSchemaSnapshot && typeof campaign.intakeSchemaSnapshot === 'object' && !Array.isArray(campaign.intakeSchemaSnapshot)
      ? campaign.intakeSchemaSnapshot as unknown as IntakeContractSnapshot
      : null;
    const observedPhone = validPhone(call?.callerPhone);
    const activeSince = call?.startedAt ?? call?.createdAt;
    const authorityValid = Boolean(
      call && campaign && dbSnapshot
      && call.retellCallId === ctx.callId
      && call.campaignId === trusted.campaignId
      && call.clinicId === trusted.clinicId
      && call.recordingConsentStatus === 'GRANTED'
      && !call.endedAt
      && activeSince && activeSince.getTime() >= Date.now() - RECEPTIONIST_CALL_LEASE_MS
      && observedPhone === phone
      && campaign.appointmentType === trusted.intakeSnapshot.appointmentType
      && campaign.intakeSchemaAttestedRevision === campaign.intakeSchemaRevision
      && campaign.intakeSchemaFingerprint === fingerprintJson(dbSnapshot)
      && fingerprintJson(dbSnapshot) === fingerprintJson(trusted.intakeSnapshot)
      && campaign.intakeSchemaProviderAgentId === trusted.providerAgentId
      && campaign.intakeSchemaProviderVersion === trusted.providerAgentVersion,
    );
    if (!authorityValid || !call || !campaign || !dbSnapshot) {
      return { kind: 'rejected', message: 'I cannot revalidate the active call and booking configuration. Please contact the front desk.' };
    }

    const existingRequest = await tx.appointmentRequest.findFirst({
      where: { tenantId: ctx.tenantId, callLogId: trusted.callLogId },
    });
    const existingAppointment = await tx.appointment.findFirst({
      where: { tenantId: ctx.tenantId, receptionistCallLogId: trusted.callLogId, deletedAt: null },
      select: {
        id: true, patientId: true, service: true, startsAt: true,
        branch: { select: { timezone: true, name: true, location: true } },
        providerProfile: { select: { user: { select: { displayName: true } } } },
        patient: { select: { firstName: true, email: true, phone: true } },
      },
    });
    if (existingAppointment) {
      if (!existingRequest?.bookedAppointmentId || existingRequest.bookedAppointmentId !== existingAppointment.id || existingRequest.status !== 'BOOKED') {
        return { kind: 'rejected', message: 'The existing booking evidence is inconsistent. A staff member must review it.' };
      }
      return {
        kind: 'booked', tenantId: ctx.tenantId, appointmentId: existingAppointment.id, requestId: existingRequest.id,
        patientId: existingAppointment.patientId, firstName: existingAppointment.patient.firstName,
        email: existingAppointment.patient.email, phone: validPhone(existingAppointment.patient.phone),
        service: existingAppointment.service, startsAt: existingAppointment.startsAt,
        timezone: existingAppointment.branch.timezone, locationName: existingAppointment.branch.name,
        locationAddress: existingAppointment.branch.location.trim() || null,
        providerName: existingAppointment.providerProfile?.user.displayName.trim() || null,
        smsEnabled: campaign.smsConfirmation,
        emailEnabled: campaign.emailConfirmation,
        messagingConsent: typeof (existingRequest.rawCollectedFields as Record<string, unknown> | null)?.messaging_consent === 'boolean'
          ? (existingRequest.rawCollectedFields as Record<string, unknown>).messaging_consent as boolean
          : null,
        duplicate: true,
      };
    }
    // Migration-era bookings may have the request FK but lack the newly added
    // source-call column on Appointment. Treat that FK as canonical evidence:
    // repair only the unambiguous, provider-backed row and replay it. Never
    // create a second appointment for the same call.
    if (existingRequest?.status === 'BOOKED' && existingRequest.bookedAppointmentId) {
      const linkedAppointment = await tx.appointment.findFirst({
        where: { id: existingRequest.bookedAppointmentId, tenantId: ctx.tenantId, deletedAt: null },
        select: {
          id: true, patientId: true, providerProfileId: true, receptionistCallLogId: true,
          service: true, startsAt: true, branch: { select: { timezone: true, name: true, location: true } },
          providerProfile: { select: { user: { select: { displayName: true } } } },
          patient: { select: { firstName: true, email: true, phone: true } },
        },
      });
      if (!linkedAppointment || !linkedAppointment.providerProfileId
        || (linkedAppointment.receptionistCallLogId && linkedAppointment.receptionistCallLogId !== trusted.callLogId)) {
        return { kind: 'rejected', message: 'The existing booking evidence is inconsistent. A staff member must review it.' };
      }
      if (!linkedAppointment.receptionistCallLogId) {
        await tx.appointment.update({
          where: { id: linkedAppointment.id },
          data: { receptionistCallLogId: trusted.callLogId },
        });
      }
      return {
        kind: 'booked', tenantId: ctx.tenantId, appointmentId: linkedAppointment.id, requestId: existingRequest.id,
        patientId: linkedAppointment.patientId, firstName: linkedAppointment.patient.firstName,
        email: linkedAppointment.patient.email, phone: validPhone(linkedAppointment.patient.phone),
        service: linkedAppointment.service, startsAt: linkedAppointment.startsAt,
        timezone: linkedAppointment.branch.timezone, locationName: linkedAppointment.branch.name,
        locationAddress: linkedAppointment.branch.location.trim() || null,
        providerName: linkedAppointment.providerProfile?.user.displayName.trim() || null,
        smsEnabled: campaign.smsConfirmation,
        emailEnabled: campaign.emailConfirmation,
        messagingConsent: typeof (existingRequest.rawCollectedFields as Record<string, unknown> | null)?.messaging_consent === 'boolean'
          ? (existingRequest.rawCollectedFields as Record<string, unknown>).messaging_consent as boolean
          : null,
        duplicate: true,
      };
    }
    if (existingRequest && !['PENDING_REVIEW', 'MISSING_INFO'].includes(existingRequest.status)) {
      return { kind: 'rejected', message: 'This appointment request already has a terminal staff decision. A staff member must review it.' };
    }
    if (call.outcome === 'BOOKED') return { kind: 'rejected', message: 'The call is marked booked without canonical appointment evidence. A staff member must review it.' };
    if (call.outcome !== 'IN_PROGRESS') {
      return { kind: 'rejected', message: 'This call already has a different terminal outcome. A staff member must review it.' };
    }

    // Bind review requests to a patient only when this exact provider call has
    // durable identity-verification evidence. Phone/name similarity is useful
    // intake data, but never authority to link an unrelated appointment later.
    const existingPatients = phone ? await patientsByCanonicalPhone(ctx.tenantId, phone, tx) : [];
    let verifiedExistingPatientId: string | null = null;
    if (existingPatients.length) {
      const proof = await tx.idempotencyKey.findUnique({
        where: { scope_key: { scope: 'receptionist.voice-identity', key: `${ctx.tenantId}:${ctx.callId}` } },
        select: { resultId: true },
      });
      if (proof?.resultId && existingPatients.some(patient => patient.id === proof.resultId)) {
        verifiedExistingPatientId = proof.resultId;
      }
    }

    let locationValid = false;
    if (trusted.locationId && trusted.branchId && trusted.branchTimezone) {
      const eligible = trusted.intakeSnapshot.eligibleLocationIds;
      const location = await tx.receptionistLocation.findFirst({
        where: {
          id: trusted.locationId, tenantId: ctx.tenantId, clinicId: trusted.clinicId,
          branchId: trusted.branchId, active: true, branch: { active: true, timezone: trusted.branchTimezone },
        },
        select: { id: true },
      });
      locationValid = Boolean(location && (!eligible.length || eligible.includes(trusted.locationId)));
    }

    const review = async (reason: string, missingFields: string[], message: string): Promise<BookingTransactionResult> => {
      const sameReview = existingRequest
        && existingRequest.status !== 'BOOKED'
        && existingRequest.outcomeReason === reason
        && fingerprintJson(existingRequest.rawCollectedFields) === fingerprintJson(rawAnswers);
      if (sameReview) return { kind: 'review', requestId: existingRequest.id, duplicate: true, message };
      if (existingRequest?.status === 'REJECTED') return { kind: 'review', requestId: existingRequest.id, duplicate: true, message: 'The front desk has already reviewed this request. Please contact them for assistance.' };
      const request = existingRequest
        ? await tx.appointmentRequest.update({
          where: { id: existingRequest.id },
          data: {
            branchId: trusted.branchId, campaignId: trusted.campaignId, requestedService: service,
            ...(verifiedExistingPatientId ? { patientId: verifiedExistingPatientId } : {}),
            collectedName: firstName && lastName ? `${firstName} ${lastName}` : null,
            collectedPhone: phone, collectedEmail: email, rawCollectedFields: rawAnswers,
            requestedDateTime: startsAt, status: 'MISSING_INFO', missingFields, outcomeReason: reason,
          },
          select: { id: true },
        })
        : await tx.appointmentRequest.create({
          data: {
            tenantId: ctx.tenantId, branchId: trusted.branchId, campaignId: trusted.campaignId,
            patientId: verifiedExistingPatientId,
            callLogId: trusted.callLogId, requestedService: service,
            collectedName: firstName && lastName ? `${firstName} ${lastName}` : null,
            collectedPhone: phone, collectedEmail: email, rawCollectedFields: rawAnswers,
            requestedDateTime: startsAt, source: 'ai_receptionist', status: 'MISSING_INFO',
            missingFields, outcomeReason: reason,
          },
          select: { id: true },
        });
      await tx.idempotencyKey.upsert({
        where: { scope_key: { scope: 'receptionist.live-booking', key: idempotencyKey } },
        update: { tenantId: ctx.tenantId, resultId: request.id },
        create: { tenantId: ctx.tenantId, scope: 'receptionist.live-booking', key: idempotencyKey, resultId: request.id },
      });
      await auditLive(ctx.tenantId, existingRequest ? 'receptionist.appointmentRequest.corrected' : 'receptionist.appointmentRequest.needsReview', request.id, {
        reason, via: 'live_call', callLogId: trusted.callLogId,
      }, tx);
      await tx.businessEvent.create({ data: {
        tenantId: ctx.tenantId, eventType: existingRequest ? 'receptionist.appointmentRequest.corrected' : 'receptionist.appointmentRequest.created',
        entityType: 'appointmentRequest', entityId: request.id, sourceModule: 'receptionist',
        payload: { status: 'MISSING_INFO', live: true, callLogId: trusted.callLogId },
      } });
      return { kind: 'review', requestId: request.id, duplicate: false, message };
    };

    if (forcedReviewReason) return review(forcedReviewReason, ['preferredDateTime'], `I'm sorry — that time was just taken. I recorded the same request for staff review.`);
    let roster: Awaited<ReturnType<typeof activeBookingProviders>> | null = null;
    if (locationValid && trusted.locationId && trusted.branchId) {
      const configurationLocked = await lockBookingConfiguration(tx, {
        tenantId: ctx.tenantId,
        campaignId: trusted.campaignId,
        clinicId: trusted.clinicId,
        locationId: trusted.locationId,
        branchId: trusted.branchId,
        serviceName: trusted.intakeSnapshot.appointmentType,
      });
      locationValid = configurationLocked && await trustedBookingLocationIsActive(ctx, trusted, tx);
      if (locationValid) {
        roster = await activeBookingProviders(ctx.tenantId, trusted.branchId, tx);
        if (args.provider_id === undefined && roster.providers.length > 1 && !roster.overflow && !roster.indistinguishable) {
          const providers = roster.providers.map(providerOption);
          return {
            kind: 'provider_selection',
            providers,
            message: `Please choose and confirm a provider before booking: ${providers.map(provider => provider.display_label).join(', ')}.`,
          };
        }
      }
    }
    if (!validation.ok || answerIssues.length) {
      const issues = [...(!validation.ok ? validation.issues : []), ...answerIssues];
      return review(`Attested booking arguments failed validation: ${issues.join(', ')}`, issues, 'I need a team member to review the information before booking.');
    }
    if (!locationValid || !roster) {
      return review('Campaign location did not resolve to one active mapped branch', ['preferredLocation'], 'I need a team member to confirm the clinic location before booking.');
    }
    if (roster.overflow || roster.indistinguishable || !roster.providers.length) {
      return review(
        roster.indistinguishable ? 'Active providers cannot be safely distinguished by name and specialty' : 'Active provider roster is unavailable or exceeds the autonomous limit',
        ['preferredProvider'],
        'A team member needs to confirm the provider before booking.',
      );
    }
    if (!startsAt || !firstName || !lastName) return review('Required booking identity or date/time could not be parsed', ['preferredDateTime'], 'I need a team member to confirm the date, time, and patient name before booking.');

    const policy = await getLockedSchedulingPolicy(ctx.tenantId, tx);
    const now = new Date();
    const earliest = new Date(now.getTime() + policy.minNoticeHours * 3_600_000);
    const latest = new Date(now.getTime() + policy.maxHorizonDays * 86_400_000);
    if (!policy.selfBookEnabled || startsAt < earliest || startsAt > latest) {
      return review('Canonical self-booking policy does not permit the requested time', ['schedulingPolicy'], 'A team member needs to review this appointment request.');
    }
    const schedulingService = await resolveSchedulingService({ tenantId: ctx.tenantId, service, fallbackDurationMin: SLOT_MIN }, tx);
    if (!schedulingService) {
      return review('Configured service is not canonical', ['preferredService'], 'A team member needs to confirm the service before booking.');
    }
    const selectedProvider = requestedProviderId
      ? roster.providers.find(provider => provider.id === requestedProviderId)
      : roster.providers.length === 1 ? roster.providers[0] : null;
    if (!selectedProvider) {
      return review('Selected provider is inactive, cross-branch, or no longer in the attested location roster', ['preferredProvider'], 'That provider is not currently bookable at this clinic location. A team member needs to help.');
    }
    if (roster.providers.length > 1 && !providerSelectionConfirmed) {
      return {
        kind: 'provider_selection',
        providers: roster.providers.map(providerOption),
        message: 'Please explicitly confirm the selected provider before I book the appointment.',
      };
    }
    const providerProfileId = selectedProvider.id;
    // Hold the exact provider and user rows stable through the slot check and
    // insert so deactivation or branch reassignment cannot race the booking.
    const lockedProvider = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT p.id
      FROM "ProviderProfile" p
      JOIN "User" u ON u.id = p."userId"
      WHERE p.id = ${providerProfileId}::uuid
        AND p."tenantId" = ${ctx.tenantId}::uuid
        AND p."branchId" = ${trusted.branchId!}::uuid
        AND u."tenantId" = ${ctx.tenantId}::uuid
        AND u.active = true
      FOR SHARE OF p, u
    `;
    if (lockedProvider.length !== 1) {
      return review('Selected provider changed while the booking was being confirmed', ['preferredProvider'], 'That provider is no longer available at this clinic location. A team member needs to help.');
    }
    const slotProof = availabilityToken
      ? await tx.idempotencyKey.findUnique({
        where: { scope_key: { scope: 'receptionist.voice-booking-slot', key: `${ctx.tenantId}:${trusted.callLogId}:${availabilityToken}` } },
        select: { id: true, tenantId: true, resultId: true, createdAt: true },
      })
      : null;
    const slotEvidence = availabilityToken ? parseBookingSlotEvidence(slotProof?.resultId ?? null, availabilityToken) : null;
    const slotEvidenceValid = Boolean(
      slotProof && slotEvidence
      && slotProof.tenantId === ctx.tenantId
      && slotEvidence.tenantId === ctx.tenantId
      && slotEvidence.callLogId === trusted.callLogId
      && slotEvidence.campaignId === trusted.campaignId
      && slotEvidence.locationId === trusted.locationId
      && slotEvidence.branchId === trusted.branchId
      && slotEvidence.providerProfileId === providerProfileId
      && slotEvidence.serviceCatalogItemId === schedulingService.id
      && slotEvidence.service === schedulingService.name
      && slotEvidence.durationMin === schedulingService.durationMin
      && slotEvidence.date === date
      && slotEvidence.time === time
      && slotEvidence.timezone === trusted.branchTimezone
      && slotEvidence.intakeToolFingerprint === trusted.intakeSnapshot.bookAppointmentToolFingerprint
      && slotEvidence.providerAgentId === trusted.providerAgentId
      && slotEvidence.providerAgentVersion === trusted.providerAgentVersion
      && Date.parse(slotEvidence.expiresAt) > Date.now()
      && slotProof.createdAt.getTime() >= Date.now() - BOOKING_SLOT_TOKEN_TTL_MS,
    );
    if (!slotEvidenceValid || !slotProof) {
      return review('Availability evidence is missing, expired, altered, cross-call, or deployment-drifted', ['availabilityToken'], 'I need to check current availability again before booking that time.');
    }
    if (existingPatients.length && !verifiedExistingPatientId) {
      return review(existingPatients.length > 1 ? 'Patient identity is ambiguous' : 'Existing patient identity was not verified for this call', ['identityVerification'], 'I need identity verification or front desk assistance before linking this booking.');
    }
    if ((policy.requireEligibilityForSelfBook || policy.requireIntakeForSelfBook) && !verifiedExistingPatientId) {
      return review('Canonical pre-visit policy requires an existing verified patient', ['preVisitRequirements'], 'A team member must review eligibility or intake requirements before booking.');
    }
    if (verifiedExistingPatientId) {
      const unmet = await unmetPreVisitRequirements(ctx.tenantId, verifiedExistingPatientId, policy, tx);
      if (unmet.length) return review(`Canonical pre-visit requirements are incomplete: ${unmet.join(', ')}`, unmet, 'A team member must review eligibility or intake requirements before booking.');
    }

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`receptionist-book-slot:${ctx.tenantId}:${providerProfileId}:${startsAt.toISOString()}`})::bigint)`;
    const slotConflict = await findSlotConflict({ tenantId: ctx.tenantId, providerProfileId, startsAt, durationMin: schedulingService.durationMin }, tx);
    if (slotConflict) return review(`Canonical scheduler rejected the slot: ${slotConflict}`, ['preferredDateTime'], `I'm sorry — that time is unavailable. I recorded the same request for staff review.`);
    const localSlotDate = formatClinicInstant(startsAt, trusted.branchTimezone!).date;
    const canonicalSlots = await computeProviderSlots({
      tenantId: ctx.tenantId,
      providerProfileId,
      dateISO: localSlotDate,
      durationMin: schedulingService.durationMin,
    }, tx);
    if (!canonicalSlots.some(slot => slot.startsAt.getTime() === startsAt.getTime())) {
      return review('Canonical scheduler rejected an off-grid slot', ['preferredDateTime'], `I'm sorry — that time is not an available appointment slot. I recorded the same request for staff review.`);
    }
    const consumed = await tx.idempotencyKey.deleteMany({
      where: { id: slotProof.id, tenantId: ctx.tenantId, scope: 'receptionist.voice-booking-slot' },
    });
    if (consumed.count !== 1) {
      return review('Availability evidence was already consumed', ['availabilityToken'], 'I need to check current availability again before booking that time.');
    }
    // A successful call can have only one authoritative outcome. Retire every
    // sibling offer in the same transaction as consuming the selected token;
    // a concurrent availability rotation cannot reissue because it takes the
    // same call lifecycle lock and revalidates the terminal call afterwards.
    await tx.idempotencyKey.deleteMany({
      where: {
        tenantId: ctx.tenantId,
        scope: 'receptionist.voice-booking-slot',
        key: { startsWith: `${ctx.tenantId}:${trusted.callLogId}:` },
      },
    });

    // Lock order remains call -> configuration -> provider slot -> patient lifecycle.
    const activePatient = verifiedExistingPatientId
      ? await lockActivePatient(tx, { tenantId: ctx.tenantId, patientId: verifiedExistingPatientId, branchId: trusted.branchId! })
      : null;
    let patient = activePatient ? { id: activePatient.id } : null;
    if (verifiedExistingPatientId && !patient) {
      return review('Verified patient is no longer active', ['identityVerification'], 'A team member must review the patient record before booking.');
    }
    if (!patient) {
      const newIdentity = { firstName, lastName, phone, email };
      await lockPatientIdentities(tx, ctx.tenantId, [newIdentity]);
      if (await findPatientIdentityCollision(tx, ctx.tenantId, newIdentity)) {
        return review('Patient identity matches an existing record that was not verified for this call', ['identityVerification'], 'A team member must verify the patient record before booking.');
      }
      patient = await tx.patient.create({
        data: { tenantId: ctx.tenantId, branchId: trusted.branchId!, firstName, lastName, phone, email, lifecycleStage: 'NEW' },
        select: { id: true },
      });
    }
    const endsAt = new Date(startsAt.getTime() + schedulingService.durationMin * 60_000);
    const appointment = await tx.appointment.create({
      data: {
        tenantId: ctx.tenantId, branchId: trusted.branchId!, patientId: patient.id,
        providerProfileId, providerRef: providerProfileId, service: schedulingService.name,
        serviceCatalogItemId: schedulingService.id, receptionistCallLogId: trusted.callLogId,
        startsAt, endsAt, status: 'CONFIRMED', channel: 'CALL',
      },
      select: { id: true },
    });
    const request = existingRequest
      ? await tx.appointmentRequest.update({
        where: { id: existingRequest.id },
        data: {
          branchId: trusted.branchId, patientId: patient.id, campaignId: trusted.campaignId,
          requestedService: service, requestedDateTime: startsAt,
          collectedName: `${firstName} ${lastName}`, collectedPhone: phone, collectedEmail: email,
          rawCollectedFields: rawAnswers, status: 'BOOKED', missingFields: [],
          bookedAppointmentId: appointment.id, outcomeReason: 'Booked live by AI receptionist',
        },
        select: { id: true },
      })
      : await tx.appointmentRequest.create({
        data: {
          tenantId: ctx.tenantId, branchId: trusted.branchId, patientId: patient.id,
          campaignId: trusted.campaignId, callLogId: trusted.callLogId,
          requestedService: service, requestedDateTime: startsAt,
          collectedName: `${firstName} ${lastName}`, collectedPhone: phone, collectedEmail: email,
          rawCollectedFields: rawAnswers, source: 'ai_receptionist', status: 'BOOKED',
          missingFields: [], bookedAppointmentId: appointment.id, outcomeReason: 'Booked live by AI receptionist',
        },
        select: { id: true },
      });
    if (messagingConsent !== null) {
      await tx.consentEvent.createMany({ data: (['SMS', 'EMAIL'] as const).map(purpose => ({
        tenantId: ctx.tenantId,
        patientId: patient.id,
        purpose,
        granted: messagingConsent,
        source: 'receptionist_attested_call',
        metadata: { callLogId: trusted.callLogId, appointmentId: appointment.id },
      })) });
    }
    if (messagingConsent !== false) {
      const channels = [
        campaign.smsConfirmation && phone ? 'sms' : null,
        campaign.emailConfirmation && email ? 'email' : null,
      ].filter((channel): channel is 'sms' | 'email' => channel !== null);
      if (channels.length) await tx.notificationEvent.createMany({
        data: channels.map(channel => ({
          tenantId: ctx.tenantId,
          appointmentId: appointment.id,
          patientId: patient.id,
          recipientType: 'patient',
          channel,
          status: 'queued',
          attempts: 0,
          consentChecked: false,
          consentResult: messagingConsent === true ? 'granted_unchecked' : 'not_recorded_transactional',
          source: CONFIRMATION_OUTBOX_SOURCE,
          idempotencyKey: `${appointment.id}:${channel}`,
        })),
        skipDuplicates: true,
      });
    }
    await tx.idempotencyKey.upsert({
      where: { scope_key: { scope: 'receptionist.live-booking', key: idempotencyKey } },
      update: { tenantId: ctx.tenantId, resultId: request.id },
      create: { tenantId: ctx.tenantId, scope: 'receptionist.live-booking', key: idempotencyKey, resultId: request.id },
    });
    await auditLive(ctx.tenantId, 'receptionist.appointment.booked', appointment.id, {
      branchId: trusted.branchId, appointmentRequestId: request.id, callLogId: trusted.callLogId,
      providerProfileId, serviceCatalogItemId: schedulingService.id,
      intakeToolFingerprint: trusted.intakeSnapshot.bookAppointmentToolFingerprint,
      providerAgentId: trusted.providerAgentId, providerAgentVersion: trusted.providerAgentVersion,
      via: 'live_call', messagingConsent,
    }, tx);
    await tx.businessEvent.create({ data: {
      tenantId: ctx.tenantId, eventType: 'receptionist.appointment.booked', entityType: 'appointment',
      entityId: appointment.id, sourceModule: 'receptionist',
      payload: {
        appointmentRequestId: request.id, callLogId: trusted.callLogId, providerProfileId,
        serviceCatalogItemId: schedulingService.id,
        intakeToolFingerprint: trusted.intakeSnapshot.bookAppointmentToolFingerprint,
        providerAgentId: trusted.providerAgentId, providerAgentVersion: trusted.providerAgentVersion,
        live: true, messagingConsent,
      },
    } });
    await tx.receptionistCallLog.update({ where: { id: trusted.callLogId }, data: { outcome: 'BOOKED' } });
    return {
      kind: 'booked', tenantId: ctx.tenantId, appointmentId: appointment.id, requestId: request.id, patientId: patient.id,
      firstName, email, phone, service: schedulingService.name, startsAt, timezone: trusted.branchTimezone!,
      locationName: selectedProvider.branch.name,
      locationAddress: selectedProvider.branch.location.trim() || null,
      providerName: selectedProvider.user.displayName.trim() || null,
      smsEnabled: campaign.smsConfirmation, emailEnabled: campaign.emailConfirmation, messagingConsent, duplicate: false,
    };
  }, { timeout: BOOKING_TRANSACTION_TIMEOUT_MS });

  let result: BookingTransactionResult;
  try {
    result = await execute();
  } catch (error) {
    if (isBookingContentionError(error)) {
      return { booked: false, needs_review: true, retryable: true, message: 'I could not safely confirm that time while the clinic schedule was changing. Please try availability again or ask the front desk.' };
    }
    if (!isDoubleBookConflictError(error)) throw error;
    try {
      result = await execute('The canonical appointment constraint reported that the selected slot was taken concurrently');
    } catch (retryError) {
      if (!isBookingContentionError(retryError)) throw retryError;
      return { booked: false, needs_review: true, retryable: true, message: 'I could not safely confirm that time while the clinic schedule was changing. Please try availability again or ask the front desk.' };
    }
  }
  if (result.kind === 'rejected') return { booked: false, needs_human: true, message: result.message };
  if (result.kind === 'provider_selection') return {
    booked: false,
    needs_provider_selection: true,
    providers: result.providers,
    message: result.message,
  };
  if (result.kind === 'review') return { booked: false, needs_review: true, duplicate: result.duplicate, appointment_request_id: result.requestId, message: result.message };

  const localLabel = localAppointmentLabel(result.startsAt, result.timezone);
  const timezoneLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: result.timezone,
    timeZoneName: 'long',
  }).formatToParts(result.startsAt).find(part => part.type === 'timeZoneName')?.value ?? result.timezone;
  const spokenLocation = [result.locationName, result.locationAddress].filter(Boolean).join(', ');
  const spokenProvider = result.providerName ? `, with ${result.providerName}` : '';
  const spokenBooking = `${result.service} on ${localLabel} ${timezoneLabel} at ${spokenLocation}${spokenProvider}`;
  // Both the first response and canonical replays drain the same durable
  // outbox. Already accepted rows no-op; queued/failed (or stale retrying)
  // rows are claimable, so a process failure after booking commit is repaired
  // without creating another appointment or another accepted send.
  const confirmations = await processAppointmentConfirmations({
    tenantId: result.tenantId,
    appointmentId: result.appointmentId,
    messagingConsent: result.messagingConsent,
    smsEnabled: result.smsEnabled,
    emailEnabled: result.emailEnabled,
    phone: result.phone,
    email: result.email,
  });
  const acceptedNow = confirmations.sms.acceptedNow || confirmations.email.acceptedNow;
  return {
    booked: true, duplicate: result.duplicate || undefined, appointment_id: result.appointmentId,
    starts_at: result.startsAt.toISOString(), timezone: result.timezone,
    spoken_time: `${localLabel} ${timezoneLabel}`,
    location_name: result.locationName, location_address: result.locationAddress,
    provider_name: result.providerName, service: result.service,
    sms_sent: false, sms_accepted: confirmations.sms.acceptedNow, sms_status: confirmations.sms.status,
    email_sent: false, email_accepted: confirmations.email.acceptedNow, email_status: confirmations.email.status,
    message: result.duplicate
      ? `You're already booked for ${spokenBooking}.${acceptedNow ? ' A pending confirmation was accepted by the messaging provider.' : ''}`
      : `Perfect, ${result.firstName} — you're booked for ${spokenBooking}.${acceptedNow ? ' A confirmation was accepted by the messaging provider.' : ''}`,
  };
}

export async function handleAgentTool(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  if (name === 'record_recording_preference') {
    const decision = str(args.recording_decision)?.toUpperCase();
    if (!ctx.callId || !['GRANTED', 'REFUSED', 'WITHDRAWN'].includes(decision ?? '')) {
      return { recorded: false, message: 'I could not record that preference. I will keep this call metadata-only and connect you with staff.' };
    }
    const call = await db.receptionistCallLog.findFirst({
      where: { tenantId: ctx.tenantId, retellCallId: ctx.callId },
      select: {
        id: true,
        recordingConsentStatus: true,
        clinic: { select: { id: true, name: true, complianceDisclosure: true } },
        campaign: { select: { agent: { select: { name: true } } } },
      },
    });
    if (!call?.clinic) return { recorded: false, message: 'I could not bind that preference to the exact clinic disclosure. I will keep this call metadata-only and connect you with staff.' };
    if (decision === 'GRANTED' && ['REFUSED', 'WITHDRAWN'].includes(call.recordingConsentStatus)) {
      return {
        recorded: false,
        decision: call.recordingConsentStatus,
        metadata_only: true,
        message: 'Your earlier refusal or withdrawal remains in effect for this call. I will keep it metadata-only and can connect you with staff.',
      };
    }
    const configuredAgents = call.campaign?.agent
      ? [call.campaign.agent]
      : await db.receptionistAgent.findMany({ where: { tenantId: ctx.tenantId, clinicId: call.clinic.id, active: true }, select: { name: true }, take: 2 });
    if (configuredAgents.length !== 1) {
      return { recorded: false, message: 'I could not bind that preference to one configured receptionist disclosure. I will keep this call metadata-only and connect you with staff.' };
    }
    const disclosureText = renderRecordingDisclosure({
      agentName: configuredAgents[0].name,
      clinicName: call.clinic.name,
      clinicDisclosure: call.clinic.complianceDisclosure,
    });
    let restriction = null;
    if (decision !== 'GRANTED') restriction = await restrictCallToBasicAttributes(ctx.callId);
    await recordRecordingConsent({
      tenantId: ctx.tenantId,
      callLogId: call.id,
      decision: decision as 'GRANTED' | 'REFUSED' | 'WITHDRAWN',
      disclosureTextHash: disclosureEvidenceHash(disclosureText),
      jurisdiction: str(args.jurisdiction, 80),
      source: 'retell_signed_consent_tool',
      auditMetadata: {
        decision,
        clinicId: call.clinic.id,
        providerRestrictionApplied: restriction?.applied ?? false,
        providerRestrictionOk: restriction?.ok ?? true,
      },
    });
    return {
      recorded: true,
      decision,
      metadata_only: true,
      message: decision === 'GRANTED'
        ? 'Thank you. Your preference is recorded. This pilot remains metadata-only unless the approved retention workflow applies.'
        : 'Your preference is recorded. I will not retain call recording or transcript artifacts. I can connect you with staff instead.',
    };
  }
  if (name === 'verify_patient_identity') return verifyPatientIdentity(ctx, args);
  if (name === 'list_upcoming_appointments') return listUpcomingAppointments(ctx);
  if (name === 'prepare_appointment_change') return prepareAppointmentChange(ctx, args);
  if (name === 'cancel_appointment') return cancelAppointment(ctx, args);
  if (name === 'reschedule_appointment') return rescheduleAppointment(ctx, args);
  if (name === 'record_do_not_call') return recordDoNotCall(ctx, args);
  if (name === 'list_booking_providers') return listBookingProviders(ctx);
  if (name === 'check_availability') return checkAvailability(ctx, args);
  if (name === 'book_appointment') return bookAppointment(ctx, args);
  if (name === 'request_human_handoff') return requestHumanHandoff(ctx, args);
  if (name === 'take_message') return takeMessage(ctx, args);
  if (name === 'report_emergency') return reportEmergency(ctx, args);
  return { error: 'unknown_function', message: "I'm not able to help with that just yet." };
}
