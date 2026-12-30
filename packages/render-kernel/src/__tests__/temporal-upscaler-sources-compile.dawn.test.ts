import { expect, it } from 'vitest';
import { createTemporalUpscalerKernelFeature } from '../pipeline/features/temporal-upscaler-feature';

type Assets = Parameters<typeof createTemporalUpscalerKernelFeature>[0];

// Every TemporalUpscaler stage source is a complete module. A helper that reads a binding its stage never
// declares fails here, not in a frame. The sources are private to the feature, so the test
// takes them from the programs the feature registers.
it('compiles every TemporalUpscaler compute and raster WGSL source as a standalone module', {
  timeout: 240_000,
}, async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('TemporalUpscaler source compilation requires a Dawn adapter');
  const device = await adapter.requestDevice();

  const collectSources = (supportsCompute: boolean) => {
    const sources: { label: string; code: string }[] = [];
    let nextHandle = 1;
    const assets = new Proxy(
      {},
      {
        get: (_target, method) => (desc?: { code?: string; label?: string }) => {
          if (method === 'registerShaderProgram' && typeof desc?.code === 'string')
            sources.push({ label: desc.label ?? `program-${sources.length}`, code: desc.code });
          return { ok: true, value: nextHandle++ };
        },
      },
    ) as unknown as Assets;
    const feature = createTemporalUpscalerKernelFeature(assets, { supportsCompute });
    expect(feature.ok).toBe(true);
    return sources;
  };

  const computeSources = collectSources(true);
  expect(computeSources.map((source) => source.label)).toEqual([
    'kernel.temporalUpscaler.opaque',
    'kernel.temporalUpscaler.dilateNoAtomics',
    'kernel.temporalUpscaler.analyzeNoAtomics',
    'kernel.temporalUpscaler.composeTranslucency',
    'kernel.temporalUpscaler.resurrectGuide',
    'kernel.temporalUpscaler.moireClamp',
    'kernel.temporalUpscaler.moireMeasure',
    'kernel.temporalUpscaler.moireUpdate',
    'kernel.temporalUpscaler.moireHistory',
    'kernel.temporalUpscaler.clamp',
    'kernel.temporalUpscaler.measure',
    'kernel.temporalUpscaler.resurrectClamp',
    'kernel.temporalUpscaler.resurrectMeasure',
    'kernel.temporalUpscaler.rejectNoAtomics',
    'kernel.temporalUpscaler.spatial',
    'kernel.temporalUpscaler.reconstructNoAtomics',
    'kernel.temporalUpscaler.reconstructHalfNoAtomics',
    'kernel.temporalUpscaler.reconstructFullNoAtomics',
    'kernel.temporalUpscaler.reconstructFullHalfNoAtomics',
    'kernel.temporalUpscaler.clearPrev',
    'kernel.temporalUpscaler.dilate',
    'kernel.temporalUpscaler.analyze',
    'kernel.temporalUpscaler.reject',
    'kernel.temporalUpscaler.reconstruct',
    'kernel.temporalUpscaler.reconstructHalf',
    'kernel.temporalUpscaler.reconstructFull',
    'kernel.temporalUpscaler.reconstructFullHalf',
  ]);

  const rasterSources = collectSources(false);
  expect(rasterSources.map((source) => source.label)).toEqual([
    'kernel.temporalUpscaler.opaque.raster',
    'kernel.temporalUpscaler.dilate.raster',
    'kernel.temporalUpscaler.analyze.raster',
    'kernel.temporalUpscaler.composeTranslucency.raster',
    'kernel.temporalUpscaler.resurrectGuide.raster',
    'kernel.temporalUpscaler.moireClamp.raster',
    'kernel.temporalUpscaler.moireMeasure.raster',
    'kernel.temporalUpscaler.moireUpdate.raster',
    'kernel.temporalUpscaler.moireHistory.raster',
    'kernel.temporalUpscaler.clamp.raster',
    'kernel.temporalUpscaler.measure.raster',
    'kernel.temporalUpscaler.resurrectClamp.raster',
    'kernel.temporalUpscaler.resurrectMeasure.raster',
    'kernel.temporalUpscaler.reject.raster',
    'kernel.temporalUpscaler.spatial.raster',
    'kernel.temporalUpscaler.reconstruct.raster',
  ]);

  const failures: string[] = [];
  for (const { label, code } of [...computeSources, ...rasterSources]) {
    const info = await device.createShaderModule({ label, code }).getCompilationInfo();
    for (const message of info.messages)
      if (message.type === 'error')
        failures.push(`${label}:${message.lineNum}: ${message.message}`);
  }
  expect(failures).toEqual([]);
});
