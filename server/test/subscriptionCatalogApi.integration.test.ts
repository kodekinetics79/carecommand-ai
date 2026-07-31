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
const legacyPlanId = randomUUID();
const legacyAddonId = randomUUID();
const hiddenFeatureId = randomUUID();
const legacyPlanKey = `inactive-legacy-plan-${tenantId.slice(0, 8)}`;
const legacyAddonKey = `inactive-legacy-addon-${tenantId.slice(0, 8)}`;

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
    await fixtureDb.tenant.delete({ where: { id: tenantId } });
    await fixtureDb.subscriptionPlanFeature.delete({ where: { id: hiddenFeatureId } });
    await fixtureDb.subscriptionAddon.delete({ where: { id: legacyAddonId } });
    await fixtureDb.subscriptionPlan.delete({ where: { id: legacyPlanId } });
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
});
