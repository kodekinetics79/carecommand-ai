import 'dotenv/config';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { UserRole } from '../generated/prisma/enums';

vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { generatePasswordHash, encryptSecret } = await import('../lib/security');
const { generateTotp, generateTotpSecret } = await import('../lib/totp');
const { seedComplianceBaseline } = await import('../modules/compliance/baseline');
const { signPlatformToken, signPlatformMfaToken } = await import('../lib/platformAuth');
const { env } = await import('../config/env');
const { issuePortalSession } = await import('../lib/portalAuth');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { setUserActiveSafely, setUserRoleSafely, setUserPasswordSafely } = await import('../lib/adminSafety');
const { enterTenantContext, initializeTenantContextScope } = await import('../lib/tenantContextStore');

const PASSWORD = 'CorrectHorseBattery9!';
let app: FastifyInstance;
let passwordHash: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  passwordHash = await generatePasswordHash(PASSWORD);
});
afterAll(async () => { await app.close(); });

/** Each call gets its own source address so route rate limits never mask a result. */
function call(options: InjectOptions) {
  return app.inject({ remoteAddress: `10.${randomInt(250)}.${randomInt(250)}.${randomInt(1, 250)}`, ...options } as InjectOptions);
}

async function makeTenant() {
  const id = randomUUID();
  const slug = `sec-${id.slice(0, 8)}`;
  await db.tenant.create({ data: { id, name: `Sec ${id.slice(0, 6)}`, slug } });
  const branchA = await db.branch.create({ data: { tenantId: id, name: 'A', location: 'a' } });
  const branchB = await db.branch.create({ data: { tenantId: id, name: 'B', location: 'b' } });
  return { id, slug, branchA: branchA.id, branchB: branchB.id };
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

async function makeUser(tenant: Tenant, role: UserRole, extra: { email?: string; mfaSecret?: string } = {}) {
  const email = extra.email ?? `${role.toLowerCase()}-${randomUUID().slice(0, 8)}@sec.test`;
  const user = await db.user.create({ data: {
    tenantId: tenant.id, email, displayName: role, role, passwordHash, passwordChangedAt: new Date(), branchId: null,
    ...(extra.mfaSecret ? { mfaEnabled: true, mfaEnrolledAt: new Date(), mfaSecretEnc: encryptSecret(extra.mfaSecret) } : {}),
  } });
  if (role !== 'OWNER' && role !== 'ADMIN') {
    await db.user.update({ where: { id: user.id }, data: { branchId: tenant.branchA } });
    await db.userClinicAccess.create({ data: { tenantId: tenant.id, userId: user.id, branchId: tenant.branchA, isPrimary: true } });
  }
  const headers = { authorization: `Bearer ${app.jwt.sign({ userId: user.id, tenantId: tenant.id, role, type: 'access', sessionIssuedAtMs: Date.now() })}` };
  return { id: user.id, email, headers };
}

function login(email: string, password = PASSWORD, tenantSlug?: string) {
  return call({ method: 'POST', url: '/v1/auth/login', payload: { email, password, tenantSlug } });
}

async function lockoutOn(tenantId: string) {
  await db.tenantSecurityPolicy.create({ data: { tenantId, failedLoginLockout: true } });
}

const wrongCode = (secret: string) => {
  const valid = new Set([-30_000, 0, 30_000].map(offset => generateTotp(secret, Date.now() + offset)));
  return ['000000', '111111', '222222', '333333'].find(code => !valid.has(code))!;
};

describe('1. clearing clinic access never widens it', () => {
  const routes = [
    { name: 'control plane', url: (id: string) => `/v1/control-plane/users/${id}/clinic-access` },
    { name: 'admin', url: (id: string) => `/v1/admin/users/${id}/branches` },
  ];
  for (const route of routes) {
    for (const role of ['MANAGER', 'PROVIDER', 'FRONT_DESK', 'BILLING', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR'] as const) {
      it(`${route.name}: refuses an empty list for ${role}`, async () => {
        const tenant = await makeTenant();
        const owner = await makeUser(tenant, 'OWNER');
        const target = await makeUser(tenant, role);
        const response = await call({ method: 'PATCH', url: route.url(target.id), headers: owner.headers, payload: { branchIds: [] } });
        expect(response.statusCode).toBe(400);
        expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).branchId).toBe(tenant.branchA);
      });
    }
  }
});

describe('2. deleting a built-in role override needs the same authority as editing it', () => {
  it('a MANAGER cannot delete the override that narrows their own role', async () => {
    const tenant = await makeTenant();
    const manager = await makeUser(tenant, 'MANAGER');
    const override = await db.roleDefinition.create({ data: {
      tenantId: tenant.id, name: 'Branch Manager', description: 'narrowed', accent: 'slate', permissions: ['settings:read', 'settings:write'],
    } });
    const response = await call({ method: 'DELETE', url: `/v1/settings/roles/${override.id}`, headers: manager.headers });
    expect(response.statusCode).toBe(403);
    expect(await db.roleDefinition.count({ where: { id: override.id } })).toBe(1);
  });

  it('an OWNER can delete a built-in override and a MANAGER a custom role', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    const manager = await makeUser(tenant, 'MANAGER');
    const builtIn = await db.roleDefinition.create({ data: { tenantId: tenant.id, name: 'Branch Manager', description: 'x', accent: 'slate' } });
    const custom = await db.roleDefinition.create({ data: { tenantId: tenant.id, name: 'Greeter', description: 'x', accent: 'slate' } });
    expect((await call({ method: 'DELETE', url: `/v1/settings/roles/${custom.id}`, headers: manager.headers })).statusCode).toBe(204);
    expect((await call({ method: 'DELETE', url: `/v1/settings/roles/${builtIn.id}`, headers: owner.headers })).statusCode).toBe(204);
  });
});

describe('3. login guessing', () => {
  it('a new tenant starts with lockout and MFA required', async () => {
    const tenant = await makeTenant();
    await seedComplianceBaseline(db, tenant.id);
    expect(await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: tenant.id } }))
      .toMatchObject({ requireMfa: true, failedLoginLockout: true });
  });

  it('re-seeding leaves an existing tenant policy alone', async () => {
    const tenant = await makeTenant();
    await db.tenantSecurityPolicy.create({ data: { tenantId: tenant.id, requireMfa: false, failedLoginLockout: false } });
    await seedComplianceBaseline(db, tenant.id);
    expect(await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: tenant.id } }))
      .toMatchObject({ requireMfa: false, failedLoginLockout: false });
  });

  it('platform provisioning creates the new tenant with lockout and MFA required', async () => {
    const operator = await db.platformUser.create({ data: {
      email: `op-${randomUUID().slice(0, 8)}@platform.test`, name: 'Op', passwordHash, role: 'PLATFORM_OWNER', status: 'active',
    } });
    const suffix = randomUUID().slice(0, 8);
    const response = await call({
      method: 'POST', url: '/v1/platform/tenants', headers: { authorization: `Bearer ${signPlatformToken(app, operator)}` },
      payload: {
        name: `New ${suffix}`, slug: `new-${suffix}`, ownerName: 'New Owner', ownerEmail: `owner-${suffix}@new.test`,
        ownerPassword: PASSWORD, defaultBranchName: 'Main', planKey: 'starter',
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: `new-${suffix}` } });
    expect(await db.tenantSecurityPolicy.findUniqueOrThrow({ where: { tenantId: tenant.id } }))
      .toMatchObject({ requireMfa: true, failedLoginLockout: true });
  });

  it('counts failures when one email belongs to several workspaces, and stops confirming the password once locked', async () => {
    const email = `shared-${randomUUID().slice(0, 8)}@sec.test`;
    const first = await makeTenant();
    const second = await makeTenant();
    await lockoutOn(first.id);
    await lockoutOn(second.id);
    const a = await makeUser(first, 'ADMIN', { email });
    const b = await makeUser(second, 'ADMIN', { email });
    for (let attempt = 0; attempt < env.AUTH_LOCKOUT_THRESHOLD; attempt += 1) {
      expect((await login(email, 'wrong-password')).statusCode).toBe(401);
    }
    for (const id of [a.id, b.id]) {
      expect((await db.user.findUniqueOrThrow({ where: { id } })).lockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now());
    }
    expect((await login(email)).statusCode).toBe(401);
  });

  it('locks after repeated wrong MFA codes, even when the password step is repeated between them', async () => {
    const tenant = await makeTenant();
    await lockoutOn(tenant.id);
    const secret = generateTotpSecret();
    const user = await makeUser(tenant, 'ADMIN', { mfaSecret: secret });
    for (let attempt = 0; attempt < env.AUTH_LOCKOUT_THRESHOLD; attempt += 1) {
      const challenge = await login(user.email);
      expect(challenge.json().status).toBe('mfa_required');
      const verify = await call({ method: 'POST', url: '/v1/auth/mfa/verify', headers: { authorization: `Bearer ${challenge.json().mfaToken}` }, payload: { code: wrongCode(secret) } });
      expect(verify.statusCode).toBe(401);
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).lockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now());
    expect((await login(user.email)).statusCode).toBe(401);
  });

  it('does not accept a locked account\'s outstanding challenge', async () => {
    const tenant = await makeTenant();
    await lockoutOn(tenant.id);
    const secret = generateTotpSecret();
    const user = await makeUser(tenant, 'ADMIN', { mfaSecret: secret });
    const challenge = await login(user.email);
    await db.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() + 60_000) } });
    const verify = await call({ method: 'POST', url: '/v1/auth/mfa/verify', headers: { authorization: `Bearer ${challenge.json().mfaToken}` }, payload: { code: generateTotp(secret) } });
    expect(verify.statusCode).toBe(401);
  });

  it('accepts a TOTP code only once', async () => {
    const tenant = await makeTenant();
    const secret = generateTotpSecret();
    const user = await makeUser(tenant, 'ADMIN', { mfaSecret: secret });
    const code = generateTotp(secret);
    const statuses: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const challenge = await login(user.email);
      const verify = await call({ method: 'POST', url: '/v1/auth/mfa/verify', headers: { authorization: `Bearer ${challenge.json().mfaToken}` }, payload: { code } });
      statuses.push(verify.statusCode);
    }
    expect(statuses).toEqual([200, 401]);
  });

  async function makeOperator(secret: string) {
    return db.platformUser.create({ data: {
      email: `mfa-${randomUUID().slice(0, 8)}@platform.test`, name: 'Op', passwordHash, role: 'PLATFORM_ADMIN', status: 'active',
      mfaEnabled: true, mfaSecretEnc: encryptSecret(secret),
    } });
  }
  const platformVerify = (userId: string, code: string) => call({
    method: 'POST', url: '/v1/platform/auth/mfa/verify',
    headers: { authorization: `Bearer ${signPlatformMfaToken(app, userId, 'challenge')}` }, payload: { code },
  });

  it('locks a platform operator after repeated wrong MFA codes', async () => {
    const secret = generateTotpSecret();
    const operator = await makeOperator(secret);
    for (let attempt = 0; attempt < env.AUTH_LOCKOUT_THRESHOLD; attempt += 1) {
      expect((await platformVerify(operator.id, wrongCode(secret))).statusCode).toBe(401);
    }
    expect((await platformVerify(operator.id, generateTotp(secret))).statusCode).toBe(401);
    expect((await db.platformUser.findUniqueOrThrow({ where: { id: operator.id } })).lockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now());
  });

  it('accepts a platform TOTP code only once', async () => {
    const secret = generateTotpSecret();
    const operator = await makeOperator(secret);
    const code = generateTotp(secret);
    expect((await platformVerify(operator.id, code)).statusCode).toBe(200);
    expect((await platformVerify(operator.id, code)).statusCode).toBe(401);
  });
});

describe('4. only an OWNER can create or take over an OWNER', () => {
  for (const base of ['control-plane', 'admin']) {
    it(`${base}: an ADMIN cannot promote themselves or demote an OWNER`, async () => {
      const tenant = await makeTenant();
      const owner = await makeUser(tenant, 'OWNER');
      const admin = await makeUser(tenant, 'ADMIN');
      const promote = await call({ method: 'PATCH', url: `/v1/${base}/users/${admin.id}/role`, headers: admin.headers, payload: { role: 'OWNER' } });
      expect(promote.statusCode).toBe(403);
      const demote = await call({ method: 'PATCH', url: `/v1/${base}/users/${owner.id}/role`, headers: admin.headers, payload: { role: 'ADMIN' } });
      expect(demote.statusCode).toBe(403);
    });

    it(`${base}: an ADMIN cannot deactivate an OWNER`, async () => {
      const tenant = await makeTenant();
      const owner = await makeUser(tenant, 'OWNER');
      const admin = await makeUser(tenant, 'ADMIN');
      const response = await call({ method: 'PATCH', url: `/v1/${base}/users/${owner.id}/status`, headers: admin.headers, payload: { active: false } });
      expect(response.statusCode).toBe(403);
    });
  }

  it('an ADMIN cannot reset an OWNER password or create a new OWNER', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    const admin = await makeUser(tenant, 'ADMIN');
    const reset = await call({ method: 'POST', url: `/v1/control-plane/users/${owner.id}/password-reset`, headers: admin.headers, payload: { password: 'Replacement-Password-2026!' } });
    expect(reset.statusCode).toBe(403);
    const create = await call({
      method: 'POST', url: '/v1/control-plane/users', headers: admin.headers,
      payload: { email: `new-owner-${randomUUID().slice(0, 8)}@sec.test`, name: 'New Owner', password: PASSWORD, role: 'OWNER', branchIds: [] },
    });
    expect(create.statusCode).toBe(403);
  });

  it('an OWNER can still promote an ADMIN', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    const admin = await makeUser(tenant, 'ADMIN');
    const response = await call({ method: 'PATCH', url: `/v1/admin/users/${admin.id}/role`, headers: owner.headers, payload: { role: 'OWNER' } });
    expect(response.statusCode).toBe(200);
  });
});

describe('5. sessions and MFA changes', () => {
  function cookies(response: Awaited<ReturnType<typeof call>>) {
    const jar = Object.fromEntries(response.cookies.map(c => [c.name, c.value]));
    return { cookie: `cc_refresh=${jar.cc_refresh}; cc_csrf=${jar.cc_csrf}`, 'x-csrf-token': jar.cc_csrf };
  }
  const me = (token: string) => call({ method: 'GET', url: '/v1/auth/me', headers: { authorization: `Bearer ${token}` } });
  const refresh = (headers: Record<string, string>) => call({ method: 'POST', url: '/v1/auth/refresh', headers });

  async function signedIn() {
    const tenant = await makeTenant();
    const user = await makeUser(tenant, 'ADMIN');
    const session = await login(user.email);
    expect(session.statusCode).toBe(200);
    return { user, session, token: session.json().accessToken as string };
  }

  it('logout revokes the access token', async () => {
    const { session, token } = await signedIn();
    expect((await me(token)).statusCode).toBe(200);
    expect((await call({ method: 'POST', url: '/v1/auth/logout', headers: cookies(session) })).statusCode).toBe(204);
    expect((await me(token)).statusCode).toBe(401);
  });

  it('replaying a rotated refresh token ends the session', async () => {
    const { user, session } = await signedIn();
    const rotated = await refresh(cookies(session));
    expect(rotated.statusCode).toBe(200);
    // Age the rotation past the window that tolerates two tabs refreshing together.
    await db.user.update({ where: { id: user.id }, data: { refreshTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000 - 60_000) } });
    expect((await refresh(cookies(session))).statusCode).toBe(401);
    expect((await refresh(cookies(rotated))).statusCode).toBe(401);
    expect((await me(rotated.json().accessToken)).statusCode).toBe(401);
  });

  it('a near-simultaneous second refresh does not end the session', async () => {
    const { session } = await signedIn();
    const rotated = await refresh(cookies(session));
    expect((await refresh(cookies(session))).statusCode).toBe(401);
    expect((await refresh(cookies(rotated))).statusCode).toBe(200);
  });

  it('a stale token from an earlier login does not end the current session', async () => {
    const { user, session } = await signedIn();
    const second = await login(user.email);
    await db.user.update({ where: { id: user.id }, data: { refreshTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000 - 60_000) } });
    expect((await refresh(cookies(session))).statusCode).toBe(401);
    expect((await refresh(cookies(second))).statusCode).toBe(200);
  });

  it('MFA setup from a signed-in session needs the password', async () => {
    const { token } = await signedIn();
    const setup = (payload: Record<string, unknown>) => call({ method: 'POST', url: '/v1/auth/mfa/setup', headers: { authorization: `Bearer ${token}` }, payload });
    expect((await setup({})).statusCode).toBe(400);
    expect((await setup({ password: 'wrong-password' })).statusCode).toBe(400);
    expect((await setup({ password: PASSWORD })).statusCode).toBe(200);
  });

  it('disabling MFA needs a current code as well as the password', async () => {
    const tenant = await makeTenant();
    const secret = generateTotpSecret();
    const user = await makeUser(tenant, 'ADMIN', { mfaSecret: secret });
    const disable = (payload: Record<string, unknown>) => call({ method: 'POST', url: '/v1/auth/mfa/disable', headers: user.headers, payload });
    expect((await disable({ password: PASSWORD })).statusCode).toBe(400);
    expect((await disable({ password: PASSWORD, code: wrongCode(secret) })).statusCode).toBe(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).mfaEnabled).toBe(true);
    expect((await disable({ password: PASSWORD, code: generateTotp(secret) })).statusCode).toBe(200);
  });
});

describe('6. patient portal contacts', () => {
  async function adultPatient(tenant: Tenant, contacts: { email?: string; phone?: string }) {
    return db.patient.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchA, firstName: 'Pat', lastName: 'Ient', dateOfBirth: new Date('1980-01-01'), ...contacts,
    } });
  }
  const approve = (requestId: string, patientId: string, headers: Record<string, string>) => call({
    method: 'POST', url: `/v1/portal-admin/access-requests/${requestId}/approve`, headers,
    payload: { patientId, authority: 'self', authorityConfirmed: true },
  });

  it('approval never adds a contact the requester supplied', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    const patient = await adultPatient(tenant, { email: `real-${tenant.slug}@sec.test` });
    const request = await db.portalAccessRequest.create({ data: { tenantId: tenant.id, email: 'attacker@evil.test', phone: '+15550009999' } });
    const response = await approve(request.id, patient.id, owner.headers);
    expect(response.statusCode, response.body).toBe(200);
    const account = await db.patientPortalAccount.findFirstOrThrow({ where: { tenantId: tenant.id, patientId: patient.id } });
    expect(account).toMatchObject({ email: patient.email, phone: null });
  });

  it('approval is refused when the patient record has no contact of its own', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    const patient = await adultPatient(tenant, {});
    const request = await db.portalAccessRequest.create({ data: { tenantId: tenant.id, email: 'attacker@evil.test' } });
    expect((await approve(request.id, patient.id, owner.headers)).statusCode).toBe(422);
    expect(await db.patientPortalAccount.count({ where: { tenantId: tenant.id } })).toBe(0);
  });

  it('a portal session cannot repoint the sign-in email or phone', async () => {
    const tenant = await makeTenant();
    // The portal is gated on the plan's patient_crm entitlement.
    const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
    await db.tenantSubscription.create({ data: { tenantId: tenant.id, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
    await recomputeEntitlements(tenant.id, db);
    const patient = await adultPatient(tenant, { email: `real-${tenant.slug}@sec.test`, phone: '+15550001111' });
    const account = await db.patientPortalAccount.create({ data: { tenantId: tenant.id, patientId: patient.id, status: 'active', email: patient.email, phone: patient.phone } });
    const headers = { authorization: `Bearer ${await issuePortalSession(app, account, db)}` };
    const save = (payload: Record<string, string>) => call({ method: 'PATCH', url: '/v1/portal/profile', headers, payload });
    const repoint = await save({ email: 'attacker@evil.test' });
    expect(repoint.statusCode, repoint.body).toBe(409);
    expect((await save({ phone: '+15550009999' })).statusCode).toBe(409);
    expect(await db.patient.findUniqueOrThrow({ where: { id: patient.id } })).toMatchObject({ email: patient.email, phone: patient.phone });
    expect(await db.patientPortalAccount.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({ email: patient.email, phone: patient.phone });
    // The web form resubmits both fields unchanged.
    expect((await save({ email: patient.email!, phone: patient.phone! })).statusCode).toBe(200);
  });
});

describe('7. allowed IP ranges', () => {
  const inside = '203.0.113.7';
  const outside = '198.51.100.7';
  async function restrictedTenant(ranges: string[]) {
    const tenant = await makeTenant();
    await db.tenantSecurityPolicy.create({ data: { tenantId: tenant.id, allowedIpRanges: ranges } });
    return tenant;
  }

  it('refuses a signed-in request from outside the ranges and allows one inside', async () => {
    const tenant = await restrictedTenant(['203.0.113.0/24', '2001:db8::/32']);
    const owner = await makeUser(tenant, 'OWNER');
    const me = (remoteAddress: string) => call({ method: 'GET', url: '/v1/auth/me', headers: owner.headers, remoteAddress });
    expect((await me(outside)).statusCode).toBe(403);
    expect((await me(inside)).statusCode).toBe(200);
    expect((await me('2001:db8::1')).statusCode).toBe(200);
  });

  it('refuses sign-in and refresh from outside the ranges', async () => {
    const tenant = await restrictedTenant([inside]);
    const owner = await makeUser(tenant, 'OWNER');
    const attempt = (remoteAddress: string) => call({ method: 'POST', url: '/v1/auth/login', payload: { email: owner.email, password: PASSWORD }, remoteAddress });
    expect((await attempt(outside)).statusCode).toBe(403);
    const session = await attempt(inside);
    expect(session.statusCode).toBe(200);
    const cookie = Object.fromEntries(session.cookies.map(c => [c.name, c.value]));
    const refresh = await call({ method: 'POST', url: '/v1/auth/refresh', cookies: cookie, headers: { 'x-csrf-token': cookie.cc_csrf }, remoteAddress: outside });
    expect(refresh.statusCode).toBe(403);
  });

  it('does not restrict a tenant with no ranges', async () => {
    const tenant = await restrictedTenant([]);
    const owner = await makeUser(tenant, 'OWNER');
    expect((await call({ method: 'GET', url: '/v1/auth/me', headers: owner.headers, remoteAddress: outside })).statusCode).toBe(200);
  });

  it('the platform console rejects an entry that is not an address or range', async () => {
    const tenant = await makeTenant();
    const operator = await db.platformUser.create({ data: {
      email: `op-${randomUUID().slice(0, 8)}@platform.test`, name: 'Op', passwordHash, role: 'PLATFORM_OWNER', status: 'active',
    } });
    const save = (ipAllowlist: string[]) => call({
      method: 'PATCH', url: `/v1/platform/tenants/${tenant.id}/security`, headers: { authorization: `Bearer ${signPlatformToken(app, operator)}` },
      payload: { ipAllowlist, reason: 'Restrict to the office network' },
    });
    expect((await save(['office'])).statusCode).toBe(400);
    expect((await save(['203.0.113.0/40'])).statusCode).toBe(400);
    expect((await save(['203.0.113.0/24'])).statusCode).toBe(200);
  });
});

describe('CSV exports cannot carry spreadsheet formulas', () => {
  const hostile = '=HYPERLINK("http://evil.test","open")';

  it('the clinic audit export neutralizes a formula in a display name', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    await db.user.update({ where: { id: owner.id }, data: { displayName: hostile } });
    await db.auditEvent.create({ data: { tenantId: tenant.id, actorUserId: owner.id, action: 'auth.login.success', resource: 'user', resourceId: '+1-1', metadata: {} } });
    const response = await call({ method: 'GET', url: '/v1/control-plane/audit-logs/export.csv', headers: owner.headers });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain(`"'=HYPERLINK(`);
    expect(response.body).toContain(`"'+1-1"`);
    expect(response.body).not.toContain(`"=HYPERLINK(`);
  });

  it('the platform audit export neutralizes a formula in a target id', async () => {
    const operator = await db.platformUser.create({ data: {
      email: `op-${randomUUID().slice(0, 8)}@platform.test`, name: 'Op', passwordHash, role: 'PLATFORM_OWNER', status: 'active',
    } });
    const marker = `formula.test.${randomUUID()}`;
    await db.platformAuditEvent.create({ data: { platformUserId: operator.id, action: marker, targetType: '@SUM(A1)', targetId: hostile } });
    const response = await call({ method: 'GET', url: `/v1/platform/audit/export.csv?action=${marker}`, headers: { authorization: `Bearer ${signPlatformToken(app, operator)}` } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain(`"'=HYPERLINK(`);
    expect(response.body).toContain(`"'@SUM(A1)"`);
  });
});

describe('10. a clinic assignment restricts every role below ADMIN', () => {
  async function twoClinics() {
    const tenant = await makeTenant();
    const patient = (branchId: string, name: string) => db.patient.create({ data: { tenantId: tenant.id, branchId, firstName: name, lastName: 'Scope' } });
    await patient(tenant.branchA, 'InA');
    await patient(tenant.branchB, 'InB');
    return tenant;
  }
  const names = (body: string) => (JSON.parse(body).data as Array<{ firstName: string }>).map(p => p.firstName).sort();
  const inClinic = (headers: Record<string, string>, branchId: string) => ({ ...headers, 'x-carecommand-clinic-id': branchId });

  it('an ANALYST assigned to one clinic reads only that clinic', async () => {
    const tenant = await twoClinics();
    const analyst = await makeUser(tenant, 'ANALYST');
    const response = await call({ method: 'GET', url: '/v1/patients', headers: analyst.headers });
    expect(response.statusCode).toBe(200);
    expect(names(response.body)).toEqual(['InA']);
  });

  for (const role of ['ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR'] as const) {
    it(`a ${role} cannot select a clinic they are not assigned to`, async () => {
      const tenant = await twoClinics();
      const user = await makeUser(tenant, role);
      const own = await call({ method: 'GET', url: '/v1/branches', headers: inClinic(user.headers, tenant.branchA) });
      expect(own.statusCode).toBe(200);
      const other = await call({ method: 'GET', url: '/v1/branches', headers: inClinic(user.headers, tenant.branchB) });
      expect(other.statusCode).toBe(403);
    });
  }

  it('an ANALYST with two assignments can switch between them', async () => {
    const tenant = await twoClinics();
    const analyst = await makeUser(tenant, 'ANALYST');
    await db.userClinicAccess.create({ data: { tenantId: tenant.id, userId: analyst.id, branchId: tenant.branchB } });
    const response = await call({ method: 'GET', url: '/v1/patients', headers: inClinic(analyst.headers, tenant.branchB) });
    expect(names(response.body)).toEqual(['InB']);
  });

  it('an ANALYST whose only clinic is deactivated does not become tenant-wide', async () => {
    const tenant = await twoClinics();
    const analyst = await makeUser(tenant, 'ANALYST');
    await db.user.update({ where: { id: analyst.id }, data: { branchId: null } });
    await db.branch.update({ where: { id: tenant.branchA }, data: { active: false } });
    expect((await call({ method: 'GET', url: '/v1/patients', headers: analyst.headers })).statusCode).toBe(403);
  });

  it('an ANALYST with no assignment stays tenant-wide', async () => {
    const tenant = await twoClinics();
    const analyst = await makeUser(tenant, 'ANALYST');
    await db.userClinicAccess.deleteMany({ where: { userId: analyst.id } });
    await db.user.update({ where: { id: analyst.id }, data: { branchId: null } });
    const response = await call({ method: 'GET', url: '/v1/patients', headers: analyst.headers });
    expect(names(response.body)).toEqual(['InA', 'InB']);
  });

  it('an ADMIN with an assignment row stays tenant-wide', async () => {
    const tenant = await twoClinics();
    const admin = await makeUser(tenant, 'ADMIN');
    await db.userClinicAccess.create({ data: { tenantId: tenant.id, userId: admin.id, branchId: tenant.branchA } });
    const response = await call({ method: 'GET', url: '/v1/patients', headers: admin.headers });
    expect(names(response.body)).toEqual(['InA', 'InB']);
  });
});

describe('11. the password reset token is never echoed by a production server', () => {
  it('returns no token when E2E_TEST_MODE is left on in production', async () => {
    const tenant = await makeTenant();
    const owner = await makeUser(tenant, 'OWNER');
    const before = { NODE_ENV: env.NODE_ENV, E2E_TEST_MODE: env.E2E_TEST_MODE };
    Object.assign(env, { NODE_ENV: 'production', E2E_TEST_MODE: true });
    try {
      const response = await call({ method: 'POST', url: '/v1/auth/password-reset/request', payload: { email: owner.email } });
      expect(response.statusCode).toBeLessThan(300);
      expect(response.json()).not.toHaveProperty('devToken');
    } finally { Object.assign(env, before); }
  });
});

describe('12. an admin who is deactivated mid-request gets a clean refusal', () => {
  // The state the cross-deactivation race leaves behind: authentication already
  // passed, then another admin deactivated the author before the write began.
  // The database hides the clinic from them, which used to surface as a 500.
  it.each([
    ['status', (request: never, id: string) => setUserActiveSafely(request, id, false, 'test.status')],
    ['role', (request: never, id: string) => setUserRoleSafely(request, id, 'AUDITOR', 'test.role')],
    ['password', (request: never, id: string) => setUserPasswordSafely(request, id, passwordHash, 'test.password')],
  ])('refuses the %s change as not found and writes nothing', async (_name, change) => {
    const tenant = await makeTenant();
    const actor = await makeUser(tenant, 'ADMIN');
    const target = await makeUser(tenant, 'ADMIN');
    await db.user.update({ where: { id: actor.id }, data: { active: false } });
    const request = {
      auth: { tenantId: tenant.id, userId: actor.id, role: 'ADMIN' },
      server: app, id: 'test', ip: '127.0.0.1', headers: {},
    } as never;
    const outcome = await initializeTenantContextScope(async () => {
      enterTenantContext({ tenantId: tenant.id, actorId: actor.id, actorRole: 'ADMIN', source: 'request' });
      return change(request, target.id).then(() => 'changed', (error: { statusCode?: number }) => error.statusCode ?? 500);
    });
    expect(outcome).toBe(404);
    const after = await db.user.findUniqueOrThrow({ where: { id: target.id } });
    expect([after.active, after.role]).toEqual([true, 'ADMIN']);
  });
});

describe('13. a support session belongs to the operator who opened it', () => {
  async function operator() {
    const user = await db.platformUser.create({ data: {
      email: `op-${randomUUID().slice(0, 8)}@platform.test`, name: 'Op', passwordHash, role: 'PLATFORM_ADMIN', status: 'active',
    } });
    return { authorization: `Bearer ${signPlatformToken(app, user)}` };
  }
  const open = (tenantId: string, headers: Record<string, string>) => call({
    method: 'POST', url: `/v1/platform/tenants/${tenantId}/support-session`, headers, payload: { reason: 'Investigating a locked account', minutes: 30 },
  });

  it('another operator cannot read the staff roster or clinic data under it', async () => {
    const tenant = await makeTenant();
    await makeUser(tenant, 'OWNER');
    const opener = await operator();
    const colleague = await operator();
    expect((await open(tenant.id, opener)).statusCode).toBe(200);
    for (const url of [`/v1/platform/tenants/${tenant.id}/users`, `/v1/platform/tenants/${tenant.id}/pilot-import/patients/template.csv`]) {
      expect((await call({ method: 'GET', url, headers: opener })).statusCode).toBe(200);
      const refused = await call({ method: 'GET', url, headers: colleague });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error).toBe('support_session_required');
    }
    expect((await open(tenant.id, colleague)).statusCode).toBe(200);
    expect((await call({ method: 'GET', url: `/v1/platform/tenants/${tenant.id}/users`, headers: colleague })).statusCode).toBe(200);
  });
});
