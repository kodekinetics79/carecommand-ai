import { describe, expect, it } from 'vitest';
import {
  normalizeReceptionistDestinationEvidenceKey,
  parseReceptionistDestinationEvidenceKey,
} from '../lib/receptionist/destinationEvidenceKey';

describe('receptionist destination evidence key contract', () => {
  it('derives a stable canonical key from a secret-manager root without exposing the root', () => {
    const root = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_';
    const first = parseReceptionistDestinationEvidenceKey(root);
    const second = parseReceptionistDestinationEvidenceKey(root);
    expect(first).toBe(second);
    expect(first).toMatch(/^v1\.[A-Za-z0-9_-]{43}$/);
    expect(first).not.toContain(root);
    expect(normalizeReceptionistDestinationEvidenceKey(first)).toBe(first);
  });

  it('rejects weak roots without echoing them', () => {
    const weak = 'weak-secret';
    expect(() => parseReceptionistDestinationEvidenceKey(weak)).toThrow(/high-entropy secret-manager root/);
    try {
      parseReceptionistDestinationEvidenceKey(weak);
    } catch (error) {
      expect(String(error)).not.toContain(weak);
    }
  });
});
