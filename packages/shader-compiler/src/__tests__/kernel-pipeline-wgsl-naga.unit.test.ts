import * as shaderPkg from '@forgeax/engine-shader';
import {
  buildForwardDepthPrepassCustomWgsl,
  buildForwardDirectionalShadowRouteAWgsl,
  buildForwardScreenShadowReceiverWgsl,
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  buildKernelDeferredLightingWgsl,
  kernelDebugLinesShader,
  kernelFxaaShader,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
  WGSL_KERNEL_4BGL_PBR,
} from '@forgeax/engine-shader';
import { buildStandardMaterialCompanionPrograms } from '@forgeax/engine-shader/kernel-srp';
import { buildPreOpaqueAtmosphereBackgroundWgsl } from '@forgeax/engine-shader/srp-atmosphere-sky';
import {
  buildBakedFieldCompositeWgsl,
  buildBakedFieldGatherWgsl,
  buildBakedFieldUpsampleWgsl,
} from '@forgeax/engine-shader/srp-baked-field';
import {
  buildGtaoApplyWgsl,
  buildGtaoDenoiseWgsl,
  buildGtaoHorizonWgsl,
  HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL,
  HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL,
} from '@forgeax/engine-shader/srp-gtao';
import {
  DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL,
} from '@forgeax/engine-shader/srp-hzb';
import { PLANAR_MIP_DOWNSAMPLE_WGSL } from '@forgeax/engine-shader/srp-planar-reflection';
import {
  buildSsgiApplyWgsl,
  buildSsgiTemporalWgsl,
  buildSsgiTraceWgsl,
} from '@forgeax/engine-shader/srp-ssgi';
import {
  SSR_COMPOSE_COMPACT_WGSL,
  SSR_COMPOSE_FRAGMENT_COMPACT_WGSL,
  SSR_COMPOSE_FRAGMENT_WGSL,
  SSR_REFLECTION_MIP_FRAGMENT_WGSL,
  SSR_TEMPORAL_COMPACT_COMPUTE_WGSL,
  SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL,
  SSR_TEMPORAL_FRAGMENT_WGSL,
  SSR_TRACE_COMPACT_COMPUTE_WGSL,
  SSR_TRACE_FRAGMENT_COMPACT_WGSL,
  SSR_TRACE_FRAGMENT_WGSL,
} from '@forgeax/engine-shader/srp-ssr';
import { describe, expect, it } from 'vitest';
import { withAtmosphereCloudShadowVisibility } from '../../../shader/src/kernel/features-wgsl/atmosphere-sky.js';
import {
  buildCapsuleShadowFallbackWgsl,
  buildCapsuleShadowWgsl,
} from '../../../shader/src/kernel/features-wgsl/capsule-shadow.js';
import {
  GTAO_DENOISE_H_WGSL,
  GTAO_DENOISE_V_WGSL,
} from '../../../shader/src/kernel/features-wgsl/gtao.js';
import {
  buildDepthPyramidFirstLevelNdcWgsl,
  DEPTH_PYRAMID_NEXT_LEVEL_NDC_WGSL,
  DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL,
} from '../../../shader/src/kernel/features-wgsl/hzb.js';
import { buildPortableGlareWgsl } from '../../../shader/src/kernel/features-wgsl/lens-post.js';
import {
  buildMotionBlurGatherWgsl,
  buildMotionBlurNeighborMaxWgsl,
  buildMotionBlurTileMaxWgsl,
} from '../../../shader/src/kernel/features-wgsl/motion-blur.js';
import {
  buildOcclusionCullWgsl,
  OCCLUSION_STATISTICS_WGSL,
} from '../../../shader/src/kernel/features-wgsl/occlusion-cull.js';
import {
  buildCoarseForwardSsaoWgsl,
  buildFullDepthForwardSsaoUpsampleWgsl,
  buildFullDepthForwardSsaoWgsl,
  toCompactAoNormalLayoutWgsl,
  toPortableGtaoRasterWgsl,
} from '../../../shader/src/kernel/features-wgsl/ssao.js';
import { buildTaaResolveWgsl } from '../../../shader/src/kernel/features-wgsl/taa.js';
import {
  VFX_BILLBOARD_VB_WGSL,
  VFX_BILLBOARD_WGSL,
  VFX_SIMULATE_WGSL,
} from '../../../shader/src/kernel/features-wgsl/vfx.js';
import { PIPELINE_WGSL_ASSETS } from '../../../shader/src/kernel/pipeline-wgsl-assets.js';
import {
  HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL,
  HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL,
  HDRP_SCREEN_GTAO_RESOLVE_WGSL,
  HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL,
  HDRP_SCREEN_SSAO_SETUP_DEPTH_WGSL,
  HDRP_SCREEN_SSAO_SETUP_WGSL,
  HDRP_SCREEN_SSAO_SMOOTH_WGSL,
} from '../../../shader/src/ssao-gtao-wgsl.js';
import { prepareNagaCompiler } from '../naga/index.js';

describe('Cutover #2A: Rust naga static validation of all externalized kernel pipeline WGSL shaders & permutations', () => {
  it('ships non-empty stripped WGSL assets for every PIPELINE_WGSL_ASSETS entry', () => {
    const entries = Object.entries(PIPELINE_WGSL_ASSETS);
    expect(entries.length).toBeGreaterThanOrEqual(420);
    for (const [key, src] of entries) {
      expect(typeof src, key).toBe('string');
      expect(src.length, key).toBeGreaterThan(0);
    }
  });

  it('parses and type-validates every complete WGSL_* export and concrete builder permutation via Rust naga', async () => {
    const compilerRes = await prepareNagaCompiler();
    expect(compilerRes.ok).toBe(true);
    if (!compilerRes.ok) return;
    const compiler = compilerRes.value;

    const programs: Array<readonly [string, string]> = [];

    // 1. Every exported complete WGSL_* constant in @forgeax/engine-shader
    for (const [key, val] of Object.entries(shaderPkg)) {
      if (
        (key.startsWith('WGSL_') || key.startsWith('ANALYTIC_FOG_')) &&
        typeof val === 'string' &&
        /@(?:vertex|fragment|compute)\b/.test(val)
      ) {
        programs.push([key, val]);
      }
    }

    // The surface_v1 adapter writes coverage, emissive and occlusion before packing.
    const customGbuffer = {
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: `
  base = vec3<f32>(0.8);
  metallic = 0.2;
  roughness = 0.5;
  emissive = vec3<f32>(0.7, 0.6, 0.5);
  ao = 0.4;
  alpha = 0.25;
  alpha_cutoff = 0.5;`,
    };
    for (const compact of [false, true]) {
      for (const temporal of [false, true]) {
        const code = buildKernel4BglCustomDeferredGbufferWgsl(customGbuffer, compact, temporal);
        const write = code.indexOf('alpha_cutoff = 0.5;');
        expect(write).toBeGreaterThan(0);
        expect(code.indexOf('alpha <= alpha_cutoff')).toBeGreaterThan(write);
        expect(code.indexOf('alpha < alpha_hash_t')).toBeGreaterThan(write);
        expect(code.indexOf('var emissive_out = emissive;')).toBeGreaterThan(write);
        programs.push([`custom-surface/gbuffer-${compact ? 'compact' : 'full'}-${temporal}`, code]);
      }
    }
    // A mapped material also has its own screen-shadow receiver, separate from the stock receiver.
    const companions = buildStandardMaterialCompanionPrograms({
      extendedMapSlots: ['roughnessTexture'],
      alphaMode: 'mask',
    });
    expect(companions.has('forward-screen-shadow')).toBe(true);
    for (const [pass, program] of companions) {
      programs.push([`standard-mapped/${pass}`, program.wgsl]);
    }
    // Single-layer water needs the light kind in both spans even when the surface is backlit.
    const scattering = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: 'base = vec3<f32>(0.8);',
      allowBacklitDirectLighting: true,
      fsDirectLightingPreLoopWgsl: '  let macro_up = n;',
      fsDirectLightingDeltaWgsl:
        '      direct += radiance * select(1.0, saturate(dot(macro_up, l)), kind == 0u);',
    });
    expect(scattering.match(/let macro_up = n;/g)).toHaveLength(1);
    expect(scattering.match(/saturate\(dot\(macro_up, l\)\)/g)).toHaveLength(2);
    programs.push(['custom-surface/scattering', scattering]);

    // 2. Concrete macro / variant permutations across all externalized kernel shader builders
    programs.push(
      ['depth-pyramid/seed-msaa-b3', DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL],
      ['depth-pyramid/seed-batch4', DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL],
      ['depth-pyramid/reduce-batch4', DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL],
      ['depth-pyramid/ndc-first-1x', buildDepthPyramidFirstLevelNdcWgsl(false)],
      ['depth-pyramid/ndc-first-msaa', buildDepthPyramidFirstLevelNdcWgsl(true)],
      ['depth-pyramid/ndc-next', DEPTH_PYRAMID_NEXT_LEVEL_NDC_WGSL],
      ['ao/ssao-full-depth', HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL],
      ['ao/ssao-full-depth-device', buildFullDepthForwardSsaoWgsl('device')],
      ['ao/ssao-full-depth-upsample', HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL],
      ['ao/ssao-full-depth-upsample-device', buildFullDepthForwardSsaoUpsampleWgsl('device')],
      ['ao/ssao-coarse-device', buildCoarseForwardSsaoWgsl('device')],
      ['ao/ssao-setup-depth', HDRP_SCREEN_SSAO_SETUP_DEPTH_WGSL],
      ['ao/ssao-smooth', HDRP_SCREEN_SSAO_SMOOTH_WGSL],
      ['ao/gtao-resolve', HDRP_SCREEN_GTAO_RESOLVE_WGSL],
      [
        'ao/ssao-full-normal-compact',
        toCompactAoNormalLayoutWgsl(HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL),
      ],
      ['ao/ssao-setup-compact', toCompactAoNormalLayoutWgsl(HDRP_SCREEN_SSAO_SETUP_WGSL)],
      [
        'ao/ssao-upsample-compact',
        toCompactAoNormalLayoutWgsl(HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL),
      ],
      [
        'ao/gtao-normal-compute-compact',
        toCompactAoNormalLayoutWgsl(HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL),
      ],
      [
        'ao/gtao-depth-raster-portable',
        toPortableGtaoRasterWgsl(HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL, false),
      ],
      [
        'ao/gtao-normal-raster-portable',
        toPortableGtaoRasterWgsl(HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL, false),
      ],
      [
        'ao/gtao-normal-raster-compact-portable',
        toPortableGtaoRasterWgsl(
          toCompactAoNormalLayoutWgsl(HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL),
          false,
        ),
      ],
      ['gtao/horizon-1x', buildGtaoHorizonWgsl(false)],
      ['gtao/horizon-msaa', buildGtaoHorizonWgsl(true)],
      ['gtao/denoise-h', GTAO_DENOISE_H_WGSL],
      ['gtao/denoise-v', GTAO_DENOISE_V_WGSL],
      ['gtao/denoise-builder-h', buildGtaoDenoiseWgsl('horizontal')],
      ['gtao/denoise-builder-v', buildGtaoDenoiseWgsl('vertical')],
      ['gtao/apply-1x', buildGtaoApplyWgsl(false)],
      ['gtao/apply-msaa', buildGtaoApplyWgsl(true)],
      ['ssr/trace-compact-compute', SSR_TRACE_COMPACT_COMPUTE_WGSL],
      ['ssr/trace-fragment', SSR_TRACE_FRAGMENT_WGSL],
      ['ssr/trace-fragment-compact', SSR_TRACE_FRAGMENT_COMPACT_WGSL],
      ['ssr/temporal-compact-compute', SSR_TEMPORAL_COMPACT_COMPUTE_WGSL],
      ['ssr/temporal-fragment', SSR_TEMPORAL_FRAGMENT_WGSL],
      ['ssr/temporal-fragment-compact', SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL],
      ['ssr/reflection-mip-fragment', SSR_REFLECTION_MIP_FRAGMENT_WGSL],
      ['ssr/compose-compact', SSR_COMPOSE_COMPACT_WGSL],
      ['ssr/compose-fragment', SSR_COMPOSE_FRAGMENT_WGSL],
      ['ssr/compose-fragment-compact', SSR_COMPOSE_FRAGMENT_COMPACT_WGSL],
      ['fxaa/var-mip', kernelFxaaShader(false)],
      ['fxaa/fixed-mip', kernelFxaaShader(true)],
      ['debug-lines', kernelDebugLinesShader()],
      [
        'shadow-caster/custom-static',
        buildKernel4BglCustomShadowCasterWgsl({ skinned: false, extraVec4Count: 1 }),
      ],
      [
        'shadow-caster/custom-skinned',
        buildKernel4BglCustomShadowCasterWgsl({ skinned: true, extraVec4Count: 0 }),
      ],
      [
        'custom-surface/lit',
        buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 0,
          fsSurfaceWgsl: 'base = vec3<f32>(0.8);',
        }),
      ],
      [
        'custom-surface/unlit',
        buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 0,
          unlit: true,
          fsSurfaceWgsl: 'base = vec3<f32>(0.8);',
        }),
      ],
      [
        'custom-surface/shadow',
        buildKernel4BglCustomShadowWgsl({
          skinned: false,
          extraVec4Count: 0,
          fsSurfaceWgsl: 'alpha = 0.9;',
        }),
      ],
      [
        'deferred-lighting/dfg-lut+capsules',
        buildKernelDeferredLightingWgsl({ directDfgLut: true, deferredCapsuleShadows: true }),
      ],
      ['wave-e/strip-point-shadow', stripUnsupportedPointShadowCubeArrayWgsl(WGSL_KERNEL_4BGL_PBR)],
      ['wave-e/strip-forward-extras', stripUnsupportedForwardExtrasWgsl(WGSL_KERNEL_4BGL_PBR)],
      [
        'forward-screen/receiver-custom',
        buildForwardScreenShadowReceiverWgsl({ extraVec4Count: 2 }),
      ],
      [
        'forward-screen/prepass-custom-static',
        buildForwardDepthPrepassCustomWgsl({ skinned: false }),
      ],
      [
        'forward-screen/prepass-custom-skinned',
        buildForwardDepthPrepassCustomWgsl({ skinned: true }),
      ],
      [
        'forward-screen/route-a-no-point',
        buildForwardDirectionalShadowRouteAWgsl({ point: false, spot: true }),
      ],
      [
        'forward-screen/route-a-dir-only',
        buildForwardDirectionalShadowRouteAWgsl({ punctual: false }),
      ],
      ['atmosphere/pre-opaque-bg', buildPreOpaqueAtmosphereBackgroundWgsl()],
      ['atmosphere/cloud-vis-luts-compute', withAtmosphereCloudShadowVisibility('lut-compute')],
      ['atmosphere/cloud-vis-luts-fragment', withAtmosphereCloudShadowVisibility('lut-fragment')],
      ['atmosphere/cloud-vis-bg', withAtmosphereCloudShadowVisibility('background')],
      ['atmosphere/cloud-vis-bg-msaa', withAtmosphereCloudShadowVisibility('background-msaa')],
      ['atmosphere/cloud-vis-pre-opaque-bg', withAtmosphereCloudShadowVisibility('pre-opaque')],
      ['baked-field/gather-float', buildBakedFieldGatherWgsl('float')],
      ['baked-field/gather-packed-full', buildBakedFieldGatherWgsl('packed-full')],
      ['baked-field/gather-packed-compact', buildBakedFieldGatherWgsl('packed-compact')],
      ['baked-field/upsample-float', buildBakedFieldUpsampleWgsl('float')],
      ['baked-field/upsample-packed-full', buildBakedFieldUpsampleWgsl('packed-full')],
      ['baked-field/upsample-packed-compact', buildBakedFieldUpsampleWgsl('packed-compact')],
      ['baked-field/composite-float', buildBakedFieldCompositeWgsl('float')],
      ['baked-field/composite-packed-full', buildBakedFieldCompositeWgsl('packed-full')],
      ['baked-field/composite-packed-compact', buildBakedFieldCompositeWgsl('packed-compact')],
      ['capsule-shadow/fallback', buildCapsuleShadowFallbackWgsl()],
      ['capsule-shadow/1x', buildCapsuleShadowWgsl(false)],
      ['capsule-shadow/msaa', buildCapsuleShadowWgsl(true)],
      ['occlusion-cull/stats', OCCLUSION_STATISTICS_WGSL],
      ['occlusion-cull/test', buildOcclusionCullWgsl('test')],
      ['occlusion-cull/draw', buildOcclusionCullWgsl('draw')],
      ['occlusion-cull/retest', buildOcclusionCullWgsl('retest')],
      ['planar/mip-downsample', PLANAR_MIP_DOWNSAMPLE_WGSL],
      ['ssgi/trace-1x-nohzb', buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: false })],
      ['ssgi/trace-1x-hzb', buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: true })],
      ['ssgi/trace-msaa-nohzb', buildSsgiTraceWgsl({ msaaDepth: true, hasHzb: false })],
      ['ssgi/trace-msaa-hzb', buildSsgiTraceWgsl({ msaaDepth: true, hasHzb: true })],
      ['ssgi/temporal-1x', buildSsgiTemporalWgsl(false)],
      ['ssgi/temporal-msaa', buildSsgiTemporalWgsl(true)],
      ['ssgi/apply', buildSsgiApplyWgsl()],
      ['taa/resolve-1x', buildTaaResolveWgsl(false)],
      ['taa/resolve-msaa', buildTaaResolveWgsl(true)],
      ['vfx/simulate', VFX_SIMULATE_WGSL],
      ['vfx/billboard', VFX_BILLBOARD_WGSL],
      ['vfx/billboard-vb', VFX_BILLBOARD_VB_WGSL],
      ['lens/glare-b3', buildPortableGlareWgsl('fs_glare', 3, false)],
      ['lens/glare-lut-b4', buildPortableGlareWgsl('fs_glare_lut', 4, true)],
      ['motion-blur/tile-max-1x', buildMotionBlurTileMaxWgsl(false)],
      ['motion-blur/tile-max-msaa', buildMotionBlurTileMaxWgsl(true)],
      ['motion-blur/neighbor-max', buildMotionBlurNeighborMaxWgsl()],
      ['motion-blur/gather-1x', buildMotionBlurGatherWgsl(false)],
      ['motion-blur/gather-msaa', buildMotionBlurGatherWgsl(true)],
    );

    expect(programs.length).toBeGreaterThanOrEqual(200);
    const failures: string[] = [];
    for (const [label, wgsl] of programs) {
      expect(wgsl).not.toContain('__FX_TPL_');
      const parsed = compiler.parse(wgsl);
      if (!parsed.ok) {
        failures.push(`${label} PARSE: ${parsed.error.message}`);
        continue;
      }
      const validated = compiler.validate(parsed.value);
      if (!validated.ok) {
        failures.push(`${label} VALIDATE: ${validated.error.message}`);
        continue;
      }
      validated.value.free();
    }
    expect(failures).toEqual([]);
  }, 30_000);
});
