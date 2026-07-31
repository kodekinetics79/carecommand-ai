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
      tenantId, retellCallId: 'provider-call-guard', direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });

    const noneToResolvedAt = new Date();
    await expect(db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id',${tenantId},true), set_config('app.current_actor_id','worker:raw-reconciliation-test',true), set_config('app.current_actor_role','WORKER',true), set_config('app.current_context_source','worker',true)`;
      await tx.$executeRawUnsafe('SET LOCAL ROLE app_rls');
      await tx.$executeRaw`
        UPDATE "ReceptionistCallLog"
        SET "providerReconciliationStatus"='RESOLVED',
            "providerReconciliationRequiredAt"=${noneToResolvedAt},
            "providerReconciledAt"=${noneToResolvedAt},
            "providerReconciliationEvidence"=${JSON.stringify({
              source: 'provider_stop_confirmation', providerCallId: 'provider-call-guard',
              providerStatus: 'manual_stopped', observedAt: noneToResolvedAt.toISOString(),
            })}::jsonb
        WHERE id=${call.id}::uuid
      `;
    })).rejects.toThrow(/must be REQUIRED before resolution/i);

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

    await expect(db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id',${tenantId},true), set_config('app.current_actor_id','worker:raw-reconciliation-test',true), set_config('app.current_actor_role','WORKER',true), set_config('app.current_context_source','worker',true)`;
      await tx.$executeRawUnsafe('SET LOCAL ROLE app_rls');
      await tx.$executeRaw`
        UPDATE "ReceptionistCallLog"
        SET "providerReconciliationStatus"='RESOLVED',
            "providerReconciledAt"=${new Date(requiredAt.getTime() + 1_000)},
            "providerReconciliationEvidence"='{"source":"operator_note","providerCallId":"provider-call-guard"}'::jsonb
        WHERE id=${call.id}::uuid
      `;
    })).rejects.toThrow(/source is not trusted/i);

    const invalidEvidence = [
      { providerCallId: 'provider-call-guard', providerStatus: 'manual_stopped', observedAt: requiredAt.toISOString() },
      { source: null, providerCallId: 'provider-call-guard', providerStatus: 'manual_stopped', observedAt: requiredAt.toISOString() },
      { source: 'provider_stop_confirmation', providerCallId: 'provider-call-guard', observedAt: requiredAt.toISOString() },
      { source: 'provider_stop_confirmation', providerCallId: 'provider-call-guard', providerStatus: null, observedAt: requiredAt.toISOString() },
      { source: 'provider_stop_confirmation', providerStatus: 'manual_stopped', observedAt: requiredAt.toISOString() },
      { source: 'provider_stop_confirmation', providerCallId: null, providerStatus: 'manual_stopped', observedAt: requiredAt.toISOString() },
      { source: 'provider_stop_confirmation', providerCallId: 'provider-call-guard', providerStatus: 'manual_stopped' },
      { source: 'provider_stop_confirmation', providerCallId: 'provider-call-guard', providerStatus: 'ongoing', observedAt: requiredAt.toISOString() },
      {
        source: 'retell_api_attestation', providerIntentId: randomUUID(), providerCallId: 'provider-call-guard',
        providerStatus: 'ended', attestedAt: requiredAt.toISOString(),
      },
    ];
    for (const evidenceAttempt of invalidEvidence) {
      await expect(db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id',${tenantId},true), set_config('app.current_actor_id','worker:raw-reconciliation-test',true), set_config('app.current_actor_role','WORKER',true), set_config('app.current_context_source','worker',true)`;
        await tx.$executeRawUnsafe('SET LOCAL ROLE app_rls');
        await tx.$executeRaw`
          UPDATE "ReceptionistCallLog"
          SET "providerReconciliationStatus"='RESOLVED',
              "providerReconciledAt"=${new Date(requiredAt.getTime() + 1_000)},
              "providerReconciliationEvidence"=${JSON.stringify(evidenceAttempt)}::jsonb
          WHERE id=${call.id}::uuid
        `;
      })).rejects.toThrow(/provider reconciliation|provider stop evidence/i);
    }

    const reconciledAt = new Date(requiredAt.getTime() + 2_000);
    const evidence = {
      source: 'provider_stop_confirmation', providerCallId: 'provider-call-guard',
      providerStatus: 'manual_stopped', observedAt: reconciledAt.toISOString(),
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
    const trigger = await db.$queryRaw<Array<{ enabled: string }>>`
      SELECT t.tgenabled::text AS enabled FROM pg_trigger t
      WHERE t.tgrelid='"ReceptionistCallLog"'::regclass
        AND t.tgname='ReceptionistCallLog_provider_reconciliation_guard'
    `;
    expect(trigger).toEqual([{ enabled: 'O' }]);
  });
});
