import { z } from 'zod';

export const PLATFORM_OWNER_PROVISION_ACK = 'CREATE_INITIAL_PLATFORM_OWNER';

const platformOwnerEmailSchema = z.string().trim().toLowerCase().max(320).pipe(z.string().email());

export function canonicalPlatformOwnerEmail(value: string | undefined): string {
  const parsed = platformOwnerEmailSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('PLATFORM_OWNER_EMAIL must be a syntactically valid email address.');
  }
  return parsed.data;
}

export function assertPlatformOwnerProvisioningAcknowledged(args: string[]) {
  if (!args.includes(`--ack=${PLATFORM_OWNER_PROVISION_ACK}`)) {
    throw new Error(`Refusing platform-owner provisioning without --ack=${PLATFORM_OWNER_PROVISION_ACK}`);
  }
}

export function assertPlatformOwnerProvisioningSafe(input: {
  args: string[];
  nodeEnv: string;
  e2eTestMode: boolean;
  legacyTokenEnabled: boolean;
  platformDatabaseUrl?: string;
  email?: string;
  name?: string;
  password?: string;
}): { canonicalEmail: string; canonicalName: string } {
  assertPlatformOwnerProvisioningAcknowledged(input.args);
  if (input.e2eTestMode) throw new Error('Platform-owner provisioning is forbidden in E2E test mode.');
  if (!input.email?.trim() || !input.name?.trim() || !input.password) {
    throw new Error('PLATFORM_OWNER_EMAIL, PLATFORM_OWNER_NAME, and PLATFORM_OWNER_PASSWORD must all be set.');
  }
  const canonicalEmail = canonicalPlatformOwnerEmail(input.email);
  if (input.nodeEnv === 'production' && !input.platformDatabaseUrl) {
    throw new Error('Production provisioning requires the dedicated PLATFORM_DATABASE_URL principal.');
  }
  if (input.nodeEnv === 'production' && input.legacyTokenEnabled) {
    throw new Error('Disable PLATFORM_LEGACY_TOKEN_ENABLED before provisioning a production owner.');
  }
  return { canonicalEmail, canonicalName: input.name.trim() };
}
