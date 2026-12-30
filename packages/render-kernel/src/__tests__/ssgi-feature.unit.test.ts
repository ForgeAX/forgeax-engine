import {
  buildSsgiApplyWgsl,
  buildSsgiTemporalWgsl,
  buildSsgiTraceWgsl,
} from '@forgeax/engine-shader/feature-ssgi';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import {
  kernelMat4Ortho,
  kernelMat4OrthoReverseZ,
  kernelMat4Perspective,
  kernelMat4PerspectiveStandard,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import type { KernelAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import type { KernelGraphTextureHandle, KernelRenderFeature } from '../graph/types.js';
import type { SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { createGtaoKernelFeature } from '../pipeline/features/gtao-feature.js';
import {
  createSsgiKernelFeature,
  FEATURE_SSGI,
  isReverseZProjection,
  packSsgiTraceUniforms,
  SSGI_AO_EXTRA_KEY,
  SSGI_GI_EXTRA_KEY,
  SSGI_TRACE_UNIFORM_FLOATS,
} from '../pipeline/features/ssgi-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';

function createStubAssetApi(): KernelAssetApi {
  let nextId = 1;
  const stub = {
    registerShaderProgram: () => ok(nextId++ as unknown as ShaderProgramId),
    destroyShaderProgram: () => {},
    createSampler: () => ok(nextId++ as unknown as SamplerId),
    destroySampler: () => {},
    createTexture: () => ok(nextId++ as unknown as TextureId),
    destroyTexture: () => {},
  };
  return stub as unknown as KernelAssetApi;
}

function makeBaseStandardTopology() {
  return {
    hdrFormat: 'rgba16float' as const,
    outputFormat: 'rgba8unorm' as const,
    headless: false,
    supportsScene4Bgl: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    hasSkybox: false,
    hasTransparent: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    sampleCount: 1 as const,
  };
}

describe('render-kernel native SSGI feature (unit)', () => {
  it('detects Reverse-Z vs Standard-Z accurately for perspective and orthographic projections', () => {
    const revPersp = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 500, new Float32Array(16));
    const stdPersp = kernelMat4PerspectiveStandard(
      Math.PI / 3,
      16 / 9,
      0.1,
      500,
      new Float32Array(16),
    );
    const revOrtho = kernelMat4OrthoReverseZ(-10, 10, -10, 10, 0.5, 200, new Float32Array(16));
    const stdOrtho = kernelMat4Ortho(-10, 10, -10, 10, 0.5, 200, new Float32Array(16));
    const infRevPersp = new Float32Array(revPersp);
    infRevPersp[10] = 0;
    infRevPersp[14] = 0.1;

    expect(isReverseZProjection(revPersp)).toBe(true);
    expect(isReverseZProjection(infRevPersp)).toBe(true);
    expect(isReverseZProjection(revOrtho)).toBe(true);
    expect(isReverseZProjection(stdPersp)).toBe(false);
    expect(isReverseZProjection(stdOrtho)).toBe(false);
    expect(isReverseZProjection(undefined)).toBe(false);
  });

  it('packs all 10 Three.js SSGINode parameters, derives camera scale/far from proj, and toggles HZB/Reverse-Z', () => {
    const revProj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.25, 250, new Float32Array(16));
    const out = new Float32Array(SSGI_TRACE_UNIFORM_FLOATS);
    packSsgiTraceUniforms(
      {
        proj: revProj,
        width: 640,
        height: 360,
        useGBufferNormal: true,
        useHzb: true,
        frameIndex: 2,
        config: {
          sliceCount: 2,
          stepCount: 8,
          radius: 9.5,
          expFactor: 1.5,
          thickness: 0.75,
          backfaceLighting: 0.25,
          aoIntensity: 1.4,
          giIntensity: 8.0,
          useScreenSpaceSampling: false,
          useLinearThickness: true,
          useTemporalFiltering: true,
          normalEncoding: 'world',
        },
      },
      out,
    );

    expect(out[8]).toBe(640);
    expect(out[9]).toBe(360);
    // halfProjScale = h * proj[5] * 0.25
    expect(out[10]).toBeCloseTo(360 * (revProj[5] ?? 0) * 0.25, 3);
    expect(out[11]).toBeCloseTo(250, 2);
    expect(out[12]).toBe(9.5);
    expect(out[13]).toBe(1.5);
    expect(out[14]).toBe(0.75);
    expect(out[15]).toBe(0.25);
    expect(out[16]).toBe(2);
    expect(out[17]).toBe(8);
    expect(out[18]).toBeCloseTo(1.4, 5);
    expect(out[19]).toBeCloseTo(8.0, 5);
    expect(out[20]).toBeCloseTo(180 / 360, 5);
    expect(out[21]).toBeCloseTo(0.25, 5);
    expect(out[22]).toBe(0);
    expect(out[23]).toBe(1);
    expect(out[24]).toBe(1);
    expect(out[25]).toBe(2);
    expect(out[26]).toBe(1);
    expect(out[27]).toBeGreaterThan(0);
    expect(out[28]).toBe(1); // auto linear-view HZB on Reverse-Z

    // Standard-Z without temporal filtering defaults to deterministic single-frame (1, 1) and no auto-HZB
    const stdProj = kernelMat4PerspectiveStandard(
      Math.PI / 3,
      16 / 9,
      0.25,
      300,
      new Float32Array(16),
    );
    packSsgiTraceUniforms(
      {
        proj: stdProj,
        width: 640,
        height: 360,
        useGBufferNormal: false,
        useHzb: true,
      },
      out,
    );
    expect(out[11]).toBeCloseTo(300, 1);
    expect(out[20]).toBe(1);
    expect(out[21]).toBe(1);
    expect(out[26]).toBe(0);
    expect(out[28]).toBe(0);
  });

  it('generates portable WGSL without textureGather or rg11b10ufloat across all shader variants', () => {
    const variants = [
      buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: false }),
      buildSsgiTraceWgsl({ msaaDepth: true, hasHzb: false }),
      buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: true }),
      buildSsgiTraceWgsl({ msaaDepth: true, hasHzb: true }),
      buildSsgiTemporalWgsl(false),
      buildSsgiTemporalWgsl(true),
      buildSsgiApplyWgsl(),
    ];
    for (const code of variants) {
      expect(code).not.toContain('textureGather');
      expect(code).not.toContain('rg11b10ufloat');
      expect(code).toContain('fn fs_main');
    }
    expect(variants[2]).toContain('var t_hzb: texture_2d<f32>');
    expect(variants[3]).toContain('texture_depth_multisampled_2d');
    expect(variants[3]).toContain('var t_hzb: texture_2d<f32>');
  });

  it('suppresses standalone kernel.gtao in standard-graph when kernel.ssgi is active (zero duplicate AO)', () => {
    const assets = createStubAssetApi();
    const gtaoRes = createGtaoKernelFeature(assets);
    const ssgiRes = createSsgiKernelFeature(assets);
    expect(gtaoRes.ok).toBe(true);
    expect(ssgiRes.ok).toBe(true);
    if (!gtaoRes.ok || !ssgiRes.ok) return;

    const topology = makeBaseStandardTopology();

    let publishedAo: KernelGraphTextureHandle | undefined;
    let publishedGi: KernelGraphTextureHandle | undefined;
    const probeFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'probe.ssgi-extras',
      stage: 'after-opaque',
      after: [FEATURE_SSGI],
      install(_b, targets) {
        publishedAo = targets.extras?.[SSGI_AO_EXTRA_KEY];
        publishedGi = targets.extras?.[SSGI_GI_EXTRA_KEY];
        return ok(undefined);
      },
    };

    // Active SSGI + active GTAO -> GTAO must be suppressed cleanly.
    const compiledWithSsgi = compileKernelRenderPipeline(
      createKernelStandardPipeline(topology),
      [gtaoRes.value.feature, ssgiRes.value.feature, probeFeature],
      { surfaceSize: { width: 320, height: 180 } },
    );
    expect(compiledWithSsgi.ok).toBe(true);
    if (!compiledWithSsgi.ok) return;
    const passNames = compiledWithSsgi.value.inspect().passes.map((p) => p.name);
    expect(passNames.some((n) => n.startsWith('kernel.ssgi.'))).toBe(true);
    expect(passNames.some((n) => n.startsWith('kernel.gtao.'))).toBe(false);
    expect(publishedAo).toBeDefined();
    expect(publishedGi).toBeDefined();

    // Disabled SSGI + active GTAO -> GTAO must run normally.
    const disabledSsgi = createSsgiKernelFeature(assets, { enabled: false });
    expect(disabledSsgi.ok).toBe(true);
    if (!disabledSsgi.ok) return;
    const compiledGtaoOnly = compileKernelRenderPipeline(
      createKernelStandardPipeline(topology),
      [gtaoRes.value.feature, disabledSsgi.value.feature],
      { surfaceSize: { width: 320, height: 180 } },
    );
    expect(compiledGtaoOnly.ok).toBe(true);
    if (!compiledGtaoOnly.ok) return;
    const gtaoPasses = compiledGtaoOnly.value.inspect().passes.map((p) => p.name);
    expect(gtaoPasses.some((n) => n.startsWith('kernel.gtao.'))).toBe(true);
    expect(gtaoPasses.some((n) => n.startsWith('kernel.ssgi.'))).toBe(false);

    gtaoRes.value.dispose();
    ssgiRes.value.dispose();
    disabledSsgi.value.dispose();
  });
});
