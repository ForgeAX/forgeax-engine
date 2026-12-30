import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { format } from 'node:util';
import { summarizeGpu } from '../assets/systems/light-shaft-telemetry.ts';
import { primarySun } from '../assets/shared/scene-defaults.ts';
import { alphaIntegrity, bloomMetrics, checkPixels, occlusionMetrics, regions } from './shaft-metrics.mjs';

const output = fileURLToPath(new URL('../artifacts/dawn-smoke/', import.meta.url));
mkdirSync(output, { recursive: true });
const width = 1280, height = 720;
const result = {
  width, height, regions, packs: {}, completed: { alpine: 0, atrium: 0 },
  screenshots: [], captures: {}, performance: {}, errors: [], failures: [],
};
const check = (ok, message) => { if (!ok) result.failures.push(message); };
const logError = console.error;
console.error = (...args) => {
  result.errors.push(format(...args));
  logError(...args);
};

function percentile(values, p = 0.5) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

async function main() {
  const { create, globals } = await import('upstream-webgpu');
  Object.assign(globalThis, globals);
  navigator.gpu = create(['disable-dawn-features=timestamp_quantization']);
  const { buildScenes } = await import('./dawn-scenes.mjs');
  const { png, summarize } = await import('./dawn-capture.mjs');
  const { attachGpuDeviceRecorder } = await import('@forgeax/engine/rhi-debug');
  const { createKernelCompatRenderer } = await import('@forgeax/engine/runtime');
  const { standard3dBrowserPlugin } = await import(
    new URL('../../../packages/render-kernel/dist/plugins/standard-3d-browser.mjs', import.meta.url).href
  );
  const { buildEngineShaderTemplateManifest } = await import('@forgeax/engine/vite-plugin-shader');
  const { Camera, DirectionalLight, DEFAULT_STANDARD_PROFILE, DepthOfField, VolumetricFog,
    VolumetricFogSamplingValue } = await import('@forgeax/engine/render');
  const { propagateTransforms, worldDespawnScene } = await import('@forgeax/engine/scene');

  const optimizedProfile = {
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    atmosphere: { aerialPerspectiveQuality: 'fast' },
    ambientOcclusion: { ...DEFAULT_STANDARD_PROFILE.ambientOcclusion, enabled: false },
  };
  const shaderManifestUrl = URL.createObjectURL(new Blob([
    JSON.stringify(await buildEngineShaderTemplateManifest()),
  ], { type: 'application/json' }));

  // Phase 1: RHI Debug Tape & Pixel Equivalence Verification
  {
    const { world, assets, instantiate } = await buildScenes(result.packs);
    let active = instantiate('alpine');
    let recorder, device, renderer, lease, boundary;
    try {
      const host = (await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        assets, width, height, outputFormat: 'rgba8unorm', renderBackend: 'webgpu',
        standardProfile: optimizedProfile,
        bundler: { shaderManifestUrl }, gpuPassTiming: {},
        gpuDeviceObserver: {
          async deviceCreated(gpu) {
            device = gpu;
            gpu.addEventListener('uncapturederror', event => result.errors.push(event.error.message));
            recorder = (await attachGpuDeviceRecorder(gpu)).unwrap();
          },
          frameSubmitted() { boundary = recorder.frameBoundary(); },
        },
      })).unwrap();
      renderer = host.renderer;
      renderer.subscribe(event => {
        if (event.kind === 'error') result.errors.push(event.error.message ?? String(event.error));
      });
      (await host.initialization).unwrap();
      assert.ok(device && recorder, 'Missing Dawn device or RHI recorder');
      result.backend = renderer.inspect().capabilities.backendKind;
      assert.equal(result.backend, 'webgpu');

      async function draw(scene, capture = false) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const deadline = Date.now() + 90000;
        do {
          if (capture) renderer.requestObservation(['final-display']).unwrap();
          const receipt = renderer.draw({ source: lease }).unwrap();
          (await receipt.completed).unwrap();
          if (boundary) (await boundary).unwrap();
          if (receipt.presentation === 'ready') {
            result.completed[scene]++;
            return receipt;
          }
          if (receipt.preparationCompleted) (await receipt.preparationCompleted).unwrap();
          if (receipt.observationDomains?.length) {
            (await renderer.observe(receipt, { include: receipt.observationDomains })).unwrap();
          }
        } while (Date.now() < deadline);
        throw new Error('Timed out waiting for a ready ' + scene + ' frame');
      }

      async function picture(scene, name, frames, debugKey = null, debugOptions = {}) {
        for (let i = 1; i < frames; i++) await draw(scene);
        let pending;
        if (debugKey) {
          pending = recorder.captureFrame({ snapshotTimeoutMs: 60000 });
          (await recorder.frameBoundary()).unwrap();
        }
        const receipt = await draw(scene, true);
        const include = debugKey ? ['final-display', 'timings'] : ['final-display'];
        const observed = (await renderer.observe(receipt, { include })).unwrap();
        const display = observed.observations.find(o => o.domain === 'final-display');
        assert.ok(display?.bytes instanceof Uint8Array, 'Missing final-display bytes');
        const { bytesPerRow, format } = display.metadata;
        assert.ok(bytesPerRow >= width * 4 && display.bytes.length >= bytesPerRow * height);
        const bytes = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) {
          bytes.set(display.bytes.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
        }
        if (format?.startsWith('bgra')) {
          for (let i = 0; i < bytes.length; i += 4) [bytes[i], bytes[i + 2]] = [bytes[i + 2], bytes[i]];
        }
        const image = { width, height, bytes };
        if (name) {
          const file = 'dawn-' + name + '.png';
          writeFileSync(join(output, file), png(image));
          result.screenshots.push({ file, frameId: receipt.frameId, metadata: display.metadata });
        }
        if (debugKey) {
          const tape = (await pending).unwrap();
          writeFileSync(join(output, debugKey + '.rhitape'), tape.bytes);
          const info = renderer.inspect().lightShafts ?? null;
          result.captures[debugKey] = summarize(
            tape.bytes, info, observed.timings, scene, check, { ...debugOptions, label: debugKey },
          );
        }
        return image;
      }

      lease = renderer.attach(world).unwrap();
      let historyVersion = 0;
      function resetTemporalHistory() {
        historyVersion = (historyVersion + 1) >>> 0;
        world.set(active.camera, Camera, { historyVersion }).unwrap();
      }
      function sun(patch) {
        world.set(active.sun, DirectionalLight, patch).unwrap();
        resetTemporalHistory();
      }
      for (const [label, alpineFlag] of [['alpine', true], ['atrium', false]]) {
        const s = primarySun(alpineFlag).shafts;
        check(s.occlusionMaskDarkness >= 0 && s.occlusionMaskDarkness <= 1, label + ' darkness out of valid [0,1]');
        check(s.occlusionDepthRange >= 0.1 && s.occlusionDepthRange <= 5000, label + ' depthRange out of valid [0.1,5000]');
        check(s.bloomScale >= 0 && s.bloomScale <= 10, label + ' bloomScale out of valid [0,10]');
        check(s.bloomThreshold >= 0 && s.bloomThreshold <= 4, label + ' bloomThreshold out of valid [0,4]');
        check(s.bloomMaxBrightness >= 0 && s.bloomMaxBrightness <= 100, label + ' bloomMaxBrightness out of valid [0,100]');
        check(s.bloomTint.every(c => c >= 0 && c <= 1), label + ' bloomTint out of valid [0,1]^3');
      }
      const alpineHero = await picture('alpine', 'preset2-alpine-full', 60, 'alpine');
      result.alphaCheck = { alpine: alphaIntegrity(alpineHero) };
      check(result.alphaCheck.alpine.semiA === 0,
        'Expected Scene A semiA === 0, got ' + result.alphaCheck.alpine.semiA);
      sun({ lightShaftBloom: false, lightShaftOcclusion: true, occlusionMaskDarkness: 0.05 });
      const occOn = await picture('alpine', 'preset1-occ-on', 24);
      sun({ lightShaftOcclusion: false });
      const occOff = await picture('alpine', 'preset1-occ-off', 24);
      sun({ lightShaftOcclusion: true, occlusionMaskDarkness: 1 });
      const neutral = await picture('alpine', null, 24);
      result.occlusion = occlusionMetrics(occOn, occOff, neutral);

      // Preset 5 (valley three consumers: atmosphere + height fog + volumetric fog)
      sun({ lightShaftOcclusion: true, occlusionMaskDarkness: 0.012, occlusionDepthRange: 1200, lightShaftBloom: false });
      const valleyFog = world.spawn({ component: VolumetricFog, data: {
        light: active.sun, sampling: VolumetricFogSamplingValue.uniform,
        boundsMin: [0, 12.5, -50], boundsMax: [220, 77.5, 130],
        extinction: [0.00032, 0.00032, 0.00032], albedo: [0.55, 0.65, 0.78],
        emission: [0, 0, 0], anisotropy: 0.62, maxDistance: 600,
      } }).unwrap();
      await picture('alpine', 'preset5-three-consumers', 12);
      const preset5Consumers = renderer.inspect().lightShafts?.occlusion?.consumers;
      check(preset5Consumers?.atmosphere && preset5Consumers?.analyticFog && preset5Consumers?.volumetricFog,
        'Preset 5 expected all three occlusion consumers active');
      world.despawn(valleyFog).unwrap();

      worldDespawnScene(world, active.root).unwrap();
      active = instantiate('atrium');
      resetTemporalHistory();
      const bloomOn = await picture('atrium', 'preset3-atrium-bloom-on', 60, 'atrium');
      result.alphaCheck.atrium = alphaIntegrity(bloomOn);
      check(result.alphaCheck.atrium.semiA === 0,
        'Expected Scene B semiA === 0, got ' + result.alphaCheck.atrium.semiA);
      sun({ lightShaftBloom: false });
      const bloomOff = await picture('atrium', 'preset3-atrium-bloom-off', 24);
      result.bloom = bloomMetrics(bloomOn, bloomOff);
      checkPixels(result, check);
      // Exercise both optional neighbors of bloom after the unmodified preset A/B.
      sun({ lightShaftBloom: true });
      world.addComponent(active.camera, { component: DepthOfField,
        data: { focusDistance: 12, fStop: 2.8, maxRadiusPixels: 8 } }).unwrap();
      world.spawn({ component: VolumetricFog, data: {
        light: active.sun, sampling: VolumetricFogSamplingValue.uniform,
        boundsMin: [-10, 0, -12], boundsMax: [10, 14, 14],
        extinction: [0.0045, 0.0045, 0.0045], albedo: [0.92, 0.95, 1],
        emission: [0, 0, 0], anisotropy: 0.55, maxDistance: 60,
      } }).unwrap();
      await picture('atrium', null, 12, 'atriumNeighbors', { withOptionalNeighbors: true });
      assert.ok(result.completed.alpine >= 60 && result.completed.atrium >= 60);
      await device.queue.onSubmittedWorkDone();
    } finally {
      lease?.dispose();
      if (renderer) (await renderer.dispose()).unwrap();
      if (recorder) (await recorder.dispose()).unwrap();
      device?.destroy();
    }
    await new Promise(r => setTimeout(r, 600));
  }

  // Phase 2: Clean Steady-State Dawn Timing Benchmark (no RHI recorder / no pixel readback).
  // Uses Metal hardware timestamp union (frameGpuMs) to avoid dawn.node's 16 ms AsyncRunner setTimeout quantization.
  {
    const { world, assets, instantiate } = await buildScenes();
    let active = instantiate('alpine');
    let benchDevice, benchRenderer, benchLease;
    try {
      const host = (await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        assets, width, height, outputFormat: 'rgba8unorm', renderBackend: 'webgpu',
        standardProfile: optimizedProfile,
        bundler: { shaderManifestUrl },
        gpuPassTiming: { maxFramesInFlight: 8, retentionFrames: 8 },
        gpuDeviceObserver: {
          deviceCreated(gpu) {
            benchDevice = gpu;
            gpu.addEventListener('uncapturederror', event => result.errors.push(event.error.message));
          },
        },
      })).unwrap();
      benchRenderer = host.renderer;
      (await host.initialization).unwrap();
      benchLease = benchRenderer.attach(world).unwrap();

      async function stepReady() {
        const deadline = Date.now() + 90000;
        do {
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const receipt = benchRenderer.draw({ source: benchLease }).unwrap();
          (await receipt.completed).unwrap();
          if (receipt.presentation === 'ready') return;
          if (receipt.preparationCompleted) (await receipt.preparationCompleted).unwrap();
        } while (Date.now() < deadline);
        throw new Error('Timed out waiting for ready benchmark frame');
      }

      async function measureScene(sceneName, warmupFrames = 60, sampleFrames = 35) {
        for (let i = 0; i < warmupFrames; i++) await stepReady();
        await benchDevice.queue.onSubmittedWorkDone();
        const cpuSamples = [], gpuFrameSamples = [], lightShaftGpuSamples = [], dawnTickWallSamples = [];
        const pendingBatch = [];
        async function flushPendingBatch() {
          if (!pendingBatch.length) return;
          const batch = pendingBatch.splice(0, pendingBatch.length);
          const tBatchStart = batch[0].t0;
          await Promise.all(batch.map(item => item.receipt.completed.then(r => r.unwrap())));
          const tBatchDone = performance.now();
          const perFrameWall = (tBatchDone - tBatchStart) / batch.length;
          for (const item of batch) dawnTickWallSamples.push(perFrameWall);
          const settled = await Promise.all(
            batch.map(item => benchRenderer.observe(item.receipt, { include: ['timings'] })),
          );
          for (const res of settled) {
            const obs = res.unwrap();
            if (obs.timings?.frame) {
              const summary = summarizeGpu(obs.timings.frame);
              if (summary.frameGpuMs != null) gpuFrameSamples.push(summary.frameGpuMs);
              // Unrelated passes such as depth-velocity can lack timestamps.
              // Require all of the shaft passes, including the final Apply.
              if (summary.lightShaftMs != null && summary.passes.every(p => Number.isFinite(p.ms)) &&
                  summary.passes.length === (sceneName === 'alpine' ? 9 : 5)) {
                lightShaftGpuSamples.push(summary.lightShaftMs);
              }
            }
          }
        }
        for (let i = 0; i < sampleFrames; i++) {
          const t0 = performance.now();
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const receipt = benchRenderer.draw({ source: benchLease }).unwrap();
          const t1 = performance.now();
          assert.equal(receipt.presentation, 'ready', 'Expected steady-state ready frame in ' + sceneName);
          cpuSamples.push(t1 - t0);
          pendingBatch.push({ receipt, t0 });
          if (pendingBatch.length >= 4) await flushPendingBatch();
        }
        await flushPendingBatch();
        assert.ok(gpuFrameSamples.length >= Math.floor(sampleFrames * 0.8),
          'Insufficient GPU timestamp samples for ' + sceneName);
        assert.ok(lightShaftGpuSamples.length >= Math.floor(sampleFrames * 0.8),
          'Missing complete shaft timestamps for ' + sceneName);
        const shaftMedian = percentile(lightShaftGpuSamples, 0.5);
        check(shaftMedian < 1, sceneName + ' shaft GPU p50 must be below 1 ms, got ' + shaftMedian);
        const gpuFrameP50Ms = percentile(gpuFrameSamples, 0.5);
        return {
          warmupFrames,
          sampleFrames,
          measuredGpuFrames: gpuFrameSamples.length,
          cpuDrawP50Ms: Number(percentile(cpuSamples, 0.5).toFixed(3)),
          gpuFrameP50Ms: Number(gpuFrameP50Ms.toFixed(3)),
          gpuFrameP90Ms: Number(percentile(gpuFrameSamples, 0.9).toFixed(3)),
          lightShaftGpuP50Ms: Number(shaftMedian.toFixed(3)),
          lightShaftGpuP90Ms: Number(percentile(lightShaftGpuSamples, 0.9).toFixed(3)),
          lightShaftGpuMaxMs: Math.max(...lightShaftGpuSamples),
          lightShaftOverBudgetFrames: lightShaftGpuSamples.filter(t => t >= 1).length,
          lightShaftMeasuredFrames: lightShaftGpuSamples.length,
          gpuEquivalentFpsP50: Number((1000 / gpuFrameP50Ms).toFixed(1)),
          dawnAsyncTickWallP50Ms: Number(percentile(dawnTickWallSamples, 0.5).toFixed(3)),
        };
      }

      result.performance.alpine = await measureScene('alpine');
      worldDespawnScene(world, active.root).unwrap();
      active = instantiate('atrium');
      world.set(active.camera, Camera, { historyVersion: 1 }).unwrap();
      result.performance.atrium = await measureScene('atrium');

      check(result.performance.alpine.gpuFrameP50Ms <= 10.0,
        'Scene A Dawn steady-state GPU frame p50 must be <= 10.0 ms, got ' +
        result.performance.alpine.gpuFrameP50Ms + ' ms');
      check(result.performance.atrium.gpuFrameP50Ms <= 12.0,
        'Scene B Dawn steady-state GPU frame p50 must be <= 12.0 ms, got ' +
        result.performance.atrium.gpuFrameP50Ms + ' ms');
    } finally {
      URL.revokeObjectURL(shaderManifestUrl);
      benchLease?.dispose();
      if (benchRenderer) (await benchRenderer.dispose()).unwrap();
      benchDevice?.destroy();
    }
  }
}

try {
  await main();
} catch (error) {
  result.failures.push(error.stack ?? format(error));
} finally {
  delete navigator.gpu;
  console.error = logError;
  result.ok = !result.errors.length && !result.failures.length;
  const json = JSON.stringify(result, (_, value) => typeof value === 'bigint' ? String(value) : value, 2);
  writeFileSync(join(output, 'result.json'), json + '\n');
  console.log(json);
  process.exitCode = result.ok ? 0 : 1;
}
