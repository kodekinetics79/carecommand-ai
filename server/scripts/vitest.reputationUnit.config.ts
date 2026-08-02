import { defineConfig } from 'vitest/config';

// Pure reputation truth/idempotency/Radar tests do not require database or
// dotenv setup. Keeping this focused config prevents unrelated platform-test
// provisioning from obscuring frontend and deterministic helper failures.
export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
  },
});
