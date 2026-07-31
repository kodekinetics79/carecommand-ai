import 'dotenv/config';

import { ensurePlatformTestDatabaseUrl } from './helpers/platformTestDatabase';
import { assertMigrationProvisionedSubscriptionCatalog } from './helpers/subscriptionCatalog';

process.env.PLATFORM_DATABASE_URL = await ensurePlatformTestDatabaseUrl();
await assertMigrationProvisionedSubscriptionCatalog(process.env.PLATFORM_DATABASE_URL);
