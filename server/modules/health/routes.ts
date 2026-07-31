import type { FastifyPluginAsync } from 'fastify';
import { env, isIngressProxyConfigurationReady, parseAllowedMockIntegrations } from '../../config/env';
import { SLOS, errorBudgetMinutes } from '../../lib/slo';
import { refreshDependencyGauges } from './checks';

const BOOTED_AT = Date.now();

function communicationsReadiness() {
  // These are configuration-completeness predicates, not reachability claims.
  // Email has one executable adapter: the governed HTTP sender. SMTP variables
  // are retained for future provider work but cannot make this channel ready.
  let emailHttpUrlReady = false;
  try {
    const url = new URL(env.EMAIL_HTTP_API_URL ?? '');
    emailHttpUrlReady = url.protocol === 'https:' || url.protocol === 'http:';
  } catch { /* malformed or absent URLs are not configured */ }
  const emailHttpReady = emailHttpUrlReady
    && Boolean(env.EMAIL_HTTP_API_KEY?.trim())
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.EMAIL_FROM_ADDRESS?.trim() ?? '');
  return [
    emailHttpReady,
    Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER),
    Boolean(env.RETELL_API_KEY && env.RETELL_FROM_NUMBER),
  ];
}

export const healthRoutes: FastifyPluginAsync = async app => {
  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/health/ready', async (_request, reply) => {
    // The probe result also feeds the dependency_up gauge so an alert can fire
    // on a dependency outage even between external probes (the /metrics scrape
    // refreshes the same gauge — see plugins/metrics.ts).
    const { databaseOk, redisOk } = await refreshDependencyGauges();
    // Redis backs rate limiting and the job queue, so it is required in
    // production. In other environments we report its state without failing.
    const redisRequired = env.NODE_ENV === 'production';
    const proxyTrustOk = isIngressProxyConfigurationReady(env);
    const ready = databaseOk && (!redisRequired || redisOk) && proxyTrustOk;
    const body = {
      status: ready ? 'ready' : 'not-ready',
      checks: {
        database: databaseOk ? 'ok' : 'down',
        redis: redisOk ? 'ok' : redisRequired ? 'down' : 'degraded',
        ingressProxy: proxyTrustOk ? 'ok' : 'trusted_proxy_cidrs_required',
      },
    };
    return ready ? body : reply.code(503).send(body);
  });

  // Human/uptime-monitor summary: one call that reports liveness, release, and
  // uptime. Point an external uptime monitor at /health/ready (which 503s on a
  // dependency outage); use this for at-a-glance status and version confirmation.
  app.get('/health', async () => ({
    status: 'ok',
    service: env.OTEL_SERVICE_NAME,
    environment: env.SERVICE_ENV ?? env.NODE_ENV,
    release: env.RELEASE ?? 'unknown',
    uptimeSeconds: Math.floor((Date.now() - BOOTED_AT) / 1000),
    time: new Date().toISOString(),
  }));

  // This route is deliberately unauthenticated for infrastructure probes, so
  // expose only aggregate readiness. Provider identities and a channel-by-
  // channel configuration inventory are operational reconnaissance and belong
  // on authenticated admin surfaces, not a public health endpoint.
  app.get('/health/integrations', async () => {
    const providerModes = [env.PAYMENT_PROVIDER, env.INSURANCE_PROVIDER, env.AI_PROVIDER];
    const channelConfigured = communicationsReadiness();
    const mockCount = providerModes.filter(mode => mode === 'mock').length;
    const selectedRealProviderCount = providerModes.length - mockCount;
    return {
      profile: env.DEPLOYMENT_PROFILE,
      summary: {
        total: providerModes.length + channelConfigured.length,
        selectedRealProviders: selectedRealProviderCount,
        mockProviders: mockCount,
        configuredChannels: channelConfigured.filter(Boolean).length,
        unconfiguredChannels: channelConfigured.filter(value => !value).length,
        acknowledgedMockCount: parseAllowedMockIntegrations(env.ALLOWED_MOCK_INTEGRATIONS).length,
      },
    };
  });

  // Published SLO targets — the measurable commitments the alerts fire against.
  app.get('/health/slo', async () => ({
    window: '30d',
    objectives: SLOS.map(slo => ({
      ...slo,
      ...(slo.unit === 'ratio' ? { errorBudgetMinutes: errorBudgetMinutes(slo.target) } : {}),
    })),
  }));
};
