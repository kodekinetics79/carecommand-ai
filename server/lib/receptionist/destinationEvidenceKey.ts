import { createHash } from 'node:crypto';

const CANONICAL_KEY = /^v1\.([A-Za-z0-9_-]{43})$/;

function hasBoundedDiversity(value: Uint8Array): boolean {
  const frequencies = new Map<number, number>();
  for (const byte of value) frequencies.set(byte, (frequencies.get(byte) ?? 0) + 1);
  return frequencies.size >= 16 && Math.max(...frequencies.values()) <= 4;
}

/** Normalize a secret-manager root without logging or persisting the root. */
export function normalizeReceptionistDestinationEvidenceKey(raw: string | undefined): string | undefined {
  if (!raw || CANONICAL_KEY.test(raw)) return raw;
  if (raw.length < 32 || new Set(raw).size < 16) return raw;
  const derived = createHash('sha256')
    .update('carecommand.render.receptionist-destination-evidence.v1\0')
    .update(raw)
    .digest('base64url');
  return `v1.${derived}`;
}

/** Return only a canonical, high-entropy v1 key; errors never include key data. */
export function parseReceptionistDestinationEvidenceKey(raw: string | undefined): string {
  const normalized = normalizeReceptionistDestinationEvidenceKey(raw);
  const match = normalized?.match(CANONICAL_KEY);
  const decoded = match ? Buffer.from(match[1]!, 'base64url') : null;
  if (!match || !decoded || decoded.length !== 32 || decoded.toString('base64url') !== match[1]
    || !hasBoundedDiversity(decoded)) {
    throw new Error('RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY must be v1 plus canonical high-entropy base64url for 32 random bytes, or a high-entropy secret-manager root of at least 32 characters.');
  }
  return normalized!;
}
