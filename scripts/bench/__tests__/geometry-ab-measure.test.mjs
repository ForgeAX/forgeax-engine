import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyse,
  measureControlWindow,
  measureWindow,
  order,
  summarizeRepeatControl,
  teaching,
  validateVerifyProof,
} from '../lib/geometry-ab-measure.mjs';

function cloneDataset() {
  return structuredClone(teaching());
}

test('T01: accepts a valid 14-window AA + ABBA x 3 dataset and detects improvement over noise', () => {
  const raw = cloneDataset();
  const report = analyse(raw);
  assert.equal(report.rows.length, order.length);
  assert.equal(report.inFlight, 2);
  assert.equal(report.metrics.p50.faster, true);
  assert.equal(report.metrics.mean.faster, true);
  assert.equal(report.verdict, 'frame-improved-pending-quality-and-resource-check');
});

test('T01: rejects mixed resolution, missing frames, wrong window count, and zero intervals', () => {
  const mixedRes = cloneDataset();
  mixedRes.windows[3].context.resolution = '1920x1080';
  assert.throws(() => analyse(mixedRes), /resolution mismatch/);

  const missingFrames = cloneDataset();
  missingFrames.windows[1].samples.pop();
  assert.throws(() => analyse(missingFrames), /sample count/);

  const missingWindows = cloneDataset();
  missingWindows.windows.pop();
  assert.throws(() => analyse(missingWindows), /14 windows/);

  const zeroDt = cloneDataset();
  zeroDt.windows[4].samples[10][0] = 0;
  assert.throws(() => analyse(zeroDt), /equal to 0/);
});

test('T01: rejects readback/capture enabled, invalid timing, missing proof, fallback, identical A/B, and mixed shading', () => {
  const withReadback = cloneDataset();
  withReadback.windows[2].readback = true;
  assert.throws(() => analyse(withReadback), /disable readback and capture/);

  const withCapture = cloneDataset();
  withCapture.windows[5].capture = true;
  assert.throws(() => analyse(withCapture), /disable readback and capture/);

  const invalid = cloneDataset();
  invalid.windows[0].valid = false;
  invalid.windows[0].invalidReasons = ['gpu-busy'];
  assert.throws(() => analyse(invalid), /marked invalid/);

  const noProof = cloneDataset();
  noProof.windows[2].qualityPassed = false;
  assert.throws(() => analyse(noProof), /quality proof/);

  const withFallback = cloneDataset();
  withFallback.windows[3].samples[0][3] = 1;
  assert.throws(() => analyse(withFallback), /triggered fallback/);

  const sameConfig = cloneDataset();
  for (const w of sameConfig.windows) w.variant = 'baseline';
  assert.throws(() => analyse(sameConfig), /identical build and variant/);

  const mixedShading = cloneDataset();
  for (const w of mixedShading.windows) {
    w.context.shading = w.side === 'A' ? 'CompactDeferred-GBuffer' : 'CompactDeferred-VB';
  }
  assert.throws(() => analyse(mixedShading), /shading mismatch/);
});

test('T01: flags serial inFlight=1, dynamic buffer growth, and validates verify proofs + control windows', async () => {
  const serial = cloneDataset();
  for (const w of serial.windows) w.inFlight = 1;
  assert.equal(analyse(serial).verdict, 'serial-in-flight-diagnostic');

  const memGrow = cloneDataset();
  for (const w of memGrow.windows) {
    if (w.side === 'B') w.samples[0][4] += 4096;
  }
  assert.equal(analyse(memGrow).verdict, 'dynamic-buffer-growth-review');

  const aa = summarizeRepeatControl(cloneDataset().windows.slice(0, 2));
  assert.equal(aa.rows.length, 2);
  assert.ok(aa.noise.p50 >= 0);

  await assert.rejects(
    () =>
      measureWindow(
        {
          metadata: {},
          submit: () => Promise.resolve(),
          diagnostics: () => undefined,
        },
        { warmup: 60, frames: 240, inFlight: 2 },
      ),
    /Missing frame diagnostics/,
  );

  const goodProof = {
    mode: 'verify',
    build: '5dd1ed0fdf6-dirty+aabbccddeeff',
    scene: 'bridge',
    sceneId: 'bridge-corridor-100inst',
    assets: 'bridge-160x18-100inst-deadbeef1234',
    targetPx: 1.5,
    views: 'main+csm',
    shading: 'CompactDeferred-GBuffer',
    variant: 'clod-gbuffer',
    resolution: '1280x720',
    qualityPassed: true,
    proof: 'verify:bridge:clod-gbuffer:1234',
    keyframes: [
      {
        keyframe: 0,
        image: { foregroundCoveragePct: 45, magentaFallbackPixels: 0 },
        gpuMatchesCpu: true,
      },
    ],
  };
  const expected = {
    build: '5dd1ed0fdf6-dirty+aabbccddeeff',
    scene: 'bridge',
    sceneId: 'bridge-corridor-100inst',
    assets: 'bridge-160x18-100inst-deadbeef1234',
    targetPx: 1.5,
    views: 'main+csm',
    shading: 'CompactDeferred-GBuffer',
    variant: 'clod-gbuffer',
    resolution: '1280x720',
  };
  assert.equal(validateVerifyProof(goodProof, expected).ok, true);
  assert.equal(
    validateVerifyProof({ ...goodProof, build: '5dd1ed0fdf6-dirty+000000000000' }, expected).ok,
    false,
  );
  assert.equal(
    validateVerifyProof({ ...goodProof, sceneId: 'bridge-corridor-10inst' }, expected).ok,
    false,
  );
  assert.equal(validateVerifyProof({ ...goodProof, targetPx: 3.0 }, expected).ok, false);
  assert.equal(
    validateVerifyProof({ ...goodProof, shading: 'CompactDeferred-VB' }, expected).ok,
    false,
  );
  assert.equal(validateVerifyProof({ ...goodProof, qualityPassed: false }, expected).ok, false);
  assert.equal(validateVerifyProof({ ...goodProof, resolution: '1920x1080' }, expected).ok, false);
  assert.equal(
    validateVerifyProof(
      {
        ...goodProof,
        keyframes: [
          {
            keyframe: 0,
            pixelSha256: 'samehash',
            image: { foregroundCoveragePct: 45, magentaFallbackPixels: 0 },
            gpuMatchesCpu: true,
          },
          {
            keyframe: 1,
            pixelSha256: 'samehash',
            image: { foregroundCoveragePct: 45, magentaFallbackPixels: 0 },
            gpuMatchesCpu: true,
          },
        ],
      },
      expected,
    ).ok,
    false,
  );
  assert.equal(
    validateVerifyProof(
      {
        ...goodProof,
        keyframes: [
          {
            keyframe: 0,
            pixelSha256: 'h0',
            image: { foregroundCoveragePct: 45, overexposedPct: 55, magentaFallbackPixels: 0 },
            gpuMatchesCpu: true,
          },
        ],
      },
      expected,
    ).ok,
    false,
  );
  assert.equal(
    validateVerifyProof(
      {
        ...goodProof,
        keyframes: [
          {
            keyframe: 0,
            pixelSha256: 'h0',
            image: { foregroundCoveragePct: 45, magentaFallbackPixels: 0 },
            referenceDiff: { mae: 25 },
            gpuMatchesCpu: true,
          },
        ],
      },
      expected,
    ).ok,
    false,
  );
  assert.equal(
    validateVerifyProof(
      {
        ...goodProof,
        keyframes: [
          {
            keyframe: 0,
            image: { foregroundCoveragePct: 0, magentaFallbackPixels: 2 },
            gpuMatchesCpu: false,
          },
        ],
      },
      expected,
    ).ok,
    false,
  );

  const ctrl = await measureControlWindow(
    {
      submit: () => new Promise((resolve) => setTimeout(resolve, 0)),
      diagnostics: () => undefined,
    },
    { warmup: 60, frames: 240, inFlight: 2 },
  );
  assert.equal(ctrl.clusterLodActive, false);
  assert.equal(ctrl.cpuCutEvalP50Ms, null);
  assert.equal(ctrl.meanClusterSubmittedTriangles, null);
  assert.equal(ctrl.maxFallbacks, null);
  assert.equal(ctrl.peakDynamicBufferBytes, null);
});

test('cluster-lod-ab.mjs forwards --tier and --clod-opt-a in isolated verify subprocesses and accepts --clod-opt alias', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const src = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../cluster-lod-ab.mjs'),
    'utf8',
  );
  assert.match(src, /parseJsonFlag\('--clod-opt-a='\)\s*\?\?\s*parseJsonFlag\('--clod-opt='\)/);
  assert.match(src, /`--tier=\$\{TIER\}`/);
  assert.match(src, /`--clod-opt-a=\$\{JSON\.stringify\(clodExtra\)\}`/);
});
