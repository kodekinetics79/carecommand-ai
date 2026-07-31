import { fixtureDb as db } from '../../server/test/helpers/fixtureDb';
import { PLANS } from '../../server/modules/subscriptions/catalog';
import { assertMigrationProvisionedSubscriptionCatalog } from '../../server/test/helpers/subscriptionCatalog';

/**
 * Browser tests start from migrations alone. Verify that the production
 * migration chain provisioned the canonical global catalog, then create only
 * the tenant-specific subscription required by the scenario elsewhere. This
 * fixture must never hide a missing release migration by manufacturing plans.
 */
export async function ensureE2eSubscriptionPlan(key = 'enterprise') {
  const definition = PLANS.find(plan => plan.key === key);
  if (!definition) throw new Error(`Unknown subscription plan fixture: ${key}`);
  await assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL);
  return db.subscriptionPlan.findUniqueOrThrow({ where: { key: definition.key } });
}
