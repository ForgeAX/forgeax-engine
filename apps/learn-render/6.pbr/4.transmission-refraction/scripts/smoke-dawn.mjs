#!/usr/bin/env node
// Run the Kernel Dawn cooked-transmission test for the learn-render
// transmission/refraction smoke owners (legacy standard-transmission retired in M7).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAWN_VITEST_CONFIG } from '../../../../../scripts/ci/dawn-gate-roster.mjs';
import { runBrowserCommand } from '../../../../../scripts/ci/run-browser-gate-with-retry.mjs';

const ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));
const VITEST = resolve(ROOT, 'node_modules/vitest/vitest.mjs');
const owner = process.argv[2] ?? 'all';
const result = await runBrowserCommand(
  [
    process.execPath,
    VITEST,
    'run',
    '--config',
    DAWN_VITEST_CONFIG,
    '--project=dawn',
    '--passWithNoTests=false',
    '--maxWorkers=1',
    '--no-file-parallelism',
    '--retry=0',
    'packages/runtime/src/__tests__/cooked-transmission-low-limit.dawn.test.ts',
  ],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      FORGEAX_CI_CORE_VALIDATION: '0',
      FORGEAX_DAWN_ISOLATED: '1',
      FORGEAX_DAWN_ROSTER_SMOKE: '1',
      SMOKE_MIN_FRAMES: process.env.SMOKE_MIN_FRAMES ?? '60',
    },
    timeoutMs: 6 * 60_000,
    label: `transmission-smoke ${owner}`,
    gpuLease: true,
  },
);
if (result.status === 0) {
  console.log(`[transmission-smoke] PASS owner=${owner}`);
}
process.exitCode = result.status;
