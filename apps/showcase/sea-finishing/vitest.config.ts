import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: '@forgeax/app-showcase-sea-finishing',
    environment: 'node',
    include: ['assets/**/__tests__/**/*.test.ts'],
  },
});
