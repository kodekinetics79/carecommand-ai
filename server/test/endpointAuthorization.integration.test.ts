import 'dotenv/config';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
const { env } = await import('../config/env');
const { inventoryAdvisoryLockReference } = await import('../modules/operations/routes');
const { runWithTenantContext } = await import('../lib/tenantContext');
const { Prisma } = await import('../generated/prisma/client');
const testInventoryIdempotencySecret = 'synthetic-inventory-idempotency-secret-000000000001';
const originalInventoryIdempotencySecret = env.INVENTORY_IDEMPOTENCY_SECRET;
const originalInventoryPreviousSecrets = env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS;

type Role = 'OWNER' | 'ADMIN' | 'MANAGER' | 'BILLING' | 'PROVIDER' | 'FRONT_DESK' | 'ANALYST' | 'COMPLIANCE_OFFICER' | 'AUDITOR';

type TenantFixture = {
  id: string;
  branchA: string;
  branchB: string;
  users: Record<Role, string>;
};

type GuardedRoute = {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  permission: string;
  payload?: Record<string, unknown>;
  allowedRole?: Role;
};

let app: FastifyInstance;
const tenantIds: string[] = [];
const fixedId = '00000000-0000-4000-8000-000000000001';

async function makeTenant(): Promise<TenantFixture> {
  const id = randomUUID();
  tenantIds.push(id);
  await db.tenant.create({ data: { id, name: `endpoint-auth-${id.slice(0, 6)}`, slug: `endpoint-auth-${id.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.create({ data: { tenantId: id, featureKey: 'campaign_automation', enabled: true, source: 'test' } });
  const [branchA, branchB] = await Promise.all([
    db.branch.create({ data: { tenantId: id, name: 'Branch A', location: 'A' } }),
    db.branch.create({ data: { tenantId: id, name: 'Branch B', location: 'B' } }),
  ]);
  const users = {} as Record<Role, string>;
  for (const role of ['OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR'] as const) {
    const user = await db.user.create({
      data: {
        tenantId: id, role, active: true,
        branchId: role === 'PROVIDER' ? branchA.id : undefined,
        email: `${role}-${id.slice(0, 8)}@endpoint-auth.test`, displayName: role,
      },
    });
    users[role] = user.id;
  }
  await db.providerProfile.create({ data: {
    tenantId: id, branchId: branchA.id, userId: users.PROVIDER, specialty: 'Synthetic clinician',
  } });
  return { id, branchA: branchA.id, branchB: branchB.id, users };
}

function token(tenant: TenantFixture, role: Role) {
  return app.jwt.sign({ userId: tenant.users[role], tenantId: tenant.id, role, type: 'access' });
}

function headers(tenant: TenantFixture, role: Role) {
  return { authorization: `Bearer ${token(tenant, role)}` };
}

function inject(tenant: TenantFixture, role: Role, route: GuardedRoute) {
  return app.inject({
    method: route.method,
    url: route.url,
    headers: headers(tenant, role),
    ...(route.payload === undefined ? {} : { payload: route.payload }),
  });
}

const guardedRoutes: GuardedRoute[] = [
  { method: 'GET', url: '/v1/telehealth/sessions', permission: 'appointment:read' },
  { method: 'GET', url: '/v1/competitors/radar', permission: 'operations:read' },
  { method: 'GET', url: '/v1/dashboard/summary', permission: 'operations:read' },
  { method: 'GET', url: '/v1/reputation', permission: 'crm:read' },
  { method: 'GET', url: '/v1/revenue-leaks', permission: 'revenue:read' },
  { method: 'PATCH', url: `/v1/revenue-leaks/${fixedId}`, permission: 'revenue:write', payload: { status: 'reviewed' } },
  { method: 'GET', url: '/v1/opportunities', permission: 'revenue:read' },
  { method: 'PATCH', url: `/v1/opportunities/${fixedId}`, permission: 'revenue:write', payload: { status: 'reviewed' } },
  { method: 'GET', url: '/v1/leads', permission: 'crm:read' },
  { method: 'POST', url: '/v1/leads', permission: 'crm:write', payload: {} },
  { method: 'PATCH', url: `/v1/leads/${fixedId}`, permission: 'crm:write', payload: { stage: 'qualified' } },
  { method: 'GET', url: '/v1/campaigns', permission: 'campaign:read' },
  { method: 'POST', url: '/v1/campaigns', permission: 'campaign:manage', payload: {} },
  { method: 'PATCH', url: `/v1/campaigns/${fixedId}`, permission: 'campaign:manage', payload: { status: 'PAUSED' } },
  { method: 'GET', url: '/v1/reviews', permission: 'crm:read' },
  { method: 'POST', url: '/v1/reviews', permission: 'crm:write', payload: {} },
  { method: 'PATCH', url: `/v1/reviews/${fixedId}/respond`, permission: 'crm:write', payload: { response: 'Reviewed response.' } },
  { method: 'GET', url: '/v1/inventory', permission: 'inventory:read' },
  { method: 'POST', url: '/v1/inventory', permission: 'inventory:manage', payload: {} },
  { method: 'PATCH', url: `/v1/inventory/${fixedId}`, permission: 'inventory:write', payload: { restockBy: 1 } },
  { method: 'GET', url: '/v1/partner-reports', permission: 'partner-report:read' },
  { method: 'POST', url: '/v1/partner-reports', permission: 'partner-report:write', payload: {} },
  { method: 'PATCH', url: `/v1/partner-reports/${fixedId}/status`, permission: 'partner-report:write', payload: { status: 'result-received', expectedUpdatedAt: new Date(0).toISOString(), evidence: { source: 'staff_observation', reference: 'Synthetic route guard' } } },
  { method: 'PATCH', url: `/v1/partner-reports/${fixedId}/review`, permission: 'partner-report:review', payload: { status: 'doctor-reviewed' }, allowedRole: 'PROVIDER' },
  { method: 'POST', url: `/v1/partner-reports/${fixedId}/reconcile-legacy`, permission: 'partner-report:reconcile', payload: {} },
  { method: 'GET', url: '/v1/integrations', permission: 'integrations:read' },
  { method: 'PATCH', url: `/v1/integrations/${fixedId}`, permission: 'integrations:manage', payload: { status: 'DISCONNECTED' } },
  { method: 'GET', url: '/v1/integrations/status', permission: 'integrations:read' },
  { method: 'POST', url: '/v1/integrations/retell/test', permission: 'integrations:manage' },
  { method: 'GET', url: '/v1/tasks', permission: 'staff:read' },
  { method: 'POST', url: '/v1/tasks', permission: 'staff:write', payload: {} },
  { method: 'GET', url: '/v1/revenue-snapshots', permission: 'revenue:read' },
  { method: 'GET', url: '/v1/conversations', permission: 'crm:read' },
  { method: 'POST', url: `/v1/conversations/${fixedId}/reply`, permission: 'crm:write', payload: { message: 'Escalate', status: 'escalated' } },
  { method: 'GET', url: '/v1/briefing', permission: 'operations:read' },
  { method: 'GET', url: '/v1/signals', permission: 'operations:read' },
  { method: 'GET', url: '/v1/recommendations', permission: 'operations:read' },
  { method: 'PATCH', url: `/v1/recommendations/${fixedId}`, permission: 'operations:write', payload: { status: 'dismissed' } },
  { method: 'PATCH', url: `/v1/signals/${fixedId}`, permission: 'operations:write', payload: { status: 'dismissed' } },
];

beforeAll(async () => {
  env.INVENTORY_IDEMPOTENCY_SECRET = testInventoryIdempotencySecret;
  env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS = '';
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app?.close();
  await db.$disconnect();
  env.INVENTORY_IDEMPOTENCY_SECRET = originalInventoryIdempotencySecret;
  env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS = originalInventoryPreviousSecrets;
});

describe('cross-module endpoint authorization', () => {
  it('guards every Telehealth and Operations route before resource access or input handling', async () => {
    const tenant = await makeTenant();
    for (const route of guardedRoutes) {
      const denied = await inject(tenant, 'AUDITOR', route);
      expect(denied.statusCode, `${route.method} ${route.url}`).toBe(403);
      expect(denied.json(), `${route.method} ${route.url}`).toMatchObject({
        error: 'insufficient_permission', permission: route.permission,
      });

      const allowed = await inject(tenant, route.allowedRole ?? 'OWNER', route);
      expect(allowed.statusCode, `${route.method} ${route.url}`).not.toBe(403);
      expect(allowed.statusCode, `${route.method} ${route.url}`).toBeLessThan(500);
    }
  });

  it.each([
    ['/v1/telehealth/sessions', ['OWNER', 'ADMIN', 'MANAGER', 'PROVIDER', 'FRONT_DESK', 'ANALYST'], ['BILLING', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'appointment:read'],
    ['/v1/dashboard/summary', ['OWNER', 'ADMIN', 'MANAGER', 'ANALYST'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'operations:read'],
    ['/v1/briefing', ['OWNER', 'ADMIN', 'MANAGER', 'ANALYST'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'operations:read'],
    ['/v1/leads', ['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK', 'ANALYST'], ['BILLING', 'PROVIDER', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'crm:read'],
    ['/v1/revenue-leaks', ['OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'ANALYST'], ['PROVIDER', 'FRONT_DESK', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'revenue:read'],
    ['/v1/inventory', ['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK', 'ANALYST'], ['BILLING', 'PROVIDER', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'inventory:read'],
    ['/v1/integrations', ['OWNER', 'ADMIN', 'MANAGER'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'integrations:read'],
    ['/v1/partner-reports', ['OWNER', 'ADMIN', 'MANAGER', 'PROVIDER'], ['BILLING', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR'], 'partner-report:read'],
  ] as Array<[string, Role[], Role[], string]>)('enforces the default role matrix for %s', async (url, allowed, denied, permission) => {
    const tenant = await makeTenant();
    for (const role of allowed) expect((await app.inject({ method: 'GET', url, headers: headers(tenant, role) })).statusCode, role).toBe(200);
    for (const role of denied) {
      const response = await app.inject({ method: 'GET', url, headers: headers(tenant, role) });
      expect(response.statusCode, role).toBe(403);
      expect(response.json(), role).toMatchObject({ permission });
    }
  });

  it.each([
    [{ method: 'PATCH', url: `/v1/signals/${fixedId}`, payload: { status: 'dismissed' }, permission: 'operations:write' }, ['OWNER', 'ADMIN', 'MANAGER'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'POST', url: '/v1/leads', payload: {}, permission: 'crm:write' }, ['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK'], ['BILLING', 'PROVIDER', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'POST', url: '/v1/campaigns', payload: {}, permission: 'campaign:manage' }, ['OWNER', 'ADMIN', 'MANAGER'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'PATCH', url: `/v1/revenue-leaks/${fixedId}`, payload: { status: 'reviewed' }, permission: 'revenue:write' }, ['OWNER', 'ADMIN', 'MANAGER', 'BILLING'], ['PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'PATCH', url: `/v1/inventory/${fixedId}`, payload: { restockBy: 1 }, permission: 'inventory:write' }, ['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK'], ['BILLING', 'PROVIDER', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'POST', url: '/v1/inventory', payload: {}, permission: 'inventory:manage' }, ['OWNER', 'ADMIN', 'MANAGER'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'POST', url: '/v1/partner-reports', payload: {}, permission: 'partner-report:write' }, ['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK'], ['BILLING', 'PROVIDER', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'PATCH', url: `/v1/partner-reports/${fixedId}/status`, payload: { status: 'result-received', expectedUpdatedAt: new Date(0).toISOString(), evidence: { source: 'staff_observation', reference: 'Synthetic route guard' } }, permission: 'partner-report:write' }, ['OWNER', 'ADMIN', 'MANAGER', 'FRONT_DESK'], ['BILLING', 'PROVIDER', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'PATCH', url: `/v1/partner-reports/${fixedId}/review`, payload: { status: 'doctor-reviewed' }, permission: 'partner-report:review' }, ['PROVIDER'], ['OWNER', 'ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'POST', url: `/v1/partner-reports/${fixedId}/reconcile-legacy`, payload: {}, permission: 'partner-report:reconcile' }, ['OWNER', 'ADMIN'], ['MANAGER', 'BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'PATCH', url: `/v1/integrations/${fixedId}`, payload: { status: 'DISCONNECTED' }, permission: 'integrations:manage' }, ['OWNER', 'ADMIN', 'MANAGER'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
    [{ method: 'POST', url: '/v1/tasks', payload: {}, permission: 'staff:write' }, ['OWNER', 'ADMIN', 'MANAGER'], ['BILLING', 'PROVIDER', 'FRONT_DESK', 'ANALYST', 'COMPLIANCE_OFFICER', 'AUDITOR']],
  ] as Array<[GuardedRoute, Role[], Role[]]>)('preserves the intentional before→after mutation matrix for $0.permission', async (route, allowed, denied) => {
    const tenant = await makeTenant();
    for (const role of allowed) expect((await inject(tenant, role, route)).statusCode, role).not.toBe(403);
    for (const role of denied) {
      const response = await inject(tenant, role, route);
      expect(response.statusCode, role).toBe(403);
      expect(response.json(), role).toMatchObject({ permission: route.permission });
    }
  });

  it('requires a governed active provider profile for doctor review and denies non-clinical owner/admin accounts', async () => {
    const tenant = await makeTenant();
    for (const role of ['OWNER', 'ADMIN'] as const) {
      const report = await db.partnerReport.create({ data: {
        tenantId: tenant.id, branchId: tenant.branchA, reportType: 'Partner document', partner: 'Reference partner', urgency: 'routine', status: 'result-received', summary: 'Internal workflow note',
      } });
      const response = await app.inject({
        method: 'PATCH', url: `/v1/partner-reports/${report.id}/review`, headers: headers(tenant, role),
        payload: { status: 'doctor-reviewed', summary: `Reviewed by ${role}`, expectedUpdatedAt: report.updatedAt.toISOString(), attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true } },
      });
      expect(response.statusCode, role).toBe(403);
      expect(response.json(), role).toMatchObject({ error: 'clinical_reviewer_authority_required' });
      expect((await db.partnerReport.findUniqueOrThrow({ where: { id: report.id } })).status).toBe('result-received');
    }
    const reviewable = await db.partnerReport.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchA, reportType: 'Partner document', partner: 'Reference partner', urgency: 'routine', status: 'result-received',
    } });
    const reviewed = await app.inject({
      method: 'PATCH', url: `/v1/partner-reports/${reviewable.id}/review`, headers: headers(tenant, 'PROVIDER'),
      payload: { status: 'doctor-reviewed', expectedUpdatedAt: reviewable.updatedAt.toISOString(), attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true } },
    });
    expect(reviewed.statusCode).toBe(200);
    expect(reviewed.json()).toMatchObject({ status: 'doctor-reviewed', reviewedByUserId: tenant.users.PROVIDER });
  });

  it('keeps new permission overrides tenant-bound', async () => {
    const [tenantA, tenantB] = [await makeTenant(), await makeTenant()];
    await db.roleDefinition.create({ data: {
      tenantId: tenantA.id, roleKey: 'FRONT_DESK', name: 'Front Desk', description: 'Revenue reader', permissions: ['revenue:read'],
    } });
    expect((await app.inject({ method: 'GET', url: '/v1/revenue-leaks', headers: headers(tenantA, 'FRONT_DESK') })).statusCode).toBe(200);
    const denied = await app.inject({ method: 'GET', url: '/v1/revenue-leaks', headers: headers(tenantB, 'FRONT_DESK') });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ permission: 'revenue:read' });

    await db.roleDefinition.update({
      where: { tenantId_roleKey: { tenantId: tenantA.id, roleKey: 'FRONT_DESK' } },
      data: { permissions: [] },
    });
    const explicitEmpty = await app.inject({ method: 'GET', url: '/v1/leads', headers: headers(tenantA, 'FRONT_DESK') });
    expect(explicitEmpty.statusCode).toBe(403);
    expect(explicitEmpty.json()).toMatchObject({ permission: 'crm:read' });
  });

  it('does not disclose or mutate another tenant’s telehealth, clinical-report, or integration records', async () => {
    const [tenantA, tenantB] = [await makeTenant(), await makeTenant()];
    const [patientA, patientB] = await Promise.all([
      db.patient.create({ data: { tenantId: tenantA.id, branchId: tenantA.branchA, firstName: 'TenantA', lastName: 'Patient' } }),
      db.patient.create({ data: { tenantId: tenantB.id, branchId: tenantB.branchA, firstName: 'TenantB', lastName: 'Patient' } }),
    ]);
    const now = Date.now();
    const [appointmentA, appointmentB] = await Promise.all([
      db.appointment.create({ data: { tenantId: tenantA.id, branchId: tenantA.branchA, patientId: patientA.id, service: 'A visit', startsAt: new Date(now + 3600000), endsAt: new Date(now + 5400000), channel: 'VIDEO' } }),
      db.appointment.create({ data: { tenantId: tenantB.id, branchId: tenantB.branchA, patientId: patientB.id, service: 'B visit', startsAt: new Date(now + 7200000), endsAt: new Date(now + 9000000), channel: 'VIDEO' } }),
    ]);
    const reportA = await db.partnerReport.create({ data: { tenantId: tenantA.id, branchId: tenantA.branchA, reportType: 'A report', partner: 'A lab', urgency: 'routine', status: 'result-received' } });
    const reportB = await db.partnerReport.create({ data: { tenantId: tenantB.id, branchId: tenantB.branchA, reportType: 'B report', partner: 'B lab', urgency: 'routine', status: 'result-received' } });
    const integrationA = await db.integration.create({ data: { tenantId: tenantA.id, key: 'tenant-a', name: 'Tenant A Integration', category: 'Test' } });
    const integrationB = await db.integration.create({ data: { tenantId: tenantB.id, key: 'tenant-b', name: 'Tenant B Integration', category: 'Test' } });

    const sessions = (await app.inject({ method: 'GET', url: '/v1/telehealth/sessions', headers: headers(tenantB, 'OWNER') })).json().data as Array<{ id: string }>;
    expect(sessions.map(row => row.id)).toContain(appointmentB.id);
    expect(sessions.map(row => row.id)).not.toContain(appointmentA.id);
    const reports = (await app.inject({ method: 'GET', url: '/v1/partner-reports', headers: headers(tenantB, 'OWNER') })).json().data as Array<{ id: string }>;
    expect(reports.map(row => row.id)).toContain(reportB.id);
    expect(reports.map(row => row.id)).not.toContain(reportA.id);
    const integrations = (await app.inject({ method: 'GET', url: '/v1/integrations', headers: headers(tenantB, 'OWNER') })).json() as Array<{ id: string }>;
    expect(integrations.map(row => row.id)).toContain(integrationB.id);
    expect(integrations.map(row => row.id)).not.toContain(integrationA.id);

    const crossTenantReview = await app.inject({
      method: 'PATCH', url: `/v1/partner-reports/${reportA.id}/review`, headers: headers(tenantB, 'PROVIDER'), payload: { status: 'doctor-reviewed', expectedUpdatedAt: reportA.updatedAt.toISOString(), attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true } },
    });
    expect(crossTenantReview.statusCode).toBe(404);
    expect((await db.partnerReport.findUniqueOrThrow({ where: { id: reportA.id } })).status).toBe('result-received');

    const crossTenantCreates: Array<{ url: string; payload: Record<string, unknown> }> = [
      { url: '/v1/leads', payload: { patientId: patientA.id, name: 'Foreign patient lead', channel: 'SMS', service: 'Consultation', stage: 'new', source: 'test' } },
      { url: '/v1/reviews', payload: { patientId: patientA.id, branchId: tenantA.branchA, rating: 5, text: 'Foreign review', platform: 'test', sentiment: 'positive' } },
      { url: '/v1/inventory', payload: { branchId: tenantA.branchA, name: 'Foreign inventory', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, unitCost: 1, usagePerWeek: 1, supplier: 'supplier' } },
      { url: '/v1/partner-reports', payload: { branchId: tenantA.branchA, patientId: patientA.id, reportType: 'Foreign report', partner: 'Foreign lab', urgency: 'routine', status: 'ordered' } },
      { url: '/v1/tasks', payload: { branchId: tenantB.branchA, assignedToId: tenantA.users.MANAGER, title: 'Foreign assignee', priority: 'high' } },
    ];
    for (const probe of crossTenantCreates) {
      const response = await app.inject({ method: 'POST', url: probe.url, headers: headers(tenantB, 'OWNER'), payload: probe.payload });
      expect(response.statusCode, probe.url).toBe(400);
      expect(response.json().message, probe.url).toMatch(/authenticated tenant/i);
    }
  });

  it('redacts telehealth financial values unless the caller also has a financial read grant', async () => {
    const tenant = await makeTenant();
    const patient = await db.patient.create({
      data: { tenantId: tenant.id, branchId: tenant.branchA, firstName: 'Financial', lastName: 'Boundary' },
    });
    await db.appointment.create({
      data: {
        tenantId: tenant.id,
        branchId: tenant.branchA,
        patientId: patient.id,
        service: 'Private value visit',
        startsAt: new Date(Date.now() + 3_600_000),
        endsAt: new Date(Date.now() + 5_400_000),
        channel: 'VIDEO',
        value: 275,
      },
    });

    const provider = await app.inject({ method: 'GET', url: '/v1/telehealth/sessions', headers: headers(tenant, 'PROVIDER') });
    expect(provider.statusCode).toBe(200);
    expect((provider.json().data as Array<{ value: string | null }>)[0]?.value).toBeNull();

    const manager = await app.inject({ method: 'GET', url: '/v1/telehealth/sessions', headers: headers(tenant, 'MANAGER') });
    expect(manager.statusCode).toBe(200);
    expect((manager.json().data as Array<{ value: string | null }>)[0]?.value).toBe('275');
  });

  it('allows Front Desk to record a restock but not alter absolute stock or reorder policy', async () => {
    const tenant = await makeTenant();
    const item = await db.inventoryItem.create({
      data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'Controlled item', category: 'supply', currentStock: 2, unit: 'box', reorderLevel: 1, supplier: 'Supplier' },
    });

    const restock = await app.inject({
      method: 'PATCH', url: `/v1/inventory/${item.id}`, headers: headers(tenant, 'FRONT_DESK'), payload: { restockBy: 3, expectedUpdatedAt: item.updatedAt.toISOString(), reason: 'Synthetic stock receipt' },
    });
    expect(restock.statusCode).toBe(200);
    expect(restock.json()).toMatchObject({ currentStock: 5, reorderLevel: 1 });

    const afterRestock = await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    for (const payload of [{ currentStock: 99, expectedUpdatedAt: afterRestock.updatedAt.toISOString(), reason: 'Synthetic correction' }, { reorderLevel: 99, expectedUpdatedAt: afterRestock.updatedAt.toISOString(), reason: 'Synthetic policy correction' }]) {
      const denied = await app.inject({
        method: 'PATCH', url: `/v1/inventory/${item.id}`, headers: headers(tenant, 'FRONT_DESK'), payload,
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ error: 'insufficient_permission', permission: 'inventory:manage' });
    }
    expect(await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ currentStock: 5, reorderLevel: 1 });
  });

  it('derives date-only inventory expiry from the branch calendar on the server', async () => {
    const tenant = await makeTenant();
    const timezone = 'Pacific/Kiritimati';
    await db.branch.update({ where: { id: tenant.branchA }, data: { timezone } });
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
    const today = `${value('year')}-${value('month')}-${value('day')}`;
    const prior = new Date(`${today}T00:00:00.000Z`); prior.setUTCDate(prior.getUTCDate() - 1);
    await Promise.all([
      db.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'Expires today', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'Synthetic', expiryDate: new Date(`${today}T00:00:00.000Z`) } }),
      db.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'Expired yesterday', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'Synthetic', expiryDate: prior } }),
    ]);
    const response = await app.inject({ method: 'GET', url: `/v1/inventory?branchId=${tenant.branchA}`, headers: headers(tenant, 'OWNER') });
    expect(response.statusCode).toBe(200);
    const rows = response.json() as Array<{ name: string; expiryDate: string; expiryStatus: string; branchTimezone: string }>;
    expect(rows.find(row => row.name === 'Expires today')).toMatchObject({ expiryDate: today, expiryStatus: 'expiring', branchTimezone: timezone });
    expect(rows.find(row => row.name === 'Expired yesterday')).toMatchObject({ expiryStatus: 'expired', branchTimezone: timezone });
  });

  it('keeps inventory creation replay-safe and stores only a stable versioned reference', async () => {
    const tenant = await makeTenant();
    const payload = { branchId: tenant.branchA, name: 'Replay item', category: 'supply', currentStock: 4, unit: 'box', reorderLevel: 2, unitCost: 7.5, usagePerWeek: 1, supplier: 'Synthetic supplier' };
    const requestHeaders = { ...headers(tenant, 'OWNER'), 'idempotency-key': `inventory-${randomUUID()}` };
    const first = await app.inject({ method: 'POST', url: '/v1/inventory', headers: requestHeaders, payload });
    const replay = await app.inject({ method: 'POST', url: '/v1/inventory', headers: requestHeaders, payload });
    expect(first.statusCode).toBe(201); expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ id: first.json().id, idempotentReplay: true });
    const stored = await db.inventoryItem.findUniqueOrThrow({ where: { id: first.json().id } });
    expect(stored.creationReferenceHash).toMatch(/^v3:[0-9a-f]{64}$/);
    expect(first.body).not.toContain('creationReferenceHash');
    expect(first.body).not.toContain('creationLockHash');
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, action: 'inventory.created', resourceId: stored.id } })).toBe(1);
    const conflict = await app.inject({ method: 'POST', url: '/v1/inventory', headers: requestHeaders, payload: { ...payload, currentStock: 8 } });
    expect(conflict.statusCode).toBe(409);
  });

  it('fails inventory creation closed when the dedicated HMAC secret is absent', async () => {
    const tenant = await makeTenant();
    const originalSecret = env.INVENTORY_IDEMPOTENCY_SECRET;
    env.INVENTORY_IDEMPOTENCY_SECRET = undefined;
    try {
      const response = await app.inject({ method: 'POST', url: '/v1/inventory', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': `inventory-${randomUUID()}` }, payload: { branchId: tenant.branchA, name: 'Unavailable create', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, unitCost: 1, usagePerWeek: 1, supplier: 'Synthetic supplier' } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: 'inventory_idempotency_not_configured' });
      expect(await db.inventoryItem.count({ where: { tenantId: tenant.id, name: 'Unavailable create' } })).toBe(0);
    } finally {
      env.INVENTORY_IDEMPOTENCY_SECRET = originalSecret;
    }
  });

  it('upgrades an unkeyed v2 receipt to the dedicated v3 HMAC without creating duplicate stock', async () => {
    const tenant = await makeTenant();
    const key = `inventory-${randomUUID()}`;
    const v2Hash = `v2:${createHash('sha256').update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex')}`;
    const payload = { branchId: tenant.branchA, name: 'V2 compatibility receipt', category: 'supply', currentStock: 3, unit: 'box', reorderLevel: 1, unitCost: 4.5, usagePerWeek: 1, supplier: 'Synthetic supplier' };
    const existing = await db.inventoryItem.create({ data: { tenantId: tenant.id, ...payload, creationReferenceHash: v2Hash } });
    const replay = await app.inject({ method: 'POST', url: '/v1/inventory', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': key }, payload });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ id: existing.id, idempotentReplay: true });
    expect(await db.inventoryItem.count({ where: { tenantId: tenant.id, name: payload.name } })).toBe(1);
    expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: existing.id } })).creationReferenceHash).toMatch(/^v3:[0-9a-f]{64}$/);
  });

  it('replays across dedicated inventory-secret rotation using only the bounded prior-secret ring', async () => {
    const tenant = await makeTenant();
    const key = `inventory-${randomUUID()}`;
    const priorSecret = 'prior-dedicated-inventory-secret-000000000000000001';
    const priorHash = `v3:${createHmac('sha256', priorSecret).update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex')}`;
    const currentHash = `v3:${createHmac('sha256', testInventoryIdempotencySecret).update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex')}`;
    const payload = { branchId: tenant.branchA, name: 'Dedicated rotation receipt', category: 'supply', currentStock: 3, unit: 'box', reorderLevel: 1, unitCost: 4.5, usagePerWeek: 1, supplier: 'Synthetic supplier' };
    const existing = await db.inventoryItem.create({ data: { tenantId: tenant.id, ...payload, creationReferenceHash: priorHash } });
    const originalPrevious = env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS;
    env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS = priorSecret;
    try {
      const replay = await app.inject({ method: 'POST', url: '/v1/inventory', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': key }, payload });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ id: existing.id, idempotentReplay: true });
      expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: existing.id } })).creationReferenceHash).toBe(currentHash);
    } finally {
      env.INVENTORY_IDEMPOTENCY_PREVIOUS_SECRETS = originalPrevious;
    }
  });

  it('serializes concurrent old-node/new-node rotation attempts on one secret-independent durable receipt', async () => {
    const tenant = await makeTenant();
    const key = `inventory-${randomUUID()}`;
    const lockHash = inventoryAdvisoryLockReference(tenant.id, tenant.branchA, key);
    const oldSecret = 'rolling-old-inventory-secret-00000000000000000001';
    const newSecret = 'rolling-new-inventory-secret-00000000000000000002';
    const receipt = (secret: string) => `v3:${createHmac('sha256', secret).update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex')}`;
    const oldHash = receipt(oldSecret); const newHash = receipt(newSecret);
    const attempt = async (referenceHash: string, actorId: string) => {
      const execute = () => runWithTenantContext(tenant.id, async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockHash}, 0))`;
        const existing = await tx.inventoryItem.findFirst({ where: { tenantId: tenant.id, branchId: tenant.branchA, creationLockHash: lockHash } });
        if (existing) return existing;
        const created = await tx.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'Rolling rotation item', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'Synthetic', creationReferenceHash: referenceHash, creationLockHash: lockHash } });
        await tx.auditEvent.create({ data: { tenantId: tenant.id, actorUserId: actorId, action: 'inventory.created', resource: 'inventoryItem', resourceId: created.id, metadata: { idempotencyVersion: 'v3', rotationSimulation: true } } });
        return created;
      }, { id: actorId, role: 'OWNER' }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      try { return await execute(); } catch (error) {
        if (!['P2002', 'P2034'].includes((error as { code?: string }).code ?? '')) throw error;
        return execute();
      }
    };
    const [oldNode, newNode] = await Promise.all([
      attempt(oldHash, tenant.users.OWNER),
      attempt(newHash, tenant.users.ADMIN),
    ]);
    expect(oldNode.id).toBe(newNode.id);
    expect(await db.inventoryItem.count({ where: { tenantId: tenant.id, creationLockHash: lockHash } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, action: 'inventory.created', metadata: { path: ['rotationSimulation'], equals: true } } })).toBe(1);
  });

  it('replays and atomically upgrades a legacy inventory receipt after JWT rotation', async () => {
    const tenant = await makeTenant();
    const key = `inventory-${randomUUID()}`;
    const previousJwtSecret = 'previous-inventory-jwt-secret-00000000000000000001';
    const legacyHash = createHmac('sha256', previousJwtSecret)
      .update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex');
    const payload = { branchId: tenant.branchA, name: 'Rotated receipt', category: 'supply', currentStock: 4, unit: 'box', reorderLevel: 2, unitCost: 7.5, usagePerWeek: 1, supplier: 'Synthetic supplier' };
    const legacy = await db.inventoryItem.create({ data: { tenantId: tenant.id, ...payload, creationReferenceHash: legacyHash } });
    const originalRing = env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS;
    env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS = previousJwtSecret;
    try {
      const replay = await app.inject({ method: 'POST', url: '/v1/inventory', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': key }, payload });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ id: legacy.id, idempotentReplay: true });
      expect(await db.inventoryItem.count({ where: { tenantId: tenant.id, name: payload.name } })).toBe(1);
      expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: legacy.id } })).creationReferenceHash).toMatch(/^v3:[0-9a-f]{64}$/);
      expect(await db.auditEvent.count({ where: { tenantId: tenant.id, action: 'inventory.idempotencyReferenceUpgraded', resourceId: legacy.id } })).toBe(1);
    } finally {
      env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS = originalRing;
    }
  });

  it('fails closed on an existing stable/legacy collision without mutating either stock receipt', async () => {
    const tenant = await makeTenant();
    const key = `inventory-${randomUUID()}`;
    const previousJwtSecret = 'previous-inventory-jwt-secret-00000000000000000002';
    const stableHash = `v3:${createHmac('sha256', testInventoryIdempotencySecret).update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex')}`;
    const legacyHash = createHmac('sha256', previousJwtSecret)
      .update('inventory.create\0').update(tenant.id).update('\0').update(tenant.branchA).update('\0').update(key).digest('hex');
    const payload = { branchId: tenant.branchA, name: 'Compatibility collision', category: 'supply', currentStock: 4, unit: 'box', reorderLevel: 2, unitCost: 7.5, usagePerWeek: 1, supplier: 'Synthetic supplier' };
    const stable = await db.inventoryItem.create({ data: { tenantId: tenant.id, ...payload, creationReferenceHash: stableHash } });
    const legacy = await db.inventoryItem.create({ data: { tenantId: tenant.id, ...payload, creationReferenceHash: legacyHash } });
    const originalRing = env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS;
    env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS = previousJwtSecret;
    try {
      const replay = await app.inject({ method: 'POST', url: '/v1/inventory', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': key }, payload });
      expect(replay.statusCode).toBe(409);
      expect(replay.json().message).toContain('governed reconciliation');
      expect(replay.body).not.toContain('creationReferenceHash');
      expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: stable.id } })).creationReferenceHash).toBe(stableHash);
      expect((await db.inventoryItem.findUniqueOrThrow({ where: { id: legacy.id } })).creationReferenceHash).toBe(legacyHash);
      expect(await db.auditEvent.count({ where: { tenantId: tenant.id, resource: 'inventoryItem', resourceId: { in: [stable.id, legacy.id] } } })).toBe(0);
    } finally {
      env.INVENTORY_IDEMPOTENCY_LEGACY_SECRETS = originalRing;
    }
  });

  it('does not treat a disconnected payment row as configured integration readiness', async () => {
    const tenant = await makeTenant();
    await db.paymentProviderConnection.create({ data: { tenantId: tenant.id, providerKey: 'stripe', displayName: 'Stripe', mode: 'sandbox', status: 'disconnected' } });
    const response = await app.inject({ method: 'GET', url: '/v1/integrations/status', headers: headers(tenant, 'OWNER') });
    expect(response.statusCode).toBe(200);
    expect((response.json() as Array<{ key: string; configured: boolean }>).find(row => row.key === 'stripe')).toMatchObject({ configured: false });
  });

  it('never exposes raw insurance, finance, or integration run summaries through control-plane history', async () => {
    const tenant = await makeTenant();
    const patientMarker = `patient-${randomUUID()}`;
    const paymentMarker = `https://payments.invalid/${randomUUID()}`;
    await Promise.all([
      db.integrationRunLog.create({ data: { tenantId: tenant.id, provider: 'stedi', providerMode: 'live', operation: 'eligibility', status: 'error', requestSummary: { patientId: patientMarker }, responseSummary: { benefits: 'restricted' }, errorMessage: `restricted-${patientMarker}` } }),
      db.integrationRunLog.create({ data: { tenantId: tenant.id, provider: 'stripe', providerMode: 'live', operation: 'payment-link', status: 'error', requestSummary: { appointmentId: patientMarker }, responseSummary: { paymentUrl: paymentMarker }, errorMessage: paymentMarker } }),
    ]);
    for (const url of ['/v1/control-plane/insurance-rails/logs', '/v1/control-plane/finance-rails/logs', '/v1/control-plane/integrations/stripe/runs']) {
      const response = await app.inject({ method: 'GET', url, headers: headers(tenant, 'OWNER') });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(patientMarker);
      expect(response.body).not.toContain(paymentMarker);
      expect(response.body).not.toContain('requestSummary');
      expect(response.body).not.toContain('responseSummary');
      expect(response.body).not.toContain('errorMessage');
    }
  });

  it('keeps credential-derived configuration fingerprints internal to probe evidence', async () => {
    const tenant = await makeTenant();
    for (const url of ['/v1/control-plane/integrations', '/v1/control-plane/overview']) {
      const response = await app.inject({ method: 'GET', url, headers: headers(tenant, 'OWNER') });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('configurationFingerprint');
    }
    const check = await app.inject({ method: 'POST', url: '/v1/control-plane/integrations/stedi/test', headers: headers(tenant, 'OWNER') });
    expect(check.statusCode).toBe(200);
    expect(check.body).not.toContain('configurationFingerprint');
    expect(check.json()).not.toHaveProperty('configurationFingerprint');
  });

  it('keeps branch-bound reads and mutations inside the authenticated branch even when another branch is requested', async () => {
    const tenant = await makeTenant();
    await Promise.all([
      db.user.update({ where: { id: tenant.users.OWNER }, data: { branchId: tenant.branchA } }),
      db.user.update({ where: { id: tenant.users.MANAGER }, data: { branchId: tenant.branchB } }),
    ]);
    const [patientA, patientB] = await Promise.all([
      db.patient.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, firstName: 'BranchA', lastName: 'Patient' } }),
      db.patient.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, firstName: 'BranchB', lastName: 'Patient' } }),
    ]);
    const now = Date.now();
    const [appointmentA, appointmentB] = await Promise.all([
      db.appointment.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, patientId: patientA.id, service: 'Branch A video', startsAt: new Date(now + 3600000), endsAt: new Date(now + 5400000), channel: 'VIDEO' } }),
      db.appointment.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, patientId: patientB.id, service: 'Branch B video', startsAt: new Date(now + 7200000), endsAt: new Date(now + 9000000), channel: 'VIDEO' } }),
    ]);
    const [reviewA, reviewB] = await Promise.all([
      db.review.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, rating: 5, text: 'A review', platform: 'test', sentiment: 'positive' } }),
      db.review.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, rating: 1, text: 'B review', platform: 'test', sentiment: 'negative' } }),
    ]);
    const [inventoryA, inventoryB] = await Promise.all([
      db.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'A item', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'A supplier' } }),
      db.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, name: 'B item', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'B supplier' } }),
    ]);
    const [reportA, reportB] = await Promise.all([
      db.partnerReport.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, reportType: 'A report', partner: 'A lab', urgency: 'routine', status: 'result-received' } }),
      db.partnerReport.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, reportType: 'B report', partner: 'B lab', urgency: 'routine', status: 'result-received' } }),
    ]);
    const [conversationA, conversationB] = await Promise.all([
      db.conversation.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, channel: 'SMS', status: 'pending', latestMessage: 'A message' } }),
      db.conversation.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, channel: 'SMS', status: 'pending', latestMessage: 'B message' } }),
    ]);
    const [snapshotA, snapshotB] = await Promise.all([
      db.revenueSnapshot.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, period: new Date('2026-01-01T00:00:00Z'), revenue: 1 } }),
      db.revenueSnapshot.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, period: new Date('2026-01-01T00:00:00Z'), revenue: 2 } }),
    ]);

    const reads: Array<[string, string, string]> = [
      [`/v1/telehealth/sessions?branchId=${tenant.branchB}`, appointmentA.id, appointmentB.id],
      [`/v1/reviews?branchId=${tenant.branchB}`, reviewA.id, reviewB.id],
      [`/v1/inventory?branchId=${tenant.branchB}`, inventoryA.id, inventoryB.id],
      [`/v1/partner-reports?branchId=${tenant.branchB}`, reportA.id, reportB.id],
      [`/v1/conversations?branchId=${tenant.branchB}`, conversationA.id, conversationB.id],
      [`/v1/revenue-snapshots?branchId=${tenant.branchB}`, snapshotA.id, snapshotB.id],
    ];
    for (const [url, ownId, otherId] of reads) {
      const response = await app.inject({ method: 'GET', url, headers: headers(tenant, 'OWNER') });
      expect(response.statusCode, url).toBe(200);
      const body = response.json();
      const ids = ((url.startsWith('/v1/telehealth/') || url.startsWith('/v1/partner-reports')) ? body.data : body as Array<{ id: string }>).map((row: { id: string }) => row.id);
      expect(ids, url).toContain(ownId);
      expect(ids, url).not.toContain(otherId);
    }

    const branchDashboard = await app.inject({ method: 'GET', url: '/v1/dashboard/summary', headers: headers(tenant, 'OWNER') });
    expect(branchDashboard.statusCode).toBe(200);
    expect(branchDashboard.json()).toMatchObject({
      scope: 'branch',
      todayDefinition: 'clinic_local_by_active_branch',
      revenueSnapshotPeriod: '2026-01-01T00:00:00.000Z',
      networkRevenue: 1,
      recordedOpportunityEstimate: 0,
      openOpportunityApprovalFlags: 0,
      capabilities: {
        revenueVisible: true,
        opportunityEstimateVisible: true,
        opportunityApprovalFlagsVisible: true,
      },
    });

    const mutations: GuardedRoute[] = [
      { method: 'PATCH', url: `/v1/reviews/${reviewB.id}/respond`, permission: 'crm:write', payload: { response: 'Cross branch' } },
      { method: 'PATCH', url: `/v1/inventory/${inventoryB.id}`, permission: 'inventory:write', payload: { restockBy: 1, expectedUpdatedAt: inventoryB.updatedAt.toISOString(), reason: 'Cross branch attempt' } },
      { method: 'PATCH', url: `/v1/partner-reports/${reportB.id}/review`, permission: 'partner-report:review', payload: { status: 'doctor-reviewed', expectedUpdatedAt: reportB.updatedAt.toISOString(), attestation: { sourceDocumentReviewed: true, finalityAcknowledged: true } }, allowedRole: 'PROVIDER' },
      { method: 'POST', url: `/v1/conversations/${conversationB.id}/reply`, permission: 'crm:write', payload: { message: 'Cross branch', status: 'escalated' } },
    ];
    for (const route of mutations) {
      const response = await inject(tenant, route.allowedRole ?? 'OWNER', route);
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(403);
      expect(response.json().message, `${route.method} ${route.url}`).toMatch(/another branch/i);
    }

    for (const url of ['/v1/briefing', '/v1/signals', '/v1/recommendations']) {
      const denied = await app.inject({ method: 'GET', url, headers: headers(tenant, 'OWNER') });
      expect(denied.statusCode, url).toBe(403);
      expect(denied.json().message, url).toMatch(/tenant-wide access/i);
    }

    const crossBranchAssignee = await app.inject({
      method: 'POST',
      url: '/v1/tasks',
      headers: headers(tenant, 'OWNER'),
      payload: { assignedToId: tenant.users.MANAGER, title: 'Cross branch assignment', priority: 'high' },
    });
    expect(crossBranchAssignee.statusCode).toBe(400);
    expect(crossBranchAssignee.json().message).toMatch(/task branch/i);

    const branchBoundTask = await app.inject({
      method: 'POST',
      url: '/v1/tasks',
      headers: headers(tenant, 'OWNER'),
      payload: { title: 'Implicit branch task', priority: 'normal' },
    });
    expect(branchBoundTask.statusCode).toBe(201);
    expect(branchBoundTask.json()).toMatchObject({ branchId: tenant.branchA });
  });

  it('keeps opportunity disposition queue-only, reasoned, branch-bound, stale-safe, and atomically audited', async () => {
    const tenant = await makeTenant();
    await Promise.all([
      db.user.update({ where: { id: tenant.users.OWNER }, data: { branchId: tenant.branchA } }),
      db.user.update({ where: { id: tenant.users.MANAGER }, data: { branchId: tenant.branchB } }),
    ]);
    const opportunity = await db.opportunity.create({ data: {
      tenantId: tenant.id,
      branchId: tenant.branchA,
      title: 'Stored scheduling opportunity',
      source: 'synthetic test',
      category: 'scheduling',
      trigger: 'stored trigger',
      automationSteps: { steps: ['review'] },
      confidence: 72,
      effortLevel: 'low',
      urgency: 'medium',
      status: 'open',
      recommendedAction: 'Review scheduling',
    } });

    const unsupported = await app.inject({
      method: 'PATCH', url: `/v1/opportunities/${opportunity.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'approved', expectedUpdatedAt: opportunity.updatedAt.toISOString(), reason: 'Must not fake approval' },
    });
    expect(unsupported.statusCode).toBe(400);

    const foreign = await app.inject({
      method: 'PATCH', url: `/v1/opportunities/${opportunity.id}`, headers: headers(tenant, 'MANAGER'),
      payload: { status: 'dismissed', expectedUpdatedAt: opportunity.updatedAt.toISOString(), reason: 'Wrong branch attempt' },
    });
    expect(foreign.statusCode).toBe(403);

    const updated = await app.inject({
      method: 'PATCH', url: `/v1/opportunities/${opportunity.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'deferred', expectedUpdatedAt: opportunity.updatedAt.toISOString(), reason: 'Remove from active review until manually restored' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ id: opportunity.id, status: 'deferred' });

    const activeQueue = await app.inject({
      method: 'GET', url: '/v1/opportunities?status=active', headers: headers(tenant, 'OWNER'),
    });
    expect(activeQueue.statusCode).toBe(200);
    expect(activeQueue.json().map((row: { id: string }) => row.id)).not.toContain(opportunity.id);

    const deferredQueue = await app.inject({
      method: 'GET', url: '/v1/opportunities?status=deferred', headers: headers(tenant, 'OWNER'),
    });
    expect(deferredQueue.statusCode).toBe(200);
    expect(deferredQueue.json().map((row: { id: string }) => row.id)).toContain(opportunity.id);

    const stale = await app.inject({
      method: 'PATCH', url: `/v1/opportunities/${opportunity.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'dismissed', expectedUpdatedAt: opportunity.updatedAt.toISOString(), reason: 'Stale retry must fail' },
    });
    expect(stale.statusCode).toBe(409);

    const terminalReversal = await app.inject({
      method: 'PATCH', url: `/v1/opportunities/${opportunity.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'dismissed', expectedUpdatedAt: updated.json().updatedAt, reason: 'Terminal state must not reverse' },
    });
    expect(terminalReversal.statusCode).toBe(409);

    const events = await db.auditEvent.findMany({
      where: { tenantId: tenant.id, resource: 'opportunity', resourceId: opportunity.id, action: 'opportunity.dispositionUpdated' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toMatchObject({ status: 'deferred', reason: 'Remove from active review until manually restored' });
  });

  it('keeps signal and recommendation triage reasoned, stale-safe, terminal, audited, and non-executing', async () => {
    const tenant = await makeTenant();
    const signal = await db.operationalSignal.create({ data: {
      tenantId: tenant.id,
      signalType: 'synthetic_capacity_review',
      entityType: 'branch',
      entityId: tenant.branchA,
      severity: 'medium',
      score: 41,
      reason: 'Synthetic review-only signal',
    } });
    const recommendation = await db.aIRecommendation.create({ data: {
      tenantId: tenant.id,
      signalId: signal.id,
      title: 'Review synthetic capacity signal',
      recommendationType: 'review_capacity',
      reason: 'Synthetic recommendation must remain non-executing',
      confidence: 64,
      requiresHumanReview: true,
      allowedActionType: 'review',
      createdBy: 'rule',
    } });

    const accepted = await app.inject({
      method: 'PATCH', url: `/v1/recommendations/${recommendation.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'accepted', expectedUpdatedAt: recommendation.updatedAt.toISOString(), reason: 'Reviewed as a queue item only' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ id: recommendation.id, status: 'accepted', executionPerformed: false });

    const terminalRetry = await app.inject({
      method: 'PATCH', url: `/v1/recommendations/${recommendation.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'dismissed', expectedUpdatedAt: accepted.json().updatedAt, reason: 'Terminal retry must fail' },
    });
    expect(terminalRetry.statusCode).toBe(409);

    const executionClaim = await app.inject({
      method: 'PATCH', url: `/v1/recommendations/${randomUUID()}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'executed', expectedUpdatedAt: new Date().toISOString(), reason: 'Execution is unsupported' },
    });
    expect(executionClaim.statusCode).toBe(400);

    const acknowledged = await app.inject({
      method: 'PATCH', url: `/v1/signals/${signal.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'acknowledged', expectedUpdatedAt: signal.updatedAt.toISOString(), reason: 'Operations owner reviewed the signal' },
    });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json()).toMatchObject({ id: signal.id, status: 'acknowledged' });

    const staleSignal = await app.inject({
      method: 'PATCH', url: `/v1/signals/${signal.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'resolved', expectedUpdatedAt: signal.updatedAt.toISOString(), reason: 'Stale resolution must fail' },
    });
    expect(staleSignal.statusCode).toBe(409);

    const refreshedSignal = await db.operationalSignal.findUniqueOrThrow({ where: { id: signal.id } });
    const resolved = await app.inject({
      method: 'PATCH', url: `/v1/signals/${signal.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'resolved', expectedUpdatedAt: refreshedSignal.updatedAt.toISOString(), reason: 'Resolution evidence reviewed by operations' },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({ id: signal.id, status: 'resolved' });

    const terminalSignalRetry = await app.inject({
      method: 'PATCH', url: `/v1/signals/${signal.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'dismissed', expectedUpdatedAt: resolved.json().updatedAt, reason: 'Terminal retry must fail' },
    });
    expect(terminalSignalRetry.statusCode).toBe(409);

    const briefing = await app.inject({ method: 'GET', url: '/v1/briefing', headers: headers(tenant, 'OWNER') });
    expect(briefing.statusCode).toBe(200);
    expect(briefing.json()).toMatchObject({
      label: 'Rule-based morning briefing',
      generation: { method: 'deterministic_rules', aiExecutionPerformed: false },
      summary: {
        patientsWithoutRecentVisit: expect.any(Number),
        noShowAppointments: expect.any(Number),
        completedAppointments: expect.any(Number),
        appointments24To48HoursMissingIntake: expect.any(Number),
      },
      reports360Hooks: { appointments24To48HoursMissingIntake: expect.any(Number) },
    });
    expect(briefing.json()).not.toHaveProperty('aiProviderConfigured');
    expect(briefing.json().summary).not.toHaveProperty('reviewRequestOpportunities');
    expect(briefing.json().summary).not.toHaveProperty('unpaidDepositFollowupCandidates');
    expect(briefing.json().summary).not.toHaveProperty('appointmentRequestFollowupCandidates');
    expect(briefing.json().summary).not.toHaveProperty('appointmentsTomorrowMissingIntake');

    const events = await db.auditEvent.findMany({
      where: { tenantId: tenant.id, resourceId: { in: [signal.id, recommendation.id] } },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events).toHaveLength(3);
    expect(events.map(event => event.action)).toEqual([
      'aiRecommendation.triaged',
      'operationalSignal.triaged',
      'operationalSignal.triaged',
    ]);
    expect(events[0]?.metadata).toMatchObject({
      status: 'accepted', reason: 'Reviewed as a queue item only', executionPerformed: false,
    });
    expect(events[1]?.metadata).toMatchObject({
      previousStatus: 'open', status: 'acknowledged', reason: 'Operations owner reviewed the signal',
    });
    expect(events[2]?.metadata).toMatchObject({
      previousStatus: 'acknowledged', status: 'resolved', reason: 'Resolution evidence reviewed by operations',
    });
  });

  it('redacts dashboard revenue when a custom operations-only role lacks financial grants', async () => {
    const tenant = await makeTenant();
    await db.roleDefinition.create({ data: {
      tenantId: tenant.id,
      roleKey: 'ANALYST',
      name: 'Operations-only Analyst',
      description: 'Synthetic least-privilege role',
      permissions: ['operations:read'],
    } });
    await db.revenueSnapshot.create({ data: {
      tenantId: tenant.id, branchId: null, period: new Date('2026-07-01T00:00:00Z'), revenue: 999, recovered: 111,
    } });
    await db.opportunity.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchA, title: 'Restricted financial estimate', source: 'synthetic', category: 'revenue',
      trigger: 'synthetic', automationSteps: {}, expectedRevenue: 4321, confidence: 50, effortLevel: 'medium', urgency: 'medium',
      status: 'open', ownerApprovalRequired: true, recommendedAction: 'Review',
    } });

    const response = await app.inject({ method: 'GET', url: '/v1/dashboard/summary', headers: headers(tenant, 'ANALYST') });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      scope: 'tenant', networkRevenue: null, revenueRecovered: null, recordedOpportunityEstimate: null,
      openOpportunityApprovalFlags: null,
      capabilities: { revenueVisible: false, opportunityEstimateVisible: false, opportunityApprovalFlagsVisible: false },
    });
  });

  it('counts only active opportunity records carrying the stored approval flag', async () => {
    const tenant = await makeTenant();
    const base = {
      tenantId: tenant.id, branchId: tenant.branchA, source: 'synthetic', category: 'revenue', trigger: 'synthetic',
      automationSteps: {}, confidence: 50, effortLevel: 'medium', urgency: 'medium', recommendedAction: 'Review',
    };
    await Promise.all([
      db.opportunity.create({ data: { ...base, title: 'Open flagged', status: 'open', ownerApprovalRequired: true, expectedRevenue: 100 } }),
      db.opportunity.create({ data: { ...base, title: 'Open unflagged', status: 'open', ownerApprovalRequired: false, expectedRevenue: 200 } }),
      db.opportunity.create({ data: { ...base, title: 'Dismissed flagged', status: 'dismissed', ownerApprovalRequired: true, expectedRevenue: 300 } }),
      db.opportunity.create({ data: { ...base, title: 'Deferred flagged', status: 'deferred', ownerApprovalRequired: true, expectedRevenue: 400 } }),
    ]);

    const response = await app.inject({ method: 'GET', url: '/v1/dashboard/summary', headers: headers(tenant, 'OWNER') });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      recordedOpportunityEstimate: 300,
      openOpportunityApprovalFlags: 1,
      capabilities: { opportunityApprovalFlagsVisible: true },
    });
  });
});
