import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import { selectBrowserExecutable } from '../../scripts/ci/browser-executable.mjs';
import browserLaunch from '../../scripts/ci/browser-launch.json' with { type: 'json' };
import { originalStartupDocument } from './src/__tests__/startup-document.commands.js';

// This document-local DOM gate needs a real browser, but no renderer shaders or asset cook.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // Transform under the shared compiler policy; tsc owns project references.
  tsconfig: fileURLToPath(new URL('../../tsconfig.base.json', import.meta.url)),
  server: { fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
  test: {
    name: 'ui-blitz-browser',
    include: ['src/**/*.browser.test.ts'],
    fileParallelism: false,
    browser: {
      enabled: true,
      commands: { originalStartupDocument },
      ui: false,
      headless: true,
      provider: playwright({
        launchOptions: { ...selectBrowserExecutable(browserLaunch), chromiumSandbox: true },
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
});
