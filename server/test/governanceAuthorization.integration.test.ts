import 'dotenv/config';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Regression harness for two authorization defects found in the Governance
// module audit (2026-08-29):
//
//   1. PRIVILEGE ESCALATION via the role editor. POST/PATCH /v1/settings/roles
//      were gated on 'settings:write', which MANAGER holds by default, while
//      the permission list they accept is caller-supplied and a stored
//      RoleDefinition override REPLACES the code defaults for that role. Any
//      MANAGER could therefore write the 'Branch Manager' row with
//      ['admin:manage'] and hold full admin on the next request.
//
//   2. UNAUTHORIZED PHI READ. /v1/advisory/{brief,ask} carried no authorization
//      at all — only the blanket authenticate hook — while synthesising named
//      patients with churn risk, lifetime value, and outstanding balance.
//
// Both are fixed; these tests fail if either regresses.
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

let app: FastifyInstance;
const createdTenantIds: string[] = [];

const ROLES = ['OWNER', 'ADMIN', 'MANAGER', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'AUDITOR'] as const;
type Role = typeof ROLES[number];

async function makeTenant() {
  const id = randomUUID();
  await db.tenant.create({ data: { id, name: `gov-${id.slice(0, 6)}`, slug: `gov-${id.slice(0, 8)}` } });
  createdTenantIds.push(id);
  const branch = await db.branch.create({ data: { tenantId: id, name: 'b', location: 'x' } });
  const users = {} as Record<Role, string>;
  for (const role of ROLES) {
    const user = await db.user.create({
      data: { tenantId: id, role, active: true, email: `${role}-${id.slice(0, 8)}@gov.test`, displayName: role },
    });
    users[role] = user.id;
  }
  return { id, branchId: branch.id, users };
}

async function setOverride(tenantId: string, name: string, permissions: string[]) {
  await db.roleDefinition.upsert({
    where: { tenantId_name: { tenantId, name } },
    update: { permissions },
    create: { tenantId, name, description: `${name} role`, permissions },
  });
}

const tok = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'x-forwarded-for': '203.0.113.9' });

beforeAll(async () => {
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  for (const id of createdTenantIds) await db.tenant.delete({ where: { id } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('role editor cannot be used to escalate privilege', () => {
  it('MANAGER can no longer write a role at all: the gate is admin:manage, not settings:write', async () => {
    const t = await makeTenant();
    const attempt = await app.inject({
      method: 'POST',
      url: '/v1/settings/roles',
      headers: auth(tok(t.id, t.users.MANAGER)),
      payload: { name: 'Escalated', description: 'escalation attempt', permissions: ['admin:manage'] },
    });
    expect(attempt.statusCode).toBe(403);
    expect(attempt.json().error).toBe('insufficient_permission');
    expect(attempt.json().permission).toBe('admin:manage');
  });

  it('the original exploit is dead end to end: MANAGER cannot grant itself admin:manage', async () => {
    const t = await makeTenant();
    // Precondition: MANAGER is refused the admin overview.
    const before = await app.inject({ method: 'GET', url: '/v1/settings/admin/overview', headers: auth(tok(t.id, t.users.MANAGER)) });
    expect(before.statusCode).toBe(403);

    // The exploit: rewrite MANAGER's own catalogue row ('Branch Manager') to hold admin:manage.
    await setOverride(t.id, 'Branch Manager', ['settings:read', 'settings:write']);
    const exploit = await app.inject({
      method: 'POST',
      url: '/v1/settings/roles',
      headers: auth(tok(t.id, t.users.MANAGER)),
      payload: { name: 'Branch Manager', description: 'test role', permissions: ['admin:manage'] },
    });
    expect(exploit.statusCode).toBe(403);

    // Postcondition: still refused. No escalation occurred.
    const after = await app.inject({ method: 'GET', url: '/v1/settings/admin/overview', headers: auth(tok(t.id, t.users.MANAGER)) });
    expect(after.statusCode).toBe(403);
  });

  it('a narrowed ADMIN cannot grant a permission it does not itself hold', async () => {
    const t = await makeTenant();
    // Tenant narrows ADMIN: keeps role-editing authority, loses compliance:manage.
    await setOverride(t.id, 'Admin', ['admin:manage', 'settings:read', 'settings:write']);
    const escalate = await app.inject({
      method: 'POST',
      url: '/v1/settings/roles',
      headers: auth(tok(t.id, t.users.ADMIN)),
      payload: { name: 'Overreach', description: 'test role', permissions: ['compliance:manage'] },
    });
    expect(escalate.statusCode).toBe(403);
    expect(escalate.json().error).toBe('privilege_escalation_blocked');
    expect(escalate.json().permissions).toContain('compliance:manage');
  });

  it('narrowing is still allowed: a caller may grant a subset of what it holds', async () => {
    const t = await makeTenant();
    const ok = await app.inject({
      method: 'POST',
      url: '/v1/settings/roles',
      headers: auth(tok(t.id, t.users.OWNER)),
      payload: { name: 'Read Only Desk', description: 'test role', permissions: ['patient:read'] },
    });
    expect(ok.statusCode).toBe(201);
  });

  it('the ceiling also applies to PATCH, not just POST', async () => {
    const t = await makeTenant();
    const created = await app.inject({
      method: 'POST',
      url: '/v1/settings/roles',
      headers: auth(tok(t.id, t.users.OWNER)),
      payload: { name: 'Desk Helper', description: 'test role', permissions: ['patient:read'] },
    });
    expect(created.statusCode).toBe(201);
    const roleId = created.json().id;

    await setOverride(t.id, 'Admin', ['admin:manage', 'patient:read']);
    const escalate = await app.inject({
      method: 'PATCH',
      url: `/v1/settings/roles/${roleId}`,
      headers: auth(tok(t.id, t.users.ADMIN)),
      payload: { permissions: ['admin:manage', 'compliance:manage'] },
    });
    expect(escalate.statusCode).toBe(403);
    expect(escalate.json().error).toBe('privilege_escalation_blocked');
  });
});

describe('advisory surface requires patient AND revenue authority', () => {
  const brief = (tenantId: string, userId: string) =>
    app.inject({ method: 'GET', url: '/v1/advisory/brief', headers: auth(tok(tenantId, userId)) });

  it('OWNER and MANAGER hold both grants and are admitted', async () => {
    const t = await makeTenant();
    expect((await brief(t.id, t.users.OWNER)).statusCode).toBe(200);
    expect((await brief(t.id, t.users.MANAGER)).statusCode).toBe(200);
  });

  it('FRONT_DESK holds patient:read but not revenue:read and is refused', async () => {
    const t = await makeTenant();
    const denied = await brief(t.id, t.users.FRONT_DESK);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('insufficient_permission');
  });

  it('AUDITOR and PROVIDER are refused the named-patient revenue synthesis', async () => {
    const t = await makeTenant();
    expect((await brief(t.id, t.users.AUDITOR)).statusCode).toBe(403);
    expect((await brief(t.id, t.users.PROVIDER)).statusCode).toBe(403);
  });

  it('POST /ask is gated identically to /brief', async () => {
    const t = await makeTenant();
    const denied = await app.inject({
      method: 'POST',
      url: '/v1/advisory/ask',
      headers: auth(tok(t.id, t.users.FRONT_DESK)),
      payload: { advisorType: 'revenue', question: 'How is revenue trending?' },
    });
    expect(denied.statusCode).toBe(403);
  });

  it('a tenant override that grants both classes admits an otherwise-refused role', async () => {
    const t = await makeTenant();
    expect((await brief(t.id, t.users.AUDITOR)).statusCode).toBe(403);
    await setOverride(t.id, 'Auditor', ['patient:read', 'revenue:read']);
    expect((await brief(t.id, t.users.AUDITOR)).statusCode).toBe(200);
  });
});
