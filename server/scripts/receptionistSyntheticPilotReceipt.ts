import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const SYNTHETIC_RECEPTIONIST_RECEIPT_SCHEMA = 'carecommand.receptionist.synthetic-pilot.v1' as const;

export type SyntheticPilotCheck = {
  control: string;
  status: 'passed';
  observed: string;
};

export type SyntheticReceptionistReceiptPayload = {
  schema: typeof SYNTHETIC_RECEPTIONIST_RECEIPT_SCHEMA;
  scenarioVersion: string;
  mode: {
    provider: 'mocked_synthetic';
    data: 'synthetic_only';
    networkCalls: false;
    externalWrites: false;
  };
  source: {
    gitCommit: string;
    gitTree: string;
    scenarioInputSha256: string;
  };
  verdict: 'synthetic_offline_pass';
  journeys: {
    inbound: Record<string, string | number | boolean>;
    outbound: Record<string, string | number | boolean>;
  };
  persistedEvidence: Record<string, number>;
  safetyChecks: SyntheticPilotCheck[];
  coverageAssertions: string[];
  redaction: {
    passed: true;
    omitted: string[];
  };
  externalActivationBlockers: string[];
};

export type SyntheticReceptionistReceipt = SyntheticReceptionistReceiptPayload & {
  integrity: {
    algorithm: 'sha256';
    canonicalPayloadSha256: string;
  };
};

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

function inspectForSensitiveKeys(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((child, index) => inspectForSensitiveKeys(child, `${path}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  const forbidden = /(?:phone|dob|dateofbirth|email|name|address|transcript|recordingurl|token|secret|apikey|nonce|patientid|callid|appointmentid|taskid)$/i;
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => [
    ...(forbidden.test(key) ? [`${path}.${key}`] : []),
    ...inspectForSensitiveKeys(child, `${path}.${key}`),
  ]);
}

export function assertSyntheticReceptionistReceipt(receipt: SyntheticReceptionistReceipt): void {
  if (receipt.schema !== SYNTHETIC_RECEPTIONIST_RECEIPT_SCHEMA) throw new Error('Synthetic receptionist receipt schema mismatch');
  if (receipt.mode.provider !== 'mocked_synthetic' || receipt.mode.data !== 'synthetic_only') throw new Error('Receipt does not declare synthetic mocked mode');
  if (receipt.mode.networkCalls || receipt.mode.externalWrites) throw new Error('Receipt claims an external side effect');
  if (receipt.verdict !== 'synthetic_offline_pass') throw new Error('Receipt verdict is not a synthetic offline pass');
  if (!/^[0-9a-f]{40}$/.test(receipt.source.gitCommit)) throw new Error('Receipt git commit is invalid');
  if (!/^[0-9a-f]{40}$/.test(receipt.source.gitTree)) throw new Error('Receipt git tree is invalid');
  if (!/^[0-9a-f]{64}$/.test(receipt.source.scenarioInputSha256)) throw new Error('Receipt scenario input hash is invalid');
  if (receipt.safetyChecks.length < 12 || receipt.safetyChecks.some(check => check.status !== 'passed')) throw new Error('Receipt safety coverage is incomplete');
  if (receipt.externalActivationBlockers.length < 5) throw new Error('Receipt must state external activation blockers');
  if (receipt.redaction.passed !== true || receipt.redaction.omitted.length < 8) throw new Error('Receipt redaction assertion is incomplete');
  const sensitiveKeys = inspectForSensitiveKeys(receipt);
  if (sensitiveKeys.length) throw new Error(`Receipt contains prohibited sensitive key(s): ${sensitiveKeys.join(', ')}`);

  const serialized = canonicalJson({ ...receipt, integrity: undefined });
  const expected = sha256(serialized);
  if (receipt.integrity.algorithm !== 'sha256' || receipt.integrity.canonicalPayloadSha256 !== expected) {
    throw new Error('Receipt integrity hash mismatch');
  }

  const rendered = JSON.stringify(receipt);
  const prohibitedValues = [
    /\+[1-9]\d{7,14}/,
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
    /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/,
    /https?:\/\//i,
    /\b(?:Bearer|sk_live|sk_test|retell_[A-Za-z0-9_-]{8,})\b/i,
  ];
  if (prohibitedValues.some(pattern => pattern.test(rendered))) throw new Error('Receipt contains a prohibited sensitive value');
}

export function buildSyntheticReceptionistReceipt(payload: SyntheticReceptionistReceiptPayload): SyntheticReceptionistReceipt {
  const receipt: SyntheticReceptionistReceipt = {
    ...payload,
    integrity: {
      algorithm: 'sha256',
      canonicalPayloadSha256: sha256(canonicalJson({ ...payload, integrity: undefined })),
    },
  };
  assertSyntheticReceptionistReceipt(receipt);
  return receipt;
}

export async function writeSyntheticReceptionistReceipt(path: string, receipt: SyntheticReceptionistReceipt): Promise<void> {
  assertSyntheticReceptionistReceipt(receipt);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(path, 0o600);
}

export async function readSyntheticReceptionistReceipt(path: string): Promise<SyntheticReceptionistReceipt> {
  const receipt = JSON.parse(await readFile(path, 'utf8')) as SyntheticReceptionistReceipt;
  assertSyntheticReceptionistReceipt(receipt);
  return receipt;
}
