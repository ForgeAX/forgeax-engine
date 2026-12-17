#!/usr/bin/env node
// Orchestrates matched-workload Single-Variable A/B Benchmark:
//   A (Baseline): Node.js + forgeax-native.darwin-arm64.node (fine-grained N-API)
//   B (Candidate JIT): forgeax-v8-host (V8 13.6 + pure C-ABI + FXC2/FXU1 auto-batching)
//   C (Candidate --jitless): forgeax-v8-host --jitless (iOS W^X simulation)
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..', '..');
const hostBin = join(pkgRoot, 'v8-host', 'build', 'forgeax-v8-host');
const bundleOut = '/tmp/forgeax-ab-workload.mjs';

// 1. Bundle ab_workload.mjs into a single Zero-Node ESM bundle via bun build
const build = spawnSync(
  'bun',
  ['build', join(here, 'ab_workload.mjs'), '--outfile', bundleOut, '--target', 'browser', '--format', 'esm'],
  { encoding: 'utf8' },
);
if (build.status !== 0) {
  console.error('bun build failed:', build.stderr);
  process.exit(1);
}

// Verify ZERO node:* imports in the workload bundle!
const scan = spawnSync(process.execPath, [join(pkgRoot, 'scripts', 'verify-native.mjs'), 'scan-node', bundleOut], {
  encoding: 'utf8',
});
if (scan.status !== 0) {
  console.error('scan-node failed:', scan.stdout, scan.stderr);
  process.exit(1);
}
process.stdout.write(scan.stdout);

function parseAbResult(stdout) {
  const line = stdout.split('\n').find((l) => l.startsWith('__AB_RESULT__='));
  if (!line) throw new Error(`Missing __AB_RESULT__ in output:\n${stdout}`);
  return JSON.parse(line.slice('__AB_RESULT__='.length));
}

// 2. Run Baseline A: Node.js + N-API .node addon
const nodeRunnerCode = `
import { createRequire } from 'node:module';
import { runMatchedWorkload } from '${bundleOut}';
const req = createRequire(import.meta.url);
const addon = req('${join(pkgRoot, 'native', `forgeax-native.${process.platform}-${process.arch}.node`)}');
await runMatchedWorkload(addon, 'node-napi');
`;
const tA0 = performance.now();
const runA = spawnSync(process.execPath, ['--input-type=module', '-e', nodeRunnerCode], {
  encoding: 'utf8',
});
const wallA = Number((performance.now() - tA0).toFixed(2));
if (runA.status !== 0) {
  console.error('Baseline Node N-API failed:\n', runA.stderr);
  process.exit(1);
}
const resA = parseAbResult(runA.stdout);
resA.wallMs = wallA;

// 3. Run Candidate B: forgeax-v8-host (JIT)
const tB0 = performance.now();
const runB = spawnSync(hostBin, [bundleOut], { encoding: 'utf8' });
const wallB = Number((performance.now() - tB0).toFixed(2));
if (runB.status !== 0) {
  console.error('Candidate V8 Host JIT failed:\n', runB.stderr, runB.stdout);
  process.exit(1);
}
const resB = parseAbResult(runB.stdout);
resB.mode = 'v8-host-jit';
resB.wallMs = wallB;

// 4. Run Candidate C: forgeax-v8-host (--jitless)
const tC0 = performance.now();
const runC = spawnSync(hostBin, ['--jitless', bundleOut], { encoding: 'utf8' });
const wallC = Number((performance.now() - tC0).toFixed(2));
if (runC.status !== 0) {
  console.error('Candidate V8 Host --jitless failed:\n', runC.stderr, runC.stdout);
  process.exit(1);
}
const resC = parseAbResult(runC.stdout);
resC.mode = 'v8-host-jitless';
resC.wallMs = wallC;

// 5. Parity assertions (identical Canvas2D checksum, UI state, and Metal 3D GPU clear pixel!)
if (resA.c2dChecksum !== resB.c2dChecksum || resB.c2dChecksum !== resC.c2dChecksum) {
  throw new Error(
    `Canvas2D pixel checksum drift! A=${resA.c2dChecksum} B=${resB.c2dChecksum} C=${resC.c2dChecksum}`,
  );
}
if (resA.finalUiText !== resB.finalUiText || resB.finalUiText !== resC.finalUiText) {
  throw new Error(`UI text drift! A=${resA.finalUiText} B=${resB.finalUiText} C=${resC.finalUiText}`);
}
if (resB.gpuPixel[0] < 48 || resB.gpuPixel[0] > 54 || resB.gpuPixel[2] < 226 || resB.gpuPixel[3] !== 255) {
  throw new Error(`Unexpected 3D Metal clear pixel: ${JSON.stringify(resB.gpuPixel)}`);
}

console.log('\n=== MATCHED-WORKLOAD SINGLE-VARIABLE A/B REPORT ===');
console.log(JSON.stringify({ baseline: resA, v8HostJit: resB, v8HostJitless: resC }, null, 2));
const c2dSpeedup = (resA.canvas2d.p50Ms / Math.max(resB.canvas2d.p50Ms, 0.0001)).toFixed(2);
const uiSpeedup = (resA.uiMutations.p50Ms / Math.max(resB.uiMutations.p50Ms, 0.0001)).toFixed(2);
console.log(
  `\n[SUMMARY] GPU=${resB.adapterName} (${resB.backendName}) | 3D clear px=(${resB.gpuPixel.join(',')}) | Canvas2D checksum=${resB.c2dChecksum} (EXACT MATCH)`,
);
console.log(
  `[SPEEDUP] Canvas2D P50: ${resA.canvas2d.p50Ms}ms (Node N-API) -> ${resB.canvas2d.p50Ms}ms (V8 C-ABI FXC2) [${c2dSpeedup}x] | --jitless=${resC.canvas2d.p50Ms}ms`,
);
console.log(
  `[SPEEDUP] UI Batch P50: ${resA.uiMutations.p50Ms}ms (Node N-API) -> ${resB.uiMutations.p50Ms}ms (V8 C-ABI FXU1) [${uiSpeedup}x] | --jitless=${resC.uiMutations.p50Ms}ms`,
);
console.log(
  `[STARTUP] Wall total: Node=${resA.wallMs}ms | V8-JIT=${resB.wallMs}ms | V8-jitless=${resC.wallMs}ms | 4-Worker stress=${resB.workerStressMs}ms`,
);
