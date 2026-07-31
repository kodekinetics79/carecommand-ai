import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../config/env', () => ({
  env: {
    QUEUES_ENABLED: false,
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgresql://app_rls:test-only@127.0.0.1:5432/test',
  },
}));

let enqueueAutopilotExecution: typeof import('../workers/queues').enqueueAutopilotExecution;
let autopilotQueue: typeof import('../workers/queues').autopilotQueue;

beforeAll(async () => {
  ({ enqueueAutopilotExecution, autopilotQueue } = await import('../workers/queues'));
});

describe('Autopilot queue capability truthfulness', () => {
  it('reports disabled without calling the no-op queue or claiming queued', async () => {
    const add = vi.spyOn(autopilotQueue, 'add');
    const result = await enqueueAutopilotExecution({
      approvalId: '00000000-0000-4000-8000-000000000001',
      tenantId: '00000000-0000-4000-8000-000000000002',
    });
    expect(result).toMatchObject({ state: 'disabled' });
    expect(add).not.toHaveBeenCalled();
  });
});
