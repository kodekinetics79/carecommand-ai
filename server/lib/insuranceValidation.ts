/** NPI check digit validation: Luhn over the CMS 80840 prefix + first 9 digits. */
export function isValidNpi(value: string | null | undefined): boolean {
  if (!value || !/^\d{10}$/.test(value)) return false;
  const digits = `80840${value.slice(0, 9)}`.split('').map(Number);
  let sum = 0;
  for (let index = digits.length - 1, double = true; index >= 0; index -= 1, double = !double) {
    const product = digits[index] * (double ? 2 : 1);
    sum += product > 9 ? product - 9 : product;
  }
  return (10 - (sum % 10)) % 10 === Number(value[9]);
}

export const SUPPORTED_ELIGIBILITY_SERVICE_TYPE_CODES = ['30', '35', '98', 'A6', 'AL', 'MH', 'UC'] as const;
const SUPPORTED_SERVICE_TYPES = new Set<string>(SUPPORTED_ELIGIBILITY_SERVICE_TYPE_CODES);
export const ELIGIBILITY_DECISION_VALIDITY_DAYS = 30;

export function isSupportedEligibilityServiceType(value: string | null | undefined): boolean {
  return Boolean(value && SUPPORTED_SERVICE_TYPES.has(value.trim().toUpperCase()));
}

export function eligibilityDecisionMetadata(input: {
  checkedAt: Date;
  coverageStatus: string;
  providerMode?: string | null;
  normalizedResponse?: unknown;
  reviewedAt?: Date | null;
  reviewedByUserId?: string | null;
  decisionSource?: string | null;
  expiresAt?: Date | null;
}, now = new Date()) {
  const normalized = input.normalizedResponse && typeof input.normalizedResponse === 'object' && !Array.isArray(input.normalizedResponse)
    ? input.normalizedResponse as Record<string, unknown>
    : {};
  const override = normalized.manualOverride && typeof normalized.manualOverride === 'object' && !Array.isArray(normalized.manualOverride)
    ? normalized.manualOverride as Record<string, unknown>
    : {};
  const reviewedAtValue = typeof override.reviewedAt === 'string' ? override.reviewedAt : typeof override.occurredAt === 'string' ? override.occurredAt : null;
  const reviewedAtDate = reviewedAtValue ? new Date(reviewedAtValue) : null;
  const legacyReviewedAt = reviewedAtDate && !Number.isNaN(reviewedAtDate.getTime()) ? reviewedAtDate : null;
  const reviewedAt = input.reviewedAt ?? legacyReviewedAt;
  const source = input.decisionSource
    ?? (input.providerMode === 'manual' ? 'manual' : input.providerMode === 'live' ? 'payer_live' : input.providerMode ?? 'unknown');
  const effectiveAt = source === 'manual' && reviewedAt ? reviewedAt : input.checkedAt;
  const decisive = ['active', 'inactive', 'verified'].includes(input.coverageStatus.trim().toLowerCase());
  const expiresAt = decisive
    ? input.expiresAt ?? new Date(effectiveAt.getTime() + ELIGIBILITY_DECISION_VALIDITY_DAYS * 86_400_000)
    : null;
  return {
    source,
    reviewedAt: source === 'manual' ? reviewedAt : null,
    reviewedBy: source === 'manual'
      ? input.reviewedByUserId ?? (typeof override.reviewedByUserId === 'string' ? override.reviewedByUserId : null)
      : null,
    effectiveAt,
    expiresAt,
    fresh: Boolean(expiresAt && expiresAt.getTime() > now.getTime()),
  };
}

/** A single fail-closed coverage invariant for every downstream consumer. */
export function isConfirmedActiveCoverage(
  coverageStatus: string | null | undefined,
  coverageActive: boolean,
  providerMode?: string | null,
): boolean {
  const status = coverageStatus?.trim().toLowerCase();
  const mode = providerMode?.trim().toLowerCase();
  if (!coverageActive) return false;
  if (status === 'verified') return mode === 'manual';
  return status === 'active' && mode === 'live';
}
