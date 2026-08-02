import { describe, expect, it } from 'vitest';
import {
  isHighEntropyReviewIdempotencyKey,
  reviewCreationReferenceHash,
} from '../lib/reputationIdempotency';

describe('review creation idempotency receipt', () => {
  const uuidKey = '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a1';
  const base64Key = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  it('accepts only UUIDv4 or canonical 32-byte base64url keys', () => {
    expect(isHighEntropyReviewIdempotencyKey(uuidKey)).toBe(true);
    expect(isHighEntropyReviewIdempotencyKey(base64Key)).toBe(true);

    const canonicalTerminalSymbols = 'AEIMQUYcgkosw048';
    for (const terminal of canonicalTerminalSymbols) {
      expect(isHighEntropyReviewIdempotencyKey(`${'A'.repeat(42)}${terminal}`), terminal).toBe(true);
    }

    const base64urlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const terminal of base64urlAlphabet) {
      if (!canonicalTerminalSymbols.includes(terminal)) {
        expect(isHighEntropyReviewIdempotencyKey(`${'A'.repeat(42)}${terminal}`), terminal).toBe(false);
      }
    }

    for (const invalid of [
      'guessable-review-key-000000000000',
      '4fbd38ee-e1e1-3d55-8b51-6b0b1e8e00a1',
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB',
      '',
    ]) expect(isHighEntropyReviewIdempotencyKey(invalid)).toBe(false);
  });

  it('is stable across JWT-secret rotation and separated by tenant and key', () => {
    const beforeSecret = process.env.JWT_SECRET;
    try {
      process.env.JWT_SECRET = 'synthetic-old-jwt-secret-not-used';
      const first = reviewCreationReferenceHash('tenant-a', uuidKey);
      process.env.JWT_SECRET = 'synthetic-new-jwt-secret-not-used';
      expect(reviewCreationReferenceHash('tenant-a', uuidKey)).toBe(first);
      expect(reviewCreationReferenceHash('tenant-b', uuidKey)).not.toBe(first);
      expect(reviewCreationReferenceHash('tenant-a', '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a2')).not.toBe(first);
      expect(first).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      if (beforeSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = beforeSecret;
    }
  });
});
