import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { fixtureDb as db } from './helpers/fixtureDb';

const tenantIds: string[] = [];

afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await db.$disconnect();
});

describe('provider reconciliation database state machine', () => {
  it('requires complete evidence, forbids unsafe clearing, and freezes resolution', async () => {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await db.tenant.create({ data: {
      id: tenantId, name: 'Provider reconciliation guard', slug: `provider-reconcile-${tenantId.slice(0, 8)}`,
    } });
    const call = await db.receptionistCallLog.create({ data: {
      tenantId, direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });

    await expect(db.receptionistCallLog.update({
      where: { id: call.id }, data: { providerReconciliationStatus: 'REQUIRED' },
    })).rejects.toThrow();

    const requiredAt = new Date();
    await db.receptionistCallLog.update({
      where: { id: call.id },
      data: { providerReconciliationStatus: 'REQUIRED', providerReconciliationRequiredAt: requiredAt },
    });
    await expect(db.receptionistCallLog.update({
      where: { id: call.id }, data: { providerReconciliationStatus: 'NONE' },
    })).rejects.toThrow(/cannot be cleared without attestation/i);
    await expect(db.receptionistCallLog.update({
      where: { id: call.id }, data: { providerReconciliationRequiredAt: new Date(requiredAt.getTime() + 1_000) },
    })).rejects.toThrow(/requirement timestamp is immutable/i);

    const reconciledAt = new Date(requiredAt.getTime() + 2_000);
    const evidence = {
      source: 'retell_api_attestation', providerCallId: 'provider-call-guard',
      providerStatus: 'ended', observedAt: reconciledAt.toISOString(),
    };
    await db.receptionistCallLog.update({
      where: { id: call.id },
      data: {
        providerReconciliationStatus: 'RESOLVED', providerReconciledAt: reconciledAt,
        providerReconciliationEvidence: evidence,
      },
    });
    await expect(db.receptionistCallLog.update({
      where: { id: call.id },
      data: { providerReconciliationEvidence: { ...evidence, providerStatus: 'ongoing' } },
    })).rejects.toThrow(/resolved provider reconciliation evidence is immutable/i);
    await expect(db.receptionistCallLog.update({
      where: { id: call.id }, data: { providerReconciliationStatus: 'REQUIRED', providerReconciledAt: null },
    })).rejects.toThrow(/resolved provider reconciliation evidence is immutable/i);

    expect(await db.receptionistCallLog.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({
      providerReconciliationStatus: 'RESOLVED',
      providerReconciliationRequiredAt: requiredAt,
      providerReconciledAt: reconciledAt,
      providerReconciliationEvidence: evidence,
    });
  });
});
