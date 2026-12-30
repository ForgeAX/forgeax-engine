import { describe, expect, it } from 'vitest';
import {
  buildKernel4BglCustomSurfaceWgsl,
  buildKernel4BglPbrWgsl,
  buildKernelUniformPbrWgsl,
  UNIFORM_PBR_FLAG_NO_LOCAL,
} from '../kernel/core-pipeline-wgsl.js';
import { UNIFORM_NO_SCREEN_MASKS } from '../kernel/forward-pass-variant.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP, UNIFORM_UNOCCLUDED_IBL } from '../kernel/shared-pbr-wgsl.js';
import {
  aliasLegacyFiveSlotMaterialInput,
  shouldSynthesizeWaveETier1,
} from '../kernel-frame/material-input-primitives.js';
import { resolveUniformPbrFeatureFlags } from '../kernel-frame/standard-fallback-uniforms.js';
import { StandardMaterialTextureSlot as Slot } from '../kernel-frame/standard-material-contract.js';
import { standardForwardTextureMask } from '../kernel-frame/standard-material-features.js';
import { buildStandardMaterial4BglWgsl } from '../kernel-frame/standard-material-shader.js';
import {
  deriveStandardMaterialProgramKey,
  packWaveETier1MaterialParams,
  resolveMaterialGroup1Plan,
} from '../kernel-frame/standard-material-shader-layout.js';
import { buildUniformPbrBindGroupLayouts } from '../kernel-frame/standard-renderer-resources.js';
import type { KernelStandardPipelineFrame } from '../kernel-frame/types.js';

const names = ['t_albedo', 't_normal', 't_metallic_roughness', 't_emissive', 't_occlusion'];
const programs = [
  { name: 'scene', build: buildKernel4BglPbrWgsl },
  { name: 'uniform', build: buildKernelUniformPbrWgsl },
];
describe.each(programs)('Standard Forward $name texture reads', ({ build }) => {
  it('keeps packed roughness and the dielectric response when metallic is statically zero', () => {
    const options = {
      textureMask: 1 << Slot.metallicRoughness,
      standardPbrOnly: true,
      nonMetal: true,
    };
    const shader = build(options);
    expect(shader).toContain('metallic = 0.0;');
    expect(shader).toContain('sample_material_tex_biased(t_metallic_roughness');
    expect(shader).toContain('pbr_params.x * mr_tex.g');
    expect(shader).not.toContain('pbr_params.y * mr_tex.b');
    expect(shader).toContain('eval_ibl_multiscatter_dfg(');
    expect(build({ ...options, standardPbrOnly: false })).toContain('pbr_params.y * mr_tex.b');
    expect(build({ ...options, nonMetal: false })).toContain('pbr_params.y * mr_tex.b');
  });

  it('generates only the requested reads and their UV and normal work for all five-slot subsets', () => {
    for (let textureMask = 0; textureMask < 32; textureMask++) {
      const code = build({ textureMask });
      const fragment = code.slice(code.indexOf('fn fs_opaque('));
      const selected = names.filter((_, i) => (textureMask & (1 << i)) !== 0);
      const reads = [...fragment.matchAll(/sample_material_tex_biased\((t_\w+),/g)].map(
        (m) => m[1],
      );
      expect(reads.sort(), String(textureMask)).toEqual(selected.sort());
      for (const name of names) {
        expect(code.includes(`var ${name}:`), name).toBe(selected.includes(name));
      }
      expect(fragment.includes('let sample_uv =')).toBe(textureMask !== 0);
      expect(fragment.includes('decode_tangent_normal(')).toBe(selected.includes('t_normal'));
      expect(fragment).not.toContain('textureSampleGrad(t_normal');
      expect(fragment).not.toContain('let ind_alpha');
      expect(code).not.toContain('__FX_TPL_');
    }
  });
  it('separates a height field from tangent normals, and independent alpha from occlusion', () => {
    const code = build({
      textureMask: (1 << Slot.bump) | (1 << Slot.alpha),
      skinned: true,
      forwardScreenMode: 'route-b',
    });
    expect(code.match(/textureSampleGrad\(t_normal/g)).toHaveLength(3);
    expect(code).not.toContain('sample_material_tex_biased(t_normal');
    expect(code).toContain('let ind_alpha');
    expect(code).toContain('let occ_tex = 1.0;');
    expect(code).toContain('fn fs_forward_screen(');
  });
});

it('omits material UV setup when the built-in path has no UV consumer', () => {
  expect(buildKernel4BglPbrWgsl({ textureMask: 0, standardPbrOnly: true })).not.toContain(
    'let mat_uv =',
  );
  expect(buildKernelUniformPbrWgsl({ textureMask: 0 })).not.toContain('let mat_uv =');
});

it('derives semantic slots from the normalized material and uses the same physical bindings as WGSL', () => {
  const heightAlpha = aliasLegacyFiveSlotMaterialInput({
    key: 'height',
    baseColor: [1, 1, 1, 1],
    bumpTextureKey: 'h',
    alphaTextureKey: 'a',
  });
  const normalAo = aliasLegacyFiveSlotMaterialInput({
    key: 'normal',
    baseColor: [1, 1, 1, 1],
    normalTextureKey: 'n',
    bumpTextureKey: 'ignored',
    occlusionTextureKey: 'ao',
  });
  expect(standardForwardTextureMask(heightAlpha)).toBe((1 << Slot.bump) | (1 << Slot.alpha));
  expect(standardForwardTextureMask(normalAo)).toBe((1 << Slot.normal) | (1 << Slot.occlusion));
  for (const mask of [
    undefined,
    0,
    1,
    2,
    4,
    8,
    16,
    31,
    standardForwardTextureMask(heightAlpha),
    standardForwardTextureMask(normalAo),
  ]) {
    const wgsl = buildKernelUniformPbrWgsl({ textureMask: mask, featureFlags: 0 });
    const layout = buildUniformPbrBindGroupLayouts('standard', true, 0, mask)[0] ?? [];
    const declared = [
      ...wgsl.matchAll(
        /@group\(0\) @binding\((\d+)\) var t_(?:albedo|normal|metallic_roughness|emissive|occlusion):/g,
      ),
    ].map((m) => Number(m[1]));
    const provided = layout
      .filter((entry) => entry.binding < 8 && entry.texture !== undefined)
      .map((entry) => entry.binding);
    expect(provided).toEqual(declared);
  }
});

it('omits the local span for directional-only uniform draws and keeps each material hook on all scene paths', () => {
  for (const flag of [0, UNIFORM_PBR_FLAG_NO_LOCAL]) {
    const code = buildKernelUniformPbrWgsl({ featureFlags: flag });
    const frag = code.slice(code.indexOf('fn fs_opaque('));
    expect(frag).toContain('let fb_dir_count = u_scene.cluster_grid.w;');
    expect(frag.includes('fb_cluster_cell_range(')).toBe(!flag);
    expect(frag.includes('evalDistanceAttenuation(')).toBe(!flag);
    expect(frag).not.toContain('fb_total_iters');
  }
  const code = buildKernel4BglCustomSurfaceWgsl({
    skinned: false,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
    fsDirectLightingPreLoopWgsl: '// test setup',
    fsDirectLightingDeltaWgsl: '// test contribution',
    fsFinishLightingWgsl: '// test finish',
  });
  expect(code.split('// test setup')).toHaveLength(2);
  // The shader emits the hook once per light family. Both directional cases share its body.
  expect(code.match(/\/\/ test contribution/g)).toHaveLength(2);
});

it('specializes only provably shared clearcoat samples and keeps the material slots independent', () => {
  const map = { textureKey: 'coat', samplerKey: 'mat', uvChannel: 1, offset: [0, 0] } as const;
  const input = {
    shadingModel: 'clear-coat',
    clearcoat: 1,
    extendedMaps: {
      clearcoatTexture: map,
      clearcoatRoughnessTexture: { ...map },
    },
  } as const;
  const shared = buildStandardMaterial4BglWgsl(input);
  expect(shared.wgsl.replaceAll('/*__FX_SIMPLE_VIEW__*/false', '')).not.toContain(
    '__FX_SIMPLE_VIEW__',
  );
  expect(shared.wgsl).not.toContain('__FX_TPL_');
  expect(shared.wgsl).toContain('let coat_rg =');
  expect(shared.wgsl).toContain('coat_rg.r');
  expect(shared.wgsl).toContain('coat_rg.g');
  expect(shared.wgsl).toContain('var f0_dielectric = u_mat.extra[7].xyz');
  expect(shared.wgsl).not.toContain('applyLocalClipping(in.world_pos');
  for (const change of [
    { textureKey: 'different' },
    { samplerKey: 'other' },
    { uvChannel: 0 },
    { rotation: 1 },
    { offset: [0, 1] as const },
    { scale: [2, 1] as const },
    { uvScale: [1, 2] as const },
    { scroll: [0, 1] as const },
    { flipY: true },
  ]) {
    const separate = {
      ...input,
      extendedMaps: { ...input.extendedMaps, clearcoatRoughnessTexture: { ...map, ...change } },
    };
    expect(deriveStandardMaterialProgramKey(separate)).not.toEqual(shared.programKey);
    expect(buildStandardMaterial4BglWgsl(separate).wgsl).not.toContain('let coat_rg =');
  }
  expect(deriveStandardMaterialProgramKey(input)).toEqual(shared.programKey);
  const withMaps = buildStandardMaterial4BglWgsl({
    ...input,
    localClipPlaneCount: 1,
    alphaHash: true,
    extendedMaps: { ...input.extendedMaps, specularColorTexture: map },
  });
  expect(withMaps.wgsl).toContain('applyLocalClipping(in.world_pos');
  expect(withMaps.wgsl).not.toContain('var f0_dielectric = u_mat.extra[7].xyz');
  const plan = resolveMaterialGroup1Plan(input, shared.programKey);
  const params = packWaveETier1MaterialParams(
    {
      ...input,
      key: 1,
      baseColor: [1, 1, 1, 1],
      ior: 1.5,
      specularIntensity: 0.5,
      thinCoatingOpacity: 0.75,
    },
    plan,
  );
  expect(params[108]).toBeCloseTo(0.02, 6);
  expect(params[111]).toBe(0.75);
});

it('selects the split vertex color entry independently of lighting', () => {
  const material = { key: 'unlit', unlit: true, vertexColors: true } as const;
  expect(shouldSynthesizeWaveETier1(true, true, material)).toBe(true);
  expect(shouldSynthesizeWaveETier1(true, false, material)).toBe(false);
  expect(
    shouldSynthesizeWaveETier1(true, true, { ...material, interleavedVertexColors: true }),
  ).toBe(false);
  expect(shouldSynthesizeWaveETier1(true, true, { ...material, vertexColors: false })).toBe(false);
  expect(shouldSynthesizeWaveETier1(true, true, { ...material, customShaderKey: 'authored' })).toBe(
    false,
  );
});

it('selects Uniform Forward light families from the current view and restores the general program', () => {
  const sun = { kind: 'directional' };
  const point = { kind: 'point' };
  function flags(lights?: readonly { kind: string }[], transparent = false) {
    return resolveUniformPbrFeatureFlags({ lights } as KernelStandardPipelineFrame, transparent);
  }
  function fragment(featureFlags: number) {
    const code = buildKernelUniformPbrWgsl({ featureFlags });
    return code.slice(code.indexOf('fn fs_opaque('));
  }
  const view = [sun];
  const primary = flags(view);
  const extra = 'li < fb_dir_count';
  expect(fragment(primary)).toContain('if (fb_dir_count > 0u)');
  expect(fragment(primary)).not.toContain(extra);
  expect(fragment(primary)).not.toContain('evalDistanceAttenuation(');
  view.push(sun);
  expect(fragment(flags(view))).toContain(extra);
  expect(flags([sun, sun, sun])).toBe(flags(view));
  view.pop();
  expect(flags(view)).toBe(primary);
  expect(fragment(flags([sun, point]))).toContain('evalDistanceAttenuation(');
  expect(flags([sun, point])).toBe(flags([sun, point, point]));
  expect(fragment(flags())).toContain(extra);
  expect(flags([sun], true)).toBe(flags([sun, sun], true));
});

it('omits view clipping only for an explicitly unclipped opaque Uniform Forward view', () => {
  const plane = [1, 0, 0, 0] as const;
  const flags = (camera?: Partial<KernelStandardPipelineFrame['camera']>, transparent = false) =>
    resolveUniformPbrFeatureFlags({ camera } as KernelStandardPipelineFrame, transparent);
  const usesClip = (featureFlags: number) => {
    const shader = buildKernelUniformPbrWgsl({ featureFlags });
    return shader.slice(shader.indexOf('fn fs_opaque(')).includes('u_scene.clip_plane');
  };
  const bare = flags({});
  expect(usesClip(bare)).toBe(false);
  expect(flags({ clippingPlanes: [] })).toBe(bare);
  expect(usesClip(flags())).toBe(true);
  expect(usesClip(flags({ clippingPlane: plane }))).toBe(true);
  expect(usesClip(flags({ clippingPlane1: plane }))).toBe(true);
  expect(usesClip(flags({ clippingPlanes: [plane] }))).toBe(true);
  expect(flags({ clippingPlanes: [plane, plane] })).toBe(flags({ clippingPlane: plane }));
  expect(usesClip(flags({}, true))).toBe(true);
});

it('requires proof of both absent AO sources before omitting indirect occlusion', () => {
  const none = { featureFlags: UNIFORM_NO_SCREEN_MASKS, textureMask: 0 };
  for (const variant of [
    none,
    { ...none, textureMask: 1 << Slot.alpha },
    { ...none, textureMask: 1 << Slot.baseColor },
  ]) {
    expect(buildKernelUniformPbrWgsl(variant)).toContain(UNIFORM_UNOCCLUDED_IBL);
  }
  for (const variant of [
    { ...none, surfaceInputs: true },
    { ...none, textureMask: 1 << Slot.occlusion },
    { textureMask: 0 },
    { featureFlags: UNIFORM_NO_SCREEN_MASKS },
  ]) {
    expect(buildKernelUniformPbrWgsl(variant)).toContain(KERNEL_WGSL_IBL_ENERGY_COMP);
  }
});
