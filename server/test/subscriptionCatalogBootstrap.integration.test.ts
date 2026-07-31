import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ADDONS, PLANS } from '../modules/subscriptions/catalog';
import {
  assertMigrationProvisionedSubscriptionCatalog,
  subscriptionCatalogReadUrl,
} from './helpers/subscriptionCatalog';

const connectionString = process.env.DATABASE_MIGRATION_URL;
if (!connectionString) throw new Error('DATABASE_MIGRATION_URL is required for subscription catalog integration tests');
const pool = new Pool({ connectionString, max: 1 });

afterAll(async () => pool.end());

async function catalogSnapshot() {
  const result = await pool.query<{
    plans: string;
    features: string;
    addons: string;
    plan_ids: string[];
    addon_ids: string[];
    plan_updated_at: string[];
    addon_updated_at: string[];
    tenant_subscriptions: string;
    tenant_entitlements: string;
  }>(`
    SELECT
      (SELECT count(*)::text FROM "SubscriptionPlan" WHERE "key" = ANY($1::text[])) AS plans,
      (SELECT count(*)::text FROM "SubscriptionPlanFeature" f
         JOIN "SubscriptionPlan" p ON p."id" = f."planId"
        WHERE p."key" = ANY($1::text[])) AS features,
      (SELECT count(*)::text FROM "SubscriptionAddon" WHERE "key" = ANY($2::text[])) AS addons,
      (SELECT array_agg("id"::text ORDER BY "key") FROM "SubscriptionPlan" WHERE "key" = ANY($1::text[])) AS plan_ids,
      (SELECT array_agg("id"::text ORDER BY "key") FROM "SubscriptionAddon" WHERE "key" = ANY($2::text[])) AS addon_ids,
      (SELECT array_agg("updatedAt"::text ORDER BY "key") FROM "SubscriptionPlan" WHERE "key" = ANY($1::text[])) AS plan_updated_at,
      (SELECT array_agg("updatedAt"::text ORDER BY "key") FROM "SubscriptionAddon" WHERE "key" = ANY($2::text[])) AS addon_updated_at,
      (SELECT count(*)::text FROM "TenantSubscription") AS tenant_subscriptions,
      (SELECT count(*)::text FROM "TenantFeatureEntitlement") AS tenant_entitlements
  `, [PLANS.map(plan => plan.key), ADDONS.map(addon => addon.key)]);
  return result.rows[0]!;
}

async function catalogMigrationSql() {
  return readFile(new URL(
    '../../prisma/migrations/20260731050000_global_subscription_reference_catalog/migration.sql',
    import.meta.url,
  ), 'utf8');
}

describe('migration-owned global subscription catalog', () => {
  it('always selects the platform-plane database when migration and platform URLs differ', () => {
    const migrationUrl = 'postgresql://schema_owner:secret@127.0.0.1:5432/migration_database';
    const platformUrl = 'postgresql://app_platform:secret@127.0.0.1:5432/platform_database';
    expect(subscriptionCatalogReadUrl(platformUrl)).toBe(platformUrl);
    expect(subscriptionCatalogReadUrl(platformUrl)).not.toBe(migrationUrl);
    expect(() => subscriptionCatalogReadUrl(undefined)).toThrow(/PLATFORM_DATABASE_URL is missing/);
  });

  it('matches the canonical catalog on a migrations-only database', async () => {
    await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).resolves.toBeUndefined();
    const snapshot = await catalogSnapshot();
    expect(Number(snapshot.plans)).toBe(PLANS.length);
    expect(Number(snapshot.features)).toBe(PLANS.reduce((total, plan) => total + plan.features.length, 0));
    expect(Number(snapshot.addons)).toBe(ADDONS.length);
  });

  it('is idempotent and never provisions tenant subscriptions or entitlements', async () => {
    const before = await catalogSnapshot();
    await pool.query(await catalogMigrationSql());
    await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).resolves.toBeUndefined();
    const after = await catalogSnapshot();

    expect(after).toEqual(before);
  });

  it('rejects an unexpected active global plan', async () => {
    const id = randomUUID();
    const key = `legacy-plan-${id}`;
    await pool.query(`
      INSERT INTO "SubscriptionPlan" ("id", "key", "name", "description", "tier", "active", "createdAt", "updatedAt")
      VALUES ($1::uuid, $2, 'Legacy plan', 'Counterexample', 99, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `, [id, key]);
    try {
      await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).rejects.toThrow(/active plan keys differ/);
    } finally {
      await pool.query(`DELETE FROM "SubscriptionPlan" WHERE "id" = $1::uuid`, [id]);
    }
  });

  it('rejects an unexpected active global add-on', async () => {
    const id = randomUUID();
    const key = `legacy-addon-${id}`;
    await pool.query(`
      INSERT INTO "SubscriptionAddon" ("id", "key", "name", "description", "active", "createdAt", "updatedAt")
      VALUES ($1::uuid, $2, 'Legacy add-on', 'Counterexample', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `, [id, key]);
    try {
      await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).rejects.toThrow(/active add-on keys differ/);
    } finally {
      await pool.query(`DELETE FROM "SubscriptionAddon" WHERE "id" = $1::uuid`, [id]);
    }
  });

  it('rejects an unexpected feature on a canonical active plan', async () => {
    const id = randomUUID();
    await pool.query(`
      INSERT INTO "SubscriptionPlanFeature" ("id", "planId", "featureKey", "included")
      SELECT $1::uuid, "id", 'invented_active_feature', true
      FROM "SubscriptionPlan" WHERE "key" = 'enterprise'
    `, [id]);
    try {
      await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).rejects.toThrow(/enterprise features differ/);
    } finally {
      await pool.query(`DELETE FROM "SubscriptionPlanFeature" WHERE "id" = $1::uuid`, [id]);
    }
  });

  it('reconciles a dirty legacy catalog without breaking tenant foreign keys or prices', async () => {
    const tenantId = randomUUID();
    const planId = randomUUID();
    const addonId = randomUUID();
    const subscriptionId = randomUUID();
    const tenantAddonId = randomUUID();
    const extraFeatureId = randomUUID();
    const suffix = tenantId.slice(0, 8);
    try {
      await pool.query(`
        INSERT INTO "SubscriptionPlan" ("id", "key", "name", "description", "tier", "monthlyPrice", "active", "createdAt", "updatedAt")
        VALUES ($1::uuid, $2, 'Legacy referenced plan', 'Must be retired, not deleted', 98, 987.65, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `, [planId, `legacy-referenced-plan-${suffix}`]);
      await pool.query(`
        INSERT INTO "SubscriptionAddon" ("id", "key", "name", "description", "active", "createdAt", "updatedAt")
        VALUES ($1::uuid, $2, 'Legacy referenced add-on', 'Must be retired, not deleted', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `, [addonId, `legacy-referenced-addon-${suffix}`]);
      await pool.query(`
        INSERT INTO "Tenant" ("id", "name", "slug", "status", "createdAt", "updatedAt")
        VALUES ($1::uuid, 'Catalog migration tenant', $2, 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `, [tenantId, `catalog-migration-${suffix}`]);
      await pool.query(`
        INSERT INTO "TenantSubscription" ("id", "tenantId", "planId", "status", "startedAt", "createdAt", "updatedAt")
        VALUES ($1::uuid, $2::uuid, $3::uuid, 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `, [subscriptionId, tenantId, planId]);
      await pool.query(`
        INSERT INTO "TenantSubscriptionAddon" ("id", "tenantId", "subscriptionId", "addonId", "active", "quantity", "createdAt", "updatedAt")
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, true, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `, [tenantAddonId, tenantId, subscriptionId, addonId]);
      await pool.query(`
        INSERT INTO "SubscriptionPlanFeature" ("id", "planId", "featureKey", "included")
        SELECT $1::uuid, "id", 'invented_dirty_feature', true FROM "SubscriptionPlan" WHERE "key" = 'enterprise'
      `, [extraFeatureId]);

      await pool.query(await catalogMigrationSql());
      await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).resolves.toBeUndefined();

      const result = await pool.query<{
        plan_active: boolean;
        addon_active: boolean;
        monthly_price: string;
        linked_plan_id: string;
        linked_addon_id: string;
        extra_features: string;
      }>(`
        SELECT
          (SELECT "active" FROM "SubscriptionPlan" WHERE "id" = $1::uuid) AS plan_active,
          (SELECT "active" FROM "SubscriptionAddon" WHERE "id" = $2::uuid) AS addon_active,
          (SELECT "monthlyPrice"::text FROM "SubscriptionPlan" WHERE "id" = $1::uuid) AS monthly_price,
          (SELECT "planId"::text FROM "TenantSubscription" WHERE "id" = $3::uuid) AS linked_plan_id,
          (SELECT "addonId"::text FROM "TenantSubscriptionAddon" WHERE "id" = $4::uuid) AS linked_addon_id,
          (SELECT count(*)::text FROM "SubscriptionPlanFeature" WHERE "id" = $5::uuid) AS extra_features
      `, [planId, addonId, subscriptionId, tenantAddonId, extraFeatureId]);
      expect(result.rows[0]).toEqual({
        plan_active: false,
        addon_active: false,
        monthly_price: '987.65',
        linked_plan_id: planId,
        linked_addon_id: addonId,
        extra_features: '0',
      });
    } finally {
      await pool.query(`DELETE FROM "Tenant" WHERE "id" = $1::uuid`, [tenantId]);
      await pool.query(`DELETE FROM "SubscriptionAddon" WHERE "id" = $1::uuid`, [addonId]);
      await pool.query(`DELETE FROM "SubscriptionPlan" WHERE "id" = $1::uuid`, [planId]);
      await pool.query(`DELETE FROM "SubscriptionPlanFeature" WHERE "id" = $1::uuid`, [extraFeatureId]);
    }
  });
});
