import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    environment: 'node',
    name: '@forgeax/engine-render-kernel',
    include: ['src/**/*.unit.test.ts'],
    passWithNoTests: false,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'scripts/**',
      '**/*.browser.test.ts',
      '**/*.browser-no-webgpu.test.ts',
      '**/*.dawn.test.ts',
      '**/*.desktop.test.ts',
    ],
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.json',
    },
  },
});
