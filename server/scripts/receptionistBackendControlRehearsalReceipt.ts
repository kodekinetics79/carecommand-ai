import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

export const RECEPTIONIST_BACKEND_REHEARSAL_SCHEMA = 'carecommand.receptionist.synthetic-backend-control-rehearsal.v2' as const;
export const RECEPTIONIST_BACKEND_REHEARSAL_VERSION = 'v2.0.0' as const;

export const EXTERNAL_BLOCKED_VOICE_CAPABILITIES = [
  'LLM_RESPONSE_QUALITY',
  'STT_ACCURACY',
  'TTS_AUDIO_QUALITY',
  'AUDIO_TRANSPORT',
  'TURN_TAKING',
  'SPOKEN_DISCLOSURE_ORDER',
  'END_TO_END_VOICE_LATENCY',
  'INTERRUPTION_HANDLING',
  'REAL_PROVIDER_TRANSFER',
] as const;

export const BACKEND_REHEARSAL_CONTROLS = [
  'MANDATORY_DISCLOSURE_CONFIGURATION',
  'FORGED_CALLBACK_REJECTION',
  'CROSS_TENANT_CALLBACK_ISOLATION',
  'CALLBACK_REPLAY_IDEMPOTENCY',
  'RECORDING_REFUSAL',
  'IDENTITY_FAILURE_LOCKOUT',
  'EMERGENCY_AND_HUMAN_ESCALATION',
  'CANONICAL_SLOT_COLLISION',
  'AUTHENTICATED_VOICE_CONSENT_ROUTE',
  'OUTBOUND_POSITIVE_CONSENT_GATE',
  'PROVIDER_INTENT_SUBMISSION_CALLBACK_CORRELATION',
  'OUTBOUND_OPT_OUT_REPLAY',
  'CONCURRENT_GLOBAL_DNC_CONVERGENCE',
  'DNC_SUPPRESSION_GATE',
  'QUIET_HOURS_GATE',
  'CONCURRENCY_GATE',
  'VOICE_SPEND_GATE',
  'OPERATOR_KILL_SWITCH',
  'PROVIDER_ACCEPTANCE_UNCERTAINTY',
  'PROCESS_ENV_SECRET_ISOLATION',
  'EXTERNAL_NETWORK_FENCE',
] as const;

export const BACKEND_REHEARSAL_COVERAGE = [
  'SIGNED_RAW_BODY_CALLBACKS',
  'RECORDING_CONSENT_AND_REFUSAL',
  'IDENTITY_BEFORE_PHI',
  'MINIMUM_NECESSARY_INTAKE_NOTE',
  'CANONICAL_DATABASE_SLOT_BOOKING',
  'TRUTHFUL_REVIEW_HANDOFF',
  'GOVERNED_OUTBOUND_AUTHORITY',
  'PROVIDER_UNCERTAINTY_RETRY_FENCE',
  'TENANT_ISOLATION',
  'RECEIPT_INTEGRITY_AND_REDACTION',
] as const;

export const REDACTED_EVIDENCE_CLASSES = [
  'PERSON_IDENTIFIERS',
  'CONTACT_COORDINATES',
  'BIRTH_DATES',
  'RAW_CALL_TEXT',
  'RECORDING_LOCATIONS',
  'PROVIDER_CREDENTIALS',
  'WEBHOOK_SIGNATURES',
  'CORRELATION_SECRETS',
  'DATABASE_ROW_IDENTIFIERS',
  'APPOINTMENT_DETAILS',
] as const;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const sha1Schema = z.string().regex(/^[0-9a-f]{40}$/);
const countSchema = z.number().int().nonnegative();

const evidenceCountsSchema = z.object({
  callLogs: countSchema,
  canonicalAppointments: countSchema,
  bookingRequests: countSchema,
  recordingConsentEvents: countSchema,
  voiceConsentEvents: countSchema,
  providerIntents: countSchema,
  providerSubmissions: countSchema,
  callbackClaims: countSchema,
  auditEvents: countSchema,
  businessEvents: countSchema,
  staffTasks: countSchema,
  operationalSignals: countSchema,
  usageRecords: countSchema,
  suppressionRecords: countSchema,
}).strict();

const evidenceBindingsSchema = z.object({
  callLogsSha256: sha256Schema,
  canonicalAppointmentsSha256: sha256Schema,
  bookingRequestsSha256: sha256Schema,
  recordingConsentEventsSha256: sha256Schema,
  voiceConsentEventsSha256: sha256Schema,
  providerIntentsSha256: sha256Schema,
  providerSubmissionsSha256: sha256Schema,
  callbackClaimsSha256: sha256Schema,
  auditEventsSha256: sha256Schema,
  businessEventsSha256: sha256Schema,
  staffTasksSha256: sha256Schema,
  operationalSignalsSha256: sha256Schema,
  usageRecordsSha256: sha256Schema,
  suppressionRecordsSha256: sha256Schema,
}).strict();

const receiptPayloadSchema = z.object({
  schema: z.literal(RECEPTIONIST_BACKEND_REHEARSAL_SCHEMA),
  scenarioVersion: z.literal(RECEPTIONIST_BACKEND_REHEARSAL_VERSION),
  rehearsalKind: z.literal('SYNTHETIC_BACKEND_RECEPTIONIST_CONTROL_REHEARSAL'),
  mode: z.object({
    provider: z.literal('MOCKED_PROVIDER_SEAM'),
    data: z.literal('SYNTHETIC_ONLY'),
    network: z.literal('EXTERNAL_BLOCKED_LOOPBACK_DATABASE_ONLY'),
    externalWrites: z.literal(false),
  }).strict(),
  source: z.object({
    gitCommit: sha1Schema,
    gitTree: sha1Schema,
    scenarioInputSha256: sha256Schema,
    runNonceSha256: sha256Schema,
    evidenceBindingSaltSha256: sha256Schema,
  }).strict(),
  verdict: z.literal('BACKEND_CONTROL_REHEARSAL_PASSED'),
  autonomousPilotReady: z.literal(false),
  checksumMeaning: z.literal('INTEGRITY_CHECKSUM_NOT_INDEPENDENT_ATTESTATION'),
  externalBlockedCapabilities: z.array(z.enum(EXTERNAL_BLOCKED_VOICE_CAPABILITIES)).length(EXTERNAL_BLOCKED_VOICE_CAPABILITIES.length),
  journeyResults: z.object({
    inboundBackendControls: z.literal('PASSED'),
    outboundBackendControls: z.literal('PASSED'),
    providerVoiceRuntime: z.literal('EXTERNAL_BLOCKED'),
  }).strict(),
  evidenceCounts: evidenceCountsSchema,
  evidenceBindings: evidenceBindingsSchema,
  safetyControls: z.array(z.enum(BACKEND_REHEARSAL_CONTROLS)).length(BACKEND_REHEARSAL_CONTROLS.length),
  coverage: z.array(z.enum(BACKEND_REHEARSAL_COVERAGE)).length(BACKEND_REHEARSAL_COVERAGE.length),
  redaction: z.object({
    status: z.literal('PASSED'),
    omittedClasses: z.array(z.enum(REDACTED_EVIDENCE_CLASSES)).length(REDACTED_EVIDENCE_CLASSES.length),
    adversarialNotePersistence: z.literal('DATABASE_ONLY_NOT_RECEIPT'),
  }).strict(),
}).strict();

const receiptSchema = receiptPayloadSchema.extend({
  integrity: z.object({
    algorithm: z.literal('SHA256'),
    canonicalPayloadSha256: sha256Schema,
  }).strict(),
}).strict();

export type ReceptionistBackendRehearsalPayload = z.infer<typeof receiptPayloadSchema>;
export type ReceptionistBackendRehearsalReceipt = z.infer<typeof receiptSchema>;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function assertExactSet<T extends string>(actual: readonly T[], expected: readonly T[], label: string): void {
  if (actual.length !== new Set(actual).size || expected.some(value => !actual.includes(value))) {
    throw new Error(`${label} must contain each allowlisted value exactly once`);
  }
}

export function assertReceptionistBackendRehearsalReceipt(input: unknown): ReceptionistBackendRehearsalReceipt {
  const receipt = receiptSchema.parse(input);
  assertExactSet(receipt.externalBlockedCapabilities, EXTERNAL_BLOCKED_VOICE_CAPABILITIES, 'externalBlockedCapabilities');
  assertExactSet(receipt.safetyControls, BACKEND_REHEARSAL_CONTROLS, 'safetyControls');
  assertExactSet(receipt.coverage, BACKEND_REHEARSAL_COVERAGE, 'coverage');
  assertExactSet(receipt.redaction.omittedClasses, REDACTED_EVIDENCE_CLASSES, 'redaction.omittedClasses');
  if (receipt.evidenceCounts.providerSubmissions !== receipt.evidenceCounts.providerIntents) {
    throw new Error('Every provider intent must have exactly one submission marker');
  }
  const payload = Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== 'integrity'));
  if (receipt.integrity.canonicalPayloadSha256 !== sha256(canonicalJson(payload))) {
    throw new Error('Receipt integrity hash mismatch');
  }
  return receipt;
}

export function buildReceptionistBackendRehearsalReceipt(
  input: ReceptionistBackendRehearsalPayload,
): ReceptionistBackendRehearsalReceipt {
  const payload = receiptPayloadSchema.parse(input);
  return assertReceptionistBackendRehearsalReceipt({
    ...payload,
    integrity: { algorithm: 'SHA256', canonicalPayloadSha256: sha256(canonicalJson(payload)) },
  });
}

export async function writeReceptionistBackendRehearsalReceipt(
  path: string,
  receipt: ReceptionistBackendRehearsalReceipt,
): Promise<void> {
  const validated = assertReceptionistBackendRehearsalReceipt(receipt);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, path);
    await chmod(path, 0o600);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function readReceptionistBackendRehearsalReceipt(path: string): Promise<ReceptionistBackendRehearsalReceipt> {
  return assertReceptionistBackendRehearsalReceipt(JSON.parse(await readFile(path, 'utf8')));
}
