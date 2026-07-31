import { maskMemberId } from './connectedCare/catalog';

/** Compare identifiers the same way a payer/operator would: case-insensitive
 * and ignoring whitespace and punctuation. This prevents formatted copies of a
 * member ID from escaping through a payer-reference field. */
export function canonicalMemberIdentifier(value: string | null | undefined): string {
  return value?.normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '') ?? '';
}

export function isMemberEquivalent(value: string | null | undefined, ...memberIds: Array<string | null | undefined>): boolean {
  const candidate = canonicalMemberIdentifier(value);
  return Boolean(candidate && memberIds.some(memberId => canonicalMemberIdentifier(memberId) === candidate));
}

export function redactMemberEquivalentReference(
  value: string | null | undefined,
  ...memberIds: Array<string | null | undefined>
): string | null {
  const reference = value?.trim();
  if (!reference || isMemberEquivalent(reference, ...memberIds)) return null;
  return reference;
}

export function maskedMemberIdentifier(value: string | null | undefined): string | null {
  const memberId = value?.trim();
  return memberId ? maskMemberId(memberId) : null;
}
