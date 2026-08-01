import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(new URL('../../prisma/migrations/20260801131000_patient_canonical_identity_contract/migration.sql', import.meta.url), 'utf8');
const identity = readFileSync(new URL('../lib/patientIdentity.ts', import.meta.url), 'utf8');
const pilotRoutes = readFileSync(new URL('../modules/platform/pilot.routes.ts', import.meta.url), 'utf8');

describe('patient canonical identity migration contract', () => {
  it('fails dirty duplicate upgrades for explicit manual resolution before replacing indexes', () => {
    const preflight = migration.indexOf('patient canonical identity duplicates require explicit manual resolution');
    const dropIndex = migration.indexOf('DROP INDEX IF EXISTS');
    expect(preflight).toBeGreaterThan(0);
    expect(dropIndex).toBeGreaterThan(preflight);
    expect(migration).toContain('HAVING count(*) > 1');
    expect(migration).not.toMatch(/DELETE FROM "Patient"|UPDATE "Patient"/);
  });

  it('routes server collision checks and both active indexes through the same immutable functions', () => {
    expect(migration).toContain('CREATE OR REPLACE FUNCTION carecommand_canonical_patient_text');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION carecommand_canonical_patient_phone');
    expect(migration.match(/IMMUTABLE/g)).toHaveLength(2);
    expect(identity).toContain('carecommand_canonical_patient_text(${identity.externalRef ?? null}::text)');
    expect(identity).toContain('carecommand_canonical_patient_text(email)');
    expect(identity).toContain('carecommand_canonical_patient_phone(phone)');
    expect(identity).not.toContain('.toLowerCase()');
    expect(identity).not.toContain('.normalize(');
  });

  it('keeps pilot existing-patient mutations in lifecycle, row, identity lock order', () => {
    const lifecycleLock = pilotRoutes.indexOf('await acquirePatientLifecycleLock(tx, { tenantId, patientId: candidate.id })');
    const rowLock = pilotRoutes.indexOf('WHERE id = ${candidate.id}::uuid AND "tenantId" = ${tenantId}::uuid');
    const identityLock = pilotRoutes.indexOf('await lockPatientIdentities(tx, tenantId, [currentIdentity, proposedIdentity])');
    expect(lifecycleLock).toBeGreaterThan(0);
    expect(rowLock).toBeGreaterThan(lifecycleLock);
    expect(identityLock).toBeGreaterThan(rowLock);
  });
});
