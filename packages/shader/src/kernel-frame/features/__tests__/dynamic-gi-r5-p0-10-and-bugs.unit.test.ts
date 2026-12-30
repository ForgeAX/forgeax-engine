import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SC_CARDS_3D_VIS_WGSL } from '../../../feature-dynamic-gi.js';
import { WGSL_DYNAMIC_GI_SP_TRACE_HWRT } from '../../../kernel/dynamic-gi-wgsl.js';
import { PIPELINE_WGSL_ASSETS } from '../../../kernel/index.js';
import { RENDER_WGSL_ASSETS } from '../../../render-wgsl-assets.js';
import { composeWgslModules, preprocessWgsl } from '../../../wgsl-slice-helpers.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../../kernel-interfaces.js';
import {
  type BufferId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../../kernel-primitives.js';
import { TemporalHistoryPool } from '../../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../../types.js';
import {
  buildCustomRtHitEvalWgsl,
  buildDynamicGiCustomHitShadeWgsl,
} from '../dynamic-gi-custom-hit.js';
import {
  cachedLightingPreExposureFromEv,
  checkCachedPreExposureRange,
  DYNAMIC_GI_DEFAULT_CACHED_PRE_EXPOSURE_EV,
  type DynamicGiCachedPreExposureState,
  updateCachedPreExposure,
} from '../dynamic-gi-uniforms.js';
import { createDynamicGiViewState } from '../dynamic-gi-view-state.js';
import { createTemporalUpscalerKernelFeature } from '../temporal-upscaler-feature.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../..', import.meta.url)));

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
}

function makeStubAssets(): KernelAssetApi {
  let nextId = 100;
  return {
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    destroyBuffer: () => ok(undefined),
    writeBuffer: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
  } as unknown as KernelAssetApi;
}

function makeIdentityMat4(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function makeMinimalFrame(viewHistoryKey: string): KernelStandardPipelineFrame {
  const id = makeIdentityMat4();
  return {
    width: 640,
    height: 360,
    renderScale: 1,
    fixedSceneScale: false,
    sampleCount: 1,
    preExposure: 1,
    oneOverPreExposure: 1,
    prevSceneColorPreExposureCorrection: 1,
    camera: {
      position: [0, 1, 3],
      view: id,
      proj: id,
      viewProj: id,
      unjitteredViewProj: id,
      near: 0.1,
      far: 1000,
      viewHistoryKey,
    },
    fallbackLightDir: [0, 1, 0],
    fallbackLightColorIntensity: [1, 1, 1, 1],
    postSampler: 1 as SamplerId,
    defaultMaterialSampler: 2 as SamplerId,
  } as unknown as KernelStandardPipelineFrame;
}

describe('R5-P0-10 + BUG-04/07/08/09/10 verification', () => {
  it('validates rt-helpers (via sp-trace-hwrt), dynamic-gi-custom-hit, sc-cards-3d-vis, and viewport-output-vis through Naga', async () => {
    const customHitRefl = buildDynamicGiCustomHitShadeWgsl('refl');
    const customHitSp = buildDynamicGiCustomHitShadeWgsl('sp');
    const customHitRc = buildDynamicGiCustomHitShadeWgsl('rc');
    const customEval = buildCustomRtHitEvalWgsl({
      helperWgsl: `
struct SurfaceInput {
  posOS: vec3<f32>,
  posWS: vec3<f32>,
  geomNormalWS: vec3<f32>,
  normalWS: vec3<f32>,
  tangentWS: vec4<f32>,
  viewDirWS: vec3<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  uv5: vec2<f32>,
  uv6: vec2<f32>,
  uv7: vec2<f32>,
  color: vec4<f32>,
  frontFacing: bool,
  uv0Footprint: vec4<f32>,
  uv1Footprint: vec4<f32>,
  objectToWorld: mat3x3<f32>,
  time: f32,
  instanceRandom: f32,
  instanceIndex: f32,
  instanceColor: vec3<f32>,
  customDataOffset: u32,
  customDataCount: u32,
};
struct SurfaceOutput {
  baseColor: vec3<f32>,
  roughness: f32,
  metallic: f32,
  emissive: vec3<f32>,
  normalWS: vec3<f32>,
};
fn evaluate_surface(in: SurfaceInput) -> SurfaceOutput {
  return SurfaceOutput(vec3<f32>(0.5), 0.4, 0.0, vec3<f32>(0.0), in.normalWS);
}
`,
      extraVec4Count: 1,
      hasFinishSurface: false,
    });
    expect(customEval).toBeDefined();

    const scCards3dVis = composeWgslModules([
      SC_CARDS_3D_VIS_WGSL,
      PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/common'],
    ]);
    const viewportVis = preprocessWgsl(RENDER_WGSL_ASSETS['viewport-output/viewport-output-vis']);

    const { parse, validate } = await import('../../../../../shader-compiler/src/naga/index');
    const shaders: readonly (readonly [string, string])[] = [
      ['sp-trace-hwrt', WGSL_DYNAMIC_GI_SP_TRACE_HWRT],
      ['custom-hit-refl', customHitRefl],
      ['custom-hit-sp', customHitSp],
      ['custom-hit-rc', customHitRc],
      ['custom-hit-eval', customEval ?? ''],
      ['sc-cards-3d-vis', scCards3dVis],
      ['viewport-output-vis', viewportVis],
    ];
    for (const [label, code] of shaders) {
      expect(code, `${label} unresolved template`).not.toContain('__FX_TPL_');
      expect(code, `${label} unresolved render template`).not.toContain('__FX_RTPL_');
      const parsed = await parse(code);
      expect(parsed.ok, `${label} parse failed: ${parsed.ok ? '' : parsed.error.message}`).toBe(
        true,
      );
      const validated = await validate(parsed.unwrap());
      expect(
        validated.ok,
        `${label} validate failed: ${validated.ok ? '' : validated.error.message}`,
      ).toBe(true);
      if (validated.ok) validated.unwrap().free();
    }
  }, 30_000);

  it('enforces LightingChannelMask, BUG-04 TwoSidedFoliage, and BUG-07 cloud far-field in HWRT shaders', () => {
    const rtHelpers = PIPELINE_WGSL_ASSETS['dynamic-gi/common/rt-helpers'];
    expect(rtHelpers).toContain('fn rt_extract_lighting_channel_mask(mat_flags: u32) -> u32');
    expect(rtHelpers).toContain('lighting_channel_mask: u32,');
    expect(rtHelpers).toContain('let light_channel_mask = light.flags_meta.w & 0x7u;');
    expect(rtHelpers).toContain('if ((lighting_channel_mask & light_channel_mask) == 0u)');
    // BUG-04: single-sided TwoSidedFoliage must never be rejected as invalid backface in Hit Lighting.
    expect(rtHelpers).toContain(
      'let is_double_sided = (mat_flags & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;',
    );

    const customHitRefl = buildDynamicGiCustomHitShadeWgsl('refl');
    // BUG-07: custom-material bounce-2 Far-Field continuation must pass t_cloud_shadow via _cloud variant.
    expect(customHitRefl).toContain('let ff = rt_trace_far_field_continuation_cloud(');
    expect(customHitRefl).not.toContain('let ff = rt_trace_far_field_continuation(');
    expect(customHitRefl).toContain('rt_extract_lighting_channel_mask(ev.normal_flags.y)');

    const customHitSrc = readRepoFile(
      'packages/shader/src/kernel-frame/features/dynamic-gi-custom-hit.ts',
    );
    expect(customHitSrc).toContain(
      'let is_double_sided = (mat_flags & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;',
    );
  });

  it('supports Fixed-EV CachedLightingPreExposure (EV 4.0) and [EV-12, EV+8] FP16 range warnings without disturbing default Sponza preExposure=1.0', () => {
    expect(DYNAMIC_GI_DEFAULT_CACHED_PRE_EXPOSURE_EV).toBe(4.0);
    expect(cachedLightingPreExposureFromEv(4.0)).toBeCloseTo(0.0625, 8);
    expect(cachedLightingPreExposureFromEv(0.0)).toBe(1.0);
    expect(cachedLightingPreExposureFromEv(32.0)).toBe(2 ** -16);
    expect(cachedLightingPreExposureFromEv(-32.0)).toBe(2 ** 16);

    // Unconfigured mode preserves existing non-auto-exposure preExposure = 1.0 identically.
    const view = createDynamicGiViewState();
    const state: DynamicGiCachedPreExposureState = {
      cachedPreExposure: 1.0,
      cachedPreExposureInitialized: false,
    };
    expect(updateCachedPreExposure(view, state, 1.0)).toBe(1.0);
    expect(state.lastRangeWarning?.outOfRange).toBe(false);
    // Invariant across subsequent auto-exposure drift within safe FP16 bounds.
    expect(updateCachedPreExposure(view, state, 16.0)).toBe(1.0);
    expect(state.lastRangeWarning?.outOfRange).toBe(false);
    // Out-of-range drift beyond +8 EV flags structured telemetry warning.
    expect(updateCachedPreExposure(view, state, 512.0)).toBe(1.0);
    expect(state.lastRangeWarning?.outOfRange).toBe(true);
    expect(state.lastRangeWarning?.warning).toContain('[-12, +8]');

    // Explicit Fixed-EV anchor locks to 2^-4 = 0.0625 regardless of Frame-0 unadapted preExposure.
    const fixedState: DynamicGiCachedPreExposureState = {
      cachedPreExposure: 1.0,
      cachedPreExposureInitialized: false,
    };
    expect(
      updateCachedPreExposure(view, fixedState, 1.0, DYNAMIC_GI_DEFAULT_CACHED_PRE_EXPOSURE_EV),
    ).toBeCloseTo(0.0625, 8);
    expect(fixedState.lastRangeWarning?.outOfRange).toBe(false);
    expect(fixedState.lastRangeWarning?.evDrift).toBeCloseTo(4.0, 6);

    // Exact boundary check on [-12, +8] EV guard.
    expect(checkCachedPreExposureRange(1.0, 2 ** -12).outOfRange).toBe(false);
    expect(checkCachedPreExposureRange(1.0, 2 ** -12.5).outOfRange).toBe(true);
    expect(checkCachedPreExposureRange(1.0, 2 ** 8).outOfRange).toBe(false);
    expect(checkCachedPreExposureRange(1.0, 2 ** 8.5).outOfRange).toBe(true);
  });

  it('adds dynamic-gi-overview / dynamic-gi-performance-overview and fixes BUG-09 alpha-masked + Far-Field sc-cards-3d-vis with exact binding parity', () => {
    const sc3dVis = SC_CARDS_3D_VIS_WGSL;
    expect(sc3dVis).not.toContain('RayDesc(0x01u');
    expect(sc3dVis).toContain('fn fs_main_masked(');
    expect(sc3dVis).toContain('sc_vis_eval_alpha_candidate(');
    expect(sc3dVis).toContain('@group(0) @binding(15) var t_rt_textures:');
    expect(sc3dVis).toContain('@group(0) @binding(16) var s_rt_rep: sampler;');
    expect(sc3dVis).toContain('@group(0) @binding(17) var far_field_tlas: acceleration_structure;');
    expect(sc3dVis).toContain('@group(0) @binding(18) var<storage, read> s_far_field_instances:');

    const visWgsl = RENDER_WGSL_ASSETS['viewport-output/viewport-output-vis'];
    expect(visWgsl).toContain('if (mode == 20u)');
    expect(visWgsl).toContain('case 21u:');
    expect(visWgsl).toContain('fn dynamic_gi_overview_label_char(');
    expect(visWgsl).toContain('fn dynamic_gi_perf_cost_ramp(');

    const vpTs = readRepoFile('packages/render-kernel/src/host-bridge/viewport-output.ts');
    expect(vpTs).toContain('dynamic-gi-overview dynamic-gi-performance-overview');
    expect(vpTs).toContain("fragmentEntryPoint: 'fs_main_masked'");
    expect(vpTs).toContain('b.bindSceneRtTexTable(15);');
    expect(vpTs).toContain('b.bindSampler(16, frame.defaultMaterialSampler);');
    expect(vpTs).toContain('b.bindSceneFarFieldTlas(17);');
    expect(vpTs).toContain('b.bindSceneFarFieldRtInstances(18);');
  });

  it('BUG-10: temporal-upscaler-feature getPrevSceneColorTexture isolates multi-view history by frame.camera.viewHistoryKey and host-base preserves rtCullConfig across high->low->high', () => {
    const api = makeStubAssets();
    const historyPool = new TemporalHistoryPool(api);
    const temporalUpscaler = createTemporalUpscalerKernelFeature(api, { historyPool }).unwrap();

    // Multi-view isolation: when activeViewKey is 'cam:A', querying prev color for an unseen 'cam:B' must return undefined.
    const mkTex = (id: number, name: string): KernelGraphTextureHandle =>
      ({
        kind: 'graph-texture',
        id,
        name,
        origin: 'transient',
        format: 'rgba16float',
      }) as KernelGraphTextureHandle;
    const passes: Array<{
      readonly prepare?: (f: KernelStandardPipelineFrame, r: unknown) => void;
    }> = [];
    const builder = {
      createTexture: (n: string) => ok(mkTex(10, n)),
      importTexture: (n: string) => ok(mkTex(11, n)),
      importBuffer: () => ok({ kind: 'graph-buffer', id: 1, name: 'b' }),
      view: (t: KernelGraphTextureHandle) => ({ kind: 'graph-texture-view', texture: t }),
      addComputePass: (
        _n: string,
        d: { prepare?: (f: KernelStandardPipelineFrame, r: unknown) => void },
      ) => {
        passes.push(d);
        return ok(undefined);
      },
      addRasterPass: (
        _n: string,
        d: { prepare?: (f: KernelStandardPipelineFrame, r: unknown) => void },
      ) => {
        passes.push(d);
        return ok(undefined);
      },
      addCopyTexturePass: () => ok(undefined),
      addCopyBufferPass: () => ok(undefined),
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    const targets = {
      sceneColor: mkTex(1, 'sceneColor'),
      currentColor: mkTex(1, 'sceneColor'),
      sceneDepth: mkTex(2, 'sceneDepth'),
      outputTarget: mkTex(3, 'output'),
      extras: {
        gbufNormal: mkTex(4, 'n'),
        gbufDiffuse: mkTex(5, 'd'),
        gbufMetalRough: mkTex(6, 'mr'),
      },
      extraMeta: {},
      setCurrentColor: () => {},
      setExtra: () => {},
      setExtraMeta: () => {},
      setExtraBuffer: () => {},
    } as unknown as KernelPipelineTargets;
    expect(temporalUpscaler.feature.install(builder, targets).ok).toBe(true);

    temporalUpscaler.setActiveViewKey('cam:A');
    const frameB = makeMinimalFrame('cam:B');
    expect(temporalUpscaler.getPrevSceneColorTexture(frameB)).toBeUndefined();

    const temporalUpscalerSrc = readRepoFile(
      'packages/shader/src/kernel-frame/features/temporal-upscaler-feature.ts',
    );
    expect(temporalUpscalerSrc).toContain('if (hasFrameKey && viewStates.has(frameViewKey))');
    expect(temporalUpscalerSrc).toContain(
      'else if (hasFrameKey && activeViewKey.length > 0 && activeViewKey !== frameViewKey)',
    );

    const hostBaseSrc = readRepoFile('packages/render-kernel/src/host-bridge/host-base.ts');
    expect(hostBaseSrc).toContain('protected savedRtCullConfig: KernelRtCullConfig | undefined;');
    expect(hostBaseSrc).toContain('const baseRtCull = existingRtCull ?? this.savedRtCullConfig;');
    expect(hostBaseSrc).toContain('this.savedRtCullConfig = nextRtCull;');

    temporalUpscaler.dispose();
    historyPool.dispose();
  });
});
