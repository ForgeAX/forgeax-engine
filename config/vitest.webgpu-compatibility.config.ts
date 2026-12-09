import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import browserLaunch from '../scripts/ci/browser-launch.json' with { type: 'json' };
import { compatibilityLaunch } from '../scripts/ci/webgpu-compatibility-plan.mjs';

const webkit = process.env.FORGEAX_COMPAT_BROWSER === 'webkit';
const phase = process.env.FORGEAX_COMPAT_PHASE ?? 'owners';

const source = (path: string) => fileURLToPath(new URL(`../packages/${path}`, import.meta.url));

// The adapter under test and its small workspace closure resolve from source, so this lane
// needs no package build and does not import unrelated Pack/App build outputs.
export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  resolve: {
    alias: [
      {
        find: /^@forgeax\/engine-rhi\/(webgpu-dictionaries|float-texture-capabilities|errors)$/,
        replacement: source('rhi/src/$1.ts'),
      },
      { find: /^@forgeax\/engine-rhi$/, replacement: source('rhi/src/index.ts') },
      { find: /^@forgeax\/engine-platform$/, replacement: source('platform/src/index.ts') },
      { find: /^@forgeax\/engine-types$/, replacement: source('types/src/index.ts') },
    ],
  },
  test: {
    name: 'webgpu-compatibility',
    include:
      phase !== 'owners'
        ? ['packages/rhi-debug/src/webgpu-adapter/__tests__/compatibility-profile.browser.test.ts']
        : webkit
          ? ['packages/render-kernel/src/__tests__/webgl2-texture-readback.browser.test.ts']
          : ['packages/rhi-debug/src/webgpu-adapter/__tests__/*.browser.test.ts'],
    exclude: phase === 'owners' ? ['**/compatibility-profile.browser.test.ts'] : [],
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
