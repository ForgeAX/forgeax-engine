import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { expect, it, onTestFinished, vi } from 'vitest';
import { workerSelection } from '../src/__tests__/execution-fixtures';
import {
  advanceGameTemporalUpscalerSceneFrame,
  buildGameTemporalUpscalerScene,
  compareHdrRgbDetailed,
  decodeHdrBytesToRgb,
  renderValue,
  workerFrame,
} from '../src/__tests__/temporal-upscaler-host.fixture';
import { resolveEngineStartup } from '../src/configuration';
import { syncRendererStartupProfileForBackend } from '../src/configuration-apply';
import type { RenderWorkerOutput } from '../src/execution/render-worker-protocol';
import { SourceRenderWorker } from '../src/execution/source-render-worker';

const size = 64;
const frames = 5;
const sampleTime = (frame: number) => 0.5 + frame / 60;
const movingRegion = { minX: 12, maxX: 52, minY: 16, maxY: 48 };

// Exercise the built dedicated worker on the same changing scene as the Dawn
// MessageChannel test, including the mesh replacement on the fourth submission.
it('matches local TemporalUpscaler through a dedicated Render Worker on every submitted frame', {
  timeout: 180_000,
}, async () => {
  const startup = resolveEngineStartup(
    {
      schemaVersion: 1,
      quality: { base: { kind: 'preset', preset: 'high' } },
      settings: { rendering: { renderPath: 'deferred', pbr: true } },
    },
    { platform: 'macos', runtime: 'browser' },
  ).unwrap();
  const shaderManifestUrl = new URL('/shaders/manifest.json', location.href).href;
  const options = { bloomEnabled: true, autoExposure: true };
  const local = buildGameTemporalUpscalerScene(options);
  const { renderer } = (
    await createKernelCompatRenderer(null, {
      assets: local.assets,
      width: size,
      height: size,
      outputFormat: 'rgba8unorm',
      bundler: { shaderManifestUrl },
      standardProfile: startup.rendering.profile,
      renderPlugins: [standard3dBrowserPlugin()],
    })
  ).unwrap();
  syncRendererStartupProfileForBackend(renderer, startup);
  // Keep five detached RGB references (240 KiB), never two live GPU renderers.
  const reference: Float32Array[] = [];
  try {
    if (!renderer.requestObservation) throw new Error('Local HDR observation is unavailable');
    const lease = renderValue(renderer.attach(local.world));
    try {
      for (let f = 0; f < frames; f++) {
        advanceGameTemporalUpscalerSceneFrame(local, f);
        renderValue(renderer.requestObservation(['linear-hdr']));
        const draw = renderValue(
          renderer.draw({ source: lease, sampleTimeSeconds: sampleTime(f) }),
        );
        renderValue(await draw.completed);
        const observed = renderValue(await renderer.observe(draw, { include: ['linear-hdr'] }));
        const hdr = observed.observations?.find((o) => o.domain === 'linear-hdr');
        if (!hdr?.bytes) throw new Error(`Missing local HDR readback at frame ${f}`);
        const { width, height, format, bytesPerRow } = hdr.metadata;
        expect([width, height, format]).toEqual([size, size, 'rgba16float']);
        const temporal = renderer.inspect().temporal;
        expect(temporal.mode).toBe('temporal-upscaler');
        if (f > 0) expect(temporal.historyValid).toBe(true);
        reference.push(decodeHdrBytesToRgb(hdr.bytes, size, size, bytesPerRow));
      }
    } finally {
      lease.dispose();
    }
  } finally {
    renderValue(await renderer.dispose());
  }

  const remote = buildGameTemporalUpscalerScene(options);
  const canvas = new OffscreenCanvas(size, size);
  const bootstrapUrl = new URL('./render-worker-temporal-upscaler-bootstrap.ts', import.meta.url).href;
  const source = new SourceRenderWorker(
    remote.world,
    remote.assets,
    {
      kind: 'init',
      canvas,
      startupTimeoutMs: 60_000,
      bootstrapUrl,
      shaderManifestUrl,
      startup,
      workers: workerSelection({ render: true, kernels: false }),
    },
    () => {},
  );
  onTestFinished(() => source.dispose());
  let submitted = 0;
  let completed = 0;
  let recycled = 0;
  const worker = new Worker(new URL('../dist/render-worker-runtime.mjs', import.meta.url), {
    type: 'module',
    name: 'temporal-upscaler-render',
  });
  worker.addEventListener('message', ({ data }: MessageEvent<RenderWorkerOutput>) => {
    if (data.kind === 'submitted') submitted++;
    if (data.kind === 'completed') {
      completed++;
      recycled += data.buffers.length;
    }
  });
  source.preloadModule({ worker, failure: undefined });
  await source.start(canvas);
  for (let f = 0; f < frames; f++) {
    advanceGameTemporalUpscalerSceneFrame(remote, f);
    expect(await source.waitForPublicationCapacity()).toBe(true);
    const requestedAt = performance.now();
    const pending = source.observeNextHdrFrame();
    await source.publish(workerFrame(remote.world, f + 1, size, size), sampleTime(f));
    const reply = await pending;
    if (!reply.ok) {
      // Browser reporters can omit a structured cause from their failure summary.
      const elapsedMs = Math.round(performance.now() - requestedAt);
      throw new Error(
        `TemporalUpscaler HDR observation failed at frame ${f} (${reply.error.detail.reason}, ${elapsedMs}ms, submitted=${submitted}, completed=${completed}, recycled=${recycled})`,
        { cause: reply.error },
      );
    }
    await vi.waitFor(() => expect(completed).toBe(f + 1), { timeout: 15_000 });
    const inspection = await source.inspectRenderer({ fields: ['temporal'] });
    if (!inspection.ok) throw inspection.error;
    const temporal = inspection.value.temporal;
    expect(temporal.mode).toBe('temporal-upscaler');
    if (f > 0) expect(temporal.historyValid).toBe(true);
    const { width, height, format } = reply.value;
    expect([width, height, format]).toEqual([size, size, 'rgba16float']);
    const a = reference[f];
    if (!a) throw new Error(`Missing reference at frame ${f}`);
    const b = decodeHdrBytesToRgb(reply.value.bytes, size, size, reply.value.bytesPerRow);
    expect(b.reduce((sum, v) => sum + v, 0) / b.length).toBeGreaterThan(0.05);
    const stats = compareHdrRgbDetailed(a, b, size, size, movingRegion);
    const label = `frame ${f} ${JSON.stringify(stats)}`;
    expect(stats.mae, label).toBeLessThan(0.01);
    expect(stats.maxAbsDiff, label).toBeLessThan(0.05);
    expect(stats.localRoiMaxAbsDiff, label).toBeLessThan(0.05);
  }
  expect(submitted).toBe(frames);
  expect(completed).toBe(frames);
  expect(recycled).toBe(frames);
});
