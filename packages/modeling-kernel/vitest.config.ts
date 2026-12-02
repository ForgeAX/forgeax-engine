import { configDefaults, defineProject } from 'vitest/config';

export default defineProject({
  test: {
    environment: 'node',
    name: '@forgeax/modeling-kernel',
    exclude: [...configDefaults.exclude, '**/*.dawn.test.ts'],
    passWithNoTests: true,
  },
});
