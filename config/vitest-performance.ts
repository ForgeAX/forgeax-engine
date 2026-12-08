import { resolve } from 'node:path';
import { defineConfig, defineProject } from 'vitest/config';
import { REPOSITORY_ROOT, sharedVitestConfig } from './vitest-shared';

export const performanceProjects = [
  defineProject({
    test: {
      name: 'ecs-perf',
      environment: 'node',
      testTimeout: 30_000,
      include: ['packages/ecs/src/**/*.perf.test.ts'],
    },
  }),
  defineProject({
    test: {
      name: 'render-perf',
      environment: 'node',
      include: [
        'packages/render/src/**/*.perf.test.ts',
        'packages/render/src/**/render-perf/*.bench.test.ts',
      ],
    },
  }),
];

// All three projects also run through the full workspace with these definitions.
export default defineConfig({
  ...sharedVitestConfig,
  test: {
    ...sharedVitestConfig.test,
    projects: [...performanceProjects, resolve(REPOSITORY_ROOT, 'packages/modeling')],
  },
});
