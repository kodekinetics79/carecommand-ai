import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(new URL('../../prisma/migrations/20260731090000_scheduling_timezone_policy_truth/migration.sql', import.meta.url), 'utf8');

describe('scheduling policy fail-closed migration', () => {
  it('changes only the default and never rewrites an existing explicit policy value', () => {
    expect(migration).toMatch(/ALTER COLUMN "selfBookEnabled" SET DEFAULT false/i);
    expect(migration).not.toMatch(/\bUPDATE\s+"SchedulingPolicy"/i);
  });
});
