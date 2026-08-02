import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';

const { fixtureDb } = await import('./helpers/fixtureDb');
const { platformDb } = await import('../lib/platformDb');
const { env } = await import('../config/env');
const { ensurePlatformOwnerSeed, hashV } = await import('../lib/platformAuth');
const { generatePasswordHash } = await import('../lib/security');

const createdIds: string[] = [];

afterAll(async () => {
  if (createdIds.length) {
    await fixtureDb.platformAuditEvent.deleteMany({ where: { platformUserId: { in: createdIds } } });
    await fixtureDb.platformUser.deleteMany({ where: { id: { in: createdIds } } });
  }
  await platformDb.$disconnect();
  await fixtureDb.$disconnect();
});

function setProvisioningEnv(email: string, password: string, name = 'Provisioning Test Owner') {
  env.PLATFORM_OWNER_EMAIL = email;
  env.PLATFORM_OWNER_PASSWORD = password;
  env.PLATFORM_OWNER_NAME = name;
}

function runCli(email: string, password: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'server/scripts/provisionPlatformOwner.ts', '--ack=CREATE_INITIAL_PLATFORM_OWNER'], {
    cwd: new URL('../..', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      E2E_TEST_MODE: 'false',
      PLATFORM_LEGACY_TOKEN_ENABLED: 'false',
      PLATFORM_OWNER_EMAIL: email,
      PLATFORM_OWNER_NAME: 'Provisioning CLI Test Owner',
      PLATFORM_OWNER_PASSWORD: password,
    },
  });
}

async function platformIdentity(input: {
  email: string;
  password: string;
  role: 'PLATFORM_OWNER' | 'PLATFORM_SUPPORT';
  status: 'active' | 'disabled';
  evidence?: boolean;
}) {
  const row = await fixtureDb.platformUser.create({
    data: {
      email: input.email,
      name: 'Provisioning collision fixture',
      passwordHash: await generatePasswordHash(input.password),
      role: input.role,
      status: input.status,
    },
  });
  createdIds.push(row.id);
  if (input.evidence) {
    await fixtureDb.platformAuditEvent.create({
      data: {
        platformUserId: row.id,
        action: 'platform.owner.seeded',
        targetType: 'platformUser',
        targetId: row.id,
        metadata: { source: 'environment', evidenceVersion: 1, canonicalEmailHash: hashV(input.email) },
      },
    });
  }
  return row;
}

describe('platform owner provisioning database and CLI fail-closed contract', () => {
  it('rejects malformed email before starting a database transaction and exits nonzero', async () => {
    const original = { email: env.PLATFORM_OWNER_EMAIL, password: env.PLATFORM_OWNER_PASSWORD, name: env.PLATFORM_OWNER_NAME };
    const transaction = vi.spyOn(platformDb, '$transaction');
    try {
      setProvisioningEnv('not-an-email', 'Invalid-email-test-password-2026!');
      await expect(ensurePlatformOwnerSeed()).rejects.toThrow('syntactically valid email');
      expect(transaction).not.toHaveBeenCalled();
      const cli = runCli('not-an-email', 'Invalid-email-test-password-2026!');
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain('syntactically valid email');
    } finally {
      transaction.mockRestore();
      env.PLATFORM_OWNER_EMAIL = original.email;
      env.PLATFORM_OWNER_PASSWORD = original.password;
      env.PLATFORM_OWNER_NAME = original.name;
    }
  });

  it.each([
    { label: 'support-role', role: 'PLATFORM_SUPPORT' as const, status: 'active' as const, evidence: false, reason: 'existing_identity_not_active_owner' },
    { label: 'disabled-owner', role: 'PLATFORM_OWNER' as const, status: 'disabled' as const, evidence: true, reason: 'existing_identity_not_active_owner' },
    { label: 'auditless-owner', role: 'PLATFORM_OWNER' as const, status: 'active' as const, evidence: false, reason: 'existing_owner_evidence_invalid' },
  ])('fails closed for a $label row in both DB API and CLI', async fixture => {
    const suffix = randomUUID();
    const email = `${fixture.label}-${suffix}@example.test`;
    const password = 'Provisioning-collision-password-2026!';
    await platformIdentity({ email, password, role: fixture.role, status: fixture.status, evidence: fixture.evidence });
    const original = { email: env.PLATFORM_OWNER_EMAIL, password: env.PLATFORM_OWNER_PASSWORD, name: env.PLATFORM_OWNER_NAME };
    try {
      setProvisioningEnv(`  ${email.toUpperCase()}  `, password);
      await expect(ensurePlatformOwnerSeed()).resolves.toEqual({ seeded: false, reason: fixture.reason });
      const cli = runCli(`  ${email.toUpperCase()}  `, password);
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain(fixture.reason);
    } finally {
      env.PLATFORM_OWNER_EMAIL = original.email;
      env.PLATFORM_OWNER_PASSWORD = original.password;
      env.PLATFORM_OWNER_NAME = original.name;
    }
  });

  it('fails closed when the active seeded owner password does not match', async () => {
    const suffix = randomUUID();
    const email = `password-mismatch-${suffix}@example.test`;
    const storedPassword = 'Stored-owner-password-2026!';
    const submittedPassword = 'Different-owner-password-2026!';
    await platformIdentity({ email, password: storedPassword, role: 'PLATFORM_OWNER', status: 'active', evidence: true });
    const original = { email: env.PLATFORM_OWNER_EMAIL, password: env.PLATFORM_OWNER_PASSWORD, name: env.PLATFORM_OWNER_NAME };
    try {
      setProvisioningEnv(email, submittedPassword);
      await expect(ensurePlatformOwnerSeed()).resolves.toEqual({ seeded: false, reason: 'existing_owner_password_mismatch' });
      const cli = runCli(email, submittedPassword);
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain('existing_owner_password_mismatch');
    } finally {
      env.PLATFORM_OWNER_EMAIL = original.email;
      env.PLATFORM_OWNER_PASSWORD = original.password;
      env.PLATFORM_OWNER_NAME = original.name;
    }
  });

  it('fails closed for ambiguous case-variant identities', async () => {
    const suffix = randomUUID();
    const email = `ambiguous-${suffix}@example.test`;
    const password = 'Ambiguous-owner-password-2026!';
    await platformIdentity({ email, password, role: 'PLATFORM_OWNER', status: 'active', evidence: true });
    await platformIdentity({ email: email.toUpperCase(), password, role: 'PLATFORM_OWNER', status: 'active', evidence: false });
    const original = { email: env.PLATFORM_OWNER_EMAIL, password: env.PLATFORM_OWNER_PASSWORD, name: env.PLATFORM_OWNER_NAME };
    try {
      setProvisioningEnv(email, password);
      await expect(ensurePlatformOwnerSeed()).resolves.toEqual({ seeded: false, reason: 'ambiguous_existing_identity' });
      const cli = runCli(email, password);
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain('ambiguous_existing_identity');
    } finally {
      env.PLATFORM_OWNER_EMAIL = original.email;
      env.PLATFORM_OWNER_PASSWORD = original.password;
      env.PLATFORM_OWNER_NAME = original.name;
    }
  });

  it('accepts only a canonical active owner with matching password and immutable seed evidence as idempotent', async () => {
    const suffix = randomUUID();
    const email = `verified-owner-${suffix}@example.test`;
    const password = 'Verified-owner-password-2026!';
    await platformIdentity({ email, password, role: 'PLATFORM_OWNER', status: 'active', evidence: true });
    const original = { email: env.PLATFORM_OWNER_EMAIL, password: env.PLATFORM_OWNER_PASSWORD, name: env.PLATFORM_OWNER_NAME };
    try {
      setProvisioningEnv(`  ${email.toUpperCase()}  `, password);
      await expect(ensurePlatformOwnerSeed()).resolves.toEqual({ seeded: false, reason: 'already_exists' });
      const cli = runCli(`  ${email.toUpperCase()}  `, password);
      expect(cli.status).toBe(0);
      expect(JSON.parse(cli.stdout)).toMatchObject({ seeded: false, reason: 'already_exists' });
    } finally {
      env.PLATFORM_OWNER_EMAIL = original.email;
      env.PLATFORM_OWNER_PASSWORD = original.password;
      env.PLATFORM_OWNER_NAME = original.name;
    }
  });
});
