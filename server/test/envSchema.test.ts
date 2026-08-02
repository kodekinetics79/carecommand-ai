import 'dotenv/config';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { envSchema, isIngressProxyConfigurationReady } from '../config/env';

// PORTAL_TOKEN_OUTBOX_PATH writes RAW patient magic-login tokens to disk (E2E
// delivery sink). In production that is a PHI/credential leak, so env parsing
// must fail closed at boot — unless the Playwright harness explicitly opts in
// with E2E_TEST_MODE=true (it serves the built app under NODE_ENV=production).
// Schema is exercised in isolation: envSchema.parse() is exactly what boot runs.

const base = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  JWT_SECRET: 'x'.repeat(32),
  JWT_REFRESH_SECRET: 'y'.repeat(32),
};
const providerProbeUrl = 'postgresql://app_provider_probe:secret@db.carecommand.example.com:5432/db?sslmode=verify-full';

const productionProfile = {
  ...base,
  NODE_ENV: 'production' as const,
  DATABASE_URL: 'postgresql://tenant_runtime:pass@db.carecommand.example.com:5432/db?sslmode=verify-full',
  PLATFORM_DATABASE_URL: 'postgresql://app_platform:pass@db.carecommand.example.com:5432/db?sslmode=verify-full',
  PROVIDER_PROBE_DATABASE_URL: providerProbeUrl,
  PUBLIC_API_URL: 'https://api.pilot.carecommand.example.com',
  CORS_ORIGINS: 'https://pilot.carecommand.example.com',
  COOKIE_SAMESITE: 'none' as const,
  METRICS_TOKEN: 'metrics-test-token',
  RECEPTIONIST_BOOKING_TOKEN_SECRET: 'booking-token-test-secret-00000001',
  RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: 'v1.MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
  INVENTORY_IDEMPOTENCY_KEYRING: 'v1:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
  INVENTORY_IDEMPOTENCY_ACTIVE_VERSION: 'v1',
  INTEGRATION_FINGERPRINT_SECRET: 'v1:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
  WORKER_DATABASE_URL: 'postgresql://review_worker:pass@db.carecommand.example.com:5432/db?sslmode=verify-full',
  WEBHOOK_DATABASE_URL: 'postgresql://review_webhook:pass@db.carecommand.example.com:5432/db?sslmode=verify-full',
};

describe('env schema — copied local quickstart', () => {
  it('parses .env.example as an executable development config with a separate platform principal', () => {
    const example = parse(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));
    const result = envSchema.safeParse(example);
    expect(result.success, result.success ? undefined : result.error.message).toBe(true);
    if (!result.success) return;

    const runtime = new URL(result.data.DATABASE_URL);
    const migration = new URL(result.data.DATABASE_MIGRATION_URL!);
    const platform = new URL(result.data.PLATFORM_DATABASE_URL!);
    expect(runtime.hostname).toBe('localhost');
    expect(runtime.pathname).toBe('/carecommand_synthetic_local');
    expect(migration.pathname).toBe(runtime.pathname);
    expect(platform.pathname).toBe(runtime.pathname);
    expect(runtime.username).toBe('carecommand');
    expect(platform.username).toBe('app_platform');
    expect(platform.username).not.toBe(runtime.username);
    expect(result.data.NODE_ENV).toBe('development');
    expect(result.data.DEPLOYMENT_PROFILE).toBe('demo');
  });
});

describe('env schema — disposable role assumption', () => {
  const disposable = 'carecommand_rls_behavior_env_schema';
  const owner = `postgresql://owner:secret@127.0.0.1:5432/${disposable}`;

  it('accepts owner-authenticated SET ROLE URLs only for a coherent non-production disposable scope', () => {
    const result = envSchema.safeParse({
      ...base,
      NODE_ENV: 'test',
      DATABASE_URL: `${owner}?options=-c+role%3Dapp_rls`,
      DATABASE_MIGRATION_URL: owner,
      PLATFORM_DATABASE_URL: `${owner}?options=-c+role%3Dapp_platform`,
      RLS_DISPOSABLE_DB: disposable,
      CONFIRM_SYNTHETIC_DATABASE: disposable,
    });
    expect(result.success, result.success ? undefined : result.error.message).toBe(true);
  });

  it('rejects the same principal in production or without a coherent disposable scope', () => {
    for (const overrides of [
      { NODE_ENV: 'production', RLS_DISPOSABLE_DB: disposable, CONFIRM_SYNTHETIC_DATABASE: disposable },
      { NODE_ENV: 'test', RLS_DISPOSABLE_DB: disposable, CONFIRM_SYNTHETIC_DATABASE: 'another_database' },
      { NODE_ENV: 'test', RLS_DISPOSABLE_DB: disposable, CONFIRM_SYNTHETIC_DATABASE: disposable, DATABASE_MIGRATION_URL: undefined },
    ]) {
      expect(envSchema.safeParse({
        ...productionProfile,
        DATABASE_URL: `${owner}?options=-c+role%3Dapp_rls`,
        DATABASE_MIGRATION_URL: owner,
        PLATFORM_DATABASE_URL: `${owner}?options=-c+role%3Dapp_platform`,
        ...overrides,
      }).success).toBe(false);
    }
  });
});

describe('env schema — provider probe principal', () => {
  it('accepts only a distinct direct app_provider_probe login and rejects owner/role-assumption shortcuts', () => {
    expect(envSchema.safeParse({ ...base, PROVIDER_PROBE_DATABASE_URL: 'postgresql://app_provider_probe:secret@localhost:5432/db' }).success).toBe(true);
    for (const providerUrl of [
      'postgresql://owner:secret@localhost:5432/db?options=-c+role%3Dapp_provider_probe',
      'postgresql://app_provider_probe:secret@localhost:5432/db?options=-c+role%3Dapp_provider_probe',
      'postgresql://user:secret@localhost:5432/db',
      'postgresql://app_provider_probe:secret@other.example.com:5432/db',
    ]) expect(envSchema.safeParse({ ...base, PROVIDER_PROBE_DATABASE_URL: providerUrl }).success).toBe(false);
  });

  it('requires the Stripe probe credential only for API processes, keeping workers least-privileged', () => {
    const stripeProfile = {
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot' as const,
      PAYMENT_PROVIDER: 'stripe' as const,
      INSURANCE_PROVIDER: 'mock' as const,
      AI_PROVIDER: 'mock' as const,
      ALLOWED_MOCK_INTEGRATIONS: 'insurance,ai',
      STRIPE_SECRET_KEY: 'sk_test_profile',
      STRIPE_WEBHOOK_SECRET: 'whsec_profile',
      STRIPE_SUCCESS_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=success',
      STRIPE_CANCEL_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=cancel',
    };
    const api = envSchema.safeParse({
      ...stripeProfile,
      SERVICE_KIND: 'api',
      WORKER_DATABASE_URL: undefined,
      PROVIDER_PROBE_DATABASE_URL: undefined,
    });
    expect(api.success).toBe(false);
    if (!api.success) expect(api.error.issues.some(issue => issue.path.includes('PROVIDER_PROBE_DATABASE_URL'))).toBe(true);
    expect(envSchema.safeParse({
      ...stripeProfile,
      SERVICE_KIND: 'worker',
      WEBHOOK_DATABASE_URL: undefined,
      PROVIDER_PROBE_DATABASE_URL: undefined,
      RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: undefined,
    }).success).toBe(true);
    const leaked = envSchema.safeParse({
      ...stripeProfile,
      SERVICE_KIND: 'worker',
      WEBHOOK_DATABASE_URL: undefined,
      PROVIDER_PROBE_DATABASE_URL: providerProbeUrl,
    });
    expect(leaked.success).toBe(false);
    if (!leaked.success) expect(leaked.error.issues.some(issue => issue.path.includes('PROVIDER_PROBE_DATABASE_URL'))).toBe(true);
    expect(envSchema.safeParse({
      ...stripeProfile,
      SERVICE_KIND: 'api',
      WORKER_DATABASE_URL: undefined,
      PROVIDER_PROBE_DATABASE_URL: providerProbeUrl,
    }).success).toBe(true);
  });

  it('rejects the retired process-role switch instead of silently stripping it', () => {
    const result = envSchema.safeParse({
      ...base,
      SERVICE_KIND: 'api',
      CARECOMMAND_PROCESS_ROLE: 'worker',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.find(issue => issue.path.includes('CARECOMMAND_PROCESS_ROLE'))?.message)
        .toContain('set SERVICE_KIND');
    }
  });
});

describe('Render pilot Blueprint environment contract', () => {
  it('shares versioned HMAC material while scoping the direct probe credential to the API', () => {
    const blueprint = readFileSync(new URL('../../render.pilot.yaml', import.meta.url), 'utf8');
    const workerStart = blueprint.indexOf('name: carecommand-pilot-worker');
    const sharedStart = blueprint.indexOf('envVarGroups:');
    const api = blueprint.slice(0, workerStart);
    const worker = blueprint.slice(workerStart, sharedStart);
    const shared = blueprint.slice(sharedStart);
    expect(api).toContain('key: SERVICE_KIND\n        value: api');
    expect(api).toContain('key: PROVIDER_PROBE_DATABASE_URL');
    expect(api).toContain('key: WEBHOOK_DATABASE_URL');
    expect(api).toContain('key: RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY');
    expect(worker).toContain('key: SERVICE_KIND\n        value: worker');
    expect(worker).toContain('key: WORKER_DATABASE_URL');
    expect(worker).not.toContain('key: PROVIDER_PROBE_DATABASE_URL');
    expect(worker).not.toContain('key: RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY');
    expect(shared).toContain('key: INVENTORY_IDEMPOTENCY_KEYRING\n        generateValue: true');
    expect(shared).toContain('key: INVENTORY_IDEMPOTENCY_ACTIVE_VERSION\n        value: v1');
    expect(shared).toContain('key: INTEGRATION_FINGERPRINT_SECRET\n        generateValue: true');
  });

  it('normalizes generated shared roots deterministically into distinct versioned secrets', () => {
    const generatedRoot = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_';
    const parsed = envSchema.parse({
      ...base,
      INVENTORY_IDEMPOTENCY_KEYRING: generatedRoot,
      INVENTORY_IDEMPOTENCY_ACTIVE_VERSION: 'v1',
      INTEGRATION_FINGERPRINT_SECRET: generatedRoot,
    });
    expect(parsed.INVENTORY_IDEMPOTENCY_KEYRING).toMatch(/^v1:[A-Za-z0-9_-]{43}$/);
    expect(parsed.INTEGRATION_FINGERPRINT_SECRET).toMatch(/^v1:[A-Za-z0-9_-]{43}$/);
    expect(parsed.INVENTORY_IDEMPOTENCY_KEYRING).not.toBe(parsed.INTEGRATION_FINGERPRINT_SECRET);
    expect(envSchema.parse({
      ...base,
      INVENTORY_IDEMPOTENCY_KEYRING: generatedRoot,
      INVENTORY_IDEMPOTENCY_ACTIVE_VERSION: 'v1',
      INTEGRATION_FINGERPRINT_SECRET: generatedRoot,
    })).toMatchObject({
      INVENTORY_IDEMPOTENCY_KEYRING: parsed.INVENTORY_IDEMPOTENCY_KEYRING,
      INTEGRATION_FINGERPRINT_SECRET: parsed.INTEGRATION_FINGERPRINT_SECRET,
    });
    const destination = envSchema.parse({
      ...base,
      RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: generatedRoot,
    }).RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY;
    expect(destination).toMatch(/^v1\.[A-Za-z0-9_-]{43}$/);
    expect(envSchema.parse({
      ...base,
      RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: generatedRoot,
    }).RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY).toBe(destination);
    expect(destination).not.toContain(generatedRoot);
  });
});

describe('env schema — ingress proxy posture', () => {
  it('keeps direct-origin mode safe by default and marks unconfigured trusted-proxy mode not ready', () => {
    const direct = envSchema.parse(base);
    expect(direct.INGRESS_MODE).toBe('direct');
    expect(isIngressProxyConfigurationReady(direct)).toBe(true);
    const proxied = envSchema.parse({ ...base, INGRESS_MODE: 'trusted_proxy' });
    expect(isIngressProxyConfigurationReady(proxied)).toBe(false);
    expect(isIngressProxyConfigurationReady({ INGRESS_MODE: 'trusted_proxy', TRUSTED_PROXY_CIDRS: '10.0.0.0/8, 192.0.2.4' })).toBe(true);
  });
});

describe('env schema — PORTAL_TOKEN_OUTBOX_PATH production guard', () => {
  it('rejects production + outbox path without the E2E escape hatch (boot fails closed)', () => {
    const res = envSchema.safeParse({ ...base, NODE_ENV: 'production', PORTAL_TOKEN_OUTBOX_PATH: '.playwright/portal-outbox.jsonl' });
    expect(res.success).toBe(false);
    if (!res.success) {
      const issue = res.error.issues.find(i => i.path.includes('PORTAL_TOKEN_OUTBOX_PATH'));
      expect(issue?.message).toContain('must not be set when NODE_ENV=production');
    }
  });

  it('accepts production + outbox path when E2E_TEST_MODE=true (Playwright harness)', () => {
    const res = envSchema.safeParse({ ...base, NODE_ENV: 'production', PORTAL_TOKEN_OUTBOX_PATH: '.playwright/portal-outbox.jsonl', E2E_TEST_MODE: 'true' });
    expect(res.success).toBe(true);
  });

  it('E2E_TEST_MODE follows booleanString semantics — the string "false" does NOT unlock the outbox', () => {
    // z.coerce.boolean would turn "false" into true; booleanString must not.
    const res = envSchema.safeParse({ ...base, NODE_ENV: 'production', PORTAL_TOKEN_OUTBOX_PATH: '/tmp/outbox.jsonl', E2E_TEST_MODE: 'false' });
    expect(res.success).toBe(false);
  });

  it('accepts the outbox path outside production without any flag (dev/test sink)', () => {
    expect(envSchema.safeParse({ ...base, NODE_ENV: 'development', PORTAL_TOKEN_OUTBOX_PATH: '/tmp/outbox.jsonl' }).success).toBe(true);
    expect(envSchema.safeParse({ ...base, NODE_ENV: 'test', PORTAL_TOKEN_OUTBOX_PATH: '/tmp/outbox.jsonl' }).success).toBe(true);
  });

  it('production without the outbox path parses fine (no flag needed)', () => {
    expect(envSchema.safeParse({
      ...base,
      NODE_ENV: 'production',
      RECEPTIONIST_BOOKING_TOKEN_SECRET: 'booking-token-test-secret-00000001',
      PROVIDER_PROBE_DATABASE_URL: 'postgresql://app_provider_probe:secret@localhost:5432/db',
    }).success).toBe(true);
  });
});

// Deployment-profile integration gate (docs/INTEGRATION_MODE_REGISTER.md).
// Providers default to mock, so a bare env under 'pilot'/'enterprise' MUST
// fail boot: an enterprise-validation environment can never silently run on
// mocks. The gate keys on DEPLOYMENT_PROFILE, never NODE_ENV — the E2E harness
// runs NODE_ENV=production under the default 'demo' profile.

describe('env schema — DEPLOYMENT_PROFILE integration-mode gate', () => {
  it('requires only the purpose-specific delivery credential for split API and worker services', () => {
    expect(envSchema.safeParse({
      ...productionProfile, SERVICE_KIND: 'api', WORKER_DATABASE_URL: undefined,
      DEPLOYMENT_PROFILE: 'pilot', ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    }).success).toBe(true);
    expect(envSchema.safeParse({
      ...productionProfile, SERVICE_KIND: 'worker', WEBHOOK_DATABASE_URL: undefined,
      PROVIDER_PROBE_DATABASE_URL: undefined,
      DEPLOYMENT_PROFILE: 'pilot', ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    }).success).toBe(true);
    expect(envSchema.safeParse({
      ...productionProfile, SERVICE_KIND: 'api', WORKER_DATABASE_URL: undefined, WEBHOOK_DATABASE_URL: undefined,
      DEPLOYMENT_PROFILE: 'pilot', ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    }).success).toBe(false);
  });
  it('rejects remote worker/webhook credentials without certificate-verifying TLS', () => {
    const result = envSchema.safeParse({
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
      WORKER_DATABASE_URL: 'postgresql://review_worker:pass@db.carecommand.example.com:5432/db?sslmode=require',
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some(issue => issue.path.includes('WORKER_DATABASE_URL')
      && issue.message.includes('sslmode=verify-full'))).toBe(true);
  });
  it.each([
    ['scheme', 'https://review_worker:pass@db.carecommand.example.com:5432/db?sslmode=verify-full', 'postgres or postgresql'],
    ['host', 'postgresql://review_worker:pass@other.carecommand.example.com:5432/db?sslmode=verify-full', 'exact DATABASE_URL'],
    ['port', 'postgresql://review_worker:pass@db.carecommand.example.com:6543/db?sslmode=verify-full', 'exact DATABASE_URL'],
    ['database', 'postgresql://review_worker:pass@db.carecommand.example.com:5432/other?sslmode=verify-full', 'exact DATABASE_URL'],
    ['unsafe target override', 'postgresql://review_worker:pass@db.carecommand.example.com:5432/db?sslmode=verify-full&host=other', 'unsupported connection parameter'],
  ])('rejects dedicated database URL %s mismatch', (_label, url, message) => {
    const result = envSchema.safeParse({
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
      WORKER_DATABASE_URL: url,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some(issue => issue.path.includes('WORKER_DATABASE_URL')
      && issue.message.includes(message))).toBe(true);
  });
  it('demo profile boots with mock providers; real production requires its booking-token key while E2E retains its explicit exception', () => {
    expect(envSchema.safeParse({ ...base }).success).toBe(true);
    const missing = envSchema.safeParse({ ...base, NODE_ENV: 'production', DEPLOYMENT_PROFILE: 'demo' });
    expect(missing.success).toBe(false);
    if (!missing.success) expect(missing.error.issues.some(issue => issue.path.includes('RECEPTIONIST_BOOKING_TOKEN_SECRET'))).toBe(true);
    expect(envSchema.safeParse({ ...base, NODE_ENV: 'production', DEPLOYMENT_PROFILE: 'demo', E2E_TEST_MODE: 'true' }).success).toBe(true);
    expect(envSchema.safeParse({
      ...base, NODE_ENV: 'production', DEPLOYMENT_PROFILE: 'demo',
      RECEPTIONIST_BOOKING_TOKEN_SECRET: 'booking-token-test-secret-00000001',
      PROVIDER_PROBE_DATABASE_URL: 'postgresql://app_provider_probe:secret@localhost:5432/db',
    }).success).toBe(true);
  });

  it('requires independent receptionist booking HMAC material in production, pilot, and enterprise', () => {
    const shared = 'shared-cryptographic-root-00000001';
    const roots = [
      'JWT_SECRET',
      'JWT_REFRESH_SECRET',
      'JOB_ENVELOPE_SECRET',
      'AUTH_ENCRYPTION_KEY',
      'CAMPAIGN_WEBHOOK_SECRET',
      'STRIPE_WEBHOOK_SECRET',
      'RETELL_API_KEY',
      'TWILIO_AUTH_TOKEN',
      'META_APP_SECRET',
    ] as const;
    for (const profile of ['pilot', 'enterprise'] as const) {
      for (const root of roots) {
        const result = envSchema.safeParse({
          ...productionProfile,
          DEPLOYMENT_PROFILE: profile,
          ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
          RECEPTIONIST_BOOKING_TOKEN_SECRET: shared,
          [root]: shared,
        });
        expect(result.success, `${profile}:${root}`).toBe(false);
        if (!result.success) {
          const issue = result.error.issues.find(candidate => candidate.path.includes('RECEPTIONIST_BOOKING_TOKEN_SECRET'));
          expect(issue?.message, `${profile}:${root}`).toContain(root);
          expect(issue?.message, `${profile}:${root}`).not.toContain(shared);
        }
      }
    }

    const productionDemo = envSchema.safeParse({
      ...base,
      NODE_ENV: 'production',
      DEPLOYMENT_PROFILE: 'demo',
      E2E_TEST_MODE: 'true',
      RECEPTIONIST_BOOKING_TOKEN_SECRET: base.JWT_SECRET,
    });
    expect(productionDemo.success).toBe(false);
    if (!productionDemo.success) {
      expect(productionDemo.error.issues.find(issue => issue.path.includes('RECEPTIONIST_BOOKING_TOKEN_SECRET'))?.message)
        .toContain('JWT_SECRET');
    }

    // Development demo retains the domain-separated JWT refresh fallback only
    // when no dedicated booking-token key is configured.
    expect(envSchema.safeParse({ ...base, NODE_ENV: 'development', DEPLOYMENT_PROFILE: 'demo' }).success).toBe(true);
    expect(envSchema.safeParse({
      ...base,
      NODE_ENV: 'development',
      DEPLOYMENT_PROFILE: 'demo',
      RECEPTIONIST_BOOKING_TOKEN_SECRET: 'independent-development-booking-key-01',
    }).success).toBe(true);
  });

  it('pilot + mock payments without acknowledgement → boot fails naming integration, profile, and fix', () => {
    const res = envSchema.safeParse({ ...productionProfile, DEPLOYMENT_PROFILE: 'pilot' });
    expect(res.success).toBe(false);
    if (!res.success) {
      const issue = res.error.issues.find(i => i.path.includes('PAYMENT_PROVIDER'));
      expect(issue?.message).toContain('payments');
      expect(issue?.message).toContain('DEPLOYMENT_PROFILE=pilot');
      expect(issue?.message).toContain('ALLOWED_MOCK_INTEGRATIONS');
    }
  });

  it('pilot flags EVERY unacknowledged mock (payments, insurance, ai each named)', () => {
    const res = envSchema.safeParse({ ...productionProfile, DEPLOYMENT_PROFILE: 'pilot' });
    expect(res.success).toBe(false);
    if (!res.success) {
      const paths = res.error.issues.map(i => i.path[0]);
      expect(paths).toContain('PAYMENT_PROVIDER');
      expect(paths).toContain('INSURANCE_PROVIDER');
      expect(paths).toContain('AI_PROVIDER');
    }
  });

  it('pilot + mocks accepted when each is explicitly acknowledged (trim + case-insensitive tokens)', () => {
    expect(envSchema.safeParse({
      ...productionProfile, DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    }).success).toBe(true);
    expect(envSchema.safeParse({
      ...productionProfile, DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: ' Payments , INSURANCE , ai ',
    }).success).toBe(true);
  });

  it('pilot acknowledgement is per-integration — acking ai/insurance does not cover payments', () => {
    const res = envSchema.safeParse({
      ...productionProfile, DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: 'ai,insurance',
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues.some(i => i.path.includes('PAYMENT_PROVIDER'))).toBe(true);
      expect(res.error.issues.some(i => i.path.includes('AI_PROVIDER'))).toBe(false);
      expect(res.error.issues.some(i => i.path.includes('INSURANCE_PROVIDER'))).toBe(false);
    }
  });

  it('pilot with real providers boots without any acknowledgement', () => {
    expect(envSchema.safeParse({
      ...productionProfile, DEPLOYMENT_PROFILE: 'pilot',
      PAYMENT_PROVIDER: 'stripe', INSURANCE_PROVIDER: 'stedi', AI_PROVIDER: 'claude',
      STRIPE_SECRET_KEY: 'sk_test_profile', STRIPE_WEBHOOK_SECRET: 'whsec_profile',
      STRIPE_SUCCESS_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=success',
      STRIPE_CANCEL_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=cancel',
      CLAUDE_API_KEY: 'claude-test-key',
      PROVIDER_PROBE_DATABASE_URL: providerProbeUrl,
    }).success).toBe(true);
  });

  it('enterprise + mock payments is rejected EVEN WITH acknowledgement (money path)', () => {
    const res = envSchema.safeParse({
      ...productionProfile, DEPLOYMENT_PROFILE: 'enterprise',
      ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      const issue = res.error.issues.find(i => i.path.includes('PAYMENT_PROVIDER'));
      expect(issue?.message).toContain('enterprise');
      expect(issue?.message).toContain('mock payments');
    }
  });

  it('enterprise boots with real payments + acknowledged mock ai/insurance', () => {
    expect(envSchema.safeParse({
      ...productionProfile, DEPLOYMENT_PROFILE: 'enterprise',
      PAYMENT_PROVIDER: 'stripe',
      STRIPE_SECRET_KEY: 'sk_test_profile', STRIPE_WEBHOOK_SECRET: 'whsec_profile',
      STRIPE_SUCCESS_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=success',
      STRIPE_CANCEL_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=cancel',
      ALLOWED_MOCK_INTEGRATIONS: 'insurance,ai',
      PROVIDER_PROBE_DATABASE_URL: providerProbeUrl,
    }).success).toBe(true);
  });

  it('unknown acknowledgement tokens fail boot in every profile (a typo must not silently ack nothing)', () => {
    const res = envSchema.safeParse({ ...base, ALLOWED_MOCK_INTEGRATIONS: 'payment' }); // typo: "payment"
    expect(res.success).toBe(false);
    if (!res.success) {
      const issue = res.error.issues.find(i => i.path.includes('ALLOWED_MOCK_INTEGRATIONS'));
      expect(issue?.message).toContain('unknown integration "payment"');
    }
  });

  it('pilot fails closed when its operational posture is development, loopback, unmonitored, or missing the platform plane', () => {
    const res = envSchema.safeParse({
      ...base,
      DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      const paths = res.error.issues.map(issue => issue.path[0]);
      expect(paths).toContain('NODE_ENV');
      expect(paths).toContain('PLATFORM_DATABASE_URL');
      expect(paths).toContain('PUBLIC_API_URL');
      expect(paths).toContain('CORS_ORIGINS');
      expect(paths).toContain('METRICS_TOKEN');
      expect(paths).toContain('COOKIE_SAMESITE');
    }
  });

  it('pilot accepts an explicitly acknowledged synthetic provider posture only when operational controls are present', () => {
    expect(envSchema.safeParse({
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot',
      ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
    }).success).toBe(true);
  });

  it('selected live providers fail boot when their required credentials or public redirect URLs are absent', () => {
    const res = envSchema.safeParse({
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot',
      PAYMENT_PROVIDER: 'stripe',
      INSURANCE_PROVIDER: 'stedi',
      AI_PROVIDER: 'openai',
      PROVIDER_PROBE_DATABASE_URL: undefined,
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      const paths = res.error.issues.map(issue => issue.path[0]);
      expect(paths).toContain('STRIPE_SECRET_KEY');
      expect(paths).toContain('STRIPE_WEBHOOK_SECRET');
      expect(paths).toContain('STRIPE_SUCCESS_URL');
      expect(paths).toContain('STRIPE_CANCEL_URL');
      expect(paths).toContain('PROVIDER_PROBE_DATABASE_URL');
      expect(paths).toContain('OPENAI_API_KEY');
    }
  });

  it('rejects disguised loopback, private IP, credentials, paths, queries, and reserved development domains', () => {
    const invalidPairs = [
      { PUBLIC_API_URL: 'https://localhost.' },
      { PUBLIC_API_URL: 'https://service.localhost' },
      { PUBLIC_API_URL: 'https://10.0.0.1' },
      { PUBLIC_API_URL: 'https://user:pass@api.carecommand.example.com' },
      { CORS_ORIGINS: 'https://10.0.0.1/path' },
      { CORS_ORIGINS: 'https://pilot.carecommand.example.com/path' },
      { CORS_ORIGINS: 'https://pilot.example.test' },
      { CORS_ORIGINS: 'https://pilot.carecommand.example.com?tenant=x' },
    ];
    for (const invalid of invalidPairs) {
      const res = envSchema.safeParse({
        ...productionProfile,
        DEPLOYMENT_PROFILE: 'pilot',
        ALLOWED_MOCK_INTEGRATIONS: 'payments,insurance,ai',
        ...invalid,
      });
      expect(res.success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it('allows public HTTPS Stripe redirect paths and query state but rejects private redirect hosts', () => {
    const valid = envSchema.safeParse({
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot',
      PAYMENT_PROVIDER: 'stripe',
      INSURANCE_PROVIDER: 'mock',
      AI_PROVIDER: 'mock',
      ALLOWED_MOCK_INTEGRATIONS: 'insurance,ai',
      STRIPE_SECRET_KEY: 'sk_test_profile',
      STRIPE_WEBHOOK_SECRET: 'whsec_profile',
      STRIPE_SUCCESS_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=success',
      STRIPE_CANCEL_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=cancel',
      PROVIDER_PROBE_DATABASE_URL: providerProbeUrl,
    });
    expect(valid.success).toBe(true);

    const invalid = envSchema.safeParse({
      ...productionProfile,
      DEPLOYMENT_PROFILE: 'pilot',
      PAYMENT_PROVIDER: 'stripe',
      INSURANCE_PROVIDER: 'mock',
      AI_PROVIDER: 'mock',
      ALLOWED_MOCK_INTEGRATIONS: 'insurance,ai',
      STRIPE_SECRET_KEY: 'sk_test_profile',
      STRIPE_WEBHOOK_SECRET: 'whsec_profile',
      STRIPE_SUCCESS_URL: 'https://127.0.0.1/revenue-protection?payment=success',
      STRIPE_CANCEL_URL: 'https://pilot.carecommand.example.com/revenue-protection?payment=cancel',
    });
    expect(invalid.success).toBe(false);
  });
});
