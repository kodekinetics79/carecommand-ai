import 'dotenv/config';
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
      (SELECT count(*)::text FROM "TenantSubscription") AS tenant_subscriptions,
      (SELECT count(*)::text FROM "TenantFeatureEntitlement") AS tenant_entitlements
  `, [PLANS.map(plan => plan.key), ADDONS.map(addon => addon.key)]);
  return result.rows[0]!;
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
    const sql = await readFile(new URL(
      '../../prisma/migrations/20260731050000_global_subscription_reference_catalog/migration.sql',
      import.meta.url,
    ), 'utf8');
    await pool.query(sql);
    await expect(assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL)).resolves.toBeUndefined();
    const after = await catalogSnapshot();

    expect(after).toEqual(before);
  });
});
