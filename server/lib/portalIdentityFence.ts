import type { Prisma } from '../generated/prisma/client';

export type LockedPortalAccount = {
  id: string;
  tenantId: string;
  patientId: string;
  email: string | null;
  phone: string | null;
  status: string;
};

export type PortalIdentityFencePurpose =
  | 'profile_reconciliation'
  | 'request_link_issuance'
  | 'request_link_promotion'
  | 'signup_issuance'
  | 'staff_approval_issuance';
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

export function canonicalPortalEmail(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return normalized || null;
}

export function canonicalPortalPhone(value: string | null | undefined): string | null {
  const normalized = value?.replace(/\D/g, '') ?? '';
  return normalized || null;
}

/**
 * Every flow that can issue or redirect a portal credential takes the same
 * canonical destination locks before matching or mutating identity. Sorted
 * keys make multi-attribute requests deadlock-safe. The lock is deliberately
 * based on canonical values rather than the presentation stored in a profile.
 */
export async function lockPortalContactFence(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; emails?: Array<string | null | undefined>; phones?: Array<string | null | undefined> },
): Promise<void> {
  const keys = new Set<string>();
  for (const email of input.emails ?? []) {
    const canonical = canonicalPortalEmail(email);
    if (canonical) keys.add(`email:${canonical}`);
  }
  for (const phone of input.phones ?? []) {
    const canonical = canonicalPortalPhone(phone);
    if (canonical) keys.add(`phone:${canonical}`);
  }
  for (const key of [...keys].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'portal-contact:' + input.tenantId + ':' + key}, 0))`;
  }
}

function contactPredicates(input: { email?: string; phone?: string }) {
  return {
    email: canonicalPortalEmail(input.email),
    phone: canonicalPortalPhone(input.phone),
  };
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
  await lockPortalContactFence(tx, { tenantId: input.tenantId, emails: [input.email], phones: [input.phone] });
  const canonical = contactPredicates(input);
  const rows = await tx.$queryRaw<LockedPortalAccount[]>`
    SELECT id, "tenantId", "patientId", email, phone, status
    FROM "PatientPortalAccount"
    WHERE "tenantId" = ${input.tenantId}::uuid
      AND status IN ('invited', 'active')
      AND (${canonical.email}::text IS NULL OR lower(btrim(email)) = ${canonical.email})
      AND (${canonical.phone}::text IS NULL OR regexp_replace(phone, '[^0-9]', '', 'g') = ${canonical.phone})
    ORDER BY id
    LIMIT 2
    FOR UPDATE
  `;
  // A delivery destination shared by multiple portal accounts is not a
  // credential. It requires explicit staff identity review.
  return afterLock(rows.length === 1 ? rows[0] : undefined, purpose);
}

/** Promotion revalidates the same account/contact after provider delivery. */
export async function lockPortalAccountForRequestLinkPromotion(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; patientId: string; accountId: string; email?: string; phone?: string },
): Promise<LockedPortalAccount | null> {
  await lockPortalContactFence(tx, { tenantId: input.tenantId, emails: [input.email], phones: [input.phone] });
  const canonical = contactPredicates(input);
  const rows = await tx.$queryRaw<LockedPortalAccount[]>`
    SELECT id, "tenantId", "patientId", email, phone, status
    FROM "PatientPortalAccount"
    WHERE id = ${input.accountId}::uuid AND "tenantId" = ${input.tenantId}::uuid
      AND "patientId" = ${input.patientId}::uuid AND status IN ('invited', 'active')
      AND (${canonical.email}::text IS NULL OR lower(btrim(email)) = ${canonical.email})
      AND (${canonical.phone}::text IS NULL OR regexp_replace(phone, '[^0-9]', '', 'g') = ${canonical.phone})
    FOR UPDATE
  `;
  return afterLock(rows[0], 'request_link_promotion');
}

/**
 * Recheck that each resulting destination belongs to this account only.
 * The caller must already hold lockPortalContactFence for every supplied
 * destination so the negative lookup cannot race a concurrent claim.
 */
export async function portalContactsAreUnique(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; accountId?: string; email?: string | null; phone?: string | null },
): Promise<boolean> {
  const canonical = contactPredicates({ email: input.email ?? undefined, phone: input.phone ?? undefined });
  if (!canonical.email && !canonical.phone) return false;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM "PatientPortalAccount"
    WHERE "tenantId" = ${input.tenantId}::uuid
      AND status IN ('invited', 'active')
      AND (${input.accountId ?? null}::uuid IS NULL OR id <> ${input.accountId ?? null}::uuid)
      AND (
        (${canonical.email}::text IS NOT NULL AND lower(btrim(email)) = ${canonical.email})
        OR (${canonical.phone}::text IS NOT NULL AND regexp_replace(phone, '[^0-9]', '', 'g') = ${canonical.phone})
      )
    LIMIT 1
    FOR UPDATE
  `;
  return rows.length === 0;
}
