import { describe, expect, it } from 'vitest';

import { CURRENT_EVIDENCE_DOCUMENTS, verifyCurrentReleaseEvidence } from '../scripts/verifyCurrentReleaseEvidence';

describe('current release evidence', () => {
  it('keeps the canonical manifest, repository structure, and every authoritative current document aligned', () => {
    expect(CURRENT_EVIDENCE_DOCUMENTS).toHaveLength(13);
    expect(verifyCurrentReleaseEvidence()).toEqual([]);
  });
});
