import type { Prisma } from '../generated/prisma/client';

export type LockedPortalAccount = {
  id: string;
  tenantId: string;
  patientId: string;
  email: string | null;
  phone: string | null;
  status: string;
};

type PortalIdentityFencePurpose = 'profile_reconciliation' | 'request_link_issuance' | 'request_link_promotion';
type PortalIdentityFenceTestHook = (input: {
  purpose: PortalIdentityFencePurpose;
  tenantId: string;
  accountId: string;
}) => Promise<void>;

let portalIdentityFenceTestHook: PortalIdentityFenceTestHook | null = null;
export function setPortalIdentityFenceTestHookForTests(hook: PortalIdentityFenceTestHook | null) {
  portalIdentityFenceTestHook = hook;
}

async function afterLock(account: LockedPortalAccount | undefined, purpose: PortalIdentityFencePurpose) {
  if (account) await portalIdentityFenceTestHook?.({ purpose, tenantId: account.tenantId, accountId: account.id });
  return account ?? null;
}

/** Exact authenticated-account fence used when a portal profile changes login identity. */
export async function lockActivePortalAccountById(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; patientId: string; accountId: string },
  purpose: 'profile_reconciliation',
): Promise<LockedPortalAccount | null> {
  const rows = await tx.$queryRaw<LockedPortalAccount[]>`
    SELECT id, "tenantId", "patientId", email, phone, status
    FROM "PatientPortalAccount"
    WHERE id = ${input.accountId}::uuid AND "tenantId" = ${input.tenantId}::uuid
      AND "patientId" = ${input.patientId}::uuid AND status = 'active'
    FOR UPDATE
  `;
  return afterLock(rows[0], purpose);
}

/** Submitted contacts are re-matched only while the matching account row is fenced. */
export async function lockPortalAccountForRequestLink(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; email?: string; phone?: string },
  purpose: 'request_link_issuance',
): Promise<LockedPortalAccount | null> {
  const rows = await tx.$queryRaw<LockedPortalAccount[]>`
    SELECT id, "tenantId", "patientId", email, phone, status
    FROM "PatientPortalAccount"
    WHERE "tenantId" = ${input.tenantId}::uuid
      AND status IN ('invited', 'active')
      AND (${input.email ?? null}::text IS NULL OR email = ${input.email ?? null})
      AND (${input.phone ?? null}::text IS NULL OR phone = ${input.phone ?? null})
    ORDER BY id
    LIMIT 1
    FOR UPDATE
  `;
  return afterLock(rows[0], purpose);
}

/** Promotion revalidates the same account/contact after provider delivery. */
export async function lockPortalAccountForRequestLinkPromotion(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; patientId: string; accountId: string; email?: string; phone?: string },
): Promise<LockedPortalAccount | null> {
  const rows = await tx.$queryRaw<LockedPortalAccount[]>`
    SELECT id, "tenantId", "patientId", email, phone, status
    FROM "PatientPortalAccount"
    WHERE id = ${input.accountId}::uuid AND "tenantId" = ${input.tenantId}::uuid
      AND "patientId" = ${input.patientId}::uuid AND status IN ('invited', 'active')
      AND (${input.email ?? null}::text IS NULL OR email = ${input.email ?? null})
      AND (${input.phone ?? null}::text IS NULL OR phone = ${input.phone ?? null})
    FOR UPDATE
  `;
  return afterLock(rows[0], 'request_link_promotion');
}
