import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
const { signPlatformToken } = await import('../lib/platformAuth');
const { generatePasswordHash } = await import('../lib/security');
const { env } = await import('../config/env');
const { stopTenantOutboundEmergency } = await import('../lib/receptionist/outboundEmergencyStop');

let app: FastifyInstance;
const tenantIds: string[] = [];
const platformUserIds: string[] = [];
const originalRetell = { apiKey: env.RETELL_API_KEY, fromNumber: env.RETELL_FROM_NUMBER };

beforeAll(async () => {
  env.RETELL_API_KEY = 'real_platform_emergency_stop_test_key';
  env.RETELL_FROM_NUMBER = '+15550000001';
  app = await buildApp();
}, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) {
    await db.platformAuditEvent.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  }
  for (const id of platformUserIds) await db.platformUser.delete({ where: { id } }).catch(() => undefined);
  env.RETELL_API_KEY = originalRetell.apiKey;
  env.RETELL_FROM_NUMBER = originalRetell.fromNumber;
  await app.close();
  await db.$disconnect();
});

async function platformFixture() {
  const tenantId = randomUUID();
  const platformUserId = randomUUID();
  tenantIds.push(tenantId);
  platformUserIds.push(platformUserId);
  await db.tenant.create({ data: { id: tenantId, name: 'Emergency stop tenant', slug: `stop-${tenantId.slice(0, 8)}` } });
  const tenantOwner = await db.user.create({ data: {
    tenantId, email: `tenant-stop-${tenantId.slice(0, 8)}@carecommand.test`,
    displayName: 'Tenant Emergency Operator', role: 'OWNER', active: true,
  } });
  await db.platformUser.create({ data: {
    id: platformUserId,
    email: `stop-${platformUserId.slice(0, 8)}@carecommand.test`,
    name: 'Emergency Operator',
    passwordHash: await generatePasswordHash('Emergency-stop-password-2026!'),
    role: 'PLATFORM_ADMIN', status: 'active',
  } });
  return {
    tenantId,
    tenantOwnerId: tenantOwner.id,
    platformUserId,
    headers: { authorization: `Bearer ${signPlatformToken(app, { id: platformUserId, role: 'PLATFORM_ADMIN' })}` },
  };
}

describe('platform AI kill switch controls active receptionist calls', () => {
  it('claims a bound call once across concurrent tenant emergency stops', async () => {
    const fixture = await platformFixture();
    await db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, retellCallId: `tenant-stop-race-${randomUUID()}`,
      direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });
    let releaseProvider!: () => void;
    const providerRelease = new Promise<void>(resolve => { releaseProvider = resolve; });
    let providerStarted!: () => void;
    const providerStart = new Promise<void>(resolve => { providerStarted = resolve; });
    const fetchMock = vi.fn<typeof fetch>(async () => {
      providerStarted();
      await providerRelease;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const input = {
      tenantId: fixture.tenantId, reason: 'Concurrent tenant stop', source: 'tenant' as const,
      actor: { id: fixture.tenantOwnerId, role: 'OWNER' },
    };

    const first = stopTenantOutboundEmergency(input);
    await providerStart;
    const second = await stopTenantOutboundEmergency(input);
    releaseProvider();

    expect(await first).toMatchObject({ requested: 1, confirmed: 1 });
    expect(second).toMatchObject({ requested: 0, confirmed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serializes tenant and platform stop planes before provider I/O', async () => {
    const fixture = await platformFixture();
    const providerCallId = `cross-plane-stop-${randomUUID()}`;
    await db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, retellCallId: providerCallId,
      direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });
    let releaseProvider!: () => void;
    const providerRelease = new Promise<void>(resolve => { releaseProvider = resolve; });
    let providerStarted!: () => void;
    const providerStart = new Promise<void>(resolve => { providerStarted = resolve; });
    const fetchMock = vi.fn<typeof fetch>(async () => {
      providerStarted();
      await providerRelease;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const tenantStop = stopTenantOutboundEmergency({
      tenantId: fixture.tenantId, reason: 'Cross-plane tenant stop', source: 'tenant',
      actor: { id: fixture.tenantOwnerId, role: 'OWNER' },
    });
    await providerStart;
    const platformStop = await stopTenantOutboundEmergency({
      tenantId: fixture.tenantId, reason: 'Cross-plane platform stop', source: 'platform',
      actor: { id: fixture.platformUserId, role: 'PLATFORM' },
    });
    releaseProvider();
    const tenantResult = await tenantStop;

    expect(tenantResult).toMatchObject({ requested: 1, confirmed: 1 });
    expect(platformStop).toMatchObject({ requested: 0, confirmed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('claims a bound call once across concurrent platform emergency stops', async () => {
    const fixture = await platformFixture();
    const providerCallId = `platform-stop-race-${randomUUID()}`;
    const call = await db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, retellCallId: providerCallId,
      direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });
    let releaseProvider!: () => void;
    const providerRelease = new Promise<void>(resolve => { releaseProvider = resolve; });
    let providerStarted!: () => void;
    const providerStart = new Promise<void>(resolve => { providerStarted = resolve; });
    const fetchMock = vi.fn<typeof fetch>(async () => {
      providerStarted();
      await providerRelease;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const request = {
      method: 'POST' as const,
      url: `/v1/platform/tenants/${fixture.tenantId}/ai-usage/kill-switch`,
      headers: fixture.headers,
      payload: { on: true, reason: 'Concurrent platform emergency stop' },
    };

    const first = app.inject(request);
    await providerStart;
    const second = await app.inject(request);
    releaseProvider();
    const firstResponse = await first;

    expect(firstResponse.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(firstResponse.json()).toMatchObject({ activeCancellation: { requested: 1, confirmed: 1 } });
    expect(second.json()).toMatchObject({ activeCancellation: { requested: 0, confirmed: 0 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await db.receptionistCallLog.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({
      outcome: 'FAILED', providerReconciliationStatus: 'RESOLVED',
    });
  });

  it('confirms provider cancellation and persists terminal outbound safety state', async () => {
    const fixture = await platformFixture();
    const providerCallId = `platform-stop-${randomUUID()}`;
    const call = await db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, retellCallId: providerCallId,
      direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await app.inject({
      method: 'POST', url: `/v1/platform/tenants/${fixture.tenantId}/ai-usage/kill-switch`,
      headers: fixture.headers, payload: { on: true, reason: 'Immediate platform safety stop' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      killSwitch: true,
      activeCancellation: { requested: 1, confirmed: 1, reconciliationRequired: 0 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${env.RETELL_BASE_URL}/v2/stop-call/${encodeURIComponent(providerCallId)}`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(await db.receptionistCallLog.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({
      outcome: 'FAILED', retellCallId: providerCallId,
      providerReconciliationStatus: 'RESOLVED',
    });
    expect(await db.platformAuditEvent.count({ where: {
      tenantId: fixture.tenantId, action: 'ai.kill_switch.enabled',
    } })).toBe(1);
  });

  it('quarantines an unconfirmed provider stop with durable review evidence', async () => {
    const fixture = await platformFixture();
    const providerCallId = `platform-uncertain-${randomUUID()}`;
    const call = await db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, retellCallId: providerCallId,
      direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(null, { status: 503 })));

    const response = await app.inject({
      method: 'POST', url: `/v1/platform/tenants/${fixture.tenantId}/ai-usage/kill-switch`,
      headers: fixture.headers, payload: { on: true, reason: 'Platform stop with provider uncertainty' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      killSwitch: true,
      activeCancellation: { requested: 1, failed: 1, reconciliationRequired: 1, signalRecorded: 1, reviewRecorded: 1 },
    });
    expect(await db.receptionistCallLog.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({
      outcome: 'ESCALATED', providerReconciliationStatus: 'REQUIRED',
    });
    expect(await db.operationalSignal.count({ where: {
      tenantId: fixture.tenantId, entityId: call.id,
      signalType: 'receptionist_outbound_stop_unconfirmed_after_acceptance', status: 'open',
    } })).toBe(1);
    expect(await db.staffTask.count({ where: {
      tenantId: fixture.tenantId, metadata: { path: ['callLogId'], equals: call.id },
    } })).toBe(1);
  });

  it('cancels an unbound pre-intent reservation without creating provider uncertainty', async () => {
    const fixture = await platformFixture();
    const call = await db.receptionistCallLog.create({ data: {
      tenantId: fixture.tenantId, direction: 'outbound', outcome: 'IN_PROGRESS', startedAt: new Date(),
    } });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    const response = await app.inject({
      method: 'POST', url: `/v1/platform/tenants/${fixture.tenantId}/ai-usage/kill-switch`,
      headers: fixture.headers, payload: { on: true, reason: 'Platform stop before provider binding' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      killSwitch: true,
      activeCancellation: {
        requested: 0,
        unboundIntentsQuarantined: 0,
        preIntentReservationsCancelled: 1,
        reconciliationRequired: 0,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await db.receptionistCallLog.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({
      outcome: 'FAILED', retellCallId: null, providerReconciliationStatus: 'NONE',
    });
  });
});
