import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import { selectBrowserExecutable } from '../../scripts/ci/browser-executable.mjs';
import browserLaunch from '../../scripts/ci/browser-launch.json' with { type: 'json' };

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  tsconfig: fileURLToPath(new URL('../../tsconfig.base.json', import.meta.url)),
  server: { fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
  test: {
    name: 'ui-bench-browser',
    include: ['__tests__/**/*.browser.test.ts'],
    fileParallelism: false,
    testTimeout: 120_000,
    browser: {
      enabled: true,
      ui: false,
      headless: true,
      provider: playwright({
        launchOptions: { ...selectBrowserExecutable(browserLaunch), chromiumSandbox: true },
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
});
