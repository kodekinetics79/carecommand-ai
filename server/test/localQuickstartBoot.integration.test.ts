import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

let app: FastifyInstance;

beforeAll(async () => {
  const platform = new URL(process.env.PLATFORM_DATABASE_URL!);
  const migration = new URL(process.env.DATABASE_MIGRATION_URL!);
  expect(platform.pathname).toBe(migration.pathname);
  expect(
    platform.username === 'app_platform'
    || platform.searchParams.get('options') === '-c role=app_platform',
  ).toBe(true);

  const { buildApp } = await import('../app');
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  await app?.close();
  const [{ fixtureDb }, { platformDb }] = await Promise.all([
    import('./helpers/fixtureDb'),
    import('../lib/platformDb'),
  ]);
  await Promise.all([fixtureDb.$disconnect(), platformDb.$disconnect()]);
});

describe('local quickstart API boot', () => {
  it('boots with the separate local platform principal and exposes staff authentication', async () => {
    const live = await app.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: 'ok' });

    const auth = await app.inject({
      method: 'POST', url: '/v1/auth/login',
      payload: { email: 'nobody@example.test', password: 'NotARealPassword!' },
    });
    expect(auth.statusCode).toBe(401);
    expect(auth.json().message).toBe('Invalid credentials or account temporarily unavailable.');
  });
});
