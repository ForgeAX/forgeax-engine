import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  root: fileURLToPath(new URL('.', import.meta.url)),
  tsconfig: fileURLToPath(new URL('../../tsconfig.base.json', import.meta.url)),
  test: {
    environment: 'node',
    name: '@forgeax/engine-physics-rapier2d',
    setupFiles: process.env.FORGEAX_TEST_PHYSICS_BACKEND
      ? ['./src/__tests__/support/dual-backend.ts']
      : [],
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.json',
    },
  },
});
