import { describe, expect, it } from 'vitest';
import { applyTenantContextToTransaction } from '../lib/db';

describe('tenant context refusal', () => {
  // An actor deactivated mid-request can no longer see their own tenant row.
  it('refuses with 403, not an internal error, when the tenant is not visible', async () => {
    const tx = { $executeRaw: async () => 1, $queryRaw: async () => [] };
    await expect(applyTenantContextToTransaction(tx as never, { tenantId: 't', actorId: 'a', actorRole: 'OWNER', source: 'request' } as never))
      .rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('fail-closed') });
  });
});
