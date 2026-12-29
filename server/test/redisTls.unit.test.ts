import { afterEach, describe, expect, it, vi } from 'vitest';

// Managed Redis providers can require TLS while handing out a redis:// URL, with
// TLS as a separate setting. Both Redis clients in the app (BullMQ queues and the
// Retell rate store) must honour it, or production cannot boot.

const bullMq = vi.hoisted(() => ({ connections: [] as unknown[] }));
const ioRedis = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock('bullmq', () => ({
  Queue: class {
    constructor(_name: string, options: { connection: unknown }) {
      bullMq.connections.push(options.connection);
    }
  },
}));

vi.mock('ioredis', () => ({
  default: class {
    constructor(_url: string, options: Record<string, unknown>) {
      ioRedis.options.push(options);
    }
    on() {}
    disconnect() {}
    async connect() {
      throw new Error('no server in this unit test');
    }
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  bullMq.connections.length = 0;
  ioRedis.options.length = 0;
});

async function connectWith(url: string, redisTls: string) {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('QUEUES_ENABLED', 'true');
  vi.stubEnv('REDIS_URL', url);
  vi.stubEnv('REDIS_TLS', redisTls);
  vi.resetModules();
  const { redisConnection } = await import('../workers/queues');
  const { retellRateStore } = await import('../lib/receptionist/retellRateStore');
  await retellRateStore.eval('return 1', 0).catch(() => {});
  return {
    queues: (redisConnection as { tls?: unknown }).tls,
    rateStore: ioRedis.options[0]?.tls,
  };
}

describe('Redis TLS', () => {
  it('uses TLS for a redis:// URL when REDIS_TLS is on', async () => {
    const tls = await connectWith('redis://default:secret@cache.example.com:13468', 'true');

    expect(tls.queues).toEqual({ servername: 'cache.example.com' });
    expect(tls.rateStore).toEqual({ servername: 'cache.example.com' });
  });

  it('uses TLS for a rediss:// URL without the setting', async () => {
    const tls = await connectWith('rediss://cache.example.com:6380', '');

    expect(tls.queues).toEqual({ servername: 'cache.example.com' });
    expect(tls.rateStore).toEqual({ servername: 'cache.example.com' });
  });

  it('stays plaintext for a local redis:// URL', async () => {
    const tls = await connectWith('redis://localhost:6379', 'false');

    expect(tls.queues).toBeUndefined();
    expect(tls.rateStore).toBeUndefined();
  });

  it('sends no server name for an IP address', async () => {
    const tls = await connectWith('redis://10.0.0.5:6379', 'true');

    expect(tls.queues).toEqual({});
    expect(tls.rateStore).toEqual({});
  });
});
