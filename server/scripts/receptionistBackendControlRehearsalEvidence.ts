import { createHash, createHmac, randomUUID } from 'node:crypto';
import { chmod, open, readFile, rename, unlink } from 'node:fs/promises';
import { z } from 'zod';
import { canonicalJson, type ReceptionistBackendRehearsalReceipt } from './receptionistBackendControlRehearsalReceipt';

export const RECEPTIONIST_REHEARSAL_EVIDENCE_SCHEMA = 'carecommand.receptionist.backend-control-evidence.v1' as const;
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const tokenListSchema = z.array(digestSchema);

export const RECEPTIONIST_REHEARSAL_EVIDENCE_CATEGORIES = [
  'callLogs', 'canonicalAppointments', 'bookingRequests', 'recordingConsentEvents',
  'voiceConsentEvents', 'providerIntents', 'providerSubmissions', 'callbackClaims',
  'auditEvents', 'businessEvents', 'staffTasks', 'operationalSignals', 'usageRecords',
  'suppressionRecords',
] as const;

const categoriesSchema = z.object(Object.fromEntries(
  RECEPTIONIST_REHEARSAL_EVIDENCE_CATEGORIES.map(key => [key, tokenListSchema]),
) as Record<(typeof RECEPTIONIST_REHEARSAL_EVIDENCE_CATEGORIES)[number], typeof tokenListSchema>).strict();

const relationsSchema = z.object({
  handoff: z.object({ callLog: digestSchema, emergencyTask: digestSchema, emergencySignal: digestSchema, handoffTask: digestSchema }).strict(),
  collision: z.object({ bookedCallLog: digestSchema, appointment: digestSchema, reviewCallLog: digestSchema, reviewRequest: digestSchema }).strict(),
  outbound: z.object({ target: digestSchema, callLog: digestSchema, providerIntent: digestSchema, providerSubmission: digestSchema, providerCallback: digestSchema, appointment: digestSchema, bookingRequest: digestSchema }).strict(),
  uncertainty: z.object({ target: digestSchema, callLog: digestSchema, providerIntent: digestSchema, providerSubmission: digestSchema, reviewTask: digestSchema, operationalSignal: digestSchema }).strict(),
  usage: z.object({ voiceLimit: digestSchema, tenantAiUsage: digestSchema }).strict(),
}).strict();

const manifestPayloadSchema = z.object({
  schema: z.literal(RECEPTIONIST_REHEARSAL_EVIDENCE_SCHEMA),
  source: z.object({
    gitCommit: z.string().regex(/^[0-9a-f]{40}$/),
    gitTree: z.string().regex(/^[0-9a-f]{40}$/),
    scenarioInputSha256: digestSchema,
    runNonceSha256: digestSchema,
    evidenceBindingKeySha256: digestSchema,
  }).strict(),
  categories: categoriesSchema,
  relations: relationsSchema,
}).strict();

const manifestSchema = manifestPayloadSchema.extend({
  integrity: z.object({ algorithm: z.literal('SHA256'), canonicalPayloadSha256: digestSchema }).strict(),
}).strict();

export type ReceptionistBackendRehearsalEvidencePayload = z.infer<typeof manifestPayloadSchema>;
export type ReceptionistBackendRehearsalEvidenceManifest = z.infer<typeof manifestSchema>;
export type ReceptionistBackendRehearsalEvidenceRelations = z.infer<typeof relationsSchema>;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function evidenceBindingKeySha256(runNonce: string): string {
  return sha256(`carecommand:receptionist:backend-rehearsal:evidence-key:${runNonce}`);
}

export function evidenceToken(runNonce: string, domain: string, rawIdentifier: string): string {
  return createHmac('sha256', runNonce)
    .update(canonicalJson({ domain, rawIdentifier }))
    .digest('hex');
}

export function evidenceCategoryTokens(runNonce: string, domain: string, rawIdentifiers: readonly string[]): string[] {
  return rawIdentifiers.map(identifier => evidenceToken(runNonce, domain, identifier)).sort();
}

export function evidenceCategoryBinding(tokens: readonly string[]): string {
  return sha256(canonicalJson([...tokens].sort()));
}

export function buildReceptionistBackendRehearsalEvidenceManifest(
  input: ReceptionistBackendRehearsalEvidencePayload,
): ReceptionistBackendRehearsalEvidenceManifest {
  const payload = manifestPayloadSchema.parse(input);
  for (const category of RECEPTIONIST_REHEARSAL_EVIDENCE_CATEGORIES) {
    if (payload.categories[category].length !== new Set(payload.categories[category]).size) {
      throw new Error(`Evidence manifest category contains duplicate tokens: ${category}`);
    }
  }
  return manifestSchema.parse({
    ...payload,
    integrity: { algorithm: 'SHA256', canonicalPayloadSha256: sha256(canonicalJson(payload)) },
  });
}

export function assertReceptionistBackendRehearsalEvidenceManifest(input: unknown): ReceptionistBackendRehearsalEvidenceManifest {
  const manifest = manifestSchema.parse(input);
  const payload = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'integrity'));
  if (manifest.integrity.canonicalPayloadSha256 !== sha256(canonicalJson(payload))) {
    throw new Error('Evidence manifest integrity hash mismatch');
  }
  return buildReceptionistBackendRehearsalEvidenceManifest(payload as ReceptionistBackendRehearsalEvidencePayload);
}

export async function writeReceptionistBackendRehearsalEvidenceManifest(
  path: string,
  manifest: ReceptionistBackendRehearsalEvidenceManifest,
): Promise<void> {
  const validated = assertReceptionistBackendRehearsalEvidenceManifest(manifest);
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

export async function readReceptionistBackendRehearsalEvidenceManifest(path: string) {
  return assertReceptionistBackendRehearsalEvidenceManifest(JSON.parse(await readFile(path, 'utf8')));
}

export function assertEvidenceManifestMatchesReceipt(
  manifest: ReceptionistBackendRehearsalEvidenceManifest,
  receipt: ReceptionistBackendRehearsalReceipt,
): void {
  const bindingKeys = {
    callLogs: 'callLogsSha256', canonicalAppointments: 'canonicalAppointmentsSha256', bookingRequests: 'bookingRequestsSha256',
    recordingConsentEvents: 'recordingConsentEventsSha256', voiceConsentEvents: 'voiceConsentEventsSha256',
    providerIntents: 'providerIntentsSha256', providerSubmissions: 'providerSubmissionsSha256', callbackClaims: 'callbackClaimsSha256',
    auditEvents: 'auditEventsSha256', businessEvents: 'businessEventsSha256', staffTasks: 'staffTasksSha256',
    operationalSignals: 'operationalSignalsSha256', usageRecords: 'usageRecordsSha256', suppressionRecords: 'suppressionRecordsSha256',
  } as const;
  for (const category of RECEPTIONIST_REHEARSAL_EVIDENCE_CATEGORIES) {
    if (manifest.categories[category].length !== receipt.evidenceCounts[category]) throw new Error(`Evidence count mismatch: ${category}`);
    if (evidenceCategoryBinding(manifest.categories[category]) !== receipt.evidenceBindings[bindingKeys[category]]) {
      throw new Error(`Evidence binding mismatch: ${category}`);
    }
  }
  if (manifest.source.evidenceBindingKeySha256 !== receipt.source.evidenceBindingSaltSha256) {
    throw new Error('Evidence binding key mismatch');
  }
}
