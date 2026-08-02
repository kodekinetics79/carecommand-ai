import 'dotenv/config';
import { randomUUID } from 'node:crypto';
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

beforeAll(async () => { app = await buildApp(); }, 60_000);

afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await app?.close();
  await db.$disconnect();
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

    const crossTenantCreates: Array<{ url: string; payload: Record<string, unknown>; extraHeaders?: Record<string, string> }> = [
      { url: '/v1/leads', payload: { patientId: patientA.id, name: 'Foreign patient lead', channel: 'SMS', service: 'Consultation', stage: 'new', source: 'test' } },
      { url: '/v1/reviews', payload: { patientId: patientA.id, branchId: tenantA.branchA, rating: 5, text: 'Foreign review', platform: 'internal', sentiment: 'positive' }, extraHeaders: { 'idempotency-key': '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00b1' } },
      { url: '/v1/inventory', payload: { branchId: tenantA.branchA, name: 'Foreign inventory', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, unitCost: 1, usagePerWeek: 1, supplier: 'supplier' } },
      { url: '/v1/partner-reports', payload: { branchId: tenantA.branchA, patientId: patientA.id, reportType: 'Foreign report', partner: 'Foreign lab', urgency: 'routine', status: 'ordered' } },
      { url: '/v1/tasks', payload: { branchId: tenantB.branchA, assignedToId: tenantA.users.MANAGER, title: 'Foreign assignee', priority: 'high' } },
    ];
    for (const probe of crossTenantCreates) {
      const response = await app.inject({ method: 'POST', url: probe.url, headers: { ...headers(tenantB, 'OWNER'), ...probe.extraHeaders }, payload: probe.payload });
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
      data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'Controlled item', category: 'supply', currentStock: 2, unit: 'box', reorderLevel: 1, supplier: 'Supplier', writerEpoch: 2 },
    });

    const restock = await app.inject({
      method: 'PATCH', url: `/v1/inventory/${item.id}`, headers: headers(tenant, 'FRONT_DESK'), payload: { restockBy: 3 },
    });
    expect(restock.statusCode).toBe(200);
    expect(restock.json()).toMatchObject({ currentStock: 5, reorderLevel: 1 });

    for (const payload of [{ currentStock: 99 }, { reorderLevel: 99 }]) {
      const denied = await app.inject({
        method: 'PATCH', url: `/v1/inventory/${item.id}`, headers: headers(tenant, 'FRONT_DESK'), payload,
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ error: 'insufficient_permission', permission: 'inventory:manage' });
    }
    expect(await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ currentStock: 5, reorderLevel: 1 });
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
      db.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, name: 'A item', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'A supplier', writerEpoch: 2 } }),
      db.inventoryItem.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, name: 'B item', category: 'supply', currentStock: 1, unit: 'box', reorderLevel: 1, supplier: 'B supplier', writerEpoch: 2 } }),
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
      { method: 'PATCH', url: `/v1/reviews/${reviewB.id}/respond`, permission: 'crm:write', payload: { action: 'save_draft', response: 'Cross branch', expectedUpdatedAt: reviewB.updatedAt.toISOString(), reason: 'Cross-branch mutation must fail' } },
      { method: 'PATCH', url: `/v1/inventory/${inventoryB.id}`, permission: 'inventory:write', payload: { restockBy: 1 } },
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

  it('keeps review drafts, external-response attestations, and reputation-case triage branch-bound and evidence truthful', async () => {
    const tenant = await makeTenant();
    await Promise.all([
      db.user.update({ where: { id: tenant.users.OWNER }, data: { branchId: tenant.branchA } }),
      db.user.update({ where: { id: tenant.users.MANAGER }, data: { branchId: tenant.branchB } }),
    ]);
    const [patientA, patientB] = await Promise.all([
      db.patient.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, firstName: 'Review', lastName: 'A' } }),
      db.patient.create({ data: { tenantId: tenant.id, branchId: tenant.branchB, firstName: 'Review', lastName: 'B' } }),
    ]);

    const lowEntropyKey = await app.inject({
      method: 'POST', url: '/v1/reviews', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': 'guessable-review-key-000000000000' },
      payload: { patientId: patientA.id, rating: 2, text: 'Must not be created', platform: 'internal', sentiment: 'negative' },
    });
    expect(lowEntropyKey.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST', url: '/v1/reviews', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a1' },
      payload: { patientId: patientA.id, rating: 2, text: 'Synthetic internal feedback', platform: 'internal', sentiment: 'negative' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ branchId: tenant.branchA, patientId: patientA.id, responseStatus: 'unresponded', idempotentReplay: false });
    expect(created.json()).not.toHaveProperty('sourceReferenceHash');

    const replay = await app.inject({
      method: 'POST', url: '/v1/reviews', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a1' },
      payload: { patientId: patientA.id, rating: 2, text: 'Synthetic internal feedback', platform: 'internal', sentiment: 'negative' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ id: created.json().id, idempotentReplay: true });
    expect(replay.json()).not.toHaveProperty('sourceReferenceHash');

    const conflictingReplay = await app.inject({
      method: 'POST', url: '/v1/reviews', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a1' },
      payload: { patientId: patientA.id, rating: 5, text: 'Different payload', platform: 'internal', sentiment: 'positive' },
    });
    expect(conflictingReplay.statusCode).toBe(409);

    const concurrentRequest = () => app.inject({
      method: 'POST', url: '/v1/reviews', headers: { ...headers(tenant, 'OWNER'), 'idempotency-key': '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a2' },
      payload: { patientId: patientA.id, rating: 3, text: 'Concurrent synthetic feedback', platform: 'internal', sentiment: 'neutral' },
    });
    const concurrent = await Promise.all([concurrentRequest(), concurrentRequest()]);
    expect(concurrent.map(response => response.statusCode).sort()).toEqual([200, 201]);
    expect(new Set(concurrent.map(response => response.json().id)).size).toBe(1);
    expect(await db.review.count({ where: { tenantId: tenant.id, text: 'Concurrent synthetic feedback' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, resourceId: concurrent[0]!.json().id, action: 'review.created' } })).toBe(1);

    await expect(db.review.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchA, patientId: patientA.id, rating: 1,
      text: 'Invalid response evidence must fail', platform: 'internal', sentiment: 'negative',
      responded: false, responseStatus: 'external_response_attested', responseText: 'Invalid',
      responseEvidenceReference: null, responseRecordedAt: new Date(),
    } })).rejects.toThrow();

    const foreignPatient = await app.inject({
      method: 'POST', url: '/v1/reviews', headers: headers(tenant, 'OWNER'),
      payload: { patientId: patientB.id, rating: 3, text: 'Must fail branch binding', platform: 'internal', sentiment: 'neutral' },
    });
    expect(foreignPatient.statusCode).toBe(400);

    const tenantWideDerived = await app.inject({
      method: 'POST', url: '/v1/reviews', headers: { ...headers(tenant, 'ADMIN'), 'idempotency-key': '4fbd38ee-e1e1-4d55-8b51-6b0b1e8e00a3' },
      payload: { patientId: patientA.id, rating: 4, text: 'Canonical branch is derived', platform: 'internal', sentiment: 'positive' },
    });
    expect(tenantWideDerived.statusCode).toBe(201);
    expect(tenantWideDerived.json()).toMatchObject({ patientId: patientA.id, branchId: tenant.branchA });

    const review = created.json() as { id: string; updatedAt: string };
    const savedDraft = await app.inject({
      method: 'PATCH', url: `/v1/reviews/${review.id}/respond`, headers: headers(tenant, 'OWNER'),
      payload: {
        action: 'save_draft', response: 'A local draft only', expectedUpdatedAt: review.updatedAt,
        reason: 'Prepared for staff review',
      },
    });
    expect(savedDraft.statusCode).toBe(200);
    expect(savedDraft.json()).toMatchObject({
      review: { id: review.id, responded: false, responseStatus: 'draft_recorded', responseText: 'A local draft only', responseEvidenceReference: null },
      externalPublicationPerformed: false,
      externalPublicationAttested: false,
    });

    const staleDraft = await app.inject({
      method: 'PATCH', url: `/v1/reviews/${review.id}/respond`, headers: headers(tenant, 'OWNER'),
      payload: { action: 'save_draft', response: 'Stale draft', expectedUpdatedAt: review.updatedAt, reason: 'Stale retry must fail' },
    });
    expect(staleDraft.statusCode).toBe(409);

    const foreignReview = await db.review.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchB, patientId: patientB.id, rating: 4,
      text: 'Branch B synthetic review', platform: 'internal', sentiment: 'positive',
    } });
    const foreignDraft = await app.inject({
      method: 'PATCH', url: `/v1/reviews/${foreignReview.id}/respond`, headers: headers(tenant, 'OWNER'),
      payload: { action: 'save_draft', response: 'Wrong branch', expectedUpdatedAt: foreignReview.updatedAt.toISOString(), reason: 'Must fail branch access' },
    });
    expect(foreignDraft.statusCode).toBe(403);

    const draftRow = await db.review.findUniqueOrThrow({ where: { id: review.id } });
    const internalAttestation = await app.inject({
      method: 'PATCH', url: `/v1/reviews/${review.id}/respond`, headers: headers(tenant, 'ADMIN'),
      payload: {
        action: 'record_external_response', response: 'Externally posted response text',
        expectedUpdatedAt: draftRow.updatedAt.toISOString(), reason: 'Staff verified the external platform record',
        evidence: { kind: 'provider_receipt', reference: 'synthetic-provider-reference-001' }, attestation: true,
      },
    });
    expect(internalAttestation.statusCode).toBe(400);
    expect(internalAttestation.json().message).toMatch(/internal review records cannot attest/i);

    const reputationCase = await db.reputationCase.create({ data: {
      tenantId: tenant.id, branchId: tenant.branchA, patientId: patientA.id, badReviewRisk: 65,
      complaintCategory: 'service', unresolvedComplaint: 'Synthetic complaint', workflowStatus: 'open',
      recoveryWorkflow: 'Staff review', suggestedReply: 'Stored suggestion', npsScore: 4,
      publicTrend: 'stored trend', staffComplaintDetected: false,
    } });
    const acknowledged = await app.inject({
      method: 'PATCH', url: `/v1/reputation/cases/${reputationCase.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'acknowledged', expectedUpdatedAt: reputationCase.updatedAt.toISOString(), reason: 'Assigned for evidence review' },
    });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json()).toMatchObject({ workflowStatus: 'acknowledged' });

    const staleCase = await app.inject({
      method: 'PATCH', url: `/v1/reputation/cases/${reputationCase.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'resolved', expectedUpdatedAt: reputationCase.updatedAt.toISOString(), reason: 'Stale case retry' },
    });
    expect(staleCase.statusCode).toBe(409);

    const currentCase = await db.reputationCase.findUniqueOrThrow({ where: { id: reputationCase.id } });
    const resolved = await app.inject({
      method: 'PATCH', url: `/v1/reputation/cases/${reputationCase.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'resolved', expectedUpdatedAt: currentCase.updatedAt.toISOString(), reason: 'Evidence reviewed and internal case closed' },
    });
    expect(resolved.statusCode).toBe(200);
    const terminalCaseRetry = await app.inject({
      method: 'PATCH', url: `/v1/reputation/cases/${reputationCase.id}`, headers: headers(tenant, 'OWNER'),
      payload: { status: 'escalated', expectedUpdatedAt: resolved.json().updatedAt, reason: 'Terminal retry must fail' },
    });
    expect(terminalCaseRetry.statusCode).toBe(409);

    await Promise.all([
      ...Array.from({ length: 12 }, (_, index) => db.reviewRequest.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, patientId: patientA.id, channel: 'SMS', requestType: `synthetic-${index}`, status: 'PENDING', message: 'Stored pending request' } })),
      db.reviewRequest.create({ data: { tenantId: tenant.id, branchId: tenant.branchA, patientId: patientA.id, channel: 'EMAIL', requestType: 'synthetic', status: 'SUBMITTED', message: 'Stored submitted request' } }),
    ]);
    const reputation = await app.inject({ method: 'GET', url: '/v1/reputation?limit=1', headers: headers(tenant, 'OWNER') });
    expect(reputation.statusCode).toBe(200);
    expect(reputation.json()).toMatchObject({
      summary: { pendingReviewRequests: 12 },
      contracts: {
        caseFieldsAreStoredRecords: true,
        requestDeliveryGovernedChannels: ['sms'],
        requestDeliveryUnsupportedChannels: ['email', 'whatsapp', 'push', 'call', 'video'],
        providerSubmissionIsNotDelivery: true,
        deliveryRequiresAuthenticatedProviderCallback: true,
        externalPublicationPerformed: false,
      },
    });

    const audits = await db.auditEvent.findMany({
      where: {
        tenantId: tenant.id,
        resourceId: { in: [review.id, reputationCase.id] },
        action: { in: ['review.responseDraftSaved', 'reputationCase.triaged'] },
      },
      orderBy: { occurredAt: 'asc' },
    });
    expect(audits.map(event => event.action)).toEqual([
      'review.responseDraftSaved', 'reputationCase.triaged', 'reputationCase.triaged',
    ]);
    expect(audits[0]?.metadata).toMatchObject({ externalPublicationPerformed: false, responseStatus: 'draft_recorded' });
    expect(JSON.stringify(audits.map(event => event.metadata))).not.toContain('Externally posted response text');
  });

  it('returns truthful nullable reputation summary values for a legitimate empty scope', async () => {
    const tenant = await makeTenant();
    const response = await app.inject({ method: 'GET', url: '/v1/reputation', headers: headers(tenant, 'OWNER') });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      summary: { unresolvedCases: 0, avgBadReviewRisk: null, avgNpsScore: null, pendingReviewRequests: 0 },
      cases: [], reviewRequests: [],
      contracts: { requestDeliveryGovernedChannels: ['sms'], requestDeliveryUnsupportedChannels: ['email', 'whatsapp', 'push', 'call', 'video'],
        providerSubmissionIsNotDelivery: true, deliveryRequiresAuthenticatedProviderCallback: true, externalPublicationPerformed: false },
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
