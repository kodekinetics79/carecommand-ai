import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const { fixtureDb: db } = await import('./helpers/fixtureDb');
const tenantIds: string[] = [];

afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await db.$disconnect();
});

describe('portal legacy credential/payment migration', () => {
  it('invalidates pre-upgrade login links and revokes legacy cancelled-appointment checkout authority', async () => {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: 'Legacy portal migration', slug: `legacy-${tenantId.slice(0, 8)}` } });
    const branch = await db.branch.create({ data: { tenantId, name: 'Legacy branch', location: 'Synthetic' } });
    const patient = await db.patient.create({ data: { tenantId, branchId: branch.id, firstName: 'Legacy', lastName: 'Patient' } });
    const account = await db.patientPortalAccount.create({ data: { tenantId, patientId: patient.id, status: 'active', email: `legacy-${tenantId.slice(0, 8)}@test.example` } });
    const token = await db.patientPortalToken.create({ data: {
      tenantId, accountId: account.id, tokenHash: `legacy-${randomUUID()}`, type: 'magic_login', expiresAt: new Date(Date.now() + 60_000),
    } });
    const appointment = await db.appointment.create({ data: {
      tenantId, branchId: branch.id, patientId: patient.id, service: 'Cancelled legacy visit',
      startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_200_000), status: 'CANCELED', channel: 'EMAIL',
    } });
    const payment = await db.paymentRequest.create({ data: {
      tenantId, branchId: branch.id, patientId: patient.id, appointmentId: appointment.id,
      amount: 25, currency: 'USD', status: 'link_sent', reason: 'Legacy deposit', mode: 'mock',
      providerReference: `mock_${randomUUID()}`, paymentUrl: 'https://checkout.example.test/legacy', publicToken: randomUUID(),
    } });
    const deposit = await db.depositRequirement.create({ data: {
      tenantId, branchId: branch.id, patientId: patient.id, appointmentId: appointment.id, paymentRequestId: payment.id,
      status: 'requested', requiredAmount: 25, collectedAmount: 0, reason: 'Legacy deposit', mode: 'mock',
    } });

    const migration = await readFile(new URL('../../prisma/migrations/20260801150000_portal_token_and_cancelled_payment_backfill/migration.sql', import.meta.url), 'utf8');
    const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL });
    await client.connect();
    try {
      // Run the real migration in an enclosing rollback so this upgrade test
      // remains isolated from concurrently executing integration files.
      await client.query('BEGIN');
      await client.query(migration);
      const tokenRow = await client.query<{ usedAt: Date | null }>('SELECT "usedAt" FROM "PatientPortalToken" WHERE id = $1', [token.id]);
      const paymentRow = await client.query<{ status: string; paymentUrl: string | null; publicToken: string | null }>('SELECT status, "paymentUrl", "publicToken" FROM "PaymentRequest" WHERE id = $1', [payment.id]);
      const depositRow = await client.query<{ status: string; paymentRequestId: string | null }>('SELECT status, "paymentRequestId" FROM "DepositRequirement" WHERE id = $1', [deposit.id]);
      const intentRow = await client.query<{ status: string; provider: string }>('SELECT status, provider FROM "PaymentAuthorityIntent" WHERE "paymentRequestId" = $1 AND operation = $2', [payment.id, 'deactivate']);
      const auditRow = await client.query('SELECT id FROM "AuditEvent" WHERE "tenantId" = $1 AND action = $2 AND "resourceId" = $3', [tenantId, 'payment.authority.legacy_revoked', payment.id]);

      expect(tokenRow.rows[0].usedAt).not.toBeNull();
      expect(paymentRow.rows[0]).toEqual({ status: 'cancelled', paymentUrl: null, publicToken: null });
      expect(depositRow.rows[0]).toEqual({ status: 'cancelled', paymentRequestId: null });
      expect(intentRow.rows[0]).toEqual({ status: 'completed', provider: 'mock' });
      expect(auditRow.rowCount).toBe(1);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
