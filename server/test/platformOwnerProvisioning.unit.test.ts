import { describe, expect, it } from 'vitest';
import {
  assertPlatformOwnerProvisioningAcknowledged,
  assertPlatformOwnerProvisioningSafe,
  canonicalPlatformOwnerEmail,
  PLATFORM_OWNER_PROVISION_ACK,
} from '../lib/platformOwnerProvisioning';

const valid = {
  args: [`--ack=${PLATFORM_OWNER_PROVISION_ACK}`],
  nodeEnv: 'production',
  e2eTestMode: false,
  legacyTokenEnabled: false,
  platformDatabaseUrl: 'postgresql://app_platform:secret@db.internal/carecommand',
  email: 'owner@example.test',
  name: 'Initial Owner',
  password: 'not-logged-or-persisted',
};

describe('initial platform owner command guard', () => {
  it('requires the exact acknowledgement before any database import', () => {
    expect(() => assertPlatformOwnerProvisioningAcknowledged([])).toThrow('without --ack');
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, args: [] })).toThrow('without --ack');
    expect(() => assertPlatformOwnerProvisioningSafe(valid)).not.toThrow();
  });

  it('fails closed for unsafe production bootstrap posture', () => {
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, platformDatabaseUrl: undefined })).toThrow('dedicated PLATFORM_DATABASE_URL');
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, legacyTokenEnabled: true })).toThrow('Disable PLATFORM_LEGACY_TOKEN_ENABLED');
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, e2eTestMode: true })).toThrow('forbidden in E2E test mode');
  });

  it('requires all secret-manager supplied identity fields', () => {
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, password: undefined })).toThrow('must all be set');
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, email: '   ' })).toThrow('must all be set');
  });

  it('canonicalizes a valid email and rejects malformed values before database code is loaded', () => {
    expect(canonicalPlatformOwnerEmail('  Initial.Owner@Example.TEST  ')).toBe('initial.owner@example.test');
    for (const invalid of ['owner', 'owner@', '@example.test', 'owner @example.test', 'owner@example']) {
      expect(() => canonicalPlatformOwnerEmail(invalid)).toThrow('syntactically valid email');
    }
    expect(() => assertPlatformOwnerProvisioningSafe({ ...valid, email: 'not-an-email' })).toThrow('syntactically valid email');
  });
});
