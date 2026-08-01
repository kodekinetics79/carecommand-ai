import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isPatientMutationRetryableConflict, patientMutationBusyPayload } from '../lib/patientLifecycle';

const migration = readFileSync(new URL('../../prisma/migrations/20260801131000_patient_canonical_identity_contract/migration.sql', import.meta.url), 'utf8');
const identity = readFileSync(new URL('../lib/patientIdentity.ts', import.meta.url), 'utf8');
const pilotRoutes = readFileSync(new URL('../modules/platform/pilot.routes.ts', import.meta.url), 'utf8');
const patientRoutes = readFileSync(new URL('../modules/patients/routes.ts', import.meta.url), 'utf8');
const portalRoutes = readFileSync(new URL('../modules/portal/routes.ts', import.meta.url), 'utf8');
const appointmentRoutes = readFileSync(new URL('../modules/appointments/routes.ts', import.meta.url), 'utf8');
const schedulingRoutes = readFileSync(new URL('../modules/scheduling/routes.ts', import.meta.url), 'utf8');
const portalAuthRoutes = readFileSync(new URL('../modules/portal/auth.ts', import.meta.url), 'utf8');
const portalIdentityFence = readFileSync(new URL('../lib/portalIdentityFence.ts', import.meta.url), 'utf8');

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

  it('maps PostgreSQL lock timeout and deadlock errors to one non-oracular retry contract', () => {
    for (const error of [
      { code: '55P03' },
      { meta: { code: '40P01' } },
      { cause: { meta: { message: 'canceling statement due to lock timeout' } } },
      { code: 'P2010', cause: { code: '40P01' } },
      { message: 'deadlock detected' },
    ]) {
      expect(isPatientMutationRetryableConflict(error)).toBe(true);
      expect(patientMutationBusyPayload(error)).toEqual({
        error: 'patient_mutation_busy',
        message: 'The patient record is busy. Retry after the current patient operation completes.',
      });
    }
    expect(patientMutationBusyPayload({ code: '23P01' })).toBeNull();
    expect(patientMutationBusyPayload({ code: 'P2002' })).toBeNull();
  });

  it('keeps every patient-facing lifecycle participant on the shared busy contract', () => {
    expect(patientRoutes.match(/patientMutationBusyPayload\(error\)/g)).toHaveLength(3);
    expect((portalRoutes.match(/patientMutationBusyPayload\(error\)/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(appointmentRoutes).toContain('patientMutationBusyPayload(error)');
    expect(schedulingRoutes).toContain('patientMutationBusyPayload(error)');
  });

  it('keeps request-link issuance and pending promotion behind the profile account-row fence', () => {
    expect(portalAuthRoutes).toContain('lockPortalAccountForRequestLink(tx');
    expect(portalAuthRoutes).toContain('lockPortalAccountForRequestLinkPromotion(tx');
    expect((portalIdentityFence.match(/FOR UPDATE/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(portalIdentityFence).toContain('lockPortalContactFence');
    expect(portalIdentityFence).toContain('portalContactsAreUnique');
    expect(portalIdentityFence).toContain("purpose: 'profile_reconciliation'");
    expect(portalIdentityFence).toContain("purpose: 'request_link_issuance'");
    expect(portalIdentityFence).toContain("'request_link_promotion'");
  });
});
