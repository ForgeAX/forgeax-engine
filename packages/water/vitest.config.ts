import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/__tests__/**/*.test.ts'],
    // The root `browser` and `dawn` projects own these files.
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts', '**/*.dawn.test.ts'],
    environment: 'node',
    benchmark: { include: ['bench/**/*.bench.ts'] },
  },
});
