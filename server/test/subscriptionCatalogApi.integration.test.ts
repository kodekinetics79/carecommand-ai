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
const { fixtureDb } = await import('./helpers/fixtureDb');
const { signPlatformToken } = await import('../lib/platformAuth');
const { PLANS, ADDONS } = await import('../modules/subscriptions/catalog');

let app: FastifyInstance;
const tenantId = randomUUID();
const userId = randomUUID();
const platformUserId = randomUUID();
const subscriptionId = randomUUID();
const legacyPlanId = randomUUID();
const legacyAddonId = randomUUID();
const hiddenFeatureId = randomUUID();
const legacyPlanKey = `inactive-legacy-plan-${tenantId.slice(0, 8)}`;
const legacyAddonKey = `inactive-legacy-addon-${tenantId.slice(0, 8)}`;
const unknownAddonKey = `unknown-addon-${tenantId.slice(0, 8)}`;
const initialAddonKey = 'ai_receptionist';
const enabledAddonKey = 'device_integration';
const requestedAddonKey = 'advanced_reports';

beforeAll(async () => {
  app = await buildApp();
  await fixtureDb.subscriptionPlan.create({
    data: { id: legacyPlanId, key: legacyPlanKey, name: 'Inactive legacy plan', description: 'Retained for historical foreign keys', tier: 99, active: false },
  });
  await fixtureDb.subscriptionAddon.create({
    data: { id: legacyAddonId, key: legacyAddonKey, name: 'Inactive legacy add-on', description: 'Retained for historical foreign keys', active: false },
  });
  const enterprise = await fixtureDb.subscriptionPlan.findUniqueOrThrow({ where: { key: 'enterprise' } });
  await fixtureDb.subscriptionPlanFeature.create({
    data: { id: hiddenFeatureId, planId: enterprise.id, featureKey: 'inactive_legacy_feature', included: false },
  });
  await fixtureDb.tenant.create({ data: { id: tenantId, name: 'Catalog API tenant', slug: `catalog-api-${tenantId.slice(0, 8)}` } });
  await fixtureDb.user.create({
    data: { id: userId, tenantId, email: `catalog-api-${userId}@tenant.test`, displayName: 'Catalog API owner', role: 'OWNER', active: true },
  });
  const [starterPlan, initialAddon] = await Promise.all([
    fixtureDb.subscriptionPlan.findUniqueOrThrow({ where: { key: 'starter' } }),
    fixtureDb.subscriptionAddon.findUniqueOrThrow({ where: { key: initialAddonKey } }),
  ]);
  await fixtureDb.tenantSubscription.create({
    data: { id: subscriptionId, tenantId, planId: starterPlan.id, status: 'ACTIVE', startedAt: new Date() },
  });
  await fixtureDb.tenantSubscriptionAddon.create({
    data: { tenantId, subscriptionId, addonId: initialAddon.id, active: true },
  });
  await fixtureDb.platformUser.create({
    data: {
      id: platformUserId,
      email: `catalog-api-${platformUserId}@platform.test`,
      name: 'Catalog API platform administrator',
      passwordHash: 'test-fixture-not-authenticatable',
      role: 'PLATFORM_ADMIN',
      status: 'active',
    },
  });
}, 60_000);

afterAll(async () => {
  try {
    await fixtureDb.platformAuditEvent.deleteMany({ where: { platformUserId } });
    await fixtureDb.platformUser.delete({ where: { id: platformUserId } });
    await fixtureDb.subscriptionPlanFeature.delete({ where: { id: hiddenFeatureId } });
    await fixtureDb.subscriptionAddon.delete({ where: { id: legacyAddonId } });
    await fixtureDb.subscriptionPlan.delete({ where: { id: legacyPlanId } });
    // AuditEvent is intentionally append-only, including for the schema owner,
    // so a tenant with request-audit evidence cannot be cascaded away. The
    // disposable test database is dropped by the harness after the suite.
    if (await fixtureDb.auditEvent.count({ where: { tenantId } }) === 0) {
      await fixtureDb.tenant.delete({ where: { id: tenantId } });
    }
  } finally {
    await app?.close();
    await fixtureDb.$disconnect();
  }
});

function tenantHeaders() {
  const token = app.jwt.sign({ userId, tenantId, role: 'OWNER', type: 'access' });
  return { authorization: `Bearer ${token}` };
}

function platformHeaders() {
  const token = signPlatformToken(app, { id: platformUserId, role: 'PLATFORM_ADMIN' });
  return { authorization: `Bearer ${token}` };
}

async function activeTenantAddonKeys() {
  const rows = await fixtureDb.tenantSubscriptionAddon.findMany({
    where: { tenantId, active: true },
    include: { addon: { select: { key: true } } },
  });
  return rows.map(row => row.addon.key).sort();
}

describe('subscription catalog API boundaries', () => {
  it('exposes only active canonical plans and included canonical features to tenant users', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/subscriptions/plans', headers: tenantHeaders() });
    expect(response.statusCode).toBe(200);
    const plans = response.json<Array<{ key: string; features: Array<{ featureKey: string }> }>>();
    expect(plans.map(plan => plan.key).sort()).toEqual(PLANS.map(plan => plan.key).sort());
    expect(plans.flatMap(plan => plan.features.map(feature => feature.featureKey))).not.toContain('inactive_legacy_feature');
    expect(JSON.stringify(plans)).not.toContain(legacyPlanKey);
  });

  it('keeps inactive legacy plans and add-ons out of platform commercial APIs', async () => {
    const [plansResponse, addonsResponse] = await Promise.all([
      app.inject({ method: 'GET', url: '/v1/platform/subscriptions/plans', headers: platformHeaders() }),
      app.inject({ method: 'GET', url: '/v1/platform/subscriptions/addons', headers: platformHeaders() }),
    ]);
    expect(plansResponse.statusCode).toBe(200);
    expect(addonsResponse.statusCode).toBe(200);
    const plans = plansResponse.json<Array<{ key: string; features: string[] }>>();
    const addons = addonsResponse.json<Array<{ key: string }>>();
    expect(plans.map(plan => plan.key).sort()).toEqual(PLANS.map(plan => plan.key).sort());
    expect(addons.map(addon => addon.key).sort()).toEqual(ADDONS.map(addon => addon.key).sort());
    expect(plans.flatMap(plan => plan.features)).not.toContain('inactive_legacy_feature');
  });

  it('rejects inactive legacy plan keys at tenant and platform mutation boundaries', async () => {
    const [tenantResponse, platformResponse] = await Promise.all([
      app.inject({
        method: 'POST', url: '/v1/subscriptions/requests', headers: tenantHeaders(),
        payload: { planKey: legacyPlanKey, requestType: 'UPGRADE' },
      }),
      app.inject({
        method: 'POST', url: `/v1/platform/tenants/${tenantId}/subscription/change-plan`, headers: platformHeaders(),
        payload: { planKey: legacyPlanKey },
      }),
    ]);
    expect(tenantResponse.statusCode).toBe(400);
    expect(platformResponse.statusCode).toBe(400);
  });

  it('rejects arbitrary, inactive, duplicate, and mixed add-on selections before tenant request persistence or audit', async () => {
    const requests = [
      { method: 'POST' as const, url: '/v1/subscriptions/requests', payload: { addonKeys: [unknownAddonKey], requestType: 'ADDON_CHANGE' } },
      { method: 'PATCH' as const, url: '/v1/subscriptions/admin/plan', payload: { addonKeys: [legacyAddonKey] } },
      { method: 'POST' as const, url: '/v1/subscriptions/requests', payload: { addonKeys: [initialAddonKey, initialAddonKey], requestType: 'ADDON_CHANGE' } },
      { method: 'PATCH' as const, url: '/v1/subscriptions/admin/plan', payload: { addonKeys: [initialAddonKey, unknownAddonKey] } },
    ];
    for (const request of requests) {
      const response = await app.inject({ ...request, headers: tenantHeaders() });
      expect(response.statusCode).toBe(400);
    }

    expect(await fixtureDb.tenantSubscriptionRequest.count({ where: { tenantId } })).toBe(0);
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, action: 'subscription.requested' } })).toBe(0);
    expect(await activeTenantAddonKeys()).toEqual([initialAddonKey]);
  });

  it('rejects invalid platform add-on mutations atomically without success audits or current add-on loss', async () => {
    const requests = [
      { method: 'POST' as const, url: `/v1/platform/tenants/${tenantId}/addons`, payload: { addonKey: unknownAddonKey } },
      { method: 'POST' as const, url: `/v1/platform/tenants/${tenantId}/addons`, payload: { addonKey: legacyAddonKey } },
      { method: 'DELETE' as const, url: `/v1/platform/tenants/${tenantId}/addons/${legacyAddonKey}` },
      { method: 'PATCH' as const, url: `/v1/platform/tenants/${tenantId}/subscription`, payload: { status: 'CANCELLED', addonKeys: [initialAddonKey, unknownAddonKey] } },
      { method: 'PATCH' as const, url: `/v1/platform/tenants/${tenantId}/subscription`, payload: { addonKeys: [initialAddonKey, initialAddonKey] } },
    ];
    for (const request of requests) {
      const response = await app.inject({ ...request, headers: platformHeaders() });
      expect(response.statusCode).toBe(400);
    }

    expect(await activeTenantAddonKeys()).toEqual([initialAddonKey]);
    expect((await fixtureDb.tenantSubscription.findUniqueOrThrow({ where: { tenantId } })).status).toBe('ACTIVE');
    expect(await fixtureDb.platformAuditEvent.count({
      where: { tenantId, action: { in: ['subscription.addon.enabled', 'subscription.addon.disabled', 'subscription.plan.changed'] } },
    })).toBe(0);
  });

  it('reports platform add-on mutations and idempotent replays truthfully in responses and audit metadata', async () => {
    const request = {
      method: 'POST' as const,
      url: `/v1/platform/tenants/${tenantId}/addons`,
      headers: platformHeaders(),
      payload: { addonKey: enabledAddonKey },
    };
    const enabled = await app.inject(request);
    const subscriptionAfterEnable = await fixtureDb.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    const addonRowsAfterEnable = await fixtureDb.tenantSubscriptionAddon.findMany({
      where: { tenantId }, orderBy: { addonId: 'asc' }, select: { addonId: true, active: true, updatedAt: true },
    });
    const replay = await app.inject(request);
    const subscriptionAfterReplay = await fixtureDb.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    const addonRowsAfterReplay = await fixtureDb.tenantSubscriptionAddon.findMany({
      where: { tenantId }, orderBy: { addonId: 'asc' }, select: { addonId: true, active: true, updatedAt: true },
    });

    expect(enabled.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ mutation: { addonKey: enabledAddonKey, changed: true } });
    expect(replay.json()).toMatchObject({ mutation: { addonKey: enabledAddonKey, changed: false } });
    expect(subscriptionAfterReplay.updatedAt).toEqual(subscriptionAfterEnable.updatedAt);
    expect(addonRowsAfterReplay).toEqual(addonRowsAfterEnable);
    expect(await activeTenantAddonKeys()).toEqual([initialAddonKey, enabledAddonKey].sort());
    const audits = await fixtureDb.platformAuditEvent.findMany({
      where: { tenantId, action: 'subscription.addon.enabled' },
      orderBy: { createdAt: 'asc' },
      select: { metadata: true },
    });
    expect(audits.map(event => event.metadata)).toEqual([
      { addonKey: enabledAddonKey, changed: true },
      { addonKey: enabledAddonKey, changed: false },
    ]);
  });

  it('revalidates add-ons during approval and rolls back the claim, audit, entitlements, and current selection after catalog deactivation', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/subscriptions/requests',
      headers: tenantHeaders(),
      payload: { addonKeys: [` ${requestedAddonKey} `, initialAddonKey], requestType: 'ADDON_CHANGE' },
    });
    expect(create.statusCode).toBe(202);
    const expectedKeys = [requestedAddonKey, initialAddonKey].sort();
    expect(create.json()).toMatchObject({ requestedAddonKeys: expectedKeys });
    const requestId = create.json<{ requestId: string }>().requestId;
    expect((await fixtureDb.tenantSubscriptionRequest.findUniqueOrThrow({ where: { id: requestId } })).requestedAddonKeys).toEqual(expectedKeys);
    expect((await fixtureDb.auditEvent.findFirstOrThrow({
      where: { tenantId, action: 'subscription.requested', resourceId: requestId },
      select: { metadata: true },
    })).metadata).toMatchObject({ addonKeys: expectedKeys });

    const invalidPendingUpdate = await app.inject({
      method: 'PATCH',
      url: '/v1/subscriptions/admin/plan',
      headers: tenantHeaders(),
      payload: { addonKeys: [initialAddonKey, unknownAddonKey], notes: 'must not overwrite the pending request' },
    });
    expect(invalidPendingUpdate.statusCode).toBe(400);
    const pendingAfterInvalidUpdate = await fixtureDb.tenantSubscriptionRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(pendingAfterInvalidUpdate).toMatchObject({ status: 'PENDING', requestedAddonKeys: expectedKeys, notes: null });
    expect(await fixtureDb.auditEvent.count({ where: { tenantId, action: 'subscription.requested', resourceId: requestId } })).toBe(1);

    await fixtureDb.subscriptionAddon.update({ where: { key: requestedAddonKey }, data: { active: false } });
    try {
      const approval = await app.inject({
        method: 'POST',
        url: `/v1/platform/subscription-requests/${requestId}/approve`,
        headers: platformHeaders(),
        payload: { reviewerNote: 'must fail after catalog deactivation' },
      });
      expect(approval.statusCode).toBe(400);
      expect((await fixtureDb.tenantSubscriptionRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('PENDING');
      expect(await activeTenantAddonKeys()).toEqual([initialAddonKey, enabledAddonKey].sort());
      expect(await fixtureDb.platformAuditEvent.count({
        where: { tenantId, targetId: requestId, action: 'subscription.request.approved' },
      })).toBe(0);
    } finally {
      await fixtureDb.subscriptionAddon.update({ where: { key: requestedAddonKey }, data: { active: true } });
    }
  });
});
