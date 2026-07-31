import 'dotenv/config';
import { randomUUID } from 'node:crypto';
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

const previousIngressMode = process.env.INGRESS_MODE;
const previousTrustedProxyCidrs = process.env.TRUSTED_PROXY_CIDRS;
process.env.INGRESS_MODE = 'direct';
// A populated allowlist must remain inert unless trusted_proxy is explicit.
process.env.TRUSTED_PROXY_CIDRS = '127.0.0.1/32';

const { buildApp } = await import('../app');
const { platformDb } = await import('../lib/platformDb');
const { fixtureDb } = await import('./helpers/fixtureDb');
const { hashV } = await import('../lib/platformAuth');
const { generatePasswordHash } = await import('../lib/security');

let app: FastifyInstance;
const userId = randomUUID();

beforeAll(async () => {
  app = await buildApp();
  await fixtureDb.platformUser.create({
    data: {
      id: userId,
      email: `direct-ingress-${userId}@platform.test`,
      name: 'Direct ingress audit fixture',
      passwordHash: await generatePasswordHash('Correct-direct-ingress-password-2026!'),
      role: 'PLATFORM_ADMIN',
      status: 'active',
    },
  });
}, 60_000);

afterAll(async () => {
  try {
    await fixtureDb.platformAuditEvent.deleteMany({ where: { platformUserId: userId } });
    await fixtureDb.platformUser.delete({ where: { id: userId } });
    const remaining = await fixtureDb.platformUser.count({ where: { id: userId } });
    if (remaining !== 0) throw new Error('Direct ingress platform fixture cleanup was incomplete');
  } finally {
    await app?.close();
    await platformDb.$disconnect();
    await fixtureDb.$disconnect();
    if (previousIngressMode === undefined) delete process.env.INGRESS_MODE;
    else process.env.INGRESS_MODE = previousIngressMode;
    if (previousTrustedProxyCidrs === undefined) delete process.env.TRUSTED_PROXY_CIDRS;
    else process.env.TRUSTED_PROXY_CIDRS = previousTrustedProxyCidrs;
  }
});

describe('platform audit ingress IP posture', () => {
  it('ignores forwarded client IP headers in direct mode', async () => {
    const forwardedIp = '203.0.113.211';
    const userAgent = `direct-ingress-${userId}`;
    const response = await app.inject({
      method: 'POST',
      url: '/v1/platform/auth/login',
      headers: { 'x-forwarded-for': forwardedIp, 'user-agent': userAgent },
      payload: { email: `direct-ingress-${userId}@platform.test`, password: 'Wrong-direct-ingress-password!' },
    });
    expect(response.statusCode).toBe(401);

    const audit = await platformDb.platformAuditEvent.findFirstOrThrow({
      where: { platformUserId: userId, action: 'platform.login.failed' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.ipHash).toBe(hashV('127.0.0.1'));
    expect(audit.ipHash).not.toBe(hashV(forwardedIp));
    expect(audit.userAgentHash).toBe(hashV(userAgent));
  });
});
