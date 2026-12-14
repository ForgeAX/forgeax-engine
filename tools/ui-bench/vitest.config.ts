import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: '@forgeax/ui-bench',
    environment: 'node',
    include: ['__tests__/**/*.unit.test.ts'],
    testTimeout: 60_000,
    typecheck: { enabled: false },
  },
});
