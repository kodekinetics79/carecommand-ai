import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('frontend translation privacy boundary', () => {
  it('never scans or transmits arbitrary rendered DOM text', async () => {
    // The language picker and its page-level translator were removed. Nothing
    // may bring back a component that walks the rendered page.
    expect(existsSync(new URL('../../src/components/AutoTranslate.tsx', import.meta.url))).toBe(false);
    const client = await readFile(
      new URL('../../src/lib/i18n.ts', import.meta.url),
      'utf8',
    );

    expect(client).not.toContain('/v1/i18n/translate');
    expect(client).not.toContain('localStorage');
  });
});
