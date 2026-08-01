import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
    setupFiles: [
      './server/test/setupReceptionistBackendControlNetworkFence.ts',
      './server/test/setupPlatformDatabase.ts',
    ],
  },
});
