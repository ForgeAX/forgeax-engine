import {
  bindFallbackCustomSurfaceResources,
  buildKernelUniformCustomSurfaceWgsl,
  buildUniformCustomSurfaceBindGroupLayouts,
  getOrRegisterFallbackBiasedOrCustomShader,
  type KernelSceneSource,
  type KernelUniformFallbackSurfaceSpec,
} from '@forgeax/engine-shader/kernel-frame';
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

it('shares the WebGL2 texture budget between six surface layers and authored core maps', () => {
  type Args = Parameters<typeof getOrRegisterFallbackBiasedOrCustomShader>;
  type Register = Args[1]['assets']['registerShaderProgram'];
  const programs: Parameters<Register>[0][] = [];
  const host = {
    hdrFormat: 'rgba16float',
    float16Filterable: true,
    assets: {
      registerShaderProgram(program: Parameters<Register>[0]) {
        programs.push(program);
        return { ok: true, value: programs.length };
      },
    },
  } as unknown as Args[1];
  const customSurface = {
    key: 'layers',
    extraVec4Count: 1,
    helperWgsl: '',
    fsSurfaceWgsl: '  base = textureSample(layer5, layer5_sampler, vec2<f32>(0.5), 0).rgb;',
    customTextures: Array.from({ length: 6 }, (_, index) => ({
      name: `layer${index}`,
      wgslType: 'texture_2d_array<f32>',
    })),
  };
  const cache: Args[0] = new Map();
  const register = (baseColorTexId?: number) =>
    getOrRegisterFallbackBiasedOrCustomShader(cache, host, {
      skinned: true,
      customSurface,
      baseColorTexId,
    } as unknown as Args[2]);
  expect(register()).toBe(1);
  expect(register(42)).toBe(2);
  expect(register(43)).toBe(2);
  expect(programs).toHaveLength(2);
  for (const [index, program] of programs.entries()) {
    const textures = program.bindGroupLayouts?.[0]?.filter((entry) => entry.texture);
    expect(textures?.length).toBeLessThanOrEqual(16);
    expect(textures?.filter((entry) => entry.binding >= 30)).toHaveLength(6);
    expect(textures?.some((entry) => entry.binding === 1)).toBe(index === 1);
    expect(program.code.includes('var t_albedo:')).toBe(index === 1);
    expect(program.code).toContain('let mat_uv = fb_transform_uv(in.uv);');
    expect(program.code).toContain('let duv_dx = dpdx(mat_uv);');
    expect(program.code).toContain('let duv_dy = dpdy(mat_uv);');
    expect(program.code).toContain('let surface_mip_bias = u_scene.shadow_pcss_params.w;');
    expect(program.code).toContain(customSurface.fsSurfaceWgsl);
    expect(program.code).toContain('var alpha_cutoff =');
  }
});

it('keys the uniform Surface by UV layout but reuses the shader for different row counts', () => {
  type Args = Parameters<typeof getOrRegisterFallbackBiasedOrCustomShader>;
  type Register = Args[1]['assets']['registerShaderProgram'];
  const programs: Parameters<Register>[0][] = [];
  const host = {
    hdrFormat: 'rgba16float',
    float16Filterable: true,
    assets: {
      registerShaderProgram(program: Parameters<Register>[0]) {
        programs.push(program);
        return { ok: true, value: programs.length };
      },
    },
  } as unknown as Args[1];
  const cache: Args[0] = new Map();
  const shader = (offset: number, locations: number[]) =>
    getOrRegisterFallbackBiasedOrCustomShader(cache, host, {
      customSurface: {
        key: 'uv3',
        meshUvChannels: [3],
        extraVec4Count: 1,
        helperWgsl: '',
        fsSurfaceWgsl: '',
      },
      uniformUvStream: {
        offset,
        arrayStride: locations.length * 8,
        attributes: locations.map((shaderLocation, i) => ({
          shaderLocation,
          offset: i * 8,
          format: 'float32x2',
        })),
      },
    } as unknown as Args[2]);
  expect(shader(96, [8])).toBe(1);
  expect(shader(960, [8])).toBe(1);
  expect(shader(96, [6, 8])).toBe(2);
  expect(shader(96, [8, 9])).toBe(3);
  expect(programs[1]?.vertexBufferLayouts?.[1]).toMatchObject({
    arrayStride: 16,
    attributes: [
      { offset: 0, shaderLocation: 6 },
      { offset: 8, shaderLocation: 8 },
    ],
  });
});
