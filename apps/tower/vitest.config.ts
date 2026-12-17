import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'astral-clocktower-demo',
    environment: 'node',
    include: ['assets/**/__tests__/**/*.test.ts'],
  },
});
