import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../../src/pages/PatientProfile.tsx', import.meta.url), 'utf8');

describe('patient profile truthfulness and accessibility content', () => {
  it('does not fabricate assignment, engagement, consent, task, or outreach facts', () => {
    for (const phrase of ['Assigned Provider', 'strong lifetime value', 'No consent issues detected', 'Follow-up task pending', 'prioritise outreach', 'Request review from this customer']) {
      expect(source).not.toContain(phrase);
    }
    expect(source).toContain('Provider assignment');
    expect(source).toContain('Not available from this record');
    expect(source).toContain('Delivery authorization is not available on this profile');
    expect(source).toContain('No consent event recorded');
    expect(source).toContain('Create & copy intake link');
    expect(source).toContain('Link ready');
    expect(source).toContain('No source-backed value is available');
    expect(source).not.toContain('Latest channel grant');
    expect(source).not.toContain('Lifetime Value');
  });

  it('uses a CAS token for edits and labels the date input', () => {
    expect(source).toContain('expectedUpdatedAt: patient.updatedAt');
    expect(source).toContain('aria-label="Date of birth"');
    expect(source).toContain('role="dialog"');
    expect(source).toContain('aria-modal="true"');
    expect(source).toContain('role="alert"');
    expect(source).toContain("event.key === 'Escape'");
    expect(source).toContain("event.key !== 'Tab'");
    expect(source).toContain('editReturnFocusRef.current?.focus()');
  });
});
