import {
  STANDARD_OUTPUT_V2_DITHER_POLICY,
  STANDARD_OUTPUT_V2_GAMUT,
  STANDARD_OUTPUT_V2_PARAMS_LAYOUT,
  TONEMAP_SHADER_MODE,
} from '@forgeax/engine-shader';
import {
  BLOOM_PREFILTER_UBO_FLOATS,
  bloomDownsamplePassName,
  bloomUpsamplePassName,
  buildBloomDownsampleComputeShader,
  deriveBloomLevelDimensions,
  gaussianBloomKernel,
  packBloomPrefilterUniform,
  resolveBloomPrefilterInput,
  WGSL_KERNEL_BLOOM_PREFILTER,
} from '@forgeax/engine-shader/feature-bloom';
import {
  addPostSceneColorHalfPass,
  POST_SCENE_COLOR_HALF_WGSL,
} from '@forgeax/engine-shader/feature-camera-post-effects';
import type {
  KernelStandardCameraInput,
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import {
  addStandardBloomV2Passes,
  BLOOM_QUALITY_HIGH,
  BLOOM_QUALITY_LOW,
  BLOOM_QUALITY_MEDIUM,
  computeBloomStageWeights,
  createBloomBlurUboBank,
  packStandardOutputV2FrameUniforms,
  resolveBloomQualityLevel,
  updateBloomBlurParams,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { createPipelineTargets, KernelRenderGraphBuilder } from '../graph/builder.js';
import type { TextureOrTempId } from '../handles.js';
import { buildFallbackKernelCamera } from '../host-bridge/scene-helpers.js';
import {
  createStandardOutputV2ParamsBuffer,
  DIRECT_OUTPUT_FLAG_DISPLAY_P3,
  DIRECT_OUTPUT_FLAG_DITHER,
  DIRECT_OUTPUT_FLAG_PREMULTIPLIED_ALPHA,
  DIRECT_OUTPUT_UNIFORM_FLOATS,
  directOutputViewControl,
  encodeDirectOutputColor,
  needsStandardOutputLinearLdrSeam,
  packDirectOutputFlags,
  packDirectOutputUniform,
  packStandardOutputV2Params,
  planStandardOutputV2Route,
  resolvePostSceneColorHalfSource,
  STANDARD_OUTPUT_V2_UBO_FLOATS,
  tonemapModeToCode,
  unpackDirectOutputFlags,
} from '../pipeline/output-effects.js';
import { mapNumericTonemapMode } from '../scene-sync-primitives.js';

it('keeps native defaults in the low block (0..15) and Three.js compatibility curves after (16..22)', () => {
  const fallback = buildFallbackKernelCamera(1, false, [0, 0, 0, 1]);
  expect(fallback.tonemap).toBe('filmic');
  expect(TONEMAP_SHADER_MODE.none).toBe(0);
  expect(TONEMAP_SHADER_MODE.filmic).toBe(1);
  expect(tonemapModeToCode(fallback.tonemap)).toBe(TONEMAP_SHADER_MODE.filmic);
  // Three.js numeric renderer constants map by name onto compatibility IDs (16..22);
  // Three.js CustomToneMapping (5) and out-of-range (8) map to none (0).
  const threeCodes = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  expect(threeCodes.map((id) => tonemapModeToCode(mapNumericTonemapMode(id)))).toEqual([
    0, 16, 17, 19, 20, 0, 21, 22, 0,
  ]);
});

function makeCamera(overrides: Partial<KernelStandardCameraInput> = {}): KernelStandardCameraInput {
  return {
    position: [0, 0, 5],
    viewProj: new Float32Array(16),
    ...overrides,
  };
}

describe('standard-output-v2 routing layout (Cases A / B / C)', () => {
  it('routes Case A default directly from standard-grade to output surface in 1 pass', () => {
    const plan = planStandardOutputV2Route({
      surfaceFormat: 'bgra8unorm',
      outputDither: true,
    });
    expect(plan.caseKind).toBe('direct-grade');
    expect(plan.needsLinearLdrSeam).toBe(false);
    expect(plan.linearGrade).toBe(false);
    expect(plan.finishInGrade).toBe(true);
    expect(plan.ditherPolicy).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish);
    expect(plan.gradeTargetKind).toBe('surface');
    expect(plan.gradeEntryPoint).toBe('fs_grade');
    expect(plan.passNames).toEqual(['standard-grade']);

    const noDither = planStandardOutputV2Route({
      hasBloom: true,
      hasColorLut: true,
      outputDither: false,
    });
    expect(noDither.ditherPolicy).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.off);
    expect(noDither.gradeEntryPoint).toBe('fs_grade_lut_bloom');
    expect(noDither.passNames).toEqual(['standard-grade']);
  });

  it('routes Case B FXAA through compact rgba8unorm or rgba16float intermediate without double dithering', () => {
    const compact = planStandardOutputV2Route({
      fxaa: true,
      surfaceFormat: 'rgba8unorm',
      outputDither: true,
    });
    expect(compact.caseKind).toBe('grade-final-fxaa');
    expect(compact.compactFxaaIntermediate).toBe(true);
    expect(compact.fxaaIntermediateFormat).toBe('rgba8unorm');
    expect(compact.finishInGrade).toBe(false);
    expect(compact.ditherPolicy).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding);
    expect(compact.finalEntryPoint).toBe('fs_final_fxaa');
    expect(compact.passNames).toEqual(['standard-grade', 'standard-final']);

    const floatIntermediate = planStandardOutputV2Route({
      fxaa: true,
      surfaceFormat: 'rgba16float',
      rgba16floatRenderable: true,
      outputDither: true,
    });
    expect(floatIntermediate.compactFxaaIntermediate).toBe(false);
    expect(floatIntermediate.fxaaIntermediateFormat).toBe('rgba16float');
    expect(floatIntermediate.ditherPolicy).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish);
  });

  it('opens Case C linear-LDR seam exclusively for retained seam consumers and emits standard-encode', () => {
    expect(needsStandardOutputLinearLdrSeam({})).toBe(false);
    for (const key of ['hasLdrReadback', 'barrelDistortion'] as const) {
      expect(needsStandardOutputLinearLdrSeam({ [key]: true }), key).toBe(true);
    }

    const readbackPlan = planStandardOutputV2Route({
      hasLdrReadback: true,
      rgba16floatRenderable: true,
      surfaceFormat: 'bgra8unorm',
      outputDither: true,
    });
    expect(readbackPlan.caseKind).toBe('linear-ldr-seam');
    expect(readbackPlan.linearGrade).toBe(true);
    expect(readbackPlan.finishInGrade).toBe(true);
    expect(readbackPlan.linearSeamFormat).toBe('rgba16float');
    expect(readbackPlan.encodePassName).toBe('standard-encode');
    expect(readbackPlan.encodeEntryPoint).toBe('fs_encode');
    expect(readbackPlan.passNames).toEqual(['standard-grade', 'standard-encode']);

    const barrelFxaaFallback = planStandardOutputV2Route({
      barrelDistortion: true,
      fxaa: true,
      rgba16floatRenderable: false,
      surfaceFormat: 'rgba8unorm',
      outputDither: true,
    });
    expect(barrelFxaaFallback.linearSeamFormat).toBe('rgba8unorm');
    expect(barrelFxaaFallback.encodePassName).toBe('standard-encode');
    expect(barrelFxaaFallback.encodeEntryPoint).toBe('fs_encode');
    expect(barrelFxaaFallback.passNames).toEqual([
      'standard-grade',
      'standard-encode',
      'standard-final',
    ]);
  });
});

describe('160-byte StandardOutputV2Params packing & DirectOutput parity', () => {
  it('packs either lens model and clears previous lens data on disabled views', () => {
    const scratch = createStandardOutputV2ParamsBuffer();
    const lens = {
      vignetteIntensity: 0.4,
      vignetteRadius: 0.2,
      vignetteSoftness: 0.7,
      vignetteColor: [0.1, 0.2, 0.3] as const,
    };
    for (const cosine of [false, true]) {
      const camera = makeCamera({ lensEffects: { ...lens, vignetteCosineFourth: cosine } });
      const policy = { bloomIntensity: 0, tonemapCode: TONEMAP_SHADER_MODE.filmic } as const;
      packStandardOutputV2Params(scratch.f32, scratch.u32, camera, policy);
      expect(scratch.f32.slice(24, 32)).toEqual(
        Float32Array.of(0.4, 0.2, 0.7, Number(cosine), 0.1, 0.2, 0.3, 0),
      );
      packStandardOutputV2Params(
        scratch.f32,
        scratch.u32,
        { ...camera, postProcessing: false },
        policy,
      );
      expect(scratch.f32.slice(24, 32)).toEqual(Float32Array.of(0, 0.5, 0.5, 0, 0, 0, 0, 0));
    }
  });

  it('packs every STANDARD_OUTPUT_V2_PARAMS_LAYOUT field at its exact byte offset with neutral retired slots', () => {
    expect(STANDARD_OUTPUT_V2_UBO_FLOATS * 4).toBe(STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize);
    expect(STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize).toBe(160);

    const scratch = createStandardOutputV2ParamsBuffer();
    const cam = makeCamera({
      exposure: 1.75,
      whitePoint: 6.5,
      outputColorSpace: 'display-p3',
      bloom: { enabled: true, intensity: 0.45, radius: 0.65 },
      outputEffects: {
        temperature: 4500,
        tint: 0.1,
        colorLutStrength: 0.8,
      },
    });

    packStandardOutputV2Params(scratch.f32, scratch.u32, cam, {
      bloomIntensity: 'camera',
      tonemapCode: TONEMAP_SHADER_MODE.reinhardExtended,
      linearGrade: true,
      ditherPolicy: STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish,
      finishInGrade: false,
      premultipliedAlpha: true,
      sharpen: 0.25,
      sampleTimeSeconds: 12.5,
    });

    // exposureTone [0..15]
    expect(scratch.f32[0]).toBe(1.0);
    expect(scratch.f32[1]).toBeCloseTo(1.75, 6);
    expect(scratch.f32[2]).toBeCloseTo(6.5, 6);
    expect(scratch.f32[3]).toBe(TONEMAP_SHADER_MODE.reinhardExtended);

    // whiteBalanceR/G/B [16..63] — warm adaptation shifts R/B away from identity, w=0
    expect(scratch.f32[4]).not.toBeCloseTo(1.0, 2);
    expect(scratch.f32[7]).toBe(0);
    expect(scratch.f32[11]).toBe(0);
    expect(scratch.f32[15]).toBe(0);

    // fringeLut [64..79] — retired chromatic aberration stays neutral (0), LUT strength preserved
    expect(scratch.f32[16]).toBe(0);
    expect(scratch.f32[17]).toBe(0);
    expect(scratch.f32[18]).toBe(0);
    expect(scratch.f32[19]).toBeCloseTo(0.8, 6);

    // bloom [80..95]
    expect(scratch.f32[20]).toBeCloseTo(0.45, 6);
    expect(scratch.f32[21]).toBeCloseTo(0.65, 6);
    expect(scratch.f32[22]).toBe(0);
    expect(scratch.f32[23]).toBe(1.0);

    // No lens effects: vignette and vignetteColor [96..127] remain neutral
    expect(scratch.f32[24]).toBe(0);
    expect(scratch.f32[28]).toBe(0);
    expect(scratch.f32[29]).toBe(0);
    expect(scratch.f32[30]).toBe(0);

    // finish [128..143] — retired grain stays 0, sharpen & time preserved
    expect(scratch.f32[32]).toBe(0);
    expect(scratch.f32[33]).toBe(1.0);
    expect(scratch.f32[34]).toBeCloseTo(0.25, 6);
    expect(scratch.f32[35]).toBeCloseTo(12.5, 6);

    // policy [144..159]
    expect(scratch.u32[36]).toBe(STANDARD_OUTPUT_V2_GAMUT.displayP3);
    expect(scratch.u32[37]).toBe(1);
    expect(scratch.u32[38]).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish);
    expect(scratch.u32[39]).toBe(0);
  });

  it('packs real whitePoint, Display-P3, dither, and premultipliedAlpha into DirectOutputUniform', () => {
    const buf = new Float32Array(DIRECT_OUTPUT_UNIFORM_FLOATS);
    packDirectOutputUniform(buf, 0, {
      enabled: true,
      tonemapCode: tonemapModeToCode('reinhard-extended'),
      encodeSrgb: true,
      whitePoint: 2.25,
      outputColorSpace: 'display-p3',
      outputDither: true,
      premultipliedAlpha: true,
    });
    expect(buf[0]).toBe(TONEMAP_SHADER_MODE.reinhardExtended + 1);
    expect(buf[1]).toBe(1);
    expect(buf[2]).toBeCloseTo(2.25, 6);
    expect(buf[3]).toBe(
      DIRECT_OUTPUT_FLAG_DISPLAY_P3 |
        DIRECT_OUTPUT_FLAG_DITHER |
        DIRECT_OUTPUT_FLAG_PREMULTIPLIED_ALPHA,
    );
    expect(unpackDirectOutputFlags(buf[3] ?? 0)).toEqual({
      outputGamut: 1,
      outputDither: true,
      premultipliedAlpha: true,
    });

    // CPU reference honors real whitePoint & Display-P3 instead of hardcoding 4.0 / sRGB
    const wpLow = directOutputViewControl(
      { tonemap: 'reinhard-extended', exposure: 1.0, whitePoint: 1.5 },
      'srgb',
    );
    const wpHigh = directOutputViewControl(
      { tonemap: 'reinhard-extended', exposure: 1.0, whitePoint: 8.0 },
      'srgb',
    );
    const cLow = encodeDirectOutputColor([1.5, 1.5, 1.5, 1], wpLow);
    const cHigh = encodeDirectOutputColor([1.5, 1.5, 1.5, 1], wpHigh);
    expect(cLow[0]).toBeGreaterThan(cHigh[0]);

    const p3Ctrl = directOutputViewControl({ tonemap: 'none', exposure: 1.0 }, 'display-p3');
    const srgbCtrl = directOutputViewControl({ tonemap: 'none', exposure: 1.0 }, 'srgb');
    expect(packDirectOutputFlags(p3Ctrl)).toBe(16 | 32);
    const redP3 = encodeDirectOutputColor([1, 0, 0, 0.5], p3Ctrl, { premultipliedAlpha: true });
    const redSrgb = encodeDirectOutputColor([1, 0, 0, 0.5], srgbCtrl, { premultipliedAlpha: true });
    expect(redP3[0]).toBeLessThan(redSrgb[0]);
    expect(redP3[1]).toBeGreaterThan(0);
    expect(redP3[3]).toBe(0.5);
  });
});

describe('§2.2 post-scene-color-half priority chain & retired lens-post passes', () => {
  it('enforces TemporalUpscaler fused half -> SSR half -> single shared post-scene-color-half priority', () => {
    // 0. No consumer -> none
    const none = resolvePostSceneColorHalfSource({
      outputWidth: 1280,
      outputHeight: 720,
      autoExposureEnabled: false,
      bloomEnabled: false,
      lensFlareEnabled: false,
      temporalUpscalerActive: true,
      temporalUpscalerUsingCompute: true,
      taaActive: false,
      motionBlurActive: false,
      cameraPostEffectsActive: false,
      ssrHalfAvailable: true,
    });
    expect(none.source).toBe('none');
    expect(none.emitTemporalUpscalerHalfOutput).toBe(false);
    expect(none.emitPostSceneColorHalfPass).toBe(false);

    // 1. Priority 1: TemporalUpscaler fused half when compute + no pre-half post mutation
    const temporalUpscalerHalf = resolvePostSceneColorHalfSource({
      outputWidth: 1280,
      outputHeight: 720,
      autoExposureEnabled: true,
      bloomEnabled: true,
      lensFlareEnabled: false,
      temporalUpscalerActive: true,
      temporalUpscalerUsingCompute: true,
      taaActive: false,
      motionBlurActive: false,
      cameraPostEffectsActive: false,
      ssrHalfAvailable: true,
    });
    expect(temporalUpscalerHalf.source).toBe('temporal-upscaler-half-color');
    expect(temporalUpscalerHalf.emitTemporalUpscalerHalfOutput).toBe(true);
    expect(temporalUpscalerHalf.emitPostSceneColorHalfPass).toBe(false);

    // 1b. Motion Blur or Camera Post Effects disables TemporalUpscaler fused half -> single post-scene-color-half pass!
    const temporalUpscalerWithMb = resolvePostSceneColorHalfSource({
      outputWidth: 1280,
      outputHeight: 720,
      autoExposureEnabled: true,
      bloomEnabled: true,
      lensFlareEnabled: false,
      temporalUpscalerActive: true,
      temporalUpscalerUsingCompute: true,
      taaActive: false,
      motionBlurActive: true,
      cameraPostEffectsActive: false,
      ssrHalfAvailable: true,
    });
    expect(temporalUpscalerWithMb.emitTemporalUpscalerHalfOutput).toBe(false);
    expect(temporalUpscalerWithMb.reuseSsrHalf).toBe(false);
    expect(temporalUpscalerWithMb.source).toBe('post-scene-color-half');
    expect(temporalUpscalerWithMb.emitPostSceneColorHalfPass).toBe(true);

    // 2. Priority 2: SSR half reused ONLY when !temporalUpscaler && !taa && !MB && even matched dims
    const ssrReuse = resolvePostSceneColorHalfSource({
      outputWidth: 1280,
      outputHeight: 720,
      internalWidth: 1280,
      internalHeight: 720,
      autoExposureEnabled: true,
      bloomEnabled: true,
      lensFlareEnabled: false,
      temporalUpscalerActive: false,
      temporalUpscalerUsingCompute: false,
      taaActive: false,
      motionBlurActive: false,
      cameraPostEffectsActive: false,
      ssrHalfAvailable: true,
      ssrHalfWidth: 640,
      ssrHalfHeight: 360,
    });
    expect(ssrReuse.source).toBe('ssr-half-color');
    expect(ssrReuse.reuseSsrHalf).toBe(true);
    expect(ssrReuse.emitPostSceneColorHalfPass).toBe(false);

    // 2b. Odd dimensions or TAA active rejects SSR half -> shared raster downsample
    const oddFallback = resolvePostSceneColorHalfSource({
      outputWidth: 1281,
      outputHeight: 720,
      autoExposureEnabled: true,
      bloomEnabled: true,
      lensFlareEnabled: false,
      temporalUpscalerActive: false,
      temporalUpscalerUsingCompute: false,
      taaActive: false,
      motionBlurActive: false,
      cameraPostEffectsActive: false,
      ssrHalfAvailable: true,
    });
    expect(oddFallback.source).toBe('post-scene-color-half');
    expect(oddFallback.halfWidth).toBe(641);
    expect(oddFallback.halfHeight).toBe(360);
  });

  it('emits single shared post-scene-color-half pass without retired lens-effects passes', () => {
    expect(POST_SCENE_COLOR_HALF_WGSL).toContain('textureLoad(scene');
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const hdr = builder
      .importTexture('hdr', { format: 'rgba16float' }, () => 1 as TextureOrTempId)
      .unwrap();
    const targets = createPipelineTargets({
      sceneColor: hdr,
      sceneDepth: hdr,
      outputTarget: hdr,
      hdrFormat: 'rgba16float',
    });
    const half = addPostSceneColorHalfPass(
      builder,
      hdr,
      'rgba16float',
      129,
      65,
      undefined,
      targets,
    );
    expect(half.ok).toBe(true);
    expect(targets.extras['post-scene-color-half']).toBe(half.ok ? half.value : undefined);

    const compiled = builder.compile({ surfaceSize: { width: 129, height: 65 } });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      const info = compiled.value.inspect();
      expect(info.passes.map((p) => p.name)).toEqual(['post-scene-color-half']);
      const halfTex = info.resources.find((t) => t.name === 'post-scene-color-half');
      expect(halfTex).toMatchObject({ width: 65, height: 33, format: 'rgba16float' });
    }
  });
});

describe('Bloom quality tiers (3/4/5), Karis 13-tap prefilter, and half-res texel sizing', () => {
  it('derives ceil-halving mip levels and preserves convex rg11b10ufloat weights across quality 3, 4, 5', () => {
    expect(resolveBloomQualityLevel(undefined)).toBe(BLOOM_QUALITY_HIGH);
    expect(resolveBloomQualityLevel(2)).toBe(BLOOM_QUALITY_LOW);
    expect(resolveBloomQualityLevel(3)).toBe(BLOOM_QUALITY_LOW);
    expect(resolveBloomQualityLevel(4)).toBe(BLOOM_QUALITY_MEDIUM);
    expect(resolveBloomQualityLevel(5)).toBe(BLOOM_QUALITY_HIGH);
    expect(resolveBloomQualityLevel(8)).toBe(BLOOM_QUALITY_HIGH);

    expect(deriveBloomLevelDimensions(1280, 720, BLOOM_QUALITY_LOW)).toEqual([
      { width: 640, height: 360 },
      { width: 320, height: 180 },
      { width: 160, height: 90 },
    ]);
    expect(deriveBloomLevelDimensions(129, 65, BLOOM_QUALITY_MEDIUM)).toEqual([
      { width: 65, height: 33 },
      { width: 33, height: 17 },
      { width: 17, height: 9 },
      { width: 9, height: 5 },
    ]);

    for (const quality of [BLOOM_QUALITY_LOW, BLOOM_QUALITY_MEDIUM, BLOOM_QUALITY_HIGH]) {
      for (const radius of [0, 0.4, 1.0]) {
        const effectivePacked = new Array<number>(quality).fill(0);
        const effectiveUnpacked = new Array<number>(quality).fill(0);
        for (let level = quality - 1; level >= 0; level--) {
          const p = computeBloomStageWeights(level, quality, radius, true);
          const u = computeBloomStageWeights(level, quality, radius, false);
          if (level < quality - 1) {
            expect(p.weight + p.coarserWeight).toBeCloseTo(1.0, 6);
          } else {
            expect(p.coarserWeight).toBe(0);
            expect(u.coarserWeight).toBe(0);
          }
          for (let j = level + 1; j < quality; j++) {
            effectivePacked[j] = (effectivePacked[j] ?? 0) * p.coarserWeight;
            effectiveUnpacked[j] = (effectiveUnpacked[j] ?? 0) * u.coarserWeight;
          }
          effectivePacked[level] = p.weight;
          effectiveUnpacked[level] = u.weight;
        }
        let sumPacked = 0;
        for (let i = 0; i < quality; i++) {
          expect(effectivePacked[i]).toBeCloseTo(effectiveUnpacked[i] ?? 0, 5);
          sumPacked += effectivePacked[i] ?? 0;
        }
        expect(sumPacked).toBeCloseTo(1.0, 5);
      }

      const bank = createBloomBlurUboBank();
      updateBloomBlurParams(bank, 0.4, true, quality);
      expect(bank.vertF32[quality - 1]?.[2]).toBe(0);
      if (quality < BLOOM_QUALITY_HIGH) {
        expect(bank.vertF32[quality]?.[1]).toBe(0);
        expect(bank.vertF32[quality]?.[2]).toBe(0);
      }

      const computeWgsl = buildBloomDownsampleComputeShader(quality);
      expect(computeWgsl).toContain(`var level${quality - 1}:`);
      expect(computeWgsl).not.toContain(`var level${quality}:`);
    }

    expect(bloomDownsamplePassName(1)).toBe('bloom-downsample-1');
    expect(bloomUpsamplePassName(0)).toBe('bloom-vertical-0');
  });

  it('packs Karis 13-tap prefilter uniform with half-res texel size and bloomSmoothWidth soft knee', () => {
    const halfInput = resolveBloomPrefilterInput(1280, 720, true);
    expect(halfInput).toEqual({
      width: 640,
      height: 360,
      invWidth: 1 / 640,
      invHeight: 1 / 360,
      isHalfRes: true,
    });
    const fullInput = resolveBloomPrefilterInput(1280, 720, false);
    expect(fullInput.width).toBe(1280);
    expect(fullInput.isHalfRes).toBe(false);

    const ubo = new Float32Array(BLOOM_PREFILTER_UBO_FLOATS);
    // Half-res input (`post-scene-color-half`) reads 1:1 directly (BloomSetupCommon),
    // avoiding a second 9x9 Karis average that crushes thin HDR emissives before thresholding.
    packBloomPrefilterUniform(ubo, {
      threshold: 1.2,
      smoothWidth: 0.25,
      outputWidth: 1280,
      outputHeight: 720,
      hasPostSceneColorHalf: true,
      packed: true,
      quality: BLOOM_QUALITY_HIGH,
    });
    expect(ubo[0]).toBeCloseTo(1.2, 6);
    expect(ubo[1]).toBeCloseTo(0.25, 6);
    expect(ubo[2]).toBeCloseTo(1 / 640, 6);
    expect(ubo[3]).toBeCloseTo(1 / 360, 6);
    expect(ubo[4]).toBe(1);
    expect(ubo[5]).toBe(0);
    expect(ubo[6]).toBe(65504);
    expect(ubo[7]).toBe(1);

    // Full-res -> half-res prefilter enables 13-tap Karis firefly suppression by default
    packBloomPrefilterUniform(ubo, {
      threshold: 0.8,
      smoothWidth: 0,
      outputWidth: 1280,
      outputHeight: 720,
      hasPostSceneColorHalf: false,
      packed: false,
      quality: BLOOM_QUALITY_HIGH,
    });
    expect(ubo[4]).toBe(0);
    expect(ubo[5]).toBe(1);
    expect(ubo[7]).toBe(0);

    // Explicit karisAverage override still works when requested on half-res input
    packBloomPrefilterUniform(ubo, {
      threshold: 0.8,
      smoothWidth: 0,
      outputWidth: 1280,
      outputHeight: 720,
      hasPostSceneColorHalf: true,
      packed: false,
      quality: BLOOM_QUALITY_LOW,
      karisAverage: true,
    });
    expect(ubo[4]).toBe(0);
    expect(ubo[5]).toBe(1);

    expect(WGSL_KERNEL_BLOOM_PREFILTER).toContain('fn bloomKarisBox(');
    expect(WGSL_KERNEL_BLOOM_PREFILTER).toContain('bloomAttachmentColor(');
    expect(WGSL_KERNEL_BLOOM_PREFILTER).toContain(
      'smoothstep(thresh, thresh + smoothWidth, luminance)',
    );
  });

  it('matches Gaussian sample counts, bilinear offsets and normalized tint at 1080p', () => {
    const widths = [30, 60, 120, 240, 480];
    const counts = [25, 23, 16, 7, 7];
    for (const [stage, width] of widths.entries()) {
      const kernel = gaussianBloomKernel(width, 5 - stage, 0);
      const words = new Float32Array(kernel.horizontal.buffer);
      expect(words[0]).toBe(counts[stage]);
      let sum = 0;
      for (let tap = 0; tap < (words[0] ?? 0); tap++) sum += words[5 + 2 * tap] ?? 0;
      expect(sum).toBeCloseTo(1, 6);
      if (stage === 0) {
        expect((words[4] ?? 0) / width).toBeCloseTo(-0.776881814, 6);
        expect(words[5]).toBeCloseTo(1.0913319e-5, 9);
        kernel.setIntensity(0.675);
        expect(new Float32Array(kernel.vertical.buffer)[1]).toBeCloseTo((0.675 * 0.061) / 6, 8);
      }
    }
    expect(
      Array.from(new Float32Array(gaussianBloomKernel(1, 0, 2).horizontal.buffer)).every(
        Number.isFinite,
      ),
    ).toBe(true);
  });

  it('emits authoritative bloom-downsample-1..N-1 (raster) and bloom-downsample (compute) with rgba16float reduction mips and conditional bloom-prefilter', () => {
    const compileBloom = (opts: {
      supportsCompute: boolean;
      supportsStorageTexture: boolean;
      bloomPrefilter: boolean;
      bloomQuality: 3 | 4 | 5;
      gaussianTier?: 0 | 1 | 2 | 3;
      width: number;
      height: number;
    }) => {
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const hdr = builder
        .importTexture('hdr', { format: 'rgba16float' }, () => 1 as TextureOrTempId)
        .unwrap();
      const targets = createPipelineTargets({
        sceneColor: hdr,
        sceneDepth: hdr,
        outputTarget: hdr,
        hdrFormat: 'rgba16float',
      });
      const half = addPostSceneColorHalfPass(
        builder,
        hdr,
        'rgba16float',
        opts.width,
        opts.height,
        'post-scene-color-half',
        targets,
      ).unwrap();
      const topology: KernelStandardGraphTopology = {
        hdrFormat: 'rgba16float',
        bloomFormat: 'rg11b10ufloat',
        outputFormat: 'rgba8unorm',
        headless: true,
        supportsScene4Bgl: opts.supportsCompute,
        supportsCompute: opts.supportsCompute,
        supportsStorageTexture: opts.supportsStorageTexture,
        hasShadowLight: false,
        shadowAtlasDim: 1,
        hasSkybox: false,
        hasTransparent: false,
        bloomEnabled: true,
        bloomPrefilter: opts.bloomPrefilter,
        bloomQuality: opts.bloomQuality,
        bloomGaussianTier: opts.gaussianTier,
        fxaaEnabled: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        hasReadback: false,
        surfaceWidth: opts.width,
        surfaceHeight: opts.height,
      };
      const res = addStandardBloomV2Passes(builder, topology, targets, half);
      expect(res.ok).toBe(true);
      const compiled = builder.compile({ surfaceSize: { width: opts.width, height: opts.height } });
      expect(compiled.ok).toBe(true);
      return compiled.unwrap().inspect();
    };

    for (const tier of [0, 1, 2, 3] as const) {
      const view = compileBloom({
        supportsCompute: true,
        supportsStorageTexture: true,
        bloomPrefilter: false,
        bloomQuality: 5,
        gaussianTier: tier,
        width: 1920,
        height: 1080,
      });
      const stages = view.passes.map((pass) => pass.name);
      expect(stages.filter((name) => name.startsWith('bloom-downsample-'))).toHaveLength(5);
      expect(stages.filter((name) => name.startsWith('bloom-vertical-'))).toHaveLength(
        tier < 2 ? 5 : 6,
      );
      expect(view.resources.find((t) => t.name === 'bloom-horizontal-5')).toMatchObject({
        width: tier === 3 ? 30 : 15,
        height: 17,
      });
      expect(
        view.resources.find((t) => t.name === (tier < 2 ? 'bloom-vertical-1' : 'bloom-vertical-0')),
      ).toMatchObject({
        width: tier < 2 ? 480 : 960,
        height: tier < 2 ? 270 : 540,
      });
    }

    // WebGL2 / raster path at odd 65x65 with default bloomThreshold < 0 (bloomPrefilter = false):
    // skips bloom-prefilter, emits bloom-downsample-1..4 in rgba16float reading post-scene-color-half directly.
    const webgl2High = compileBloom({
      supportsCompute: false,
      supportsStorageTexture: false,
      bloomPrefilter: false,
      bloomQuality: 5,
      width: 65,
      height: 65,
    });
    const webgl2BloomPasses = webgl2High.passes.filter((p) => p.name.startsWith('bloom-'));
    expect(webgl2BloomPasses.map((p) => p.name)).toEqual([
      'bloom-downsample-1',
      'bloom-downsample-2',
      'bloom-downsample-3',
      'bloom-downsample-4',
      'bloom-horizontal-4',
      'bloom-vertical-4',
      'bloom-horizontal-3',
      'bloom-vertical-3',
      'bloom-horizontal-2',
      'bloom-vertical-2',
      'bloom-horizontal-1',
      'bloom-vertical-1',
      'bloom-horizontal-0',
      'bloom-vertical-0',
    ]);
    expect(webgl2High.passes.some((p) => p.kind === 'compute')).toBe(false);
    expect(webgl2BloomPasses).toHaveLength(3 * 5 - 1);
    expect(
      [1, 2, 3, 4].map((level) => {
        const tex = webgl2High.resources.find((r) => r.name === `bloom-downsample-${level}`);
        return { width: tex?.width, height: tex?.height, format: tex?.format };
      }),
    ).toEqual([
      { width: 17, height: 17, format: 'rgba16float' },
      { width: 9, height: 9, format: 'rgba16float' },
      { width: 5, height: 5, format: 'rgba16float' },
      { width: 3, height: 3, format: 'rgba16float' },
    ]);
    // Quality 3 and 4 match raster passCount = 3 * quality - 1
    for (const quality of [BLOOM_QUALITY_LOW, BLOOM_QUALITY_MEDIUM] as const) {
      const info = compileBloom({
        supportsCompute: false,
        supportsStorageTexture: false,
        bloomPrefilter: false,
        bloomQuality: quality,
        width: 65,
        height: 65,
      });
      expect(info.passes.filter((p) => p.name.startsWith('bloom-'))).toHaveLength(3 * quality - 1);
    }

    // Compute path without prefilter: single compute pass 'bloom-downsample' + 2N blur passes = 2N + 1
    const computeNoPre = compileBloom({
      supportsCompute: true,
      supportsStorageTexture: true,
      bloomPrefilter: false,
      bloomQuality: 4,
      width: 65,
      height: 65,
    });
    const computeNoPrePasses = computeNoPre.passes.filter((p) => p.name.startsWith('bloom-'));
    expect(computeNoPrePasses.map((p) => p.name)).toEqual([
      'bloom-downsample',
      'bloom-horizontal-3',
      'bloom-vertical-3',
      'bloom-horizontal-2',
      'bloom-vertical-2',
      'bloom-horizontal-1',
      'bloom-vertical-1',
      'bloom-horizontal-0',
      'bloom-vertical-0',
    ]);
    expect(computeNoPre.passes.find((p) => p.name === 'bloom-downsample')?.kind).toBe('compute');
    expect(computeNoPrePasses).toHaveLength(2 * 4 + 1);

    // Compute path with prefilter (bloomThreshold >= 0): bloom-prefilter + bloom-downsample + 2N blur passes
    const computeWithPre = compileBloom({
      supportsCompute: true,
      supportsStorageTexture: true,
      bloomPrefilter: true,
      bloomQuality: 5,
      width: 128,
      height: 96,
    });
    const computeWithPrePasses = computeWithPre.passes.filter((p) => p.name.startsWith('bloom-'));
    expect(computeWithPrePasses.map((p) => p.name)).toEqual([
      'bloom-prefilter',
      'bloom-downsample',
      'bloom-horizontal-4',
      'bloom-vertical-4',
      'bloom-horizontal-3',
      'bloom-vertical-3',
      'bloom-horizontal-2',
      'bloom-vertical-2',
      'bloom-horizontal-1',
      'bloom-vertical-1',
      'bloom-horizontal-0',
      'bloom-vertical-0',
    ]);
  });

  it('scales positive bloomThreshold and bloomSmoothWidth by preExposure / camera.exposure', () => {
    const prefilterUbo = new Float32Array(BLOOM_PREFILTER_UBO_FLOATS);
    const blurBank = createBloomBlurUboBank();
    const scratch = createStandardOutputV2ParamsBuffer;
    const baseCamera = {
      position: [0, 0, 5] as const,
      viewProj: new Float32Array(16),
      exposure: 2.0,
      bloom: { enabled: true, threshold: 1.0, smoothWidth: 0.4, intensity: 0.5, radius: 0.35 },
    } as unknown as KernelStandardCameraInput;
    packStandardOutputV2FrameUniforms(
      { camera: baseCamera, lights: [], width: 1280, height: 720 },
      1280,
      720,
      'rg11b10ufloat',
      TONEMAP_SHADER_MODE.filmic,
      prefilterUbo,
      blurBank,
      scratch(),
      scratch(),
      scratch(),
      undefined,
      0.5,
    );
    // threshold * (preExposure / manualExposure) = 1.0 * (0.5 / 2.0) = 0.25
    expect(prefilterUbo[0]).toBeCloseTo(0.25, 6);
    expect(prefilterUbo[1]).toBeCloseTo(0.1, 6);

    // Negative threshold (-1.0 physical bloom bypass) remains negative unchanged
    const physicalCamera = {
      ...baseCamera,
      bloom: { enabled: true, threshold: -1.0, intensity: 0.5, radius: 0.35 },
    } as unknown as KernelStandardCameraInput;
    packStandardOutputV2FrameUniforms(
      { camera: physicalCamera, lights: [], width: 1280, height: 720 },
      1280,
      720,
      'rg11b10ufloat',
      TONEMAP_SHADER_MODE.filmic,
      prefilterUbo,
      blurBank,
      scratch(),
      scratch(),
      scratch(),
      undefined,
      0.5,
    );
    expect(prefilterUbo[0]).toBe(-1.0);
  });
});

it('keeps FXAA in the scene domain only ahead of independent spatial upscaling', () => {
  const input = { fxaa: true, spatialUpscale: true, surfaceFormat: 'rgba8unorm' as const };
  const plan = planStandardOutputV2Route(input);
  expect(plan.finalEntryPoint).toBe('fs_spatial_finish');
  expect(plan.passNames).toEqual(['standard-grade', 'standard-scene-fxaa', 'standard-final']);
  const spatial = planStandardOutputV2Route({ ...input, fxaa: false });
  expect(spatial.passNames).toEqual(['standard-grade', 'standard-final']);
  expect(spatial.usesFxaa).toBe(false);
  expect(spatial.finalEntryPoint).toBe('fs_spatial_finish');
  expect(spatial.finishInGrade).toBe(false);
  expect(spatial.ditherPolicy).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding);
  expect(
    planStandardOutputV2Route({ ...input, fxaa: false, outputDither: false }).ditherPolicy,
  ).toBe(STANDARD_OUTPUT_V2_DITHER_POLICY.off);
  expect(planStandardOutputV2Route({ ...input, hasLdrReadback: true }).passNames).not.toContain(
    'standard-scene-fxaa',
  );
});

it('keeps spatial upsampling independent from FXAA and from linear display consumers', () => {
  const input = { spatialUpscale: true, surfaceFormat: 'bgra8unorm' as const };
  expect(planStandardOutputV2Route(input).finalEntryPoint).toBe('fs_spatial_finish');
  for (const extra of [
    { spatialUpscale: false },
    { postProcessing: false },
    { hasLensFlare: true },
    { surfaceFormat: 'rgba16float' as const },
  ]) {
    expect(planStandardOutputV2Route({ ...input, ...extra }).passNames).toEqual(['standard-grade']);
  }
  for (const extra of [{ hasLdrReadback: true }, { barrelDistortion: true }]) {
    const plan = planStandardOutputV2Route({ ...input, ...extra });
    expect(plan.passNames).toEqual(['standard-grade', 'standard-encode']);
    expect(plan.usesFxaa).toBe(false);
  }
});
