import {
  bindFallbackCustomSurfaceResources,
  buildKernelUniformCustomSurfaceWgsl,
  buildUniformCustomSurfaceBindGroupLayouts,
  type KernelSceneSource,
  type KernelUniformFallbackSurfaceSpec,
} from '@forgeax/engine-shader/kernel-srp';
import type { MaterialAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { KernelCustomSurfaceSync } from '../custom-surface-sync.js';

it('keeps the sampled dimension of a palette in both the uniform shader and its layout', () => {
  const project = {
    'sample::palette': `#define_import_path sample::palette
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  s.baseColor = textureSample(palette, palette_sampler, input.uv0, 0).rgb;
  return s;
}`,
  };
  const asset = {
    surface: { module: 'sample::palette' },
    parameters: [{ name: 'palette', type: 'texture_2d_array' }],
  } as unknown as MaterialAsset;
  const specs: KernelUniformFallbackSurfaceSpec[] = [];
  const source = {
    registerCustomShader(
      _key: unknown,
      _code: string,
      options?: { uniformFallbackSurface?: KernelUniformFallbackSurfaceSpec },
    ) {
      if (options?.uniformFallbackSurface) specs.push(options.uniformFallbackSurface);
      return { ok: true };
    },
  } as unknown as KernelSceneSource;
  const sync = new KernelCustomSurfaceSync();
  sync.resolvePass(source, asset, 0, undefined, undefined, undefined, 0, { engine: {}, project });
  const spec = specs[0];
  if (!spec) throw Error('missing uniform surface registration');
  const wgsl = buildKernelUniformCustomSurfaceWgsl({
    spec,
    skinned: false,
    ltcManualBilinear: false,
    featureFlags: 0,
  });
  const slot = /@binding\((\d+)\) var palette: texture_2d_array<f32>/.exec(wgsl)?.[1];
  expect(slot, 'array declaration for textureSample(..., layer)').toBeDefined();
  const group = buildUniformCustomSurfaceBindGroupLayouts('standard', true, 0, spec)[0];
  expect(group?.find((entry) => entry.binding === Number(slot))?.texture?.viewDimension).toBe(
    '2d-array',
  );

  type Args = Parameters<typeof bindFallbackCustomSurfaceResources>;
  const bindTextureView = vi.fn();
  bindFallbackCustomSurfaceResources(
    { defaultMaterialSampler: 1 } as unknown as Args[0],
    { writeUniform: () => ({ offset: 0, length: 16 }) } as unknown as Args[1],
    { bindUniformSlice: vi.fn(), bindTextureView, bindSampler: vi.fn() } as unknown as Args[2],
    { customSurface: spec, customBindingTexIds: [17] } as unknown as Args[3],
  );
  expect(bindTextureView).toHaveBeenCalledWith(Number(slot), 17, { dimension: '2d-array' });
});
