import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import browserLaunch from '../scripts/ci/browser-launch.json' with { type: 'json' };
import { compatibilityLaunch } from '../scripts/ci/webgpu-compatibility-plan.mjs';
import { createRhiDebugSourceAliases } from './vitest-rhi-debug-source-alias';

const webkit = process.env.FORGEAX_COMPAT_BROWSER === 'webkit';
const phase = process.env.FORGEAX_COMPAT_PHASE ?? 'owners';

const source = (path: string) => fileURLToPath(new URL(`../packages/${path}`, import.meta.url));

// The package under test and its small workspace closure resolve from source, so this lane
// needs no package build and does not import unrelated Pack/App build outputs.
export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  resolve: {
    alias: [
      { find: /^@forgeax\/engine-platform$/, replacement: source('platform/src/index.ts') },
      {
        find: /^@forgeax\/engine-types\/internal\/(rhi|domain-hooks)$/,
        replacement: source('types/src/internal/$1.ts'),
      },
      { find: /^@forgeax\/engine-plugin\/core$/, replacement: source('plugin/src/core.ts') },
      { find: /^#tape-gzip$/, replacement: source('rhi-debug/src/protocol/gzip.ts') },
      { find: /^@forgeax\/engine-math$/, replacement: source('math/src/index.ts') },
      ...createRhiDebugSourceAliases(),
      { find: /^@forgeax\/engine-types$/, replacement: source('types/src/index.ts') },
    ],
  },
  test: {
    name: 'webgpu-compatibility',
    include:
      phase !== 'owners'
        ? ['packages/rhi-debug/src/__tests__/e2e.browser.test.ts']
        : webkit
          ? ['packages/render-kernel/src/__tests__/webgl2-texture-readback.browser.test.ts']
          : ['packages/rhi-debug/src/__tests__/*.browser.test.ts'],
    exclude: [],
    fileParallelism: false,
    passWithNoTests: false,
    retry: 0,
    testTimeout: 30_000,
    browser: {
      enabled: true,
      provider: playwright({
        launchOptions: webkit ? {} : compatibilityLaunch(browserLaunch, phase),
      }),
      instances: [{ browser: webkit ? 'webkit' : 'chromium' }],
      headless: process.env.FORGEAX_BROWSER_HEADLESS !== '0',
    },
  },
  define: { __FORGEAX_COMPAT_PHASE__: JSON.stringify(phase) },
});
