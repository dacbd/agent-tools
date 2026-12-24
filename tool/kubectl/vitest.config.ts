import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          globalSetup: 'test/integration/setup.ts',
          testTimeout: 20_000,
          // Covers downloading the control plane on the first run.
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
