import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Provider-agnostic device adapter layer. Real provider payloads (Dexcom EGV,
// Withings measure groups, Validic/Terra/Tenovi events) normalize into the
// canonical reading shape below. Until per-provider credentials exist, every
// provider shares the canonical webhook path so the pipeline is exercised.

export interface NormalizedReading {
  patientExternalRef?: string;
  patientId?: string;
  externalId?: string;   // provider's own reading id, when supplied (strongest dedupe key)
  readingType: string;
  value: string;
  numericValue?: number;
  valueSecondary?: number;
  unit?: string;
  capturedAt: Date;
}

const CANONICAL_UNITS: Partial<Record<string, ReadonlyArray<string>>> = {
  glucose: ['mg/dL'], blood_pressure: ['mmHg'], oxygen: ['%'], weight: ['kg', 'lb'],
  temperature: ['°C'], heart_rate: ['bpm'],
};

/** Fail closed on impossible or non-canonical provider measurements. */
export function isPlausibleNormalizedReading(reading: NormalizedReading, now = new Date()): boolean {
  if (!Number.isFinite(reading.capturedAt.getTime()) || reading.capturedAt.getTime() > now.getTime() + 5 * 60_000) return false;
  if (reading.readingType === 'ecg') return reading.value.trim().length > 0;
  const allowedUnits = CANONICAL_UNITS[reading.readingType];
  if (!allowedUnits || !reading.unit || !allowedUnits.includes(reading.unit)) return false;
  const numeric = reading.numericValue;
  if (numeric == null || !Number.isFinite(numeric)) return false;
  if (reading.readingType === 'blood_pressure') {
    const diastolic = reading.valueSecondary;
    return diastolic != null && Number.isFinite(diastolic) && numeric >= 40 && numeric <= 300 && diastolic >= 20 && diastolic <= 200 && numeric > diastolic;
  }
  if (reading.readingType === 'glucose') return numeric >= 10 && numeric <= 1000;
  if (reading.readingType === 'oxygen') return numeric >= 50 && numeric <= 100;
  if (reading.readingType === 'weight') return reading.unit === 'lb' ? numeric >= 2 && numeric <= 1100 : numeric >= 1 && numeric <= 500;
  if (reading.readingType === 'temperature') return numeric >= 25 && numeric <= 45;
  if (reading.readingType === 'heart_rate') return numeric >= 20 && numeric <= 300;
  return false;
}

export interface WebhookParseResult {
  readings: NormalizedReading[];
  normalizedItems: Array<{ itemIndex: number; reading: NormalizedReading }>;
  failures: WebhookNormalizationFailure[];
  receivedCount: number;
  meta: Record<string, unknown>;
}

export type WebhookNormalizationFailureCode =
  | 'malformed_item'
  | 'empty_item'
  | 'missing_reading_type'
  | 'unknown_reading_type'
  | 'empty_value'
  | 'unparseable_value'
  | 'unparseable_numeric_value'
  | 'unparseable_secondary_value'
  | 'missing_captured_at'
  | 'invalid_captured_at'
  | 'invalid_patient_id'
  | 'invalid_external_identifier'
  | 'invalid_unit';

/** Index + machine-safe reason only. Never retain provider payload values. */
export interface WebhookNormalizationFailure {
  itemIndex: number;
  code: WebhookNormalizationFailureCode;
}

const READING_TYPES = new Set(['glucose', 'blood_pressure', 'oxygen', 'weight', 'temperature', 'heart_rate', 'ecg']);

/**
 * Verify an HMAC-SHA256 webhook signature.
 *   - returns true/false when the provider supplies a signing secret
 *   - returns null when there is no usable secret (no provider row / none configured)
 *
 * SECURITY: `null` means "cannot verify", NOT "trusted". Callers MUST fail
 * closed — ingest ONLY on an explicit `true`. A public webhook whose signature
 * is `null` or `false` is unauthenticated and must be rejected: the verified
 * secret is what binds the request to its tenant.
 */
export function verifyWebhookSignature(secret: string | null, rawBody: string, signature: string | null): boolean | null {
  if (!secret) return null;
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Canonical payload fingerprint for an inbound reading. It includes clinical
 * values and tenant-scoped attribution so only an equivalent measurement can
 * be treated as an idempotent replay. Provider/client event identity is stored
 * separately and compared against this fingerprint before returning a replay.
 */
export function readingDedupeKey(parts: {
  providerKey?: string | null;
  externalId?: string | null;
  patientId?: string | null;
  patientExternalRef?: string | null;
  readingType: string;
  capturedAt: Date;
  value: string;
  numericValue?: number | null;
  valueSecondary?: number | null;
  unit?: string | null;
  source?: string | null;
  branchId?: string | null;
  deviceId?: string | null;
}): string {
  return createHash('sha256').update(JSON.stringify([
    parts.providerKey ?? '', parts.externalId ?? '',
    parts.patientId ?? parts.patientExternalRef ?? '', parts.branchId ?? '', parts.deviceId ?? '',
    parts.readingType, parts.capturedAt.toISOString(), parts.value,
    parts.numericValue ?? null, parts.valueSecondary ?? null, parts.unit ?? '', parts.source ?? '',
  ])).digest('hex');
}

/**
 * Pre-2026-08 reading identity. Retained only as a lookup alias so a keyless
 * provider redelivery received after the identity migration can find and
 * equivalence-check its original row instead of creating a second reading.
 */
export function legacyReadingDedupeKey(parts: {
  providerKey?: string | null;
  externalId?: string | null;
  patientId?: string | null;
  patientExternalRef?: string | null;
  readingType: string;
  capturedAt: Date;
  value: string;
  numericValue?: number | null;
  valueSecondary?: number | null;
}): string {
  const identity = parts.externalId
    ? ['ext', parts.providerKey ?? '', parts.externalId]
    : [
        parts.providerKey ?? '',
        parts.patientId ?? parts.patientExternalRef ?? '',
        parts.readingType,
        parts.capturedAt.toISOString(),
        parts.value,
        parts.numericValue ?? '',
        parts.valueSecondary ?? '',
      ];
  return createHash('sha256').update(identity.join('|')).digest('hex');
}

/** Stable identity claim used to detect reuse of a provider/client event ID. */
export function readingIngestIdentityKey(parts: {
  providerKey: string;
  externalId: string | null | undefined;
  payloadFingerprint: string;
}): string {
  return parts.externalId
    ? createHash('sha256').update(['ext', parts.providerKey, parts.externalId].join('|')).digest('hex')
    : parts.payloadFingerprint;
}

function toNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') { const n = Number(v); return Number.isFinite(n) ? n : undefined; }
  return undefined;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTERNAL_IDENTIFIER_MAX_LENGTH = 120;
const AMBIGUOUS_IDENTIFIER_CHARACTER = /[\p{Cc}\p{Cf}]/u;
// NormalizedReading stores a JavaScript Date, so this RFC3339 profile accepts
// at most millisecond precision rather than silently truncating extra digits.
const RFC3339_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * External identifiers are opaque, but their comparison form is deterministic:
 * surrounding whitespace is removed, Unicode is canonicalized to NFC, and all
 * Unicode control/format characters (General_Category Cc/Cf) are rejected.
 * The 120-character bound applies to Unicode code points after normalization.
 */
export function canonicalizeExternalIdentifier(value: unknown): { valid: boolean; value?: string } {
  if (value === undefined || value === null) return { valid: true };
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0
      ? { valid: true, value: String(value) }
      : { valid: false };
  }
  if (typeof value !== 'string' || AMBIGUOUS_IDENTIFIER_CHARACTER.test(value)) return { valid: false };
  const normalized = value.trim().normalize('NFC');
  if (!normalized
    || [...normalized].length > EXTERNAL_IDENTIFIER_MAX_LENGTH
    || AMBIGUOUS_IDENTIFIER_CHARACTER.test(normalized)) return { valid: false };
  return { valid: true, value: normalized };
}

/** Parse only calendar-valid RFC3339 timestamps with an explicit zone. */
function parseRfc3339Timestamp(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const match = RFC3339_TIMESTAMP.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction = '', zone, offsetSign, offsetHourText = '0', offsetMinuteText = '0'] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const millisecond = Number(fraction.slice(0, 3).padEnd(3, '0'));
  const offsetHour = Number(offsetHourText);
  const offsetMinute = Number(offsetMinuteText);
  if (year === 0 || month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59
    || offsetHour > 23 || offsetMinute > 59) return null;

  // setUTCFullYear avoids Date.UTC's special handling of years 00-99. Validate
  // the local calendar tuple before applying the numeric offset so rollover
  // dates such as February 30 can never be normalized into a different day.
  const local = new Date(0);
  local.setUTCHours(0, 0, 0, 0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, millisecond);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day
    || local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second
    || local.getUTCMilliseconds() !== millisecond) return null;

  const signedOffsetMinutes = zone === 'Z'
    ? 0
    : (offsetSign === '+' ? 1 : -1) * ((offsetHour * 60) + offsetMinute);
  const capturedAt = new Date(local.getTime() - (signedOffsetMinutes * 60_000));
  if (!Number.isFinite(capturedAt.getTime())) return null;
  const roundTrip = new Date(capturedAt.getTime() + (signedOffsetMinutes * 60_000));
  return roundTrip.getUTCFullYear() === year && roundTrip.getUTCMonth() === month - 1 && roundTrip.getUTCDate() === day
    && roundTrip.getUTCHours() === hour && roundTrip.getUTCMinutes() === minute && roundTrip.getUTCSeconds() === second
    && roundTrip.getUTCMilliseconds() === millisecond
    ? capturedAt
    : null;
}

interface RawItem {
  patientExternalRef?: unknown; patient_id?: unknown; userId?: unknown; patientId?: unknown;
  id?: unknown; externalId?: unknown; readingId?: unknown;
  readingType?: unknown; type?: unknown; value?: unknown; measure?: unknown; numericValue?: unknown;
  valueSecondary?: unknown; unit?: unknown; capturedAt?: unknown; timestamp?: unknown;
}

/**
 * Normalize an inbound webhook body into canonical readings. Accepts
 * `{ readings: [...] }`, `{ data: [...] }`, or a single reading object. Every
 * original item is accounted for: invalid items produce an index + reason and
 * are never silently dropped or copied into logs.
 */
export function normalizeWebhook(providerKey: string, body: unknown): WebhookParseResult {
  const root = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : null;
  const items: unknown[] = Array.isArray(body)
    ? body
    : root && Object.hasOwn(root, 'readings')
      ? Array.isArray(root.readings) ? root.readings : [root.readings]
      : root && Object.hasOwn(root, 'data')
        ? Array.isArray(root.data) ? root.data : [root.data]
        : body == null ? [] : [body];

  const readings: NormalizedReading[] = [];
  const normalizedItems: WebhookParseResult['normalizedItems'] = [];
  const failures: WebhookNormalizationFailure[] = [];
  const fail = (itemIndex: number, code: WebhookNormalizationFailureCode) => failures.push({ itemIndex, code });
  for (const [itemIndex, rawItem] of items.entries()) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      fail(itemIndex, 'malformed_item');
      continue;
    }
    const it = rawItem as RawItem;
    if (Object.keys(it).length === 0) {
      fail(itemIndex, 'empty_item');
      continue;
    }
    const readingType = String(it.readingType ?? it.type ?? '').trim();
    if (!readingType) {
      fail(itemIndex, 'missing_reading_type');
      continue;
    }
    if (!READING_TYPES.has(readingType)) {
      fail(itemIndex, 'unknown_reading_type');
      continue;
    }
    const rawValue = it.value ?? it.measure;
    const value = rawValue == null ? '' : String(rawValue);
    if (!value.trim()) {
      fail(itemIndex, 'empty_value');
      continue;
    }
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
      fail(itemIndex, 'unparseable_value');
      continue;
    }
    const explicitNumeric = Object.hasOwn(it, 'numericValue');
    const numericValue = explicitNumeric ? toNumber(it.numericValue) : toNumber(rawValue);
    if (explicitNumeric && numericValue === undefined) {
      fail(itemIndex, 'unparseable_numeric_value');
      continue;
    }
    if (readingType !== 'ecg' && numericValue === undefined) {
      fail(itemIndex, 'unparseable_value');
      continue;
    }
    const explicitSecondary = Object.hasOwn(it, 'valueSecondary');
    const valueSecondary = toNumber(it.valueSecondary);
    if (explicitSecondary && valueSecondary === undefined) {
      fail(itemIndex, 'unparseable_secondary_value');
      continue;
    }
    const capturedValue = it.capturedAt ?? it.timestamp;
    if (capturedValue == null) {
      fail(itemIndex, 'missing_captured_at');
      continue;
    }
    const capturedAt = parseRfc3339Timestamp(capturedValue);
    if (!capturedAt) {
      fail(itemIndex, 'invalid_captured_at');
      continue;
    }
    const internalPatientId = it.patientId;
    if (internalPatientId != null
      && (typeof internalPatientId !== 'string' || !UUID_PATTERN.test(internalPatientId.trim()))) {
      fail(itemIndex, 'invalid_patient_id');
      continue;
    }
    const externalRefAliases = [it.patientExternalRef, it.patient_id, it.userId].map(canonicalizeExternalIdentifier);
    const externalIdAliases = [it.externalId, it.readingId, it.id].map(canonicalizeExternalIdentifier);
    if ([...externalRefAliases, ...externalIdAliases].some(identifier => !identifier.valid)) {
      fail(itemIndex, 'invalid_external_identifier');
      continue;
    }
    if (it.unit != null && typeof it.unit !== 'string') {
      fail(itemIndex, 'invalid_unit');
      continue;
    }
    const reading: NormalizedReading = {
      patientExternalRef: externalRefAliases.find(identifier => identifier.value)?.value,
      patientId: typeof internalPatientId === 'string' ? internalPatientId.trim() : undefined,
      externalId: externalIdAliases.find(identifier => identifier.value)?.value,
      readingType,
      value,
      numericValue,
      valueSecondary,
      unit: it.unit ?? undefined,
      capturedAt,
    };
    readings.push(reading);
    normalizedItems.push({ itemIndex, reading });
  }
  return {
    readings,
    normalizedItems,
    failures,
    receivedCount: items.length,
    meta: { providerKey, receivedCount: items.length, validCount: readings.length, invalidCount: failures.length },
  };
}
