import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../workers/queues', () => ({
  redisConnection: {}, autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined, complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined, campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { canonicalPatientIdentity, findPatientIdentityCollision, patientIdentityKeys } = await import('../lib/patientIdentity');
const canonicalMigration = readFileSync(new URL('../../prisma/migrations/20260801131000_patient_canonical_identity_contract/migration.sql', import.meta.url), 'utf8');

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Patient lifecycle', slug: `patient-life-${tenantId.slice(0, 8)}` } });
  const [branchA, branchB] = await Promise.all([
    db.branch.create({ data: { tenantId, name: 'A', location: 'A' } }),
    db.branch.create({ data: { tenantId, name: 'B', location: 'B' } }),
  ]);
  const [adminA, auditor] = await Promise.all([
    db.user.create({ data: { tenantId, branchId: branchA.id, email: `admin-${tenantId}@test.invalid`, displayName: 'Admin A', role: 'ADMIN' } }),
    db.user.create({ data: { tenantId, branchId: branchA.id, email: `audit-${tenantId}@test.invalid`, displayName: 'Auditor', role: 'AUDITOR' } }),
  ]);
  const patient = await db.patient.create({ data: { tenantId, branchId: branchA.id, firstName: 'Ari', lastName: 'Patient', email: `ari-${tenantId}@test.invalid`, phone: '+15551000001' } });
  return { tenantId, branchA, branchB, adminA, auditor, patient };
}

const auth = (t: Awaited<ReturnType<typeof fixture>>, user = t.adminA, branchId = t.branchA.id) => ({
  authorization: `Bearer ${app.jwt.sign({ tenantId: t.tenantId, userId: user.id, role: user.role, branchId, type: 'access' })}`,
});

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app.close(); await db.$disconnect();
});

describe('patient lifecycle serialization', () => {
  it('never permits an archived patient and a future active booking after an archive-vs-booking race', async () => {
    const t = await fixture();
    const startsAt = new Date(Date.now() + 86_400_000);
    const booking = db.appointment.create({ data: {
      tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patient.id,
      service: 'Synthetic race visit', startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), channel: 'EMAIL',
    } }).then(() => 'booked' as const).catch(() => 'blocked' as const);
    const archive = app.inject({ method: 'DELETE', url: `/v1/patients/${t.patient.id}`, headers: auth(t) });
    const [bookingResult, archiveResult] = await Promise.all([booking, archive]);
    expect((bookingResult === 'booked' && archiveResult.statusCode === 409)
      || (bookingResult === 'blocked' && archiveResult.statusCode === 200)).toBe(true);
    const [patient, future] = await Promise.all([
      db.patient.findUniqueOrThrow({ where: { id: t.patient.id } }),
      db.appointment.count({ where: { tenantId: t.tenantId, patientId: t.patient.id, startsAt: { gte: new Date() }, status: { notIn: ['CANCELED', 'NO_SHOW', 'COMPLETED'] }, deletedAt: null } }),
    ]);
    expect(Boolean(patient.deletedAt) && future > 0).toBe(false);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'patient.deleted', resourceId: t.patient.id } })).toBe(patient.deletedAt ? 1 : 0);
  });

  it('blocks archive for an unresolved current/future request and changes nothing', async () => {
    const t = await fixture();
    await db.appointmentRequest.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, patientId: t.patient.id, requestedService: 'Review', status: 'PENDING_REVIEW' } });
    const response = await app.inject({ method: 'DELETE', url: `/v1/patients/${t.patient.id}`, headers: auth(t) });
    expect(response.statusCode).toBe(409);
    expect((await db.patient.findUniqueOrThrow({ where: { id: t.patient.id } })).deletedAt).toBeNull();
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'patient.deleted', resourceId: t.patient.id } })).toBe(0);
  });
});

describe('patient identity CAS and privacy', () => {
  it('derives advisory keys from the exact PostgreSQL bytes used by collision checks and indexes', async () => {
    const variants = ['İ', 'i\u0307', 'ΟΣ', 'οσ', 'ος', '  ＡＲＩ\u00a0', 'Ari\u2003', '\tAri\n\ufeff', 'Å'];
    await db.$transaction(async tx => {
      for (const firstName of variants) {
        const identity = { firstName, lastName: 'ＰＡＴＩＥＮＴ', email: `${firstName}@EXAMPLE.INVALID`, phone: '＋１ （６４６） ５５５－０１００' };
        const canonical = await canonicalPatientIdentity(tx, identity);
        const rows = await tx.$queryRaw<Array<{ firstName: string; lastName: string; email: string; phone: string }>>`
          SELECT carecommand_canonical_patient_text(${firstName}) AS "firstName",
            carecommand_canonical_patient_text(${'ＰＡＴＩＥＮＴ'}) AS "lastName",
            carecommand_canonical_patient_text(${identity.email}) AS email,
            carecommand_canonical_patient_phone(${identity.phone}) AS phone
        `;
        expect(canonical).toMatchObject(rows[0]!);
        const keys = await patientIdentityKeys(tx, '00000000-0000-0000-0000-000000000001', identity);
        expect(keys).toContain(`patient.identity:00000000-0000-0000-0000-000000000001:phone-name:${rows[0]!.phone}|${rows[0]!.firstName}|${rows[0]!.lastName}`);
      }
    });
  });

  it('serializes PostgreSQL-equivalent Greek case variants before the same unique-index collision', async () => {
    const t = await fixture();
    const other = await db.patient.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, firstName: 'Other', lastName: 'Sigma', email: `other-sigma-${t.tenantId}@test.invalid` } });
    const email = `shared-sigma-${t.tenantId}@test.invalid`;
    const [upperCanonical, lowerCanonical] = await db.$transaction(async tx => {
      const upper = await canonicalPatientIdentity(tx, { firstName: 'ΟΣ', lastName: 'Sigma', email });
      const lower = await canonicalPatientIdentity(tx, { firstName: 'οσ', lastName: 'Sigma', email });
      return [upper, lower];
    });
    expect(upperCanonical.firstName).toBe(lowerCanonical.firstName);
    const update = (id: string, updatedAt: Date, firstName: string) => app.inject({
      method: 'PATCH', url: `/v1/patients/${id}`, headers: auth(t),
      payload: { firstName, lastName: 'Sigma', email, expectedUpdatedAt: updatedAt.toISOString() },
    });
    const responses = await Promise.all([
      update(t.patient.id, t.patient.updatedAt, 'ΟΣ'),
      update(other.id, other.updatedAt, 'οσ'),
    ]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    expect(await db.patient.count({ where: { tenantId: t.tenantId, email } })).toBe(1);
    await db.$transaction(async tx => {
      expect(await findPatientIdentityCollision(tx, t.tenantId, { firstName: 'ΟΣ', lastName: 'Sigma', email })).toBe(true);
    });
  });

  it('enforces exact active same-name email/phone rules while allowing null identities and archived reuse', async () => {
    const t = await fixture();
    await expect(db.patient.create({ data: {
      tenantId: t.tenantId, branchId: t.branchA.id,
      firstName: 'ＡＲＩ\u2003', lastName: 'PATIENT', email: `  ARI-${t.tenantId}@TEST.INVALID  `,
    } })).rejects.toMatchObject({ code: 'P2002' });

    const nullIdentityA = await db.patient.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, firstName: 'No', lastName: 'Identity' } });
    const nullIdentityB = await db.patient.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, firstName: ' no ', lastName: 'IDENTITY' } });
    expect(nullIdentityA.id).not.toBe(nullIdentityB.id);

    await db.patient.update({ where: { id: t.patient.id }, data: { deletedAt: new Date() } });
    await expect(db.patient.create({ data: {
      tenantId: t.tenantId, branchId: t.branchA.id,
      firstName: 'ＡＲＩ', lastName: ' PATIENT ', email: `ARI-${t.tenantId}@TEST.INVALID`, phone: '＋１ ５５５ １００ ０００１',
    } })).resolves.toMatchObject({ deletedAt: null });
  });

  it('accepts one concurrent correction, rejects the stale correction, and audits once without PHI', async () => {
    const t = await fixture();
    const expectedUpdatedAt = t.patient.updatedAt.toISOString();
    const patch = (firstName: string) => app.inject({ method: 'PATCH', url: `/v1/patients/${t.patient.id}`, headers: auth(t), payload: { firstName, expectedUpdatedAt } });
    const responses = await Promise.all([patch('First correction'), patch('Second correction')]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    const audits = await db.auditEvent.findMany({ where: { tenantId: t.tenantId, action: 'patient.updated', resourceId: t.patient.id } });
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain(t.patient.email!);
    expect(JSON.stringify(audits[0])).not.toContain(t.patient.phone!);
  });

  it('replays an already-applied correction idempotently without duplicating audit evidence', async () => {
    const t = await fixture();
    const payload = { firstName: 'Applied once', expectedUpdatedAt: t.patient.updatedAt.toISOString() };
    const first = await app.inject({ method: 'PATCH', url: `/v1/patients/${t.patient.id}`, headers: auth(t), payload });
    const replay = await app.inject({ method: 'PATCH', url: `/v1/patients/${t.patient.id}`, headers: auth(t), payload });
    expect([first.statusCode, replay.statusCode]).toEqual([200, 200]);
    expect(replay.json().firstName).toBe('Applied once');
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'patient.updated', resourceId: t.patient.id } })).toBe(1);
  });

  it('serializes canonical phone collisions and rolls back the losing update and audit', async () => {
    const t = await fixture();
    const other = await db.patient.create({ data: { tenantId: t.tenantId, branchId: t.branchA.id, firstName: 'Ari', lastName: 'Patient', email: `other-${t.tenantId}@test.invalid`, phone: '+15551000002' } });
    const phone = '+1 (646) 555-0100';
    const update = (id: string, updatedAt: Date) => app.inject({ method: 'PATCH', url: `/v1/patients/${id}`, headers: auth(t), payload: { phone, expectedUpdatedAt: updatedAt.toISOString() } });
    const responses = await Promise.all([update(t.patient.id, t.patient.updatedAt), update(other.id, other.updatedAt)]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    const rows = await db.$queryRaw<Array<{ id: string; canonicalPhone: string | null }>>`
      SELECT id, carecommand_canonical_patient_phone(phone) AS "canonicalPhone"
      FROM "Patient"
      WHERE id IN (${t.patient.id}, ${other.id})
    `;
    expect(rows.filter(row => row.canonicalPhone === '16465550100')).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'patient.updated', resourceId: { in: [t.patient.id, other.id] } } })).toBe(1);
  });

  it('keeps role/branch access non-oracular and explicitly reports merge/restore unavailable', async () => {
    const t = await fixture();
    const foreign = await db.patient.create({ data: { tenantId: t.tenantId, branchId: t.branchB.id, firstName: 'Branch', lastName: 'B' } });
    const denied = await app.inject({ method: 'PATCH', url: `/v1/patients/${t.patient.id}`, headers: auth(t, t.auditor), payload: { firstName: 'Denied', expectedUpdatedAt: t.patient.updatedAt.toISOString() } });
    const hidden = await app.inject({ method: 'PATCH', url: `/v1/patients/${foreign.id}`, headers: auth(t), payload: { firstName: 'Hidden', expectedUpdatedAt: foreign.updatedAt.toISOString() } });
    const merge = await app.inject({ method: 'POST', url: `/v1/patients/${t.patient.id}/merge`, headers: auth(t) });
    const restore = await app.inject({ method: 'POST', url: `/v1/patients/${randomUUID()}/restore`, headers: auth(t) });
    expect([denied.statusCode, hidden.statusCode, merge.statusCode, restore.statusCode]).toEqual([403, 404, 501, 501]);
    expect(merge.json().message).toMatch(/No records were changed/);
  });
});

describe('patient canonical dirty upgrade', () => {
  it.skipIf(!process.env.RLS_DISPOSABLE_DB)('fails manually on PG-canonical duplicates without changing patient rows, then succeeds after resolution', async () => {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: 'Canonical dirty upgrade', slug: `canonical-dirty-${tenantId.slice(0, 8)}` } });
    const branch = await db.branch.create({ data: { tenantId, name: 'Dirty', location: 'Dirty' } });
    await db.$executeRawUnsafe('DROP INDEX "Patient_active_canonical_email_key"; DROP INDEX "Patient_active_canonical_phone_key";');
    try {
      await db.patient.createMany({ data: [
        { tenantId, branchId: branch.id, firstName: 'ΟΣ', lastName: ' Compatibility ', email: 'SHARED@EXAMPLE.INVALID' },
        { tenantId, branchId: branch.id, firstName: 'οσ', lastName: 'Ｃｏｍｐａｔｉｂｉｌｉｔｙ', email: 'shared@example.invalid' },
      ] });
      await expect(db.$executeRawUnsafe(canonicalMigration)).rejects.toThrow(/explicit manual resolution/);
      expect(await db.patient.count({ where: { tenantId } })).toBe(2);
      await db.tenant.delete({ where: { id: tenantId } });
      await expect(db.$executeRawUnsafe(canonicalMigration)).resolves.toBeDefined();
    } finally {
      await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
      const indexes = await db.$queryRaw<Array<{ email_index: string | null; phone_index: string | null }>>`
        SELECT to_regclass('"Patient_active_canonical_email_key"')::text AS email_index,
          to_regclass('"Patient_active_canonical_phone_key"')::text AS phone_index
      `;
      if (!indexes[0]?.email_index || !indexes[0]?.phone_index) await db.$executeRawUnsafe(canonicalMigration);
    }
  });
});
