import { createHash } from 'node:crypto';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Canonical unpadded base64url for exactly 32 random bytes. The final symbol
// has four significant bits, so its two padding bits must be zero (index % 4).
const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function isHighEntropyReviewIdempotencyKey(value: string): boolean {
  return UUID_V4.test(value) || BASE64URL_32_BYTES.test(value);
}

export function reviewCreationReferenceHash(tenantId: string, idempotencyKey: string): string {
  if (!isHighEntropyReviewIdempotencyKey(idempotencyKey)) {
    throw new Error('Review idempotency key must be UUIDv4 or canonical 32-byte base64url');
  }
  return createHash('sha256')
    .update('carecommand.review.create:v1\0', 'utf8')
    .update(tenantId, 'utf8')
    .update('\0', 'utf8')
    .update(idempotencyKey, 'utf8')
    .digest('hex');
}
