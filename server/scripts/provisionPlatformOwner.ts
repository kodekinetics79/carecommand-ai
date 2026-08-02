import 'dotenv/config';
import {
  assertPlatformOwnerProvisioningAcknowledged,
  assertPlatformOwnerProvisioningSafe,
} from '../lib/platformOwnerProvisioning';

async function main() {
  const args = process.argv.slice(2);
  assertPlatformOwnerProvisioningAcknowledged(args);
  const { env } = await import('../config/env');
  assertPlatformOwnerProvisioningSafe({
    args,
    nodeEnv: env.NODE_ENV,
    e2eTestMode: env.E2E_TEST_MODE,
    legacyTokenEnabled: env.PLATFORM_LEGACY_TOKEN_ENABLED,
    platformDatabaseUrl: env.PLATFORM_DATABASE_URL,
    email: env.PLATFORM_OWNER_EMAIL,
    name: env.PLATFORM_OWNER_NAME,
    password: env.PLATFORM_OWNER_PASSWORD,
  });
  const [{ ensurePlatformOwnerSeed }, { platformDb }] = await Promise.all([
    import('../lib/platformAuth'),
    import('../lib/platformDb'),
  ]);
  try {
    const result = await ensurePlatformOwnerSeed();
    if (!['created', 'already_exists'].includes(result.reason)) {
      throw new Error(`Platform owner provisioning refused: ${result.reason}.`);
    }
    process.stdout.write(`${JSON.stringify({ command: 'platform:owner:provision', ...result })}\n`);
  } finally {
    await platformDb.$disconnect();
  }
}

await main();
