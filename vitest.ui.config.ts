import { defineConfig } from 'vitest/config';

/** DOM-only suites do not need database/platform bootstrap. Keeping this
 * separate makes frontend truthfulness checks deterministic and portable. */
export default defineConfig({
  test: {
    environment: 'jsdom',
    fileParallelism: false,
    include: ['server/test/**/*.unit.test.tsx', 'server/test/**/*.ui.test.tsx'],
  },
});
