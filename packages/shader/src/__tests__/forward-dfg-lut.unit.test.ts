import { expect, it } from 'vitest';
import { compileShader } from '../../../shader-compiler/src/compile.js';
import { buildKernelUniformPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import { UNIFORM_FITTED_DFG, UNIFORM_NO_SCREEN_MASKS } from '../kernel/forward-pass-variant.js';
import {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
} from '../kernel/shared-pbr-wgsl.js';
import { createForwardDfgLut, forwardDfgFlags } from '../kernel-frame/forward-dfg-lut.js';
import {
  kernelErr,
  ok,
  TEXTURE_FORMAT_RG16_FLOAT,
  type TextureId,
} from '../kernel-frame/kernel-primitives.js';
import { buildUniformPbrBindGroupLayouts } from '../kernel-frame/standard-renderer-resources.js';
import type {
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from '../kernel-frame/types.js';

const plain = UNIFORM_NO_SCREEN_MASKS;
const draw = {} as KernelUniformFallbackDraw;
it('admits the fitted path only on a successful first use and retires its one allocation', () => {
  let uploads = 0;
  const retired: TextureId[] = [];
  const lut = createForwardDfgLut({
    createTexture(desc, bytes) {
      uploads++;
      expect(desc).toMatchObject({ format: TEXTURE_FORMAT_RG16_FLOAT, width: 256, height: 256 });
      expect(bytes).toHaveLength(256 * 256 * 4);
      return ok(12 as TextureId);
    },
    destroyTexture(id) {
      retired.push(id);
      return ok(undefined);
    },
  });
  const frame = {
    float16Filterable: true,
    getForwardDfgLut: lut.get,
  } as KernelStandardPipelineFrame;
  expect(forwardDfgFlags(frame, draw, 0)).toBe(0);
  expect(forwardDfgFlags(frame, draw, plain | UNIFORM_PBR_FLAG_INLINE_SSR)).toBe(0);
  expect(forwardDfgFlags({ ...frame, float16Filterable: false }, draw, plain)).toBe(0);
  const customSurface = { key: 'test', extraVec4Count: 0, helperWgsl: '', fsSurfaceWgsl: '' };
  for (const skip of [{ customSurface }, { unlit: true }, { mobileBrdf: true }]) {
    expect(forwardDfgFlags(frame, { ...draw, ...skip }, plain)).toBe(0);
  }
  expect(uploads).toBe(0);
  for (let i = 0; i < 2; i++) expect(forwardDfgFlags(frame, draw, plain)).toBe(UNIFORM_FITTED_DFG);
  expect(uploads).toBe(1);
  lut.dispose();
  lut.dispose();
  expect(retired).toEqual([12]);
  expect(forwardDfgFlags(frame, draw, plain)).toBe(0);
});
it('keeps the analytic variant after upload rejection without retrying each draw', () => {
  let calls = 0;
  const lut = createForwardDfgLut({
    createTexture() {
      calls++;
      return kernelErr('kernel-budget-exceeded', 'test', 'DFG', 'analytic fallback');
    },
    destroyTexture() {
      throw new Error('No LUT was allocated');
    },
  });
  const frame = {
    float16Filterable: true,
    getForwardDfgLut: lut.get,
  } as KernelStandardPipelineFrame;
  for (let i = 0; i < 2; i++) expect(forwardDfgFlags(frame, draw, plain)).toBe(0);
  expect(calls).toBe(1);
  lut.dispose();
});
it('keeps the mask, sampler and shader layouts in agreement across all mesh modes', async () => {
  const features = UNIFORM_PBR_FLAG_PLANAR_REFLECTION | UNIFORM_PBR_FLAG_RECT_AREA_LTC;
  for (const flags of [0, plain, plain | UNIFORM_FITTED_DFG, UNIFORM_FITTED_DFG]) {
    const active = flags === (plain | UNIFORM_FITTED_DFG);
    const featureFlags = features | flags;
    const code = buildKernelUniformPbrWgsl({ featureFlags });
    const compiled = await compileShader(code, {});
    if (!compiled.ok) throw compiled.error;
    const reads = compiled.value.reflection.entryPoints
      ?.find((e) => e.name === 'fs_opaque')
      ?.bindings.map((b) => b.binding);
    expect(reads).toBeDefined();
    expect(reads?.includes(16)).toBe(active);
    expect(reads?.includes(17)).toBe(active);
    for (const mode of ['standard', 'instanced', 'skinned'] as const) {
      const bindings =
        buildUniformPbrBindGroupLayouts(mode, true, featureFlags, undefined, 'separate')[0] ?? [];
      const masks = bindings.filter((e) => e.binding === 10 || e.binding === 15);
      expect(masks).toHaveLength(flags & plain ? 0 : 2);
      const layout = bindings.filter((e) => e.binding === 16 || e.binding === 17);
      expect(layout).toHaveLength(active ? 2 : 0);
      expect(layout.some((e) => e.sampler?.type === 'filtering')).toBe(active);
      expect(bindings.filter((e) => e.texture).length).toBeLessThanOrEqual(16);
    }
  }
});
