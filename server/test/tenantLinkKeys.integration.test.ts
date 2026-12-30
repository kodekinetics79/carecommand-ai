import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixtureDb as db } from './helpers/fixtureDb';

// RLS decides which rows an account can see. It does not stop a row from
// naming another account's record: that takes a key that includes tenantId.

const RECORD_LINK_COLUMNS = ['patientId', 'branchId', 'leadId', 'appointmentId', 'appointmentRequestId', 'deviceId', 'campaignId'];

// Holds a ReceptionistCampaign id from one writer and a
// ReceptionistOutboundCampaign id from another, so no single key fits.
const NO_SINGLE_PARENT = new Set(['AppointmentRequest.campaignId']);

const a = randomUUID();
const b = randomUUID();
let patientOfA = '';
let patientOfB = '';

async function account(id: string) {
  await db.tenant.create({ data: { id, name: `lk-${id.slice(0, 6)}`, slug: `lk-${id.slice(0, 8)}` } });
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x', timezone: 'UTC' } });
  const patient = await db.patient.create({ data: { tenantId: id, branchId: branch.id, firstName: 'Pat', lastName: 'Roe', lifecycleStage: 'ACTIVE' } });
  return patient.id;
}

beforeAll(async () => {
  patientOfA = await account(a);
  patientOfB = await account(b);
}, 60_000);

afterAll(async () => {
  for (const id of [a, b]) await db.tenant.delete({ where: { id } }).catch(() => {});
  await db.$disconnect();
});

describe('links between account-owned records stay inside one account', () => {
  it('has an account-checking key on every column that names a record', async () => {
    const unchecked = await db.$queryRaw<Array<{ link: string }>>`
      SELECT c.relname || '.' || a.attname AS link
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      JOIN pg_attribute t ON t.attrelid = c.oid AND t.attname = 'tenantId' AND NOT t.attisdropped
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = ANY(${RECORD_LINK_COLUMNS}) AND NOT a.attisdropped
      WHERE c.relkind IN ('r', 'p')
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint k
          WHERE k.contype = 'f' AND k.conrelid = c.oid
            AND a.attnum = ANY(k.conkey) AND t.attnum = ANY(k.conkey)
        )
      ORDER BY 1`;

    expect(unchecked.map(row => row.link).filter(link => !NO_SINGLE_PARENT.has(link))).toEqual([]);
  });

  it('pairs every key between account-owned tables with one that includes the account', async () => {
    const unpaired = await db.$queryRaw<Array<{ link: string }>>`
      SELECT child.relname || ' -> ' || parent.relname || ' (' || k.conname || ')' AS link
      FROM pg_constraint k
      JOIN pg_class child ON child.oid = k.conrelid
      JOIN pg_class parent ON parent.oid = k.confrelid
      JOIN pg_namespace n ON n.oid = child.relnamespace AND n.nspname = 'public'
      JOIN pg_attribute ct ON ct.attrelid = child.oid AND ct.attname = 'tenantId' AND NOT ct.attisdropped
      JOIN pg_attribute pt ON pt.attrelid = parent.oid AND pt.attname = 'tenantId' AND NOT pt.attisdropped
      WHERE k.contype = 'f' AND NOT (ct.attnum = ANY(k.conkey))
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint paired
          WHERE paired.contype = 'f' AND paired.conrelid = k.conrelid AND paired.confrelid = k.confrelid
            AND ct.attnum = ANY(paired.conkey) AND k.conkey <@ paired.conkey
        )
      ORDER BY 1`;

    expect(unpaired.map(row => row.link)).toEqual([]);
  });

  it("refuses a portal account that names another account's patient", async () => {
    await expect(db.patientPortalAccount.create({
      data: { tenantId: a, patientId: patientOfB, status: 'active', email: `x-${a.slice(0, 8)}@lk.test` },
    })).rejects.toThrow(/foreign key/i);
  });

  it('still accepts a link inside the same account', async () => {
    await expect(db.patientPortalAccount.create({
      data: { tenantId: a, patientId: patientOfA, status: 'active', email: `y-${a.slice(0, 8)}@lk.test` },
    })).resolves.toMatchObject({ patientId: patientOfA });
  });
});
