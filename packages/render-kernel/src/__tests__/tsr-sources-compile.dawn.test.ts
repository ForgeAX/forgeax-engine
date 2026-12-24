import { expect, it } from 'vitest';
import { createTsrKernelFeature } from '../pipeline/features/tsr-feature';

type Assets = Parameters<typeof createTsrKernelFeature>[0];

// Every TSR stage source is a complete module. A helper that reads a binding its stage never
// declares fails here, not in a frame. The sources are private to the feature, so the test
// takes them from the programs the feature registers.
it('compiles every TSR compute and raster WGSL source as a standalone module', {
  timeout: 240_000,
}, async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('TSR source compilation requires a Dawn adapter');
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
    const feature = createTsrKernelFeature(assets, { supportsCompute });
    expect(feature.ok).toBe(true);
    return sources;
  };

  const computeSources = collectSources(true);
  expect(computeSources.map((source) => source.label)).toEqual([
    'kernel.tsr.opaque',
    'kernel.tsr.dilateNoAtomics',
    'kernel.tsr.analyzeNoAtomics',
    'kernel.tsr.composeTranslucency',
    'kernel.tsr.resurrectGuide',
    'kernel.tsr.moireClamp',
    'kernel.tsr.moireMeasure',
    'kernel.tsr.moireUpdate',
    'kernel.tsr.moireHistory',
    'kernel.tsr.clamp',
    'kernel.tsr.measure',
    'kernel.tsr.resurrectClamp',
    'kernel.tsr.resurrectMeasure',
    'kernel.tsr.rejectNoAtomics',
    'kernel.tsr.spatial',
    'kernel.tsr.reconstructNoAtomics',
    'kernel.tsr.reconstructHalfNoAtomics',
    'kernel.tsr.reconstructFullNoAtomics',
    'kernel.tsr.reconstructFullHalfNoAtomics',
    'kernel.tsr.clearPrev',
    'kernel.tsr.dilate',
    'kernel.tsr.analyze',
    'kernel.tsr.reject',
    'kernel.tsr.reconstruct',
    'kernel.tsr.reconstructHalf',
    'kernel.tsr.reconstructFull',
    'kernel.tsr.reconstructFullHalf',
  ]);

  const rasterSources = collectSources(false);
  expect(rasterSources.map((source) => source.label)).toEqual([
    'kernel.tsr.opaque.raster',
    'kernel.tsr.dilate.raster',
    'kernel.tsr.analyze.raster',
    'kernel.tsr.composeTranslucency.raster',
    'kernel.tsr.resurrectGuide.raster',
    'kernel.tsr.moireClamp.raster',
    'kernel.tsr.moireMeasure.raster',
    'kernel.tsr.moireUpdate.raster',
    'kernel.tsr.moireHistory.raster',
    'kernel.tsr.clamp.raster',
    'kernel.tsr.measure.raster',
    'kernel.tsr.resurrectClamp.raster',
    'kernel.tsr.resurrectMeasure.raster',
    'kernel.tsr.reject.raster',
    'kernel.tsr.spatial.raster',
    'kernel.tsr.reconstruct.raster',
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
