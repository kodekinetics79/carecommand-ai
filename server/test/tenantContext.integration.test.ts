import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../lib/db';
import {
  getCurrentTenantId,
  getTenantContext,
  readTenantGuc,
  requireTenantId,
  runWithJobTenantContext,
  runWithTenantContext,
  runWithWebhookTenantContext,
} from '../lib/tenantContext';

afterAll(async () => {
  await db.$disconnect();
});

describe('tenant context runtime foundation', () => {
  it.each([
    ['request', runWithTenantContext],
    ['worker', runWithJobTenantContext],
    ['webhook', runWithWebhookTenantContext],
  ] as const)('binds the %s source and tenant GUC to the same transaction', async (source, run) => {
    const tenantId = randomUUID();

    const observed = await run(tenantId, async tx => ({
      context: getTenantContext(),
      requiredTenantId: requireTenantId(),
      guc: await readTenantGuc(tx),
    }));

    expect(observed).toEqual({
      context: { tenantId, source },
      requiredTenantId: tenantId,
      guc: tenantId,
    });
    expect(getTenantContext()).toBeUndefined();
    expect(getCurrentTenantId()).toBeUndefined();
  });

  it('does not leak ALS or the transaction-local GUC after success or rollback', async () => {
    const tenantId = randomUUID();
    await runWithTenantContext(tenantId, async tx => {
      expect(await readTenantGuc(tx)).toBe(tenantId);
    });
    expect(getTenantContext()).toBeUndefined();

    await expect(runWithJobTenantContext(tenantId, async tx => {
      expect(await readTenantGuc(tx)).toBe(tenantId);
      throw new Error('force rollback');
    })).rejects.toThrow('force rollback');
    expect(getTenantContext()).toBeUndefined();

    const rows = await db.$queryRaw<Array<{ tenant: string | null }>>`
      SELECT current_setting('app.current_tenant_id', true) AS tenant
    `;
    expect(rows[0]?.tenant || null).toBeNull();
  });

  it('keeps concurrent request and worker contexts isolated', async () => {
    const requestTenant = randomUUID();
    const workerTenant = randomUUID();

    const [requestObserved, workerObserved] = await Promise.all([
      runWithTenantContext(requestTenant, async tx => {
        await tx.$executeRaw`SELECT pg_sleep(0.05)`;
        return { context: getTenantContext(), guc: await readTenantGuc(tx) };
      }),
      runWithJobTenantContext(workerTenant, async tx => {
        await tx.$executeRaw`SELECT pg_sleep(0.05)`;
        return { context: getTenantContext(), guc: await readTenantGuc(tx) };
      }),
    ]);

    expect(requestObserved).toEqual({ context: { tenantId: requestTenant, source: 'request' }, guc: requestTenant });
    expect(workerObserved).toEqual({ context: { tenantId: workerTenant, source: 'worker' }, guc: workerTenant });
    expect(getTenantContext()).toBeUndefined();
  });

  it('fails before opening database work for missing or malformed tenant ids', async () => {
    let invoked = false;
    await expect(runWithTenantContext('', async () => { invoked = true; })).rejects.toThrow('valid tenantId');
    await expect(runWithWebhookTenantContext('not-a-uuid', async () => { invoked = true; })).rejects.toThrow('valid tenantId');
    expect(invoked).toBe(false);
    expect(() => requireTenantId()).toThrow('no active tenant context');
  });
});
