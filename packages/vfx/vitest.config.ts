import { fileURLToPath } from 'node:url';
import { createRenderSourceAliases } from '../../config/vitest-render-source-alias';
import { defineProject } from 'vitest/config';

export default defineProject({
  root: fileURLToPath(new URL('.', import.meta.url)),
  tsconfig: fileURLToPath(new URL('./tsconfig.test.json', import.meta.url)),
  resolve: { alias: [
    ...createRenderSourceAliases(),
    { find: /^@forgeax\/engine-vfx$/, replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)) },
    { find: '@forgeax/engine-vfx/internal', replacement: fileURLToPath(new URL('./src/internal.ts', import.meta.url)) },
  ] },
  test: {
    environment: 'node',
    name: '@forgeax/engine-vfx',
    benchmark: {
      include: ['src/**/__tests__/**/*.bench.ts'],
      exclude: ['**/dist/**', '**/node_modules/**'],
      reporters: ['default'],
    },
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.test.json',
    },
    include: ['src/**/__tests__/**/*.test.ts', 'src/**/__tests__/**/*.test-d.ts'],
    exclude: ['**/dist/**', '**/node_modules/**', '**/*.dawn.test.ts', '**/*.browser.test.ts'],
  },
});
