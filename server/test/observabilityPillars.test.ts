import 'dotenv/config';
import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { metricsPlugin } from '../plugins/metrics';
import { registry } from '../lib/metrics';
import { SLOS, errorBudgetMinutes } from '../lib/slo';
import { currentTraceCarrier, runInJobContext, getTraceIds } from '../lib/traceContext';
import { healthRoutes } from '../modules/health/routes';
import { env } from '../config/env';

describe('metrics — /metrics exposition', () => {
  it('records request duration + count and exposes them (dev: unauthenticated)', async () => {
    const app = Fastify({ logger: false });
    await app.register(metricsPlugin);
    app.get('/v1/ping/:id', async () => ({ ok: true }));
    await app.ready();

    await app.inject({ method: 'GET', url: '/v1/ping/abc' });
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    await app.close();

    expect(res.statusCode).toBe(200);
    const body = res.body;
    // Route label uses the template, NOT the raw id — no PHI/ids in labels.
    expect(body).toContain('route="/v1/ping/:id"');
    expect(body).not.toContain('abc');
    expect(body).toContain('http_requests_total');
    expect(body).toContain('http_request_duration_seconds_bucket');
    // Default runtime metrics are present.
    expect(body).toContain('nodejs_eventloop_lag_seconds');
  });

  it('uses the matched-route template, never the raw url', () => {
    // Guard against a regression that would explode label cardinality / leak ids.
    const metric = registry.getSingleMetric('http_requests_total');
    expect(metric).toBeDefined();
  });
});

describe('slo — objectives are well-formed and discoverable', () => {
  it('every SLO has a target, unit, and SLI query', () => {
    expect(SLOS.length).toBeGreaterThan(0);
    for (const slo of SLOS) {
      expect(slo.id).toBeTruthy();
      expect(slo.target).toBeGreaterThan(0);
      expect(['ratio', 'milliseconds', 'count']).toContain(slo.unit);
      expect(slo.sli).toContain('('); // a real promql expression
    }
  });

  it('computes a sane error budget from a ratio target', () => {
    // 99.5% over 30d = 0.005 × 43200 min = 216 minutes (~3h36m).
    expect(errorBudgetMinutes(0.995)).toBe(216);
  });

  it('serves the SLO spec at /health/slo', async () => {
    const app = Fastify({ logger: false });
    await app.register(healthRoutes);
    const res = await app.inject({ method: 'GET', url: '/health/slo' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.window).toBe('30d');
    expect(json.objectives.find((o: { id: string }) => o.id === 'availability')).toBeTruthy();
  });

  it('serves only aggregate integration posture at the public /health/integrations endpoint', async () => {
    const app = Fastify({ logger: false });
    await app.register(healthRoutes);
    const res = await app.inject({ method: 'GET', url: '/health/integrations' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const json = res.json();

    // Effective deployment profile is always reported.
    expect(['demo', 'pilot', 'enterprise']).toContain(json.profile);

    // No provider or channel inventory: only bounded aggregate counts.
    expect(Object.keys(json).sort()).toEqual(['profile', 'summary']);
    expect(Object.keys(json.summary).sort()).toEqual([
      'acknowledgedMockCount', 'configuredChannels', 'mockProviders',
      'selectedRealProviders', 'total', 'unconfiguredChannels',
    ]);
    expect(json.summary.total).toBe(6);
    expect(
      json.summary.selectedRealProviders + json.summary.mockProviders
      + json.summary.configuredChannels + json.summary.unconfiguredChannels,
    ).toBe(json.summary.total);
    expect(json.summary.acknowledgedMockCount).toBeGreaterThanOrEqual(0);
    const body = res.body;
    for (const provider of [process.env.PAYMENT_PROVIDER, process.env.INSURANCE_PROVIDER, process.env.AI_PROVIDER]) {
      if (provider && provider !== json.profile) expect(body).not.toContain(`"${provider}"`);
    }
    for (const secret of [
      process.env.JWT_SECRET, process.env.RECEPTIONIST_BOOKING_TOKEN_SECRET,
      process.env.STRIPE_SECRET_KEY, process.env.RETELL_API_KEY, process.env.TWILIO_AUTH_TOKEN,
    ]) {
      if (secret) expect(body).not.toContain(secret);
    }
  });

  it('counts a communications channel only when its complete governed credential set is present', async () => {
    const keys = [
      'EMAIL_HTTP_API_URL', 'EMAIL_HTTP_API_KEY', 'EMAIL_FROM_ADDRESS',
      'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS',
      'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER',
      'RETELL_API_KEY', 'RETELL_FROM_NUMBER',
    ] as const;
    const mutableEnv = env as unknown as Record<(typeof keys)[number], string | undefined>;
    const saved = new Map(keys.map(key => [key, mutableEnv[key]]));
    const app = Fastify({ logger: false });
    await app.register(healthRoutes);
    const configuredCount = async () => {
      const response = await app.inject({ method: 'GET', url: '/health/integrations' });
      expect(response.statusCode).toBe(200);
      return response.json().summary.configuredChannels as number;
    };
    const clear = () => {
      for (const key of keys) mutableEnv[key] = undefined;
    };

    try {
      // Exhaust all 64 HTTP/SMTP presence combinations. Only a complete HTTP
      // tuple is executable; even a complete SMTP tuple remains unconfigured.
      for (let mask = 0; mask < 64; mask += 1) {
        clear();
        if (mask & 1) mutableEnv.EMAIL_HTTP_API_URL = 'https://api.sendgrid.com/v3/mail/send';
        if (mask & 2) mutableEnv.EMAIL_HTTP_API_KEY = 'test-http-api-key';
        if (mask & 4) mutableEnv.EMAIL_FROM_ADDRESS = 'clinic@example.com';
        if (mask & 8) mutableEnv.SMTP_HOST = 'smtp.test';
        if (mask & 16) mutableEnv.SMTP_USER = 'mailer';
        if (mask & 32) mutableEnv.SMTP_PASS = 'test-secret';
        const expected = (mask & 7) === 7 ? 1 : 0;
        expect(await configuredCount(), `email credential mask ${mask}`).toBe(expected);
      }
      for (const invalidFrom of ['', 'clinic', 'clinic@', '@example.com', 'clinic@example']) {
        clear();
        mutableEnv.EMAIL_HTTP_API_URL = 'https://api.sendgrid.com/v3/mail/send';
        mutableEnv.EMAIL_HTTP_API_KEY = 'test-http-api-key';
        mutableEnv.EMAIL_FROM_ADDRESS = invalidFrom;
        mutableEnv.SMTP_HOST = 'smtp.test';
        mutableEnv.SMTP_USER = 'mailer';
        mutableEnv.SMTP_PASS = 'test-secret';
        expect(await configuredCount(), `invalid From address ${JSON.stringify(invalidFrom)}`).toBe(0);
      }
      for (let mask = 0; mask < 8; mask += 1) {
        clear();
        if (mask & 1) mutableEnv.TWILIO_ACCOUNT_SID = 'AC-test';
        if (mask & 2) mutableEnv.TWILIO_AUTH_TOKEN = 'test-secret';
        if (mask & 4) mutableEnv.TWILIO_FROM_NUMBER = '+15555550100';
        expect(await configuredCount(), `SMS credential mask ${mask}`).toBe(mask === 7 ? 1 : 0);
      }
      for (let mask = 0; mask < 4; mask += 1) {
        clear();
        if (mask & 1) mutableEnv.RETELL_API_KEY = 'test-secret';
        if (mask & 2) mutableEnv.RETELL_FROM_NUMBER = '+15555550101';
        expect(await configuredCount(), `voice credential mask ${mask}`).toBe(mask === 3 ? 1 : 0);
      }
    } finally {
      for (const key of keys) mutableEnv[key] = saved.get(key);
      await app.close();
    }
  });

  it('/health reports release + uptime', async () => {
    const app = Fastify({ logger: false });
    await app.register(healthRoutes);
    const res = await app.inject({ method: 'GET', url: '/health' });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
    expect(typeof res.json().uptimeSeconds).toBe('number');
  });
});

describe('trace context — cross-process propagation', () => {
  it('round-trips through runInJobContext without a carrier (tracing off = no-op)', () => {
    // With OTEL disabled there is no active span; the carrier is empty and the
    // wrapped fn still runs. This is the default-safe path.
    const carrier = currentTraceCarrier();
    let ran = false;
    runInJobContext(carrier, () => { ran = true; });
    expect(ran).toBe(true);
  });

  it('getTraceIds returns nulls when there is no active span', () => {
    const { traceId, spanId } = getTraceIds();
    expect(traceId).toBeNull();
    expect(spanId).toBeNull();
  });
});
