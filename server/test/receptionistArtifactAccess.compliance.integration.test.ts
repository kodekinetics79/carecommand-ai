import 'dotenv/config';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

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
const tenantIds: string[] = [];
const phoneFor = (id: string) => `+1${(BigInt(`0x${id.replace(/-/g, '').slice(0, 14)}`) % 10_000_000_000n).toString().padStart(10, '0')}`;

type Role = 'ADMIN' | 'MANAGER' | 'BILLING' | 'FRONT_DESK' | 'AUDITOR';

async function makeTenant() {
  const id = randomUUID();
  tenantIds.push(id);
  await db.tenant.create({ data: { id, name: `receptionist-rbac-${id.slice(0, 6)}`, slug: `rrbac-${id.slice(0, 8)}` } });
  await db.tenantFeatureEntitlement.create({
    data: { tenantId: id, featureKey: 'ai_receptionist', enabled: true, source: 'test' },
  });
  const users = {} as Record<Role, string>;
  for (const role of ['ADMIN', 'MANAGER', 'BILLING', 'FRONT_DESK', 'AUDITOR'] as const) {
    const user = await db.user.create({
      data: { tenantId: id, role, active: true, email: `${role}-${id.slice(0, 8)}@receptionist-rbac.test`, displayName: role },
    });
    users[role] = user.id;
  }
  const clinic = await db.receptionistClinic.create({
    data: { tenantId: id, name: 'Least Privilege Clinic', phone: phoneFor(id) },
  });
  const call = await db.receptionistCallLog.create({
    data: {
      tenantId: id,
      clinicId: clinic.id,
      callerPhone: '+15555550123',
      transcriptSummary: 'Caller requested a routine appointment.',
      recordingUrl: 'https://recordings.example.test/protected-object',
      outcome: 'BOOKED',
    },
  });
  const outboundCampaign = await db.receptionistOutboundCampaign.create({
    data: {
      tenantId: id,
      clinicId: clinic.id,
      name: 'Protected outbound campaign',
      script: 'Schedule a routine visit.',
    },
  });
  const outboundCall = await db.receptionistCallLog.create({
    data: {
      tenantId: id,
      clinicId: clinic.id,
      outboundCampaignId: outboundCampaign.id,
      callerPhone: '+15555550999',
      transcriptSummary: 'Outbound call reached the patient.',
      recordingUrl: 'https://recordings.example.test/protected-outbound-object',
      outcome: 'BOOKED',
    },
  });
  const appointmentRequest = await db.receptionistAppointmentRequest.create({
    data: { tenantId: id, clinicId: clinic.id, status: 'PENDING' },
  });
  return {
    id,
    users,
    clinicId: clinic.id,
    callId: call.id,
    outboundCampaignId: outboundCampaign.id,
    outboundCallId: outboundCall.id,
    appointmentRequestId: appointmentRequest.id,
  };
}

const token = (tenantId: string, userId: string) => app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
const auth = (tenantId: string, userId: string) => ({ authorization: `Bearer ${token(tenantId, userId)}` });
const roleAuth = (tenantId: string, userId: string, role: Role) => ({ authorization: `Bearer ${app.jwt.sign({ userId, tenantId, role, type: 'access' })}` });

async function override(tenantId: string, name: string, permissions: string[]) {
  const roleKey = ({ 'Front Desk': 'FRONT_DESK', Auditor: 'AUDITOR', Admin: 'ADMIN', Billing: 'BILLING' } as const)[name as 'Front Desk' | 'Auditor' | 'Admin' | 'Billing'];
  if (!roleKey) throw new Error(`Missing test role binding for ${name}`);
  await db.roleDefinition.upsert({
    where: { tenantId_name: { tenantId, name } },
    update: { permissions },
    create: { tenantId, roleKey, name, description: `${name} test override`, permissions },
  });
}

beforeAll(async () => { app = await buildApp(); }, 60_000);

afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app?.close();
  await db.$disconnect();
});

describe('AI receptionist call-artifact least privilege', () => {
  it('governs tenant-scoped legal-hold placement and optimistic release with immutable audit evidence', async () => {
    const tenant = await makeTenant();
    const other = await makeTenant();
    const placed = await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds`, headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'),
      payload: { scope: null, reason: 'Preserve for active legal matter', authority: 'Privacy Officer MATTER-1', policyVersion: 'LEGAL-HOLD-1' },
    });
    expect(placed.statusCode).toBe(201);
    const hold = placed.json() as { id: string; version: number };
    expect(hold.version).toBe(1);
    const duplicate = await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds`, headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'),
      payload: { scope: null, reason: 'Preserve for active legal matter', authority: 'Privacy Officer MATTER-1', policyVersion: 'LEGAL-HOLD-1' },
    });
    expect(duplicate.json().id).toBe(hold.id);
    expect((await app.inject({ method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${hold.id}/release`, headers: roleAuth(tenant.id, tenant.users.FRONT_DESK, 'FRONT_DESK'), payload: { expectedVersion: 1, reason: 'Unauthorized attempted release' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${hold.id}/release`, headers: roleAuth(other.id, other.users.ADMIN, 'ADMIN'), payload: { expectedVersion: 1, reason: 'Cross tenant attempted release' } })).statusCode).toBe(404);
    const released = await app.inject({ method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${hold.id}/release`, headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'), payload: { expectedVersion: 1, reason: 'Matter closed by authorized counsel' } });
    expect(released.statusCode).toBe(200);
    expect(released.json()).toMatchObject({ status: 'RELEASED', version: 2 });
    expect((await app.inject({ method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${hold.id}/release`, headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'), payload: { expectedVersion: 1, reason: 'Stale release must be rejected' } })).statusCode).toBe(409);
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, resourceId: hold.id, action: { in: ['receptionist.legalHold.placed', 'receptionist.legalHold.released'] } } })).toBe(2);
  });

  it('fails closed on quarantined legacy holds until fresh authority is reconciled', async () => {
    const tenant = await makeTenant();
    const other = await makeTenant();
    const legacy = await db.receptionistCallLegalHold.create({ data: {
      tenantId: tenant.id, callLogId: tenant.callId, scope: null,
      reason: 'Legacy preservation basis pending authorized reconciliation.',
      authority: 'UNVERIFIED_LEGACY_AUTHORITY', policyVersion: 'legacy-v1',
      reconciliationRequired: true,
    } });
    await db.staffTask.create({ data: {
      tenantId: tenant.id, title: 'Reconcile legacy AI Receptionist legal hold', priority: 'URGENT',
      metadata: { legalHoldId: legacy.id, migration: '20260802010000_receptionist_pilot_gate_hardening' },
    } });
    expect((await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${legacy.id}/release`,
      headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'), payload: { expectedVersion: 1, reason: 'Release without reconciliation is denied' },
    })).statusCode).toBe(409);
    expect((await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${legacy.id}/reconcile`,
      headers: roleAuth(tenant.id, tenant.users.FRONT_DESK, 'FRONT_DESK'),
      payload: { expectedVersion: 1, reason: 'Verified preservation requirement', authority: 'Privacy Officer MATTER-2', policyVersion: 'LEGAL-HOLD-2', disposition: 'RETAIN_ACTIVE' },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${legacy.id}/reconcile`,
      headers: roleAuth(other.id, other.users.ADMIN, 'ADMIN'),
      payload: { expectedVersion: 1, reason: 'Cross tenant attempted reconciliation', authority: 'Privacy Officer MATTER-2', policyVersion: 'LEGAL-HOLD-2', disposition: 'RETAIN_ACTIVE' },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${legacy.id}/reconcile`,
      headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'),
      payload: {
        expectedVersion: 1,
        reason: 'Legacy preservation basis pending authorized reconciliation.',
        authority: 'UNVERIFIED_LEGACY_AUTHORITY',
        policyVersion: 'LEGAL-HOLD-2',
        disposition: 'RETAIN_ACTIVE',
      },
    })).statusCode).toBe(400);
    const reconciled = await app.inject({
      method: 'POST', url: `/v1/receptionist/call-logs/${tenant.callId}/legal-holds/${legacy.id}/reconcile`,
      headers: roleAuth(tenant.id, tenant.users.ADMIN, 'ADMIN'),
      payload: { expectedVersion: 1, reason: 'Verified preservation requirement', authority: 'Privacy Officer MATTER-2', policyVersion: 'LEGAL-HOLD-2', disposition: 'RETAIN_ACTIVE' },
    });
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.json()).toMatchObject({ status: 'ACTIVE', reconciliationRequired: false, version: 2, policyVersion: 'LEGAL-HOLD-2' });
    expect(await db.staffTask.count({ where: { tenantId: tenant.id, status: 'COMPLETED', metadata: { path: ['legalHoldId'], equals: legacy.id } } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: tenant.id, resourceId: legacy.id, action: 'receptionist.legalHold.legacyReconciled' } })).toBe(1);
  });

  it('allows front desk to read call artifacts but redacts provider recording URLs', async () => {
    const tenant = await makeTenant();
    const response = await app.inject({
      method: 'GET',
      url: '/v1/receptionist/call-logs',
      headers: auth(tenant.id, tenant.users.FRONT_DESK),
    });
    expect(response.statusCode).toBe(200);
    const row = (response.json() as Array<Record<string, unknown>>).find(item => item.id === tenant.callId);
    expect(row?.transcriptSummary).toBe('Caller requested a routine appointment.');
    expect(row?.recordingAvailable).toBe(true);
    expect(row?.recordingUrl).toBeNull();
  });

  it('discloses recording URLs only to a role with the separate recording permission and audits the read', async () => {
    const tenant = await makeTenant();
    const response = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/call-logs/${tenant.callId}`,
      headers: auth(tenant.id, tenant.users.ADMIN),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().recordingUrl).toBe('https://recordings.example.test/protected-object');
    const event = await db.auditEvent.findFirst({
      where: { tenantId: tenant.id, actorUserId: tenant.users.ADMIN, action: 'receptionistCallLog.read', resourceId: tenant.callId },
    });
    expect(event).not.toBeNull();
    expect(event?.metadata).toMatchObject({ recordingDisclosed: true });
  });

  it('denies roles without call-artifact access and records a PHI-free security audit event', async () => {
    const tenant = await makeTenant();
    const response = await app.inject({
      method: 'GET',
      url: '/v1/receptionist/call-logs',
      headers: auth(tenant.id, tenant.users.BILLING),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().permission).toBe('receptionist:call-artifacts:read');
    const event = await db.auditEvent.findFirst({
      where: { tenantId: tenant.id, actorUserId: tenant.users.BILLING, action: 'receptionist.access.denied' },
    });
    expect(event).not.toBeNull();
    expect(JSON.stringify(event?.metadata)).not.toContain('+1555');
    expect(JSON.stringify(event?.metadata)).not.toContain('recordings.example.test');
  });

  it('honors tenant RoleDefinition grants and revocations for receptionist-specific permissions', async () => {
    const tenant = await makeTenant();
    await override(tenant.id, 'Billing', ['receptionist:call-artifacts:read', 'receptionist:recordings:read']);
    const granted = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/call-logs/${tenant.callId}`,
      headers: auth(tenant.id, tenant.users.BILLING),
    });
    expect(granted.statusCode).toBe(200);
    expect(granted.json().recordingUrl).toBe('https://recordings.example.test/protected-object');

    await override(tenant.id, 'Admin', ['receptionist:call-artifacts:read']);
    const redacted = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/call-logs/${tenant.callId}`,
      headers: auth(tenant.id, tenant.users.ADMIN),
    });
    expect(redacted.statusCode).toBe(200);
    expect(redacted.json().recordingUrl).toBeNull();

    const mutation = await app.inject({
      method: 'PATCH',
      url: `/v1/receptionist/appointment-requests/${tenant.appointmentRequestId}`,
      headers: auth(tenant.id, tenant.users.ADMIN),
      payload: { status: 'CONFIRMED' },
    });
    expect(mutation.statusCode).toBe(403);
    expect(mutation.json().permission).toBe('receptionist:manage');
  });

  it('separates provider reconciliation from restricted-admin emergency stop authority', async () => {
    const tenant = await makeTenant();
    await override(tenant.id, 'Admin', ['admin:manage', 'receptionist:manage', 'receptionist:call-artifacts:read', 'receptionist:reconcile']);
    const authorized = await app.inject({
      method: 'POST',
      url: `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}/reconciliations/${tenant.outboundCallId}/resolve`,
      headers: auth(tenant.id, tenant.users.ADMIN), payload: { reason: 'Reviewed terminal provider evidence.' },
    });
    // No reconciliation fixture exists, but 404 proves the dedicated grant
    // passed authorization and reached the tenant-scoped resource lookup.
    expect(authorized.statusCode).toBe(404);

    await override(tenant.id, 'Admin', ['admin:manage', 'receptionist:manage', 'receptionist:call-artifacts:read']);
    const denied = await app.inject({
      method: 'POST',
      url: `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}/reconciliations/${tenant.outboundCallId}/resolve`,
      headers: auth(tenant.id, tenant.users.ADMIN), payload: { reason: 'Reviewed terminal provider evidence.' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ permission: 'receptionist:reconcile' });

    const stopped = await app.inject({
      method: 'POST', url: '/v1/receptionist/outbound-control',
      headers: auth(tenant.id, tenant.users.ADMIN), payload: { stopped: true, reason: 'Immediate pilot safety stop' },
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toMatchObject({ stopped: true });
  });

  it('makes front-desk booking context reachable while keeping configuration exports manage-only', async () => {
    const tenant = await makeTenant();
    for (const role of ['FRONT_DESK', 'AUDITOR'] as const) {
      const clinicContext = await app.inject({ method: 'GET', url: '/v1/receptionist/clinics', headers: auth(tenant.id, tenant.users[role]) });
      expect(clinicContext.statusCode).toBe(200);
      expect(clinicContext.json()[0]).not.toHaveProperty('phone');
      expect(clinicContext.json()[0]).not.toHaveProperty('agents');
      expect((await app.inject({ method: 'GET', url: '/v1/receptionist/outbound-campaigns', headers: auth(tenant.id, tenant.users[role]) })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: 'GET', url: '/v1/receptionist/campaigns', headers: auth(tenant.id, tenant.users.FRONT_DESK) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/v1/receptionist/campaigns/${tenant.outboundCampaignId}/retell-config`, headers: auth(tenant.id, tenant.users.FRONT_DESK) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/receptionist/booking-requests', headers: auth(tenant.id, tenant.users.FRONT_DESK) })).statusCode).toBe(200);
  });

  it('preserves tenant isolation on call detail lookup', async () => {
    const owner = await makeTenant();
    const other = await makeTenant();
    const response = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/call-logs/${owner.callId}`,
      headers: auth(other.id, other.users.ADMIN),
    });
    expect(response.statusCode).toBe(404);
  });

  it('applies the same permission, recording redaction, and audit policy to outbound campaign call history', async () => {
    const tenant = await makeTenant();
    const frontDesk = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}/call-logs`,
      headers: auth(tenant.id, tenant.users.FRONT_DESK),
    });
    expect(frontDesk.statusCode).toBe(200);
    const redacted = (frontDesk.json() as Array<Record<string, unknown>>).find(row => row.id === tenant.outboundCallId);
    expect(redacted?.recordingAvailable).toBe(true);
    expect(redacted?.recordingUrl).toBeNull();

    const admin = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}/call-logs`,
      headers: auth(tenant.id, tenant.users.ADMIN),
    });
    expect(admin.statusCode).toBe(200);
    const disclosed = (admin.json() as Array<Record<string, unknown>>).find(row => row.id === tenant.outboundCallId);
    expect(disclosed?.recordingUrl).toBe('https://recordings.example.test/protected-outbound-object');

    const denied = await app.inject({
      method: 'GET',
      url: `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}/call-logs`,
      headers: auth(tenant.id, tenant.users.BILLING),
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().permission).toBe('receptionist:call-artifacts:read');

    const readAudit = await db.auditEvent.findFirst({
      where: {
        tenantId: tenant.id,
        actorUserId: tenant.users.ADMIN,
        action: 'receptionistCallLog.outboundListRead',
        resourceId: tenant.outboundCampaignId,
      },
    });
    expect(readAudit?.metadata).toMatchObject({ recordingsDisclosed: true });
  });

  it('guards every outbound read surface that can return contact or collected patient data', async () => {
    const tenant = await makeTenant();
    const protectedUrls = [
      `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}`,
      `/v1/receptionist/outbound-campaigns/${tenant.outboundCampaignId}/targets`,
      '/v1/receptionist/booking-requests',
      '/v1/receptionist/opt-outs',
    ];

    for (const url of protectedUrls) {
      const denied = await app.inject({
        method: 'GET',
        url,
        headers: auth(tenant.id, tenant.users.BILLING),
      });
      expect(denied.statusCode, url).toBe(403);
      expect(denied.json().permission, url).toBe('receptionist:call-artifacts:read');

      const allowed = await app.inject({
        method: 'GET',
        url,
        headers: auth(tenant.id, tenant.users.FRONT_DESK),
      });
      expect(allowed.statusCode, url).toBe(200);
    }
  });
});
