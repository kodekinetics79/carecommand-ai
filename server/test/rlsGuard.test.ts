import 'dotenv/config';
import { describe, it, expect, afterAll } from 'vitest';
import { PrismaClient } from '../generated/prisma/client';
import { db } from '../lib/db';
import { checkRlsRuntimeRole, assertRlsRuntimeRole, rlsRoleMessage } from '../lib/rlsGuard';
import { createPrismaPgAdapter } from '../lib/prismaPgAdapter';

// Proves the RLS runtime-role guard correctly classifies the connecting role and
// fails closed when enforcement is on. The bypass paths (superuser / rolbypassrls)
// are driven by a deterministic stub client so the test holds regardless of which
// role the local/CI DATABASE_URL happens to use; the restricted (safe) path is
// exercised against the real database connection.

afterAll(async () => {
  await db.$disconnect();
});

/** A fake query client that returns a fixed pg_roles row. */
function roleClient(role: string, isSuper: boolean, bypass: boolean, overrides: Partial<{
  create_role: boolean;
  create_db: boolean;
  replicate: boolean;
  create_in_public: boolean;
  public_schema_owner: string;
  owns_public_objects: bigint;
  unsafe_role_memberships: bigint;
}> = {}) {
  return {
    $queryRaw: async <T>() => [{
      role,
      super: isSuper,
      bypass,
      create_role: false,
      create_db: false,
      replicate: false,
      create_in_public: false,
      public_schema_owner: 'postgres',
      owns_public_objects: 0n,
      unsafe_role_memberships: 0n,
      ...overrides,
    }] as T,
  };
}

describe('RLS runtime-role guard', () => {
  it('classifies a superuser connection as bypassing RLS', async () => {
    const status = await checkRlsRuntimeRole(roleClient('postgres', true, false));
    expect(status.bypassesRls).toBe(true);
    expect(status.isSuperuser).toBe(true);
  });

  it('classifies a rolbypassrls connection as bypassing RLS', async () => {
    const status = await checkRlsRuntimeRole(roleClient('owner', false, true));
    expect(status.bypassesRls).toBe(true);
    expect(status.hasBypassRls).toBe(true);
    expect(status.isSuperuser).toBe(false);
  });

  it('classifies a NOSUPERUSER NOBYPASSRLS role as NOT bypassing RLS', async () => {
    const status = await checkRlsRuntimeRole(roleClient('app_rls', false, false));
    expect(status.bypassesRls).toBe(false);
    expect(status.unsafeRuntimeRole).toBe(false);
  });

  it.each([
    ['CREATEROLE', { create_role: true }],
    ['CREATEDB', { create_db: true }],
    ['REPLICATION', { replicate: true }],
    ['schema CREATE', { create_in_public: true }],
    ['schema ownership', { public_schema_owner: 'app_rls' }],
    ['public object ownership', { owns_public_objects: 1n }],
    ['unsafe inherited role', { unsafe_role_memberships: 1n }],
  ])('fails closed for %s even without SUPERUSER or BYPASSRLS', async (_label, override) => {
    const status = await checkRlsRuntimeRole(roleClient('app_rls', false, false, override));
    expect(status.bypassesRls).toBe(false);
    expect(status.unsafeRuntimeRole).toBe(true);
    await expect(assertRlsRuntimeRole({ enforce: true, client: roleClient('app_rls', false, false, override) }))
      .rejects.toThrow(/unsafe runtime posture/);
  });

  it('fails closed when the authenticated role is not exactly app_rls', async () => {
    const client = roleClient('application_user', false, false);
    await expect(assertRlsRuntimeRole({ enforce: true, client })).rejects.toThrow(/not exactly app_rls/);
  });

  it('throws (fails closed) when enforcing and the role can bypass RLS', async () => {
    await expect(
      assertRlsRuntimeRole({ enforce: true, client: roleClient('postgres', true, false) }),
    ).rejects.toThrow(/unsafe runtime posture/);
  });

  it('in production, unsafe roles always throw even if enforcement is disabled', async () => {
    const logger = { warn: () => {}, error: () => {} };
    await expect(assertRlsRuntimeRole({
      enforce: false,
      isProduction: true,
      logger,
      client: roleClient('owner', false, true),
    })).rejects.toThrow(/unsafe runtime posture/);
  });

  it('a restricted role is silent and never throws, even when enforced', async () => {
    const logs: string[] = [];
    const logger = { warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
    const status = await assertRlsRuntimeRole({
      enforce: true,
      isProduction: true,
      logger,
      client: roleClient('app_rls', false, false),
    });
    expect(status.bypassesRls).toBe(false);
    expect(logs).toHaveLength(0);
  });

  it('reads the real database connection role without error', async () => {
    const status = await checkRlsRuntimeRole();
    expect(status.role).toBeTruthy();
    expect(typeof status.bypassesRls).toBe('boolean');
  });

  const disposableIt = process.env.RLS_DISPOSABLE_DB ? it : it.skip;
  disposableIt('classifies the exact disposable app_rls role as safe and its real schema owner as unsafe', async () => {
    const runtime = await checkRlsRuntimeRole();
    expect(runtime).toMatchObject({
      role: 'app_rls',
      isExpectedRole: true,
      unsafeRuntimeRole: false,
      bypassesRls: false,
    });
    expect(runtime.checkFailed).not.toBe(true);
    await expect(assertRlsRuntimeRole({ enforce: true, isProduction: true })).resolves.toMatchObject({
      role: 'app_rls',
      unsafeRuntimeRole: false,
    });

    const ownerUrl = process.env.DATABASE_MIGRATION_URL;
    expect(ownerUrl).toBeTruthy();
    const owner = new PrismaClient({ adapter: createPrismaPgAdapter(ownerUrl) });
    try {
      const ownerStatus = await checkRlsRuntimeRole(owner);
      expect(ownerStatus.checkFailed).not.toBe(true);
      expect(ownerStatus.role).not.toBe('app_rls');
      expect(ownerStatus.isExpectedRole).toBe(false);
      expect(ownerStatus.unsafeRuntimeRole).toBe(true);
      await expect(assertRlsRuntimeRole({ client: owner, enforce: true, isProduction: true }))
        .rejects.toThrow(/unsafe runtime posture/);
    } finally {
      await owner.$disconnect();
    }
  });

  it('produces an actionable message naming app_rls and the enforce flag', () => {
    const message = rlsRoleMessage({
      role: 'owner', isSuperuser: false, hasBypassRls: true, canCreateRole: false,
      canCreateDb: false, canReplicate: false, canCreateInPublic: false,
      publicSchemaOwner: 'postgres', ownsPublicObjects: 0, unsafeRoleMemberships: 0, isExpectedRole: false,
      bypassesRls: true, unsafeRuntimeRole: true,
    });
    expect(message).toContain('app_rls');
    expect(message).toContain('RLS_ENFORCE_RUNTIME_ROLE');
  });
});
