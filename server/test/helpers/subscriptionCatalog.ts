import { Pool } from 'pg';
import { ADDONS, PLANS } from '../../modules/subscriptions/catalog';

type PlanRow = {
  key: string;
  name: string;
  description: string;
  tier: number;
  active: boolean;
  feature_key: string | null;
  included: boolean | null;
  limit_value: number | null;
  note: string | null;
};

type AddonRow = {
  key: string;
  name: string;
  description: string;
  feature_key: string | null;
  active: boolean;
};

function fail(detail: string): never {
  throw new Error(
    `Global subscription catalog is unavailable on the configured catalog database (${detail}). `
    + 'Apply the complete production migration chain to the platform database; test bootstrap will not create tenant entitlements or hide missing release reference data.',
  );
}

/** The catalog must be verified through the same database URL the platform plane uses. */
export function subscriptionCatalogReadUrl(platformDatabaseUrl?: string): string {
  if (!platformDatabaseUrl) fail('PLATFORM_DATABASE_URL is missing');
  return platformDatabaseUrl;
}

/**
 * Verify the migration-owned, platform-global commercial catalog before tests
 * import application clients.  This intentionally does not write anything:
 * a green test run therefore proves that a clean production migration deploy
 * provisions the same required reference data.  Tenant subscriptions and
 * TenantFeatureEntitlement rows remain the responsibility of explicit test
 * scenarios and production provisioning flows.
 */
export async function assertMigrationProvisionedSubscriptionCatalog(connectionString?: string): Promise<void> {
  const pool = new Pool({ connectionString: subscriptionCatalogReadUrl(connectionString), max: 1 });
  try {
    const expectedPlanKeys = PLANS.map(plan => plan.key);
    const expectedAddonKeys = ADDONS.map(addon => addon.key);
    const [planResult, addonResult] = await Promise.all([
      pool.query<PlanRow>(`
        SELECT p."key", p."name", p."description", p."tier", p."active",
               f."featureKey" AS feature_key, f."included", f."limitValue" AS limit_value, f."note"
        FROM "SubscriptionPlan" p
        LEFT JOIN "SubscriptionPlanFeature" f ON f."planId" = p."id"
        WHERE p."active" = true
        ORDER BY p."key", f."featureKey"
      `),
      pool.query<AddonRow>(`
        SELECT "key", "name", "description", "featureKey" AS feature_key, "active"
        FROM "SubscriptionAddon"
        WHERE "active" = true
        ORDER BY "key"
      `),
    ]);

    const actualPlanKeys = [...new Set(planResult.rows.map(row => row.key))];
    if (JSON.stringify(actualPlanKeys) !== JSON.stringify([...expectedPlanKeys].sort())) {
      fail(`active plan keys differ from the canonical catalog: ${actualPlanKeys.join(', ') || 'none'}`);
    }
    const actualAddonKeys = addonResult.rows.map(row => row.key);
    if (JSON.stringify(actualAddonKeys) !== JSON.stringify([...expectedAddonKeys].sort())) {
      fail(`active add-on keys differ from the canonical catalog: ${actualAddonKeys.join(', ') || 'none'}`);
    }

    for (const definition of PLANS) {
      const rows = planResult.rows.filter(row => row.key === definition.key);
      const header = rows[0];
      if (!header) fail(`missing plan ${definition.key}`);
      if (header.name !== definition.name || header.description !== definition.description || header.tier !== definition.tier || !header.active) {
        fail(`plan ${definition.key} metadata differs from the canonical catalog`);
      }
      const actualFeatures = rows
        .filter((row): row is PlanRow & { feature_key: string } => row.feature_key !== null)
        .map(row => ({
          featureKey: row.feature_key,
          included: row.included,
          limitValue: row.limit_value,
          note: row.note,
        }));
      const expectedFeatures = definition.features
        .map(feature => ({
          featureKey: feature.featureKey,
          included: true,
          limitValue: feature.limitValue ?? null,
          note: feature.note ?? null,
        }))
        .sort((left, right) => left.featureKey.localeCompare(right.featureKey));
      if (JSON.stringify(actualFeatures) !== JSON.stringify(expectedFeatures)) {
        fail(`plan ${definition.key} features differ from the canonical catalog`);
      }
    }

    for (const definition of ADDONS) {
      const row = addonResult.rows.find(candidate => candidate.key === definition.key);
      if (!row) fail(`missing add-on ${definition.key}`);
      if (row.name !== definition.name || row.description !== definition.description || row.feature_key !== definition.featureKey || !row.active) {
        fail(`add-on ${definition.key} differs from the canonical catalog`);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Global subscription catalog')) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    fail(`catalog query failed: ${detail}`);
  } finally {
    await pool.end();
  }
}
