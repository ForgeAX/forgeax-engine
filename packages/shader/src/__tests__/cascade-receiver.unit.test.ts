import { expect, it } from 'vitest';
import { buildKernelUniformPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import { MOBILE_PCF3, uniformCascadeFlags } from '../kernel/forward-pass-variant.js';
import { kernelUniformFallbackReverseZShadowWgsl } from '../kernel/ltc-planar-wgsl.js';
import { buildKernelUniformPbrOitWgsl } from '../kernel/oit-pbr-wgsl.js';
import { kernelPbrLighting } from '../kernel/shared-pbr-wgsl.js';
import { KernelViewUniform } from '../kernel-frame/shared-shaders.js';
import {
  FALLBACK_SCENE_UBO_FLOATS,
  packFallbackSceneUniform,
} from '../kernel-frame/standard-fallback-uniforms.js';
import { resolveUniformPbrFeatureFlags } from '../kernel-frame/standard-graph-passes.js';
import { getCachedUniformPbrBgl } from '../kernel-frame/standard-renderer-resources.js';
import type { KernelStandardPipelineFrame } from '../kernel-frame/types.js';

it('uses one conditional second cascade with either shadow binding layout', () => {
  const variants = [false, true].flatMap((typedShadowArrays) =>
    (['textureSampleCompareLevel', 'textureSampleCompare'] as const).map((compare) =>
      kernelPbrLighting(compare, { typedShadowArrays, passShadowFilter: true }),
    ),
  );
  const receivers = variants.map((source) => {
    expect(source.match(/fn sample_cascade_pcf\(/g)).toHaveLength(1);
    expect(source.match(/fn eval_dir_shadow_unified\(/g)).toHaveLength(1);
    const start = source.indexOf('fn eval_dir_shadow_unified(');
    const body = source.slice(start, source.indexOf('\n}', start));
    expect(body.match(/sample_cascade_pcf\(/g)).toHaveLength(1);
    return body;
  });
  expect(new Set(receivers).size).toBe(1);
  expect(
    kernelPbrLighting('textureSampleCompareLevel', {
      typedShadowArrays: true,
      directionalShadow: 'virtual',
    }),
  ).not.toContain('eval_dir_shadow_unified');
});

it('uses the same selector for manual GLES shadows and only retries outside the map', () => {
  const full = kernelPbrLighting('textureSampleCompareLevel', { typedShadowArrays: true });
  const fallback = kernelUniformFallbackReverseZShadowWgsl();
  const select = (s: string) => s.match(/fn pick_cascade_layer\([\s\S]+?\n\}/)?.[0];
  expect(select(full)).toContain('u_view.cascade_splits.x');
  expect(select(fallback)).toBe(select(full)?.replaceAll('u_view.', 'u_scene.'));
  const body = fallback.slice(fallback.indexOf('fn fb_sample_dir_shadow('));
  expect(body).not.toMatch(/\b(?:loop|for|while)\b/);
  expect(body.match(/fb_sample_dir_cascade\(/g)).toHaveLength(2);
  expect(body).toContain('if (chosen + 1u >= cascade_count)');
  expect(body).toContain('return select(1.0, next.x, next.y > 0.5);');
});

it('omits unused cascade lookups from the actual uniform program source', () => {
  const shader = (count: number) =>
    kernelUniformFallbackReverseZShadowWgsl(8, uniformCascadeFlags(count));
  for (const count of [0, 1, 2, 3, 4]) {
    const code = shader(count);
    const receiver = code.slice(code.indexOf('fn fb_sample_dir_shadow('));
    expect(receiver.match(/fb_sample_dir_cascade\(/g) ?? []).toHaveLength(Math.min(count, 2));
    expect(code.includes('fn pick_cascade_layer')).toBe(count > 1);
    expect(receiver.includes('fb_shadow_view_depth')).toBe(count > 1);
  }
  expect(shader(2)).toBe(shader(4));
});

it('feeds every active receiver the same scales on both layouts without overwriting spot layers', () => {
  const scene = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
  const view = new KernelViewUniform();
  const matrices = [1, 2, 3, 4].map(
    (n) => new Float32Array([3 * n, 0, 0, 0, 4 * n, 0, 0, 0, 0, 7 * n, 2 * n, 0, 10, 20, 30, 1]),
  );
  for (const count of [0, 1, 2, 4, 1, 0]) {
    const spot = count < 4;
    for (const [i, vp] of matrices.entries()) view.cascade(i, vp);
    view.atlasGrid(2, 2, 1 / 1024, 1 / 1024, count);
    packFallbackSceneUniform(
      scene,
      {
        width: 1280,
        height: 720,
        camera: { position: [0, 0, 0], viewProj: new Float32Array(16) },
        lights: [],
      },
      undefined,
      {
        hasShadow: true,
        hasContactMask: false,
        shadowMapSize: 1024,
        atlasCols: 2,
        atlasRows: 2,
        shadowVps: matrices,
        cascadeCount: count,
        totalShadowSlots: count + Number(spot),
        spotShadowSlots: spot ? [{ lightIndex: 0, slot: count }] : [],
      },
    );
    for (let i = 0; i < count; i++) {
      const offset = 108 + 4 * i;
      expect([...scene.slice(offset, offset + 3)]).toEqual([5 * (i + 1), 7 * (i + 1), 2 * (i + 1)]);
      expect(scene.slice(offset, offset + 3)).toEqual(view.f32.slice(84 + 4 * i, 87 + 4 * i));
    }
    if (spot) expect(scene[111 + count * 4]).toBe(1);
  }
});

it('keeps directional projection scales out of the uniform fragment path at every cascade count', () => {
  for (const count of [1, 2, 4]) {
    const code = kernelUniformFallbackReverseZShadowWgsl(8, uniformCascadeFlags(count));
    const receiver = code.slice(
      code.indexOf('fn fb_sample_dir_cascade('),
      code.indexOf('fn fb_sample_spot_shadow('),
    );
    expect(receiver).toContain('u_scene.cascade_atlas_rect[cascade_idx].xyz');
    expect(code).not.toMatch(/length\(r[012](_sh)?\)/);
  }
});

it('pairs the uniform receiver and sampler for the active backend, independent of cascade count', () => {
  for (const count of [1, 2, 4]) {
    const frame = { forwardPrimaryCascades: count, forwardShadowFilter: MOBILE_PCF3 };
    const plain = resolveUniformPbrFeatureFlags(frame as KernelStandardPipelineFrame, false);
    const supported = {
      ...frame,
      uniformShadowGatherSampler: 17,
    } as unknown as KernelStandardPipelineFrame;
    const gathered = resolveUniformPbrFeatureFlags(supported, false);
    const layout = (flags: number) => getCachedUniformPbrBgl('standard', true, flags);
    const sampler = (flags: number) =>
      layout(flags)[0]?.find((x) => x.binding === 9)?.sampler?.type;
    const source = (flags: number) =>
      buildKernelUniformPbrWgsl({ shadowFilter: MOBILE_PCF3, featureFlags: flags });
    expect(sampler(plain)).toBe('comparison');
    expect(sampler(gathered)).toBe('non-filtering');
    expect(layout(plain)).not.toBe(layout(gathered));
    expect(source(plain)).not.toContain('textureGather(t_shadow_csm');
    // A raw CSM gather and a depth parameter in the other filter branches
    // cannot coexist in the uniform GLSL translation.
    expect(source(gathered)).not.toMatch(/textureLoad\(t_shadow_csm|fb_shadow_dir_pcss\(/);
    expect(source(gathered)).toContain('textureLoad(t_shadow_spot,');
    expect(source(plain)).not.toContain('fb_shadow_dir_pcss(');
    expect(source(gathered).match(/textureGather\(t_shadow_csm/g)).toHaveLength(4);
    expect(source(gathered).match(/@group\(0\) @binding\(9\)/g)).toHaveLength(1);
    const translucent = resolveUniformPbrFeatureFlags(supported, true);
    for (const shader of [
      source(translucent),
      buildKernelUniformPbrOitWgsl({ featureFlags: translucent }),
    ]) {
      expect(shader.match(/textureGather\(t_shadow_csm/g)).toHaveLength(4);
      expect(shader.match(/@group\(0\) @binding\(9\)/g)).toHaveLength(1);
    }
    expect(buildKernelUniformPbrOitWgsl({ featureFlags: plain })).not.toContain(
      'textureGather(t_shadow_csm',
    );
    expect(
      source(resolveUniformPbrFeatureFlags({ ...supported, forwardPrimaryCascades: 0 }, false)),
    ).not.toContain('fn mobile_csm_pcf3(');
  }
});
