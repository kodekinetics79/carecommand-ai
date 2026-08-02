import { z } from 'zod';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { booleanString } from '../lib/booleanString';
import { parseInventoryKeyring } from '../lib/inventoryIdempotency';
import { parseIntegrationFingerprintKey } from '../lib/integrationReadiness';
import {
  normalizeReceptionistDestinationEvidenceKey,
  parseReceptionistDestinationEvidenceKey,
} from '../lib/receptionist/destinationEvidenceKey';

// Security-sensitive subprocesses receive a deliberately small environment.
// A dynamic import is required here: a static side-effect import would hydrate
// provider credentials from .env before the disable flag could be observed.
if (process.env.CARECOMMAND_DISABLE_DOTENV !== 'true') {
  await import('dotenv/config');
}

// Integrations that have a mock mode and therefore need explicit
// acknowledgement outside the demo profile (see superRefine below and
// docs/INTEGRATION_MODE_REGISTER.md).
export const MOCKABLE_INTEGRATIONS = ['payments', 'insurance', 'ai'] as const;
export type MockableIntegration = (typeof MOCKABLE_INTEGRATIONS)[number];

// Parse the comma-separated ALLOWED_MOCK_INTEGRATIONS ack list. Trims and
// lowercases tokens; drops empties. Does NOT validate tokens — the superRefine
// does that so a typo fails boot with a real message instead of silently
// acknowledging nothing.
export function parseAllowedMockIntegrations(raw: string): string[] {
  return raw
    .split(',')
    .map(token => token.trim().toLowerCase())
    .filter(token => token.length > 0);
}

export function isIngressProxyConfigurationReady(config: { INGRESS_MODE: 'direct' | 'trusted_proxy'; TRUSTED_PROXY_CIDRS: string }): boolean {
  return config.INGRESS_MODE === 'direct'
    || config.TRUSTED_PROXY_CIDRS.split(',').some(value => value.trim().length > 0);
}

function publicHttpsUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    const blockedSuffixes = ['.localhost', '.local', '.internal', '.test', '.example', '.invalid'];
    const valid = url.protocol === 'https:'
      && !url.username
      && !url.password
      && !url.hash
      && hostname !== 'localhost'
      && !blockedSuffixes.some(suffix => hostname.endsWith(suffix))
      && isIP(hostname) === 0
      && hostname.includes('.');
    return valid ? url : null;
  } catch {
    return null;
  }
}

function isPublicHttpsOrigin(raw: string): boolean {
  const url = publicHttpsUrl(raw);
  return Boolean(url && (url.pathname === '' || url.pathname === '/') && !url.search);
}

const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Deployment posture, NOT runtime mode. Keyed separately from NODE_ENV on
  // purpose: the local E2E harness runs NODE_ENV=production under the default
  // 'demo' profile. 'pilot'/'enterprise' activate the integration-mode gate
  // below (docs/INTEGRATION_MODE_REGISTER.md): mock integrations must be
  // explicitly acknowledged, and enterprise never allows mock payments.
  DEPLOYMENT_PROFILE: z.enum(['demo', 'pilot', 'enterprise']).default('demo'),
  // Controls which dedicated delivery credential the process is permitted to
  // receive. The API also owns provider reachability probes. Render runs
  // separate API and worker processes; `combined` is only for deliberate
  // single-process/self-hosted operation.
  SERVICE_KIND: z.enum(['api', 'worker', 'combined']).default('combined'),
  // Removed alias retained only so contradictory deployments fail loudly
  // instead of Zod silently stripping the unknown legacy key.
  CARECOMMAND_PROCESS_ROLE: z.string().optional(),
  // Comma-separated ack list for the profile gate, e.g. "ai,insurance".
  // Valid tokens: payments | insurance | ai. Listing an integration here is a
  // deliberate, buyer-visible statement that this pilot/enterprise environment
  // knowingly runs it in mock mode. Ignored under the 'demo' profile (but
  // tokens are still validated so typos never lie in wait).
  ALLOWED_MOCK_INTEGRATIONS: z.string().default(''),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().positive().default(3001),
  // Declare whether the API is directly reachable or exclusively fronted by a
  // trusted reverse proxy. Proxied mode remains not-ready until the operator
  // supplies the actual private proxy CIDRs.
  INGRESS_MODE: z.enum(['direct', 'trusted_proxy']).default('direct'),
  // Comma-separated proxy IP/CIDR allowlist. Empty means do not trust forwarded
  // headers. Production ingress must list only its private/load-balancer hops;
  // never use blanket `trustProxy: true` on a directly reachable origin.
  TRUSTED_PROXY_CIDRS: z.string().default(''),
  DATABASE_URL: z.string().min(1),
  // Dedicated LOGIN principals for the reputation delivery worker and signed
  // provider callback ingress. They are members of exactly one NOLOGIN group
  // role (app_worker/app_webhook); owner credentials and SET ROLE URLs are
  // rejected by runtime posture checks.
  WORKER_DATABASE_URL: z.string().url().optional(),
  WEBHOOK_DATABASE_URL: z.string().url().optional(),
  // Dedicated least-privilege control-plane role. Production requires this
  // unless the local E2E harness is explicitly enabled; it must not reuse the
  // tenant runtime principal.
  PLATFORM_DATABASE_URL: z.string().url().optional(),
  // Direct-login, least-privilege writer for durable provider attestations.
  PROVIDER_PROBE_DATABASE_URL: z.preprocess(value => value === '' ? undefined : value, z.string().url().optional()),
  // Optional owner/superuser connection for migrations + seed. When set, the
  // runtime DATABASE_URL can be the restricted `app_rls` role while schema
  // changes and seeding keep running as the owner. Falls back to DATABASE_URL.
  DATABASE_MIGRATION_URL: z.string().optional(),
  // Guarded local integration-test scope. These are emitted only by the
  // disposable database wrapper and are never a production escape hatch.
  RLS_DISPOSABLE_DB: z.string().max(63).regex(/^carecommand_rls_behavior_[a-z0-9_]+$/).optional(),
  CONFIRM_SYNTHETIC_DATABASE: z.string().optional(),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  // Set false on Redis-less deploys (e.g. serverless). The app boots and all
  // request routes work; background jobs are simply not enqueued.
  QUEUES_ENABLED: booleanString(true),
  // RLS runtime-role guard. When the runtime DATABASE_URL role can bypass RLS
  // (superuser or rolbypassrls), tenant RLS policies are silently ineffective.
  // The guard always surfaces this at boot (error log in prod, warn otherwise).
  // Set true to FAIL CLOSED — refuse to boot — once the prod role is `app_rls`.
  // Default false so it can't brick a deploy that hasn't cut over yet.
  RLS_ENFORCE_RUNTIME_ROLE: booleanString(false),
  JWT_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  // Dedicated HMAC key for short-lived receptionist provider/slot evidence.
  // Pilot and enterprise deployments must set an independent value; demo/test
  // may use the domain-separated JWT refresh key fallback.
  RECEPTIONIST_BOOKING_TOKEN_SECRET: z.string().min(32).optional(),
  // Keyed evidence for destination-recovery plans and immutable receipts.
  // Render-generated roots are normalized below into the required v1 format.
  RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: z.preprocess(
    value => value === '' ? undefined : value,
    z.string().optional(),
  ),
  // Dedicated HMAC key for tenant-scoped BullMQ envelopes. Optional for a
  // staged rollout; JWT_REFRESH_SECRET is used with domain separation if unset.
  // The secret never appears in queue payloads.
  JOB_ENVELOPE_SECRET: z.string().min(32).optional(),
  INVENTORY_IDEMPOTENCY_KEYRING: z.string().optional(),
  INVENTORY_IDEMPOTENCY_ACTIVE_VERSION: z.preprocess(value => value === '' ? undefined : value, z.string().regex(/^v[1-9][0-9]{0,5}$/).optional()),
  INTEGRATION_FINGERPRINT_SECRET: z.preprocess(value => value === '' ? undefined : value, z.string().optional()),
  // Auth hardening (Phase A). Optional dedicated key for encrypting MFA secrets
  // at rest; if unset, a key is derived from JWT_SECRET.
  AUTH_ENCRYPTION_KEY: z.string().optional(),
  PASSWORD_MIN_LENGTH: z.coerce.number().int().min(8).max(128).default(8),
  AUTH_LOCKOUT_THRESHOLD: z.coerce.number().int().min(1).max(50).default(5),
  AUTH_LOCKOUT_DURATION_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  MFA_ISSUER: z.string().default('CareCommand AI'),
  CORS_ORIGINS: z.string().default('http://localhost:12000'),
  // Auth cookie SameSite policy. Use 'lax' for same-origin deploys; set 'none'
  // when the frontend and API are on different sites (e.g. Vercel UI + Render
  // API) so the refresh/CSRF cookies are sent on cross-site requests. 'none'
  // forces Secure (HTTPS required).
  COOKIE_SAMESITE: z.enum(['lax', 'none', 'strict']).default('lax'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Observability. When SENTRY_DSN is set, an error reporter should be wired at
  // boot (registerSentry in server/lib/observability.ts is the seam); unhandled
  // 5xx errors are captured with id-only context (never PHI). Unset → structured
  // error logs only. SERVICE_ENV/RELEASE tag events for triage when present.
  SENTRY_DSN: z.string().optional(),
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
  SERVICE_ENV: z.string().optional(),
  RELEASE: z.string().optional(),
  // Logical service name stamped on traces/metrics/logs so the API and worker
  // are distinguishable in one backend. Overridden per-process where needed.
  OTEL_SERVICE_NAME: z.string().default('carecommand-api'),
  // ── Distributed tracing (OpenTelemetry) ───────────────────────────────────
  // Turn on only when an OTLP endpoint is configured; otherwise the SDK is a
  // no-op and adds zero overhead. The exporter ships spans over OTLP/HTTP to a
  // collector or vendor (Grafana Tempo, Honeycomb, Axiom, Sentry, …). Head
  // sampling keeps cost bounded; 1.0 in dev, ~0.1 in prod is a sane start.
  OTEL_ENABLED: booleanString(false),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(), // "key=value,key2=value2"
  OTEL_TRACES_SAMPLER_RATIO: z.coerce.number().min(0).max(1).default(1),
  // ── Metrics (Prometheus) ──────────────────────────────────────────────────
  // /metrics is always exposed for scraping. In production it MUST be protected:
  // set METRICS_TOKEN and scrapers send `Authorization: Bearer <token>`. Unset
  // in production → the route returns 404 rather than leak internal cardinality.
  METRICS_ENABLED: booleanString(true),
  METRICS_TOKEN: z.string().optional(),
  // The worker records job_duration_seconds/jobs_total in ITS process, so it
  // serves the registry itself on this port (workers/metricsServer.ts) — the
  // API's /metrics can't see another process's counters.
  WORKER_METRICS_PORT: z.coerce.number().int().positive().default(9464),
  AI_PROVIDER: z.enum(['mock', 'ollama', 'openai', 'claude']).default('mock'),
  OLLAMA_MODE: z.enum(['local', 'cloud']).default('local'),
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434'),
  OLLAMA_API_KEY: z.string().optional(),
  OLLAMA_MODEL: z.string().default('llama3.1'),
  OLLAMA_DEFAULT_MODEL: z.string().default('llama3.1'),
  // Governance: keep PHI out of AI by default; cap daily spend; gate sensitive actions.
  AI_ENABLE_PHI: booleanString(false),
  AI_COST_BUDGET_DAILY_USD: z.coerce.number().nonnegative().default(5),
  // Conservative budgeting estimate for hosted Ollama. It must remain
  // positive so cloud mode can never silently bypass the daily cost fence.
  AI_OLLAMA_CLOUD_RATE_USD_PER_1K_TOKENS: z.coerce.number().positive().optional(),
  AI_REQUIRE_HUMAN_APPROVAL: booleanString(true),
  // ── Translation gateway ──────────────────────────────────────────────────
  // `auto` picks the first configured provider; MyMemory needs no key so the
  // app translates out of the box. Add a DeepL/Google key for higher quality.
  TRANSLATION_PROVIDER: z.enum(['auto', 'deepl', 'google', 'mymemory', 'off']).default('auto'),
  DEEPL_API_KEY: z.string().optional(),
  DEEPL_API_URL: z.string().url().default('https://api-free.deepl.com'),
  GOOGLE_TRANSLATE_API_KEY: z.string().optional(),
  MYMEMORY_EMAIL: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  CLAUDE_API_KEY: z.string().optional(),
  CLAUDE_BASE_URL: z.string().url().default('https://api.anthropic.com'),
  CLAUDE_MODEL: z.string().default('claude-3-5-sonnet-20241022'),
  INSURANCE_PROVIDER: z.enum(['stedi', 'mock', 'availity', 'pverify', 'optum']).default('mock'),
  STEDI_API_KEY: z.string().optional(),
  STEDI_BASE_URL: z.string().url().default('https://healthcare.us.stedi.com'),
  STEDI_TEST_MODE: booleanString(true),
  // Live 270 submissions require the actual billing provider identity. These
  // values are deliberately optional at boot so sandbox/demo remains usable;
  // the eligibility capability and request boundary fail closed when absent.
  STEDI_PROVIDER_ORGANIZATION_NAME: z.string().trim().min(2).max(160).optional(),
  STEDI_PROVIDER_NPI: z.string().regex(/^\d{10}$/).optional(),
  PAYMENT_PROVIDER: z.enum(['stripe', 'mock', 'square', 'authorize_net', 'clover', 'paypal']).default('mock'),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_SUCCESS_URL: z.string().url().default('http://localhost:5173/revenue-protection?payment=success'),
  STRIPE_CANCEL_URL: z.string().url().default('http://localhost:5173/revenue-protection?payment=cancel'),
  SQUARE_ACCESS_TOKEN: z.string().optional(),
  AUTHORIZE_NET_API_LOGIN_ID: z.string().optional(),
  AUTHORIZE_NET_TRANSACTION_KEY: z.string().optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM_NUMBER: z.string().optional(),
  TWILIO_BASE_URL: z.string().url().default('https://api.twilio.com'),
  // Optional HTTP email API (e.g. SendGrid) so email can really send without an
  // SMTP TCP library. If unset, email stays configured_pending_provider.
  EMAIL_HTTP_API_URL: z.string().url().optional(),
  EMAIL_HTTP_API_KEY: z.string().optional(),
  EMAIL_FROM_ADDRESS: z.string().optional(),
  // Signing secret for the campaign delivery/status webhook (provider callbacks).
  CAMPAIGN_WEBHOOK_SECRET: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  DEV_TENANT_ID: z.string().uuid().optional(),
  DEV_USER_ID: z.string().uuid().optional(),
  PUBLIC_API_URL: z.string().url().default('http://localhost:3001'),
  RETELL_API_KEY: z.string().optional(),
  RETELL_FROM_NUMBER: z.string().optional(),
  RETELL_BASE_URL: z.string().url().default('https://api.retellai.com'),
  // Platform control plane legacy token (separate from tenant UserRole). In
  // production this token is disabled unless PLATFORM_LEGACY_TOKEN_ENABLED=true;
  // prefer PlatformUser login + platform JWT for all real environments.
  PLATFORM_API_TOKEN: z.string().optional(),
  PLATFORM_LEGACY_TOKEN_ENABLED: booleanString(false),
  // Explicit local/test delivery sink for browser E2E. When set, portal magic
  // login codes are appended as JSONL for the harness to read; they are still
  // never returned in production API responses. SECURITY: raw patient sign-in
  // tokens on disk are a credential leak, so with NODE_ENV=production this is
  // refused at boot unless E2E_TEST_MODE explicitly opts in (see superRefine).
  PORTAL_TOKEN_OUTBOX_PATH: z.string().optional(),
  // E2E harness escape hatch. The Playwright harness serves the built app with
  // NODE_ENV=production; this flag is the ONLY thing that legitimizes
  // PORTAL_TOKEN_OUTBOX_PATH in that mode. NEVER set on a real deployment.
  E2E_TEST_MODE: booleanString(false),
  // Platform Admin Console: first PLATFORM_OWNER is seeded ONLY from these env
  // vars (no weak default in production). Static token above is legacy/dev-only.
  PLATFORM_OWNER_EMAIL: z.string().optional(),
  PLATFORM_OWNER_NAME: z.string().optional(),
  PLATFORM_OWNER_PASSWORD: z.string().optional(),
  TRIAL_DAYS: z.coerce.number().int().min(1).max(365).default(14),
});

function normalizeGeneratedVersionedSecret(raw: string | undefined, version: string, domain: string): string | undefined {
  if (!raw || /^v[1-9][0-9]{0,5}:[A-Za-z0-9_-]{43}$/.test(raw)) return raw;
  // Render can generate high-entropy values but cannot prefix/interpolate them
  // into this application's versioned key format. Domain-separated hashing is
  // deterministic across API/worker processes and never exposes the root.
  if (raw.length < 32 || new Set(raw).size < 16) return raw;
  const derived = createHash('sha256').update(`carecommand.render.${domain}.v1\0`).update(raw).digest('base64url');
  return `${version}:${derived}`;
}

const normalizedEnvSchema = baseEnvSchema.transform(cfg => ({
  ...cfg,
  INVENTORY_IDEMPOTENCY_KEYRING: normalizeGeneratedVersionedSecret(
    cfg.INVENTORY_IDEMPOTENCY_KEYRING,
    cfg.INVENTORY_IDEMPOTENCY_ACTIVE_VERSION ?? 'v1',
    'inventory-idempotency',
  ),
  INTEGRATION_FINGERPRINT_SECRET: normalizeGeneratedVersionedSecret(
    cfg.INTEGRATION_FINGERPRINT_SECRET,
    'v1',
    'integration-fingerprint',
  ),
  RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY: normalizeReceptionistDestinationEvidenceKey(
    cfg.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY,
  ),
}));

// Cross-field production hardening. Exported so tests can exercise the schema
// in isolation (see server/test/envSchema.test.ts).
export const envSchema = normalizedEnvSchema.superRefine((cfg, ctx) => {
  if (cfg.CARECOMMAND_PROCESS_ROLE !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['CARECOMMAND_PROCESS_ROLE'],
      message: 'CARECOMMAND_PROCESS_ROLE is retired; remove it and set SERVICE_KIND=api, worker, or combined.',
    });
  }
  try {
    parseInventoryKeyring(cfg.INVENTORY_IDEMPOTENCY_KEYRING, cfg.INVENTORY_IDEMPOTENCY_ACTIVE_VERSION);
  } catch (error) {
    ctx.addIssue({ code: 'custom', path: ['INVENTORY_IDEMPOTENCY_KEYRING'], message: (error as Error).message });
  }
  try {
    parseIntegrationFingerprintKey(cfg.INTEGRATION_FINGERPRINT_SECRET);
  } catch (error) {
    ctx.addIssue({ code: 'custom', path: ['INTEGRATION_FINGERPRINT_SECRET'], message: (error as Error).message });
  }
  if (cfg.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY) {
    try {
      parseReceptionistDestinationEvidenceKey(cfg.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY'],
        message: (error as Error).message,
      });
    }
  }
  // Missing production configuration is rejected when platformDb is
  // constructed. Keeping that boot-time check outside this reusable schema
  // preserves isolated env-schema tests and tooling that never load platform.
  if (cfg.PLATFORM_DATABASE_URL) {
    try {
      const platformUrl = new URL(cfg.PLATFORM_DATABASE_URL);
      const tenantUrl = new URL(cfg.DATABASE_URL);
      const migrationUrl = cfg.DATABASE_MIGRATION_URL ? new URL(cfg.DATABASE_MIGRATION_URL) : null;
      const platformUser = platformUrl.username;
      const tenantUser = tenantUrl.username;
      const localDatabaseHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
      const sharesMigrationEndpoint = migrationUrl !== null
        && [tenantUrl, platformUrl].every(url => url.protocol === migrationUrl.protocol
          && url.hostname === migrationUrl.hostname
          && url.port === migrationUrl.port
          && url.username === migrationUrl.username
          && url.password === migrationUrl.password);
      const disposableRoleAssumption = cfg.NODE_ENV !== 'production'
        && Boolean(cfg.RLS_DISPOSABLE_DB)
        && cfg.CONFIRM_SYNTHETIC_DATABASE === cfg.RLS_DISPOSABLE_DB
        && migrationUrl !== null
        && localDatabaseHosts.has(migrationUrl.hostname)
        && sharesMigrationEndpoint
        && decodeURIComponent(migrationUrl.pathname.slice(1)) === cfg.RLS_DISPOSABLE_DB
        && decodeURIComponent(platformUrl.pathname.slice(1)) === cfg.RLS_DISPOSABLE_DB
        && decodeURIComponent(tenantUrl.pathname.slice(1)) === cfg.RLS_DISPOSABLE_DB
        && platformUrl.searchParams.get('options') === '-c role=app_platform'
        && tenantUrl.searchParams.get('options') === '-c role=app_rls';
      if (!disposableRoleAssumption && (!platformUser || platformUser !== 'app_platform')) {
        ctx.addIssue({ code: 'custom', path: ['PLATFORM_DATABASE_URL'], message: 'PLATFORM_DATABASE_URL must authenticate as app_platform.' });
      }
      if (!disposableRoleAssumption && platformUser === tenantUser) {
        ctx.addIssue({ code: 'custom', path: ['PLATFORM_DATABASE_URL'], message: 'PLATFORM_DATABASE_URL must use a principal distinct from DATABASE_URL.' });
      }
    } catch {
      ctx.addIssue({ code: 'custom', path: ['PLATFORM_DATABASE_URL'], message: 'PLATFORM_DATABASE_URL must be a valid PostgreSQL URL.' });
    }
  }
  if (cfg.PROVIDER_PROBE_DATABASE_URL) {
    try {
      const probeUrl = new URL(cfg.PROVIDER_PROBE_DATABASE_URL);
      const tenantUrl = new URL(cfg.DATABASE_URL);
      const platformUrl = cfg.PLATFORM_DATABASE_URL ? new URL(cfg.PLATFORM_DATABASE_URL) : null;
      const migrationUrl = cfg.DATABASE_MIGRATION_URL ? new URL(cfg.DATABASE_MIGRATION_URL) : null;
      if (probeUrl.username !== 'app_provider_probe' || probeUrl.searchParams.has('options')) {
        ctx.addIssue({ code: 'custom', path: ['PROVIDER_PROBE_DATABASE_URL'], message: 'PROVIDER_PROBE_DATABASE_URL must authenticate directly as app_provider_probe and must not use options role assumption.' });
      }
      const databaseTarget = (url: URL) => [
        url.hostname.toLowerCase(), url.port || '5432', decodeURIComponent(url.pathname), url.searchParams.get('sslmode') ?? '',
      ].join('|');
      if (databaseTarget(probeUrl) !== databaseTarget(tenantUrl)) {
        ctx.addIssue({ code: 'custom', path: ['PROVIDER_PROBE_DATABASE_URL'], message: 'PROVIDER_PROBE_DATABASE_URL must target the same database and TLS mode as DATABASE_URL.' });
      }
      if ([tenantUrl.username, platformUrl?.username, migrationUrl?.username].filter(Boolean).includes(probeUrl.username)) {
        ctx.addIssue({ code: 'custom', path: ['PROVIDER_PROBE_DATABASE_URL'], message: 'PROVIDER_PROBE_DATABASE_URL must use a principal distinct from tenant, platform, and migration roles.' });
      }
    } catch {
      ctx.addIssue({ code: 'custom', path: ['PROVIDER_PROBE_DATABASE_URL'], message: 'PROVIDER_PROBE_DATABASE_URL must be a valid PostgreSQL URL.' });
    }
  }
  if (cfg.SERVICE_KIND === 'worker' && cfg.PROVIDER_PROBE_DATABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['PROVIDER_PROBE_DATABASE_URL'],
      message: 'Worker-only processes must not receive the API provider-probe credential.',
    });
  }
  const providerProbeRequired = cfg.SERVICE_KIND !== 'worker'
    && (cfg.DEPLOYMENT_PROFILE !== 'demo' || (cfg.NODE_ENV === 'production' && !cfg.E2E_TEST_MODE));
  if (providerProbeRequired && !cfg.PROVIDER_PROBE_DATABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['PROVIDER_PROBE_DATABASE_URL'],
      message: 'API-capable pilot/enterprise/production processes require the dedicated app_provider_probe credential.',
    });
  }
  // PORTAL_TOKEN_OUTBOX_PATH writes RAW patient magic-login tokens to disk —
  // a PHI/credential leak on any real production host. Fail the boot closed
  // unless the E2E harness explicitly opted in.
  if (cfg.NODE_ENV === 'production' && cfg.PORTAL_TOKEN_OUTBOX_PATH && !cfg.E2E_TEST_MODE) {
    ctx.addIssue({
      code: 'custom',
      path: ['PORTAL_TOKEN_OUTBOX_PATH'],
      message:
        'PORTAL_TOKEN_OUTBOX_PATH must not be set when NODE_ENV=production: it writes raw patient sign-in tokens to disk. ' +
        'Unset it, or set E2E_TEST_MODE=true ONLY for the local browser E2E harness (never on a real deployment).',
    });
  }
  if (!cfg.RECEPTIONIST_BOOKING_TOKEN_SECRET
    && ((cfg.NODE_ENV === 'production' && !cfg.E2E_TEST_MODE) || cfg.DEPLOYMENT_PROFILE !== 'demo')) {
    ctx.addIssue({
      code: 'custom',
      path: ['RECEPTIONIST_BOOKING_TOKEN_SECRET'],
      message: 'Production, pilot, and enterprise deployments require a dedicated receptionist booking-token HMAC secret.',
    });
  }
  const independentBookingKeyRequired = cfg.NODE_ENV === 'production'
    || cfg.DEPLOYMENT_PROFILE === 'pilot'
    || cfg.DEPLOYMENT_PROFILE === 'enterprise';
  if (cfg.RECEPTIONIST_BOOKING_TOKEN_SECRET && independentBookingKeyRequired) {
    const cryptographicRoots = [
      ['JWT_SECRET', cfg.JWT_SECRET],
      ['JWT_REFRESH_SECRET', cfg.JWT_REFRESH_SECRET],
      ['JOB_ENVELOPE_SECRET', cfg.JOB_ENVELOPE_SECRET],
      ['AUTH_ENCRYPTION_KEY', cfg.AUTH_ENCRYPTION_KEY],
      ['CAMPAIGN_WEBHOOK_SECRET', cfg.CAMPAIGN_WEBHOOK_SECRET],
      ['STRIPE_WEBHOOK_SECRET', cfg.STRIPE_WEBHOOK_SECRET],
      ['RETELL_API_KEY', cfg.RETELL_API_KEY],
      ['TWILIO_AUTH_TOKEN', cfg.TWILIO_AUTH_TOKEN],
      ['META_APP_SECRET', cfg.META_APP_SECRET],
    ] as const;
    const collisions = cryptographicRoots
      .filter(([, value]) => value !== undefined && value === cfg.RECEPTIONIST_BOOKING_TOKEN_SECRET)
      .map(([name]) => name);
    if (collisions.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['RECEPTIONIST_BOOKING_TOKEN_SECRET'],
        message: `RECEPTIONIST_BOOKING_TOKEN_SECRET must use independent key material; it matches ${collisions.join(', ')}.`,
      });
    }
  }

  // ── Deployment-profile integration gate (docs/INTEGRATION_MODE_REGISTER.md) ─
  // Keyed on DEPLOYMENT_PROFILE, never NODE_ENV: the E2E harness runs
  // NODE_ENV=production with the default 'demo' profile and must keep booting.
  const allowedMocks = parseAllowedMockIntegrations(cfg.ALLOWED_MOCK_INTEGRATIONS);

  // Unknown ack tokens are always an error (any profile): a typo like
  // "payment" must fail loudly, not silently acknowledge nothing.
  const known = new Set<string>(MOCKABLE_INTEGRATIONS);
  for (const token of allowedMocks) {
    if (!known.has(token)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ALLOWED_MOCK_INTEGRATIONS'],
        message:
          `ALLOWED_MOCK_INTEGRATIONS contains unknown integration "${token}". ` +
          `Valid tokens: ${MOCKABLE_INTEGRATIONS.join(', ')} (comma-separated).`,
      });
    }
  }

  if (cfg.DEPLOYMENT_PROFILE === 'pilot' || cfg.DEPLOYMENT_PROFILE === 'enterprise') {
    const addProfileIssue = (path: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };

    if (!cfg.INVENTORY_IDEMPOTENCY_KEYRING) {
      addProfileIssue('INVENTORY_IDEMPOTENCY_KEYRING', `${cfg.DEPLOYMENT_PROFILE} deployments require a versioned inventory idempotency HMAC ring.`);
    }
    if (!cfg.INVENTORY_IDEMPOTENCY_ACTIVE_VERSION) {
      addProfileIssue('INVENTORY_IDEMPOTENCY_ACTIVE_VERSION', `${cfg.DEPLOYMENT_PROFILE} deployments require an explicit active inventory key version.`);
    }
    if (!cfg.INTEGRATION_FINGERPRINT_SECRET) {
      addProfileIssue('INTEGRATION_FINGERPRINT_SECRET', `${cfg.DEPLOYMENT_PROFILE} deployments require a dedicated integration fingerprint key.`);
    }
    if (cfg.SERVICE_KIND !== 'worker' && !cfg.RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY) {
      addProfileIssue('RECEPTIONIST_RECONCILIATION_EVIDENCE_KEY', `${cfg.DEPLOYMENT_PROFILE} deployments require the destination-recovery evidence key.`);
    }
    if (cfg.NODE_ENV !== 'production') {
      addProfileIssue('NODE_ENV', `${cfg.DEPLOYMENT_PROFILE} deployments require NODE_ENV=production.`);
    }
    if (!cfg.PLATFORM_DATABASE_URL) {
      addProfileIssue(
        'PLATFORM_DATABASE_URL',
        `${cfg.DEPLOYMENT_PROFILE} deployments require the dedicated app_platform database principal.`,
      );
    }
    if (cfg.SERVICE_KIND !== 'api' && !cfg.WORKER_DATABASE_URL) {
      addProfileIssue('WORKER_DATABASE_URL', `${cfg.DEPLOYMENT_PROFILE} deployments require a dedicated app_worker database principal.`);
    }
    if (cfg.SERVICE_KIND !== 'worker' && !cfg.WEBHOOK_DATABASE_URL) {
      addProfileIssue('WEBHOOK_DATABASE_URL', `${cfg.DEPLOYMENT_PROFILE} deployments require a dedicated app_webhook database principal.`);
    }
    if (cfg.WORKER_DATABASE_URL || cfg.WEBHOOK_DATABASE_URL) {
      try {
        const runtime = new URL(cfg.DATABASE_URL);
        const dedicated = [
          ...(cfg.WORKER_DATABASE_URL ? [{ key: 'WORKER_DATABASE_URL', url: new URL(cfg.WORKER_DATABASE_URL) }] : []),
          ...(cfg.WEBHOOK_DATABASE_URL ? [{ key: 'WEBHOOK_DATABASE_URL', url: new URL(cfg.WEBHOOK_DATABASE_URL) }] : []),
        ];
        const allowedDedicatedParameters = new Set([
          'application_name', 'channel_binding', 'connect_timeout',
          'sslcert', 'sslkey', 'sslmode', 'sslrootcert',
        ]);
        const target = (url: URL) => ({
          host: url.hostname.toLowerCase(),
          port: url.port || '5432',
          database: decodeURIComponent(url.pathname.replace(/^\/+/, '')),
        });
        const runtimeTarget = target(runtime);
        if (!['postgres:', 'postgresql:'].includes(runtime.protocol) || !runtimeTarget.database) {
          addProfileIssue('DATABASE_URL', 'DATABASE_URL must be a PostgreSQL URL with an explicit database name.');
        }
        const migration = cfg.DATABASE_MIGRATION_URL ? new URL(cfg.DATABASE_MIGRATION_URL) : null;
        const principals = [runtime.username, ...dedicated.map(item => item.url.username)];
        if (dedicated.some(item => !item.url.username) || new Set(principals).size !== principals.length) {
          addProfileIssue('WORKER_DATABASE_URL', 'Runtime, worker, and webhook database principals must be distinct.');
        }
        if (dedicated.some(item => item.url.searchParams.has('options'))) {
          addProfileIssue('WORKER_DATABASE_URL', 'Worker/webhook URLs must authenticate directly and must not use SET ROLE options.');
        }
        for (const item of dedicated) {
          if (!['postgres:', 'postgresql:'].includes(item.url.protocol)) {
            addProfileIssue(item.key, `${item.key} must use the postgres or postgresql protocol.`);
          }
          const itemTarget = target(item.url);
          if (!itemTarget.database || itemTarget.host !== runtimeTarget.host
            || itemTarget.port !== runtimeTarget.port || itemTarget.database !== runtimeTarget.database) {
            addProfileIssue(item.key, `${item.key} must target the exact DATABASE_URL host, port, and database.`);
          }
          const unsafeParameters = [...item.url.searchParams.keys()]
            .filter(parameter => !allowedDedicatedParameters.has(parameter));
          if (unsafeParameters.length > 0) {
            addProfileIssue(item.key, `${item.key} contains unsupported connection parameter(s): ${unsafeParameters.join(', ')}.`);
          }
          const host = item.url.hostname.toLowerCase();
          const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
          if (!loopback && item.url.searchParams.get('sslmode') !== 'verify-full') {
            addProfileIssue(item.key, `${item.key} must use sslmode=verify-full outside local loopback development.`);
          }
        }
        if (migration && dedicated.some(item => item.url.username === migration.username)) {
          addProfileIssue('WORKER_DATABASE_URL', 'Worker/webhook principals must not reuse migration-owner credentials.');
        }
      } catch {
        addProfileIssue('WORKER_DATABASE_URL', 'Worker/webhook database URLs must be valid PostgreSQL URLs.');
      }
    }
    try {
      const runtime = new URL(cfg.DATABASE_URL);
      const databaseCredentials = [
        { key: 'DATABASE_URL', url: runtime },
        ...(cfg.DATABASE_MIGRATION_URL ? [{ key: 'DATABASE_MIGRATION_URL', url: new URL(cfg.DATABASE_MIGRATION_URL) }] : []),
        ...(cfg.PLATFORM_DATABASE_URL ? [{ key: 'PLATFORM_DATABASE_URL', url: new URL(cfg.PLATFORM_DATABASE_URL) }] : []),
        ...(cfg.PROVIDER_PROBE_DATABASE_URL ? [{ key: 'PROVIDER_PROBE_DATABASE_URL', url: new URL(cfg.PROVIDER_PROBE_DATABASE_URL) }] : []),
        ...(cfg.WORKER_DATABASE_URL ? [{ key: 'WORKER_DATABASE_URL', url: new URL(cfg.WORKER_DATABASE_URL) }] : []),
        ...(cfg.WEBHOOK_DATABASE_URL ? [{ key: 'WEBHOOK_DATABASE_URL', url: new URL(cfg.WEBHOOK_DATABASE_URL) }] : []),
      ];
      const principals = databaseCredentials.map(item => decodeURIComponent(item.url.username));
      if (principals.some(principal => !principal) || new Set(principals).size !== principals.length) {
        addProfileIssue('DATABASE_URL', 'Owner, runtime, platform, provider-probe, worker, and webhook database principals must be mutually distinct.');
      }
      const endpoint = (url: URL) => [
        url.protocol,
        url.hostname.toLowerCase(),
        url.port || '5432',
        decodeURIComponent(url.pathname.replace(/^\/+/, '')),
        url.searchParams.get('sslmode') ?? '',
      ].join('|');
      const runtimeEndpoint = endpoint(runtime);
      for (const item of databaseCredentials.slice(1)) {
        if (endpoint(item.url) !== runtimeEndpoint) {
          addProfileIssue(item.key, `${item.key} must use the exact DATABASE_URL protocol, host, port, database, and TLS mode.`);
        }
      }
    } catch {
      addProfileIssue('DATABASE_URL', 'All configured database credentials must be valid PostgreSQL URLs on one exact endpoint and TLS policy.');
    }
    if (!cfg.QUEUES_ENABLED) {
      addProfileIssue(
        'QUEUES_ENABLED',
        `${cfg.DEPLOYMENT_PROFILE} deployments require queues and an always-on worker for scheduled and retryable workflows.`,
      );
    }
    if (!isPublicHttpsOrigin(cfg.PUBLIC_API_URL)) {
      addProfileIssue(
        'PUBLIC_API_URL',
        `${cfg.DEPLOYMENT_PROFILE} deployments require a non-loopback HTTPS PUBLIC_API_URL for signed callbacks.`,
      );
    }
    const origins = cfg.CORS_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean);
    if (origins.length === 0 || origins.some(origin => !isPublicHttpsOrigin(origin))) {
      addProfileIssue(
        'CORS_ORIGINS',
        `${cfg.DEPLOYMENT_PROFILE} deployments require explicit non-loopback HTTPS browser origins.`,
      );
    }
    if (!cfg.METRICS_ENABLED || !cfg.METRICS_TOKEN) {
      addProfileIssue(
        'METRICS_TOKEN',
        `${cfg.DEPLOYMENT_PROFILE} deployments require enabled, bearer-protected operational metrics.`,
      );
    }
    if (cfg.PLATFORM_LEGACY_TOKEN_ENABLED) {
      addProfileIssue(
        'PLATFORM_LEGACY_TOKEN_ENABLED',
        `${cfg.DEPLOYMENT_PROFILE} deployments must keep the legacy platform token disabled.`,
      );
    }
    if (cfg.COOKIE_SAMESITE !== 'none') {
      addProfileIssue(
        'COOKIE_SAMESITE',
        `${cfg.DEPLOYMENT_PROFILE} deployments require COOKIE_SAMESITE=none so split-site HTTPS refresh, CSRF, and logout cookies remain operational.`,
      );
    }

    const mockModes: Array<{ integration: MockableIntegration; envKey: string }> = [];
    if (cfg.PAYMENT_PROVIDER === 'mock') mockModes.push({ integration: 'payments', envKey: 'PAYMENT_PROVIDER' });
    if (cfg.INSURANCE_PROVIDER === 'mock') mockModes.push({ integration: 'insurance', envKey: 'INSURANCE_PROVIDER' });
    if (cfg.AI_PROVIDER === 'mock') mockModes.push({ integration: 'ai', envKey: 'AI_PROVIDER' });

    for (const { integration, envKey } of mockModes) {
      // Enterprise: payments are the money path — mock is NEVER acceptable,
      // acknowledged or not. A validation environment that "collects" fake
      // money produces buyer-facing claims that are untrue.
      if (cfg.DEPLOYMENT_PROFILE === 'enterprise' && integration === 'payments') {
        ctx.addIssue({
          code: 'custom',
          path: [envKey],
          message:
            'DEPLOYMENT_PROFILE=enterprise forbids mock payments — payments are the money path and cannot be ' +
            'mocked in an enterprise validation environment, even via ALLOWED_MOCK_INTEGRATIONS. ' +
            'Fix: set PAYMENT_PROVIDER to a real provider (e.g. stripe, with STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET), ' +
            'or use DEPLOYMENT_PROFILE=pilot if this environment genuinely is not an enterprise validation.',
        });
        continue;
      }
      if (!allowedMocks.includes(integration)) {
        ctx.addIssue({
          code: 'custom',
          path: [envKey],
          message:
            `Integration "${integration}" is in mock mode (${envKey}=mock) but DEPLOYMENT_PROFILE=${cfg.DEPLOYMENT_PROFILE} ` +
            'requires every integration to be explicitly live/sandbox/mock-acknowledged (docs/INTEGRATION_MODE_REGISTER.md). ' +
            `Fix: configure a real provider for ${envKey}, or explicitly acknowledge the mock by adding "${integration}" ` +
            'to ALLOWED_MOCK_INTEGRATIONS (comma-separated).',
        });
      }
    }

    if (cfg.PAYMENT_PROVIDER === 'stripe') {
      if (!cfg.STRIPE_SECRET_KEY) {
        addProfileIssue('STRIPE_SECRET_KEY', 'Stripe mode requires STRIPE_SECRET_KEY.');
      }
      if (!cfg.STRIPE_WEBHOOK_SECRET) {
        addProfileIssue('STRIPE_WEBHOOK_SECRET', 'Stripe mode requires STRIPE_WEBHOOK_SECRET.');
      }
      if (!publicHttpsUrl(cfg.STRIPE_SUCCESS_URL)) {
        addProfileIssue('STRIPE_SUCCESS_URL', 'Stripe mode requires a non-loopback HTTPS success URL.');
      }
      if (!publicHttpsUrl(cfg.STRIPE_CANCEL_URL)) {
        addProfileIssue('STRIPE_CANCEL_URL', 'Stripe mode requires a non-loopback HTTPS cancellation URL.');
      }
    }
    if (cfg.INSURANCE_PROVIDER === 'stedi' && !cfg.STEDI_TEST_MODE && !cfg.STEDI_API_KEY) {
      addProfileIssue('STEDI_API_KEY', 'Live Stedi mode requires STEDI_API_KEY; use STEDI_TEST_MODE=true for sandbox validation.');
    }
    if (cfg.AI_PROVIDER === 'openai' && !cfg.OPENAI_API_KEY) {
      addProfileIssue('OPENAI_API_KEY', 'OpenAI mode requires OPENAI_API_KEY.');
    }
    if (cfg.AI_PROVIDER === 'claude' && !cfg.CLAUDE_API_KEY) {
      addProfileIssue('CLAUDE_API_KEY', 'Claude mode requires CLAUDE_API_KEY.');
    }
    if (cfg.AI_PROVIDER === 'ollama' && cfg.OLLAMA_MODE === 'cloud' && !cfg.OLLAMA_API_KEY) {
      addProfileIssue('OLLAMA_API_KEY', 'Ollama cloud mode requires OLLAMA_API_KEY.');
    }
    if (cfg.AI_PROVIDER === 'ollama' && cfg.OLLAMA_MODE === 'cloud' && !cfg.AI_OLLAMA_CLOUD_RATE_USD_PER_1K_TOKENS) {
      addProfileIssue('AI_OLLAMA_CLOUD_RATE_USD_PER_1K_TOKENS', 'Ollama cloud mode requires a calibrated positive cost estimate.');
    }
  }
});

export const env = envSchema.parse(process.env);
