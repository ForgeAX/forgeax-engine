// Native Hardware Ray-Traced -grounded DynamicGi Screen-Probe GI, Sparse Indirection
// 4-Clipmap World Radiance Cache, Multi-Mip Closest/Furthest HZB, Bent-Normal Short-Range GTAO,
// Adaptive Screen Probes, Wave-Compacted HWRT with Sparse RC 2*sqrt(3)*CellSize Cutoff,
// SH3 -> 6x6+2 Octahedral Irradiance, Mipmapped Rough Specular & GGX Reflections.

import {
  WGSL_DYNAMIC_GI_COMPOSITE_V2,
  WGSL_DYNAMIC_GI_DEFERRED_GBUF_UNPACK,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_HZB_BUILD,
  WGSL_DYNAMIC_GI_REFL_DENOISE,
  WGSL_DYNAMIC_GI_REFL_RESOLVE,
  WGSL_DYNAMIC_GI_REFL_SPATIAL,
  WGSL_DYNAMIC_GI_REFL_TRACE_HWRT,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SHORT_RANGE_AO,
  WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN,
  WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT,
  WGSL_DYNAMIC_GI_SP_FILTER_OCT,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_SP_OCT_MIP,
  WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM,
  WGSL_DYNAMIC_GI_SP_PROJECT_SH,
  WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_SP_TRACE_HWRT,
  WGSL_DYNAMIC_GI_WORLD_LIGHT_GRID_INJECT,
} from '../../kernel/features-wgsl/dynamic-gi.js';
import type {
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  LAYOUT_FAMILY_DEPTH_POSITION_ONLY,
  LAYOUT_FAMILY_SCENE_4BGL,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-primitives.js';
import { hasPassShaderDescriptor, resolveShaderForPass } from '../pass-shader-resolution.js';
import {
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  WGSL_KERNEL_4BGL_CARD_CAPTURE,
  WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS,
  WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS_SKINNED,
} from '../shaders.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../temporal-history.js';
import { type KernelStandardPipelineFrame, shouldRenderStandardTransparentPass } from '../types.js';
import {
  addCustomHitClearPass,
  addCustomHitResolvePasses,
  type CustomHitPassContext,
  createCustomHitBuffers,
  type DynamicGiCustomHitBuffers,
  type DynamicGiCustomHitGraphHandles,
  type DynamicGiCustomHitShaders,
  destroyCustomHitBuffers,
  destroyCustomHitShaders,
  ensureCustomHitBuffers,
  hasCustomHitEvalMaterials,
  registerCustomHitShaders,
} from './dynamic-gi-custom-hit.js';
import type { DynamicGiGlobalLightingTracker } from './dynamic-gi-lighting-state.js';
import {
  addDynamicGiTiledReflectionPasses,
  computeReflTraceExtent,
  createDynamicGiReflPbrHitBuffers,
  createDynamicGiReflTileBuffers,
  type DynamicGiReflectionDownsampleFactor,
  type DynamicGiReflPbrHitBuffers,
  type DynamicGiReflPbrHitGraphHandles,
  type DynamicGiReflPbrHitShaders,
  type DynamicGiReflTileBuffers,
  type DynamicGiReflTileGraphHandles,
  type DynamicGiReflTileShaders,
  destroyDynamicGiReflPbrHitBuffers,
  destroyDynamicGiReflPbrHitShaders,
  destroyDynamicGiReflTileBuffers,
  destroyDynamicGiReflTileShaders,
  ensureDynamicGiReflPbrHitBuffers,
  ensureDynamicGiReflTileBuffers,
  importDynamicGiReflPbrHitHandles,
  importDynamicGiReflTileHandles,
  registerDynamicGiReflPbrHitShaders,
  registerDynamicGiReflTileShaders,
} from './dynamic-gi-reflection-passes.js';
import {
  createDynamicGiDummyResources,
  createEmptyProbeScratchAtlas,
  destroyProbeScratch,
  destroyReflectionScratch,
  destroyScreenProbeScratch,
  ensureHzbScratch,
  ensureReflectionScratch,
  ensureScreenProbeScratch,
  ensureShortAoScratch,
  type ProbeScratchAtlas,
  SP_BUF_KEYS,
  type SpBufferKey,
} from './dynamic-gi-scratch-resources.js';
import {
  addDynamicGiSecondaryReflPasses,
  addDynamicGiTranslucencyRcMarkPass,
  addDynamicGiTranslucencyRcReflPass,
  type DynamicGiSecondaryReflInstaller,
  type DynamicGiTranslucencyRcReflInstaller,
  WGSL_DYNAMIC_GI_CLEAR_REFL_CTRL,
  WGSL_DYNAMIC_GI_FRONT_LAYER_PREPASS,
  WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC,
  WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL,
  WGSL_DYNAMIC_GI_UNPACK_WATER_GBUFFER,
} from './dynamic-gi-secondary-reflections.js';
import {
  addDynamicGiShortRangeAoHwrtPass,
  DYNAMIC_GI_SHORT_RANGE_AO_HWRT_DEFAULT_ENABLED,
  destroyDynamicGiShortRangeAoHwrtShader,
  registerDynamicGiShortRangeAoHwrtShader,
  shouldRunScreenSpaceShortRangeAo,
} from './dynamic-gi-short-range-ao-hwrt.js';
import {
  addSparseRcGraphPasses,
  beginSparseRcFrame,
  createSparseRcResources,
  destroySparseRcResources,
  ensureSparseRcFarFieldBuffer,
  ensureSparseRcProbeResolution,
  getSparseRcCurrIndirId,
  importSparseRcHandles,
  packAndUploadSparseRcUniforms,
  resetSparseRcState,
  type SparseRcFinalRadMipCount,
  type SparseRcGraphHandles,
  type SparseRcResources,
  setSparseRcTraceBudget,
} from './dynamic-gi-sparse-rc-passes.js';
import {
  addScDirectLightingGraphPasses,
  addScFeedbackCompactionPasses,
  createScDirectResources,
  destroyScDirectResources,
  ensureScDirectBuffers,
  importScDirectHandles,
  type ScDirectGraphHandles,
  type ScDirectResources,
} from './dynamic-gi-surface-cache-passes.js';
import {
  addTranslucencyVolumeGraphPasses,
  addTranslucencyVolumeMarkRcPass,
  createTranslucencyVolumeResources,
  destroyTranslucencyVolumeResources,
  ensureTranslucencyVolumeResources,
  importTranslucencyVolumeDedicatedRcHandles,
  importTranslucencyVolumeHandles,
  invalidateTranslucencyVolumeHistory,
  packAndUploadTranslucencyVolumeRcUniforms,
  packAndUploadTranslucencyVolumeUniforms,
  type TranslucencyVolumeGraphHandles,
  type TranslucencyVolumePassContext,
  type TranslucencyVolumeResources,
} from './dynamic-gi-translucency-volume-passes.js';
import {
  DYNAMIC_GI_DEFAULT_MAX_DISTANCE,
  DYNAMIC_GI_HZB_PYRAMID_MIPS,
  DYNAMIC_GI_UNIFORM_FLOATS,
  type DynamicGiDeferredGbufLayout,
  packDynamicGiUniforms,
  resolveRenderDims,
  updateCachedPreExposure,
} from './dynamic-gi-uniforms.js';
import {
  checkDynamicGiViewTemporalContinuity,
  commitDynamicGiViewStateSubmitted,
  createDynamicGiViewState,
  DEFAULT_DYNAMIC_GI_VIEW_KEY,
  type DynamicGiViewState,
  DynamicGiViewStateRegistry,
  discardDynamicGiViewStatePrepared,
  dynamicGiViewHistoryKey,
  resolveDynamicGiViewKey,
  shouldSkipDynamicGiForView,
} from './dynamic-gi-view-state.js';

export type DynamicGiMode = 'off' | 'irradiance-field' | 'screen-probe';
export type DynamicGiLightingMode =
  | 'surface-cache'
  | 'hit-lighting-for-reflections'
  | 'hit-lighting';

export interface DynamicGiRuntimeParams {
  readonly giEnabled?: boolean | undefined;
  readonly mode?: DynamicGiMode | undefined;
  readonly lightingMode?: DynamicGiLightingMode | undefined;
  readonly surfaceCacheAtlasSize?: number | undefined;
  readonly surfaceCacheMaxCapturesPerFrame?: number | undefined;
  readonly surfaceCacheMaxLightsPerTile?: 1 | 2 | 4 | 8 | 16 | 32 | undefined;
  readonly radiosityEnabled?: boolean | undefined;
  readonly radiosityUpdateFactor?: number | undefined;
  readonly reflectionsEnabled?: boolean | undefined;
  readonly secondaryReflectionsAllowed?: boolean | undefined;
  readonly frontLayerReflectionsAllowed?: boolean | undefined;
  readonly reflectionsDownsampleFactor?: DynamicGiReflectionDownsampleFactor | undefined;
  readonly spDownsampleFactor?: 8 | 16 | 32 | undefined;
  readonly spTracingOctahedronResolution?: 8 | 16 | undefined;
  readonly spNumAdaptiveProbes?: 4 | 8 | 16 | undefined;
  readonly rcProbeResolution?: 16 | 32 | undefined;
  readonly cardTexelDensityScale?: number | undefined;
  readonly cardMinResolution?: 2 | 4 | undefined;
  readonly cardMaxResolution?: 256 | 512 | undefined;
  readonly cardClipSphereRadius?: number | undefined;
  readonly directLightingUpdateFactor?: 32 | 64 | 128 | undefined;
  readonly radiosityProbeSpacing?: 4 | 8 | undefined;
  readonly radiosityHemisphereProbeResolution?: 3 | 4 | undefined;
  readonly shortRangeAoDownsampleFactor?: 1 | 2 | undefined;
  readonly shortRangeAoSliceCount?: 1 | 2 | undefined;
  readonly shortRangeAoBentNormal?: boolean | undefined;
  readonly shortRangeAoHardwareRayTracing?: boolean | undefined;
  readonly tvGridPixelSize?: 32 | 64 | 128 | undefined;
  readonly tvSpatialFilter?: boolean | undefined;
  readonly tvTraceFromVolume?: boolean | undefined;
  readonly tvRcGridRes?: 12 | 24 | undefined;
  readonly tvRcProbeResolution?: 8 | 16 | undefined;
  readonly tvRcTraceBudget?: number | undefined;
  readonly tvTracingOctRes?: 3 | 4 | undefined;
  readonly reflMaxRoughnessForFoliage?: number | undefined;
  readonly reflFrontLayerEnable?: boolean | undefined;
  readonly tlasBuildMode?: 'fast-build' | 'fast-trace' | undefined;
  readonly skeletalMeshCards?: boolean | undefined;
  readonly rtSkinningEnabled?: boolean | undefined;
  readonly maxDynamicBlasUpdatesPerFrame?: number | undefined;
  readonly giIntensity?: number | undefined;
  readonly reflectionsIntensity?: number | undefined;
  /** Legacy/authored scalar passed to `gi_params.y`; Screen Probe Gather traces fixed 8x8 oct rays. */
  readonly raysPerProbe?: 1 | 2 | 3 | 4 | undefined;
  readonly maxDistance?: number | undefined;
  readonly maxReflectionRoughness?: number | undefined;
  readonly maxReflectionBounces?: number | undefined;
  readonly cachedLightingPreExposureEv?: number | undefined;
  readonly temporalAlpha?: number | undefined;
  readonly bounceFill?: number | undefined;
  readonly aoRadius?: number | undefined;
  readonly aoIntensity?: number | undefined;
  readonly skyColor?: readonly [number, number, number] | undefined;
  readonly skyIntensity?: number | undefined;
  readonly rcMaxProbes?: number | undefined;
  readonly rcTraceBudget?: number | undefined;
  readonly farFieldEnabled?: boolean | undefined;
  readonly farFieldOcclusionOnly?: boolean | undefined;
  readonly farFieldMaxTraceDistance?: number | undefined;
  readonly farFieldBias?: number | undefined;
  readonly farFieldDitherScale?: number | undefined;
  readonly nearFieldSceneRadius?: number | undefined;
}

export interface DynamicGiKernelFeatureOptions extends DynamicGiRuntimeParams {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool: TemporalHistoryPool;
  /** Optional `PrevViewInfo.TemporalAAHistory.RT[0]` provider (TemporalUpscaler/TAA) for jitter-free
   * temporally anti-aliased `PrevSceneColor` reads in DynamicGi Screen Traces & `SampleSceneColorAtHit`. */
  readonly prevSceneColorProvider?:
    | ((frame: KernelStandardPipelineFrame) => TextureId | undefined)
    | undefined;
}

export interface DynamicGiRtCullSnapshot {
  readonly maxDistance: number;
  readonly farFieldMaxDistance: number;
  readonly rtSkinningEnabled: boolean;
  readonly maxDynamicBlasUpdatesPerFrame: number;
  readonly tlasBuildMode: 'fast-build' | 'fast-trace';
  readonly skeletalMeshCards: boolean;
  readonly cardTexelDensityScale: number;
  readonly cardMinResolution: 2 | 4;
  readonly cardMaxResolution: 256 | 512;
  readonly cardClipSphereRadius: number;
}

export interface DynamicGiKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setParams(params: DynamicGiRuntimeParams): void;
  getParams(): Readonly<
    DynamicGiRuntimeParams & {
      readonly mode: DynamicGiMode;
      readonly giEnabled: boolean;
      readonly reflectionsEnabled: boolean;
      readonly spDownsampleFactor: 8 | 16 | 32;
    }
  >;
  getRtCullParams(): DynamicGiRtCullSnapshot;
  setPrevSceneColorProvider?(
    provider: ((frame: KernelStandardPipelineFrame) => TextureId | undefined) | undefined,
  ): void;
  resetHistory(): void;
  getRcStatsBufferId(): BufferId;
  getCachedPreExposureRangeWarning?():
    | import('./dynamic-gi-uniforms.js').DynamicGiCachedPreExposureRangeCheck
    | undefined;
  dispose(): void;
}

const STORAGE_TEX_USAGE = 0x01 | 0x02 | 0x04 | 0x08 | 0x10; // COPY_SRC|COPY_DST|TEXTURE|STORAGE|RENDER
const STORAGE_BUF_USAGE = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC

/** Byte offsets inside `spIndirectArgs` (128 B): 0=HWRT rays, 16=GroupPerProbe, 32=FilterOct, 48=ThreadPerProbe, 64=ThreadPerProbe1D. */
export const SP_INDIRECT_OFFSET_HWRT_RAYS = 0;
export const SP_INDIRECT_OFFSET_GROUP_PER_PROBE = 16;
export const SP_INDIRECT_OFFSET_FILTER_OCT = 32;
export const SP_INDIRECT_OFFSET_THREAD_PER_PROBE = 48;
export const SP_INDIRECT_OFFSET_PROBE_1D = 64;

type ComputeShaderKey =
  | 'hzb'
  | 'deferredGbufUnpack'
  | 'shortAo'
  | 'spPlace'
  | 'spAdaptiveMark'
  | 'spAdaptiveSpawn'
  | 'spSetupProbeIndirect'
  | 'spGather'
  | 'spGather16'
  | 'spSetupIndirect'
  | 'spTraceHwrt'
  | 'spComposite'
  | 'spFilterOct'
  | 'spProject'
  | 'spOctMip'
  | 'giResolve'
  | 'reflTrace'
  | 'reflTraceHwrt'
  | 'reflResolve'
  | 'reflDenoise'
  | 'reflSpatial'
  | 'wlgInject';

const COMPUTE_SPECS: readonly (readonly [ComputeShaderKey, string, string, string?])[] = [
  ['hzb', WGSL_DYNAMIC_GI_HZB_BUILD, 'hzb'],
  ['deferredGbufUnpack', WGSL_DYNAMIC_GI_DEFERRED_GBUF_UNPACK, 'deferred-gbuf-unpack'],
  ['shortAo', WGSL_DYNAMIC_GI_SHORT_RANGE_AO, 'short-ao'],
  ['spPlace', WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM, 'sp-place'],
  ['spAdaptiveMark', WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN, 'sp-adaptive-mark', 'cs_mark_adaptive'],
  ['spAdaptiveSpawn', WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN, 'sp-adaptive-spawn', 'cs_spawn_adaptive'],
  [
    'spSetupProbeIndirect',
    WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT,
    'sp-setup-probe-indirect',
    'cs_setup_probe_indirect',
  ],
  ['spGather', WGSL_DYNAMIC_GI_SP_GATHER, 'sp-gather'],
  ['spGather16', WGSL_DYNAMIC_GI_SP_GATHER, 'sp-gather-16x16', 'cs_main_16x16'],
  ['spSetupIndirect', WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT, 'sp-setup-indirect'],
  ['spTraceHwrt', WGSL_DYNAMIC_GI_SP_TRACE_HWRT, 'sp-trace-hwrt'],
  ['spComposite', WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT, 'sp-composite'],
  ['spFilterOct', WGSL_DYNAMIC_GI_SP_FILTER_OCT, 'sp-filter-oct'],
  ['spProject', WGSL_DYNAMIC_GI_SP_PROJECT_SH, 'sp-project'],
  ['spOctMip', WGSL_DYNAMIC_GI_SP_OCT_MIP, 'sp-oct-mip'],
  ['giResolve', WGSL_DYNAMIC_GI_GI_RESOLVE, 'gi-resolve'],
  ['reflTrace', WGSL_DYNAMIC_GI_REFL_TRACE_V2, 'refl-trace'],
  ['reflTraceHwrt', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT, 'refl-trace-hwrt'],
  ['reflResolve', WGSL_DYNAMIC_GI_REFL_RESOLVE, 'refl-resolve'],
  ['reflDenoise', WGSL_DYNAMIC_GI_REFL_DENOISE, 'refl-denoise'],
  ['reflSpatial', WGSL_DYNAMIC_GI_REFL_SPATIAL, 'refl-spatial'],
  ['wlgInject', WGSL_DYNAMIC_GI_WORLD_LIGHT_GRID_INJECT, 'world-light-grid-inject'],
];

// WorldLightGrid: 8 clipmaps x 16^3 cells x 128 lights + 32768 counts + 257 unbounded header.
const WLG_BUFFER_BYTES = (33025 + 32768 * 128) * 4;

export const DYNAMIC_GI_TRANSLUCENCY_VOL_WIDTH = 256;
export const DYNAMIC_GI_TRANSLUCENCY_VOL_HEIGHT = 128;
export const DYNAMIC_GI_TRANSLUCENCY_VOL_EXTENT = 48.0;
export const DYNAMIC_GI_TRANSLUCENCY_VOL_VOXEL = 1.5;
export const DYNAMIC_GI_TRANSLUCENCY_VOL_INV_EXTENT = 1.0 / DYNAMIC_GI_TRANSLUCENCY_VOL_EXTENT;

const HZB_PYRAMID_MIPS = DYNAMIC_GI_HZB_PYRAMID_MIPS;

type DynamicGiShaderSet = Readonly<Record<ComputeShaderKey, ShaderProgramId>> & {
  readonly hzbUpper: ShaderProgramId;
  readonly shortAoHwrt: ShaderProgramId;
  readonly composite: ShaderProgramId;
  readonly compositeSss: ShaderProgramId;
  readonly cardCapture: ShaderProgramId;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
};

const ZERO_U32_4 = new Uint8Array(16);

interface DynamicGiMutableState {
  mode: DynamicGiMode;
  lightingMode: DynamicGiLightingMode;
  surfaceCacheAtlasSize: number;
  surfaceCacheMaxCapturesPerFrame: number;
  surfaceCacheMaxLightsPerTile: 1 | 2 | 4 | 8 | 16 | 32;
  radiosityEnabled: boolean;
  radiosityUpdateFactor: number;
  giEnabled: boolean;
  reflectionsEnabled: boolean;
  secondaryReflectionsAllowed: boolean;
  frontLayerReflectionsAllowed: boolean;
  reflectionsDownsampleFactor: DynamicGiReflectionDownsampleFactor;
  spDownsampleFactor: 8 | 16 | 32;
  spTracingOctahedronResolution: 8 | 16;
  spNumAdaptiveProbes: 4 | 8 | 16;
  rcProbeResolution: 16 | 32;
  cardTexelDensityScale: number;
  cardMinResolution: 2 | 4;
  cardMaxResolution: 256 | 512;
  cardClipSphereRadius: number;
  directLightingUpdateFactor: 32 | 64 | 128;
  radiosityProbeSpacing: 4 | 8;
  radiosityHemisphereProbeResolution: 3 | 4;
  shortRangeAoDownsampleFactor: 1 | 2;
  shortRangeAoSliceCount: 1 | 2;
  shortRangeAoBentNormal: boolean;
  shortRangeAoHardwareRayTracing: boolean;
  tvGridPixelSize: 32 | 64 | 128;
  tvSpatialFilter: boolean;
  tvTraceFromVolume: boolean;
  tvRcGridRes: 12 | 24;
  tvRcProbeResolution: 8 | 16;
  tvRcTraceBudget: number;
  tvTracingOctRes: 3 | 4;
  reflMaxRoughnessForFoliage: number;
  reflFrontLayerEnable: boolean;
  tlasBuildMode: 'fast-build' | 'fast-trace';
  skeletalMeshCards: boolean;
  rtSkinningEnabled: boolean;
  maxDynamicBlasUpdatesPerFrame: number;
  rcTraceBudget: number;
  giIntensity: number;
  reflectionsIntensity: number;
  raysPerProbe: number;
  maxDistance: number;
  maxReflectionRoughness: number;
  maxReflectionBounces: number;
  cachedLightingPreExposureEv: number | undefined;
  lastRangeWarning:
    | import('./dynamic-gi-uniforms.js').DynamicGiCachedPreExposureRangeCheck
    | undefined;
  temporalAlpha: number;
  bounceFill: number;
  aoRadius: number;
  aoIntensity: number;
  skyColor: readonly [number, number, number] | undefined;
  skyIntensity: number | undefined;
  farFieldEnabled: boolean;
  farFieldOcclusionOnly: boolean;
  farFieldMaxTraceDistance: number;
  farFieldBias: number;
  farFieldDitherScale: number;
  nearFieldSceneRadius: number;
  cachedPreExposure: number;
  cachedPreExposureInitialized: boolean;
  frameIndex: number;
  scFrameIndex: number;
  historyValid: boolean;
  reflHistoryValid: boolean;
  probeGridW: number;
  probeGridH: number;
  probeAtlasH: number;
  maxAdaptiveProbes: number;
  maxSpHwrtRays: number;
}

type HistoryKey =
  | 'gi'
  | 'giGeom'
  | 'backfaceGi'
  | 'roughSpec'
  | 'refl'
  | 'reflMeta'
  | 'prevSceneColor'
  | 'spOctHist'
  | 'spHdr0'
  | 'shortAo';
type DynamicGiHistorySlots = Record<HistoryKey, TemporalHistorySlot | undefined>;

const BASE_GI_HISTORY_NAMES: readonly (readonly [HistoryKey, string])[] = [
  ['gi', 'gi-history'],
  ['giGeom', 'gi-geom-history'],
  ['backfaceGi', 'backface-gi-history'],
  ['roughSpec', 'rough-spec-history'],
  ['shortAo', 'short-ao-history'],
  ['prevSceneColor', 'prev-scene-color'],
];

const SP_HISTORY_NAMES: readonly (readonly [HistoryKey, string])[] = [
  ['spOctHist', 'sp-oct-hist'],
  ['spHdr0', 'sp-hdr0-hist'],
];

const REFL_HISTORY_NAMES: readonly (readonly [HistoryKey, string])[] = [
  ['refl', 'refl-history'],
  ['reflMeta', 'refl-meta-history'],
];

const HISTORY_NAMES: readonly (readonly [HistoryKey, string])[] = [
  ...BASE_GI_HISTORY_NAMES,
  ...SP_HISTORY_NAMES,
  ...REFL_HISTORY_NAMES,
];

function registerDynamicGiShaders(
  assets: KernelAssetApi,
  name: string,
  hdrFormat: GPUTextureFormat,
): Result<DynamicGiShaderSet, KernelError> {
  const created: ShaderProgramId[] = [];
  const out = {} as Record<ComputeShaderKey, ShaderProgramId>;
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  for (const [key, code, tag, entry] of COMPUTE_SPECS) {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: entry ?? 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.${tag}`,
    });
    if (!r.ok) {
      cleanup();
      return r;
    }
    created.push(r.value);
    out[key] = r.value;
  }
  const hzbUpper = assets.registerShaderProgram({
    code: WGSL_DYNAMIC_GI_HZB_BUILD,
    computeEntryPoint: 'cs_reduce_upper',
    layoutFamilyId: 0,
    label: `${name}.hzb-upper`,
  });
  if (!hzbUpper.ok) {
    cleanup();
    return hzbUpper;
  }
  created.push(hzbUpper.value);
  const shortAoHwrt = registerDynamicGiShortRangeAoHwrtShader(assets, name);
  if (!shortAoHwrt.ok) {
    cleanup();
    return shortAoHwrt;
  }
  created.push(shortAoHwrt.value);
  const comp = assets.registerShaderProgram({
    code: WGSL_DYNAMIC_GI_COMPOSITE_V2,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.composite`,
  });
  if (!comp.ok) {
    cleanup();
    return comp;
  }
  created.push(comp.value);
  const compSss = assets.registerShaderProgram({
    code: WGSL_DYNAMIC_GI_COMPOSITE_V2,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main_sss',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat, 'rgba16float'],
    colorTargets: [
      { format: hdrFormat, blendMode: 'none' },
      {
        format: 'rgba16float',
        blendState: {
          color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
          alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
        },
      },
    ],
    label: `${name}.composite-sss`,
  });
  if (!compSss.ok) {
    cleanup();
    return compSss;
  }
  created.push(compSss.value);
  const cardCap = assets.registerShaderProgram({
    code: WGSL_KERNEL_4BGL_CARD_CAPTURE,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 2,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
    colorFormats: ['rgba8unorm', 'rgba8unorm', 'rgba16float'],
    colorTargets: [
      { format: 'rgba8unorm', blendMode: 'none' },
      { format: 'rgba8unorm', blendMode: 'none' },
      { format: 'rgba16float', blendMode: 'none' },
    ],
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    sampleCount: 1,
    label: `${name}.card-capture`,
  });
  if (!cardCap.ok) {
    cleanup();
    return cardCap;
  }
  created.push(cardCap.value);
  const samp = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear`,
  });
  if (!samp.ok) {
    cleanup();
    return samp;
  }
  const repSamp = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    label: `${name}.repeat`,
  });
  if (!repSamp.ok) {
    assets.destroySampler(samp.value);
    cleanup();
    return repSamp;
  }
  return ok({
    ...out,
    hzbUpper: hzbUpper.value,
    shortAoHwrt: shortAoHwrt.value,
    composite: comp.value,
    compositeSss: compSss.value,
    cardCapture: cardCap.value,
    linearSampler: samp.value,
    repeatSampler: repSamp.value,
  });
}

function destroyDynamicGiShaders(assets: KernelAssetApi, s: DynamicGiShaderSet): void {
  for (const [key] of COMPUTE_SPECS) assets.destroyShaderProgram(s[key]);
  assets.destroyShaderProgram(s.hzbUpper);
  destroyDynamicGiShortRangeAoHwrtShader(assets, s.shortAoHwrt);
  assets.destroyShaderProgram(s.composite);
  assets.destroyShaderProgram(s.compositeSss);
  assets.destroyShaderProgram(s.cardCapture);
  assets.destroySampler(s.linearSampler);
  assets.destroySampler(s.repeatSampler);
}

type DeferredGbufLayout = DynamicGiDeferredGbufLayout;

interface DeferredGbufSource {
  readonly layout: DeferredGbufLayout;
  readonly normalPacked: KernelGraphTextureHandle;
  readonly specular: KernelGraphTextureHandle;
  readonly albedo: KernelGraphTextureHandle;
  readonly context: KernelGraphTextureHandle | undefined;
  readonly subsurfaceDiffuse: KernelGraphTextureHandle | undefined;
}

const RUNTIME_PARAM_KEYS = [
  'lightingMode',
  'surfaceCacheAtlasSize',
  'surfaceCacheMaxCapturesPerFrame',
  'surfaceCacheMaxLightsPerTile',
  'radiosityEnabled',
  'radiosityUpdateFactor',
  'rcTraceBudget',
  'reflectionsEnabled',
  'secondaryReflectionsAllowed',
  'frontLayerReflectionsAllowed',
  'reflectionsDownsampleFactor',
  'spDownsampleFactor',
  'spTracingOctahedronResolution',
  'spNumAdaptiveProbes',
  'rcProbeResolution',
  'cardTexelDensityScale',
  'cardMinResolution',
  'cardMaxResolution',
  'cardClipSphereRadius',
  'directLightingUpdateFactor',
  'radiosityProbeSpacing',
  'radiosityHemisphereProbeResolution',
  'shortRangeAoDownsampleFactor',
  'shortRangeAoSliceCount',
  'shortRangeAoBentNormal',
  'shortRangeAoHardwareRayTracing',
  'tvGridPixelSize',
  'tvSpatialFilter',
  'tvTraceFromVolume',
  'tvRcGridRes',
  'tvRcProbeResolution',
  'tvRcTraceBudget',
  'tvTracingOctRes',
  'reflMaxRoughnessForFoliage',
  'reflFrontLayerEnable',
  'tlasBuildMode',
  'skeletalMeshCards',
  'rtSkinningEnabled',
  'maxDynamicBlasUpdatesPerFrame',
  'giIntensity',
  'reflectionsIntensity',
  'raysPerProbe',
  'maxDistance',
  'maxReflectionRoughness',
  'maxReflectionBounces',
  'cachedLightingPreExposureEv',
  'temporalAlpha',
  'bounceFill',
  'aoRadius',
  'aoIntensity',
  'skyColor',
  'skyIntensity',
  'farFieldEnabled',
  'farFieldOcclusionOnly',
  'farFieldMaxTraceDistance',
  'farFieldBias',
  'farFieldDitherScale',
  'nearFieldSceneRadius',
] as const;

function applyDynamicGiRuntimeParams(
  state: DynamicGiMutableState,
  params: DynamicGiRuntimeParams,
): void {
  if (params.mode !== undefined) {
    state.mode = params.mode;
    state.giEnabled = params.mode !== 'off';
  } else if (params.giEnabled !== undefined) {
    state.giEnabled = params.giEnabled;
    state.mode = params.giEnabled ? (state.mode === 'off' ? 'screen-probe' : state.mode) : 'off';
  }
  const s = state as unknown as Record<string, unknown>;
  const p = params as unknown as Record<string, unknown>;
  for (const k of RUNTIME_PARAM_KEYS) {
    if (p[k] !== undefined) s[k] = p[k];
  }
}

type HistPair = {
  readonly read: KernelGraphTextureHandle;
  readonly write: KernelGraphTextureHandle;
};

interface DynamicGiGraphHandles {
  readonly srcColor: KernelGraphTextureHandle;
  readonly depthView: KernelGraphTextureViewHandle;
  readonly gbufNormal: KernelGraphTextureHandle;
  readonly gbufDiffuse: KernelGraphTextureHandle;
  readonly gbufMetalRough: KernelGraphTextureHandle;
  readonly gbufShadingAux: KernelGraphTextureHandle | undefined;
  readonly deferredGbuf: DeferredGbufSource | undefined;
  readonly sceneVelocity: KernelGraphTextureHandle;
  readonly hzb: KernelGraphTextureHandle;
  readonly shortAoRaw: KernelGraphTextureHandle;
  readonly rc: SparseRcGraphHandles;
  readonly scDirect: ScDirectGraphHandles;
  readonly spBufs: Readonly<Record<SpBufferKey, KernelGraphBufferHandle>>;
  readonly hist: Readonly<Record<HistoryKey, HistPair>>;
  readonly spOct: KernelGraphTextureHandle;
  readonly spOctFilt: KernelGraphTextureHandle;
  readonly spHitDist: KernelGraphTextureHandle;
  readonly spIrr: KernelGraphTextureHandle;
  readonly spOctMip: KernelGraphTextureHandle;
  readonly reflRaw: KernelGraphTextureHandle;
  readonly reflRay: KernelGraphTextureHandle;
  readonly reflResolved: KernelGraphTextureHandle;
  readonly reflFilt: KernelGraphTextureHandle;
  readonly dummyReflRead: KernelGraphTextureHandle;
  readonly dummyU32: KernelGraphTextureHandle;
  readonly tv: TranslucencyVolumeGraphHandles;
  readonly tvDedicatedRc: SparseRcGraphHandles | undefined;
  readonly wlgBuf: KernelGraphBufferHandle;
  readonly customHit: DynamicGiCustomHitGraphHandles;
  readonly reflTiles: DynamicGiReflTileGraphHandles;
  readonly reflPbrHit: DynamicGiReflPbrHitGraphHandles;
  readonly outColor: KernelGraphTextureHandle;
}

function importDynamicGiScratchAndHistory(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  hdrFormat: GPUTextureFormat,
  fullSizeDesc: DynamicGiTextureSizeDesc,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  slots: DynamicGiHistorySlots,
  scratch: ProbeScratchAtlas,
  dummyReflReadTex: TextureId,
  dummyReflWriteTex: TextureId,
  dummyR8Tex: TextureId,
): Result<
  { readonly sc: KernelGraphTextureHandle[]; readonly hist: Record<HistoryKey, HistPair> },
  KernelError
> {
  const impTex = (
    tag: string,
    pick: () => TextureId | 0,
    mips = 1,
    format: GPUTextureFormat = 'rgba16float',
    sizeDesc?: DynamicGiTextureSizeDesc,
  ) =>
    builder.importTexture(
      `${name}.${tag}`,
      mips > 1
        ? { format, mipLevelCount: mips, ...(sizeDesc ?? {}) }
        : { format, ...(sizeDesc ?? {}) },
      (f) => {
        ensureFrameResources(f);
        return pick() as never;
      },
    );
  const scSpecs: readonly (readonly [string, () => TextureId | 0, number?, GPUTextureFormat?])[] = [
    ['hzb', () => scratch.hzb, HZB_PYRAMID_MIPS],
    ['sp-oct', () => scratch.spOct || dummyReflReadTex],
    ['sp-oct-filt', () => scratch.spOctFilt || dummyReflReadTex],
    ['sp-irr', () => scratch.spIrr || dummyReflReadTex],
    ['sp-oct-mip', () => scratch.spOctMip || dummyReflReadTex, 3],
    ['refl-raw', () => scratch.reflRaw || dummyReflWriteTex],
    ['refl-ray', () => scratch.reflRay || dummyReflWriteTex],
    ['short-ao-raw', () => scratch.shortAoRaw || dummyReflWriteTex],
    ['sp-hit-dist', () => scratch.spHitDist || dummyR8Tex, 1, 'r8unorm'],
  ];
  const sc: KernelGraphTextureHandle[] = [];
  for (const [tag, pick, mips, fmt] of scSpecs) {
    const r = impTex(tag, pick, mips, fmt);
    if (!r.ok) return r;
    sc.push(r.value);
  }
  const hist = {} as Record<HistoryKey, HistPair>;
  for (const [k, tag] of BASE_GI_HISTORY_NAMES) {
    const fmt = k === 'prevSceneColor' ? hdrFormat : 'rgba16float';
    const rd = impTex(
      `${tag}-read`,
      () => slots[k]?.read ?? dummyReflReadTex,
      1,
      fmt,
      k === 'prevSceneColor' ? undefined : fullSizeDesc,
    );
    if (!rd.ok) return rd;
    const wr = impTex(
      `${tag}-write`,
      () => slots[k]?.write ?? dummyReflWriteTex,
      1,
      fmt,
      fullSizeDesc,
    );
    if (!wr.ok) return wr;
    hist[k] = { read: rd.value, write: wr.value };
  }
  for (const [k, tag] of SP_HISTORY_NAMES) {
    const rd = impTex(`${tag}-read`, () => slots[k]?.read ?? dummyReflReadTex);
    if (!rd.ok) return rd;
    const wr = impTex(`${tag}-write`, () => slots[k]?.write ?? dummyReflWriteTex);
    if (!wr.ok) return wr;
    hist[k] = { read: rd.value, write: wr.value };
  }
  for (const [k, tag] of REFL_HISTORY_NAMES) {
    const rd = impTex(
      `${tag}-read`,
      () => slots[k]?.read ?? dummyReflReadTex,
      1,
      'rgba16float',
      fullSizeDesc,
    );
    if (!rd.ok) return rd;
    const wr = impTex(
      `${tag}-write`,
      () => slots[k]?.write ?? dummyReflWriteTex,
      1,
      'rgba16float',
      fullSizeDesc,
    );
    if (!wr.ok) return wr;
    hist[k] = { read: rd.value, write: wr.value };
  }
  return ok({ sc, hist });
}

function importDynamicGiVelocity(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  dummyVelocityTex: TextureId,
): Result<KernelGraphTextureHandle, KernelError> {
  const extraVel = targets.extras?.sceneVelocity;
  if (extraVel !== undefined && (extraVel.format === 'r32uint' || extraVel.format === 'rg32uint')) {
    return ok(extraVel);
  }
  return builder.importTexture(
    `${name}.dummy-velocity`,
    { format: 'r32uint', width: 1, height: 1 },
    () => dummyVelocityTex as never,
  );
}

function importSpBufferHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  scratch: ProbeScratchAtlas,
  dummyReflBuf: BufferId,
): Result<Record<SpBufferKey, KernelGraphBufferHandle>, KernelError> {
  const spBufs = {} as Record<SpBufferKey, KernelGraphBufferHandle>;
  for (const k of SP_BUF_KEYS) {
    const r = builder.importBuffer(`${name}.${k}`, (f) => {
      ensureFrameResources(f);
      return (scratch.bufs[k] || dummyReflBuf) as never;
    });
    if (!r.ok) return r;
    spBufs[k] = r.value;
  }
  return ok(spBufs);
}

type DynamicGiTextureSizeDesc =
  | { readonly width: number; readonly height: number }
  | { readonly scale: number }
  | Record<string, never>;

function resolveDynamicGiSurfaceHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  fullSizeDesc: DynamicGiTextureSizeDesc,
): Result<
  | {
      readonly gbufNormal: KernelGraphTextureHandle;
      readonly gbufDiffuse: KernelGraphTextureHandle;
      readonly gbufMetalRough: KernelGraphTextureHandle;
      readonly gbufShadingAux: KernelGraphTextureHandle | undefined;
      readonly deferredGbuf: DeferredGbufSource | undefined;
    }
  | undefined,
  KernelError
> {
  const gbufNormal = targets.extras?.gbufNormal;
  const gbufDiffuse = targets.extras?.gbufDiffuse;
  const gbufMetalRough = targets.extras?.gbufMetalRough;
  if (gbufNormal && gbufDiffuse && gbufMetalRough) {
    return ok({
      gbufNormal,
      gbufDiffuse,
      gbufMetalRough,
      gbufShadingAux: undefined,
      deferredGbuf: undefined,
    });
  }
  const normalPacked = targets.extras?.deferredGbufNormalPacked;
  const specular = targets.extras?.deferredGbufSpecular;
  const albedo = targets.extras?.deferredGbufAlbedo;
  if (!normalPacked || !specular || !albedo) return ok(undefined);
  const normRes = builder.createTexture(`${name}.deferred-gbuf-normal`, {
    format: 'rgba16float',
    ...fullSizeDesc,
  });
  if (!normRes.ok) return normRes;
  const diffRes = builder.createTexture(`${name}.deferred-gbuf-diffuse`, {
    format: 'rgba8unorm',
    ...fullSizeDesc,
  });
  if (!diffRes.ok) return diffRes;
  const mrRes = builder.createTexture(`${name}.deferred-gbuf-metal-rough`, {
    format: 'rgba8unorm',
    ...fullSizeDesc,
  });
  if (!mrRes.ok) return mrRes;
  const auxRes = builder.createTexture(`${name}.deferred-gbuf-shading-aux`, {
    format: 'rgba8unorm',
    ...fullSizeDesc,
  });
  if (!auxRes.ok) return auxRes;
  return ok({
    gbufNormal: normRes.value,
    gbufDiffuse: diffRes.value,
    gbufMetalRough: mrRes.value,
    gbufShadingAux: auxRes.value,
    deferredGbuf: {
      layout: normalPacked.format === 'r32uint' ? 'compact' : 'full',
      normalPacked,
      specular,
      albedo,
      context: targets.extras?.deferredGbufContext,
      subsurfaceDiffuse: targets.extras?.deferredSubsurfaceDiffuse,
    },
  });
}

function resolveDynamicGiSizeDescs(targets: KernelPipelineTargets): {
  readonly fullSizeDesc: DynamicGiTextureSizeDesc;
  readonly halfSizeDesc: DynamicGiTextureSizeDesc;
} {
  const sceneExtent = targets.sceneExtent;
  if (sceneExtent !== undefined) {
    return {
      fullSizeDesc: { width: sceneExtent.width, height: sceneExtent.height },
      halfSizeDesc: {
        width: Math.max(1, (sceneExtent.width + 1) >>> 1),
        height: Math.max(1, (sceneExtent.height + 1) >>> 1),
      },
    };
  }
  const sceneScale =
    targets.sceneScale !== undefined && targets.sceneScale < 0.999
      ? Math.max(0.5, Math.min(1, targets.sceneScale))
      : 1;
  return {
    fullSizeDesc: sceneScale < 0.999 ? { scale: sceneScale } : {},
    halfSizeDesc: { scale: sceneScale * 0.5 },
  };
}

function importDynamicGiCustomHitHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  customHitBufs: DynamicGiCustomHitBuffers,
  dummyReflBuf: BufferId,
): Result<DynamicGiCustomHitGraphHandles, KernelError> {
  const chCtrl = builder.importBuffer(`${name}.ch-ctrl`, (f) => {
    ensureFrameResources(f);
    return (customHitBufs.ctrl || customHitBufs.dummyCtrl) as BufferId;
  });
  if (!chCtrl.ok) return chCtrl;
  const chHits = builder.importBuffer(`${name}.ch-hits`, (f) => {
    ensureFrameResources(f);
    return (customHitBufs.hits || customHitBufs.dummyHits) as BufferId;
  });
  if (!chHits.ok) return chHits;
  const chEval = builder.importBuffer(`${name}.ch-eval`, (f) => {
    ensureFrameResources(f);
    return (customHitBufs.evalSurfaces || dummyReflBuf) as BufferId;
  });
  if (!chEval.ok) return chEval;
  const chShade = builder.importBuffer(`${name}.ch-shade-ind`, (f) => {
    ensureFrameResources(f);
    return (customHitBufs.shadeIndirect || dummyReflBuf) as BufferId;
  });
  if (!chShade.ok) return chShade;
  return ok({
    ctrl: chCtrl.value,
    hits: chHits.value,
    evalSurfaces: chEval.value,
    shadeIndirect: chShade.value,
  });
}

function importDynamicGiExtensionHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  dummyReflBuf: BufferId,
  rc: SparseRcResources,
  tv: TranslucencyVolumeResources,
  getActiveTv: () => TranslucencyVolumeResources,
  getWlgBufferId: () => BufferId,
  customHitBufs: DynamicGiCustomHitBuffers,
  reflTileBufs: DynamicGiReflTileBuffers,
  reflPbrHitBufs: DynamicGiReflPbrHitBuffers,
) {
  const tvRes = importTranslucencyVolumeHandles(
    builder,
    name,
    tv,
    ensureFrameResources,
    getActiveTv,
  );
  if (!tvRes.ok) return tvRes;

  const tvRcRes = importTranslucencyVolumeDedicatedRcHandles(
    builder,
    name,
    tv,
    rc,
    ensureFrameResources,
    getActiveTv,
  );
  if (!tvRcRes.ok) return tvRcRes;
  const tvDedicatedRc: SparseRcGraphHandles = tvRcRes.value;

  const wlgRes = builder.importBuffer(`${name}.wlg`, (f) => {
    ensureFrameResources(f);
    return getWlgBufferId();
  });
  if (!wlgRes.ok) return wlgRes;

  const customHitRes = importDynamicGiCustomHitHandles(
    builder,
    name,
    ensureFrameResources,
    customHitBufs,
    dummyReflBuf,
  );
  if (!customHitRes.ok) return customHitRes;

  const reflTilesRes = importDynamicGiReflTileHandles(
    builder,
    name,
    ensureFrameResources,
    reflTileBufs,
    dummyReflBuf,
  );
  if (!reflTilesRes.ok) return reflTilesRes;

  const reflPbrHitRes = importDynamicGiReflPbrHitHandles(
    builder,
    name,
    ensureFrameResources,
    reflPbrHitBufs,
    dummyReflBuf,
  );
  if (!reflPbrHitRes.ok) return reflPbrHitRes;

  return ok({
    tv: tvRes.value,
    tvDedicatedRc,
    wlgBuf: wlgRes.value,
    customHit: customHitRes.value,
    reflTiles: reflTilesRes.value,
    reflPbrHit: reflPbrHitRes.value,
  });
}

function importDynamicGiHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  name: string,
  hdrFormat: GPUTextureFormat,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  slots: DynamicGiHistorySlots,
  scratch: ProbeScratchAtlas,
  rc: SparseRcResources,
  getActiveRc: () => SparseRcResources,
  scDirect: ScDirectResources,
  ensureScAtlas: () => void,
  dummyVelocityTex: TextureId,
  dummyReflReadTex: TextureId,
  dummyReflWriteTex: TextureId,
  dummyR8Tex: TextureId,
  dummyReflBuf: BufferId,
  tv: TranslucencyVolumeResources,
  getActiveTv: () => TranslucencyVolumeResources,
  getWlgBufferId: () => BufferId,
  customHitBufs: DynamicGiCustomHitBuffers,
  reflTileBufs: DynamicGiReflTileBuffers,
  reflPbrHitBufs: DynamicGiReflPbrHitBuffers,
): Result<DynamicGiGraphHandles | undefined, KernelError> {
  const depthSource = targets.extras?.gbufDepth ?? targets.sceneDepth;
  if (!depthSource) return ok(undefined);

  const { fullSizeDesc } = resolveDynamicGiSizeDescs(targets);

  const surfRes = resolveDynamicGiSurfaceHandles(builder, targets, name, fullSizeDesc);
  if (!surfRes.ok) return surfRes;
  if (surfRes.value === undefined) return ok(undefined);
  const { gbufNormal, gbufDiffuse, gbufMetalRough, gbufShadingAux, deferredGbuf } = surfRes.value;

  const srcColor = targets.currentColor ?? targets.sceneColor;
  const depthView = builder.view(depthSource, { aspect: 'depth-only' });

  const velRes = importDynamicGiVelocity(builder, targets, name, dummyVelocityTex);
  if (!velRes.ok) return velRes;
  const sceneVelocity = velRes.value;

  const rcRes = importSparseRcHandles(builder, name, rc, getActiveRc, ensureFrameResources);
  if (!rcRes.ok) return rcRes;

  const scDirectRes = importScDirectHandles(builder, name, scDirect, ensureScAtlas);
  if (!scDirectRes.ok) return scDirectRes;

  const transSpecs: readonly (readonly [string, GPUTextureFormat, DynamicGiTextureSizeDesc])[] = [
    ['refl-resolved', 'rgba16float', fullSizeDesc],
    ['refl-filt', 'rgba16float', fullSizeDesc],
  ];
  const tr: KernelGraphTextureHandle[] = [];
  for (const [tag, fmt, sizeDesc] of transSpecs) {
    const r = builder.createTexture(`${name}.${tag}`, {
      format: fmt,
      ...sizeDesc,
    });
    if (!r.ok) return r;
    tr.push(r.value);
  }

  const spBufsRes = importSpBufferHandles(
    builder,
    name,
    ensureFrameResources,
    scratch,
    dummyReflBuf,
  );
  if (!spBufsRes.ok) return spBufsRes;
  const spBufs = spBufsRes.value;

  const impRes = importDynamicGiScratchAndHistory(
    builder,
    name,
    hdrFormat,
    fullSizeDesc,
    ensureFrameResources,
    slots,
    scratch,
    dummyReflReadTex,
    dummyReflWriteTex,
    dummyR8Tex,
  );
  if (!impRes.ok) return impRes;
  const { sc, hist } = impRes.value;

  const dummyReflReadRes = builder.importTexture(
    `${name}.dummy-refl-read`,
    { format: 'rgba16float', width: 1, height: 1 },
    () => dummyReflReadTex as never,
  );
  if (!dummyReflReadRes.ok) return dummyReflReadRes;

  const dummyU32Res = builder.importTexture(
    `${name}.dummy-u32`,
    { format: 'r32uint', width: 1, height: 1 },
    () => dummyVelocityTex as never,
  );
  if (!dummyU32Res.ok) return dummyU32Res;

  const extRes = importDynamicGiExtensionHandles(
    builder,
    name,
    ensureFrameResources,
    dummyReflBuf,
    rc,
    tv,
    getActiveTv,
    getWlgBufferId,
    customHitBufs,
    reflTileBufs,
    reflPbrHitBufs,
  );
  if (!extRes.ok) return extRes;
  const ext = extRes.value;

  return ok({
    srcColor,
    depthView,
    gbufNormal,
    gbufDiffuse,
    gbufMetalRough,
    gbufShadingAux,
    deferredGbuf,
    sceneVelocity,
    hzb: sc[0] as KernelGraphTextureHandle,
    shortAoRaw: sc[7] as KernelGraphTextureHandle,
    rc: rcRes.value,
    scDirect: scDirectRes.value,
    spBufs,
    hist,
    spOct: sc[1] as KernelGraphTextureHandle,
    spOctFilt: sc[2] as KernelGraphTextureHandle,
    spHitDist: sc[8] as KernelGraphTextureHandle,
    spIrr: sc[3] as KernelGraphTextureHandle,
    spOctMip: sc[4] as KernelGraphTextureHandle,
    reflRaw: sc[5] as KernelGraphTextureHandle,
    reflRay: sc[6] as KernelGraphTextureHandle,
    reflResolved: tr[0] as KernelGraphTextureHandle,
    reflFilt: tr[1] as KernelGraphTextureHandle,
    dummyReflRead: dummyReflReadRes.value,
    dummyU32: dummyU32Res.value,
    tv: ext.tv,
    tvDedicatedRc: ext.tvDedicatedRc,
    wlgBuf: ext.wlgBuf,
    customHit: ext.customHit,
    reflTiles: ext.reflTiles,
    reflPbrHit: ext.reflPbrHit,
    outColor: hist.prevSceneColor.write,
  });
}

interface PassCtx {
  readonly name: string;
  readonly h: DynamicGiGraphHandles;
  readonly shaders: DynamicGiShaderSet;
  readonly reflTileShaders: DynamicGiReflTileShaders;
  readonly reflTileBufs: DynamicGiReflTileBuffers;
  readonly reflPbrHitShaders: DynamicGiReflPbrHitShaders;
  readonly reflPbrHitBufs: DynamicGiReflPbrHitBuffers;
  readonly getActiveRc: () => SparseRcResources;
  readonly scratch: ProbeScratchAtlas;
  readonly state: DynamicGiMutableState;
  readonly dummyReflBuf: BufferId;
  readonly tvPassCtx: TranslucencyVolumePassContext;
  readonly getWlgBufferId: () => BufferId;
  readonly customHitBufs: DynamicGiCustomHitBuffers;
  readonly getCustomHitShaders: () => DynamicGiCustomHitShaders | undefined;
  readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: import('../kernel-interfaces.js').BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly isViewActive: (frame?: KernelStandardPipelineFrame) => boolean;
  readonly isSpActive: (frame?: KernelStandardPipelineFrame) => boolean;
  readonly isReflActive: (frame?: KernelStandardPipelineFrame) => boolean;
  readonly shouldRunTranslucency: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
}

type SlotEntry =
  | KernelGraphTextureHandle
  | KernelGraphTextureViewHandle
  | { readonly k: 'b'; readonly id: BufferId }
  | { readonly k: 's'; readonly id: SamplerId }
  | { readonly k: 'rt' }
  | { readonly k: 'rtTex' }
  | { readonly k: 'rtLights' }
  | { readonly k: 'rtLightMods' }
  | { readonly k: 'scFinal' }
  | { readonly k: 'scIndirect' }
  | { readonly k: 'scFeedbackRaw' }
  | { readonly k: 'rtFarField' }
  | { readonly k: 'skyEnv'; readonly slot?: number | undefined }
  | { readonly k: 'cloudShadow' };
const bf = (id: BufferId): SlotEntry => ({ k: 'b', id });
const sm = (id: SamplerId): SlotEntry => ({ k: 's', id });
const RT: SlotEntry = { k: 'rt' };
const RT_TEX: SlotEntry = { k: 'rtTex' };
const RT_LIGHTS: SlotEntry = { k: 'rtLights' };
const RT_LIGHT_MODS: SlotEntry = { k: 'rtLightMods' };
const SC_FINAL: SlotEntry = { k: 'scFinal' };
const SC_INDIRECT: SlotEntry = { k: 'scIndirect' };
const RT_FAR_FIELD: SlotEntry = { k: 'rtFarField' };
const SKY_ENV: SlotEntry = { k: 'skyEnv' };
const CLOUD_SHADOW: SlotEntry = { k: 'cloudShadow' };

type PassResources = Parameters<
  NonNullable<
    Parameters<
      KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addComputePass']
    >[1]['prepare']
  >
>[1];

function bindSeq(
  frame: KernelStandardPipelineFrame,
  res: PassResources,
  ubo: { readonly offset: number; readonly length: number },
  entries: readonly SlotEntry[],
  bindLightMods?: PassCtx['bindLightMods'],
): BindingSetId {
  const b = res.beginBindingSet();
  b.bindUniformSlice(0, ubo.offset, ubo.length);
  let slot = 1;
  for (const e of entries) {
    if ('k' in e) {
      if (e.k === 'b') b.bindBuffer(slot++, e.id, 0);
      else if (e.k === 's') b.bindSampler(slot++, e.id);
      else if (e.k === 'rtTex') res.bindSceneRtTexTable(b, slot++);
      else if (e.k === 'skyEnv') {
        const targetSlot = e.slot ?? slot;
        b.bindTextureView(targetSlot, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
          dimension: 'cube',
          baseArrayLayer: 0,
        });
        slot = Math.max(slot, targetSlot + 1);
      } else if (e.k === 'rtLights') {
        res.bindSceneLights(b, slot);
        res.bindSceneLightTree(b, slot + 1);
        slot += 2;
      } else if (e.k === 'rtLightMods') {
        bindLightMods?.(frame, b, slot);
        slot += 6;
      } else if (e.k === 'scFinal') {
        b.bindSceneScMeshCards(slot);
        b.bindSceneScCards(slot + 1);
        b.bindSceneScPageTable(slot + 2);
        b.bindSceneScDepthAtlas(slot + 3);
        b.bindSceneScFinalAtlas(slot + 4);
        slot += 5;
      } else if (e.k === 'scIndirect') {
        b.bindSceneScIndirectAtlas(slot++);
      } else if (e.k === 'scFeedbackRaw') {
        b.bindSceneScFeedbackRaw(slot++);
      } else if (e.k === 'rtFarField') {
        b.bindSceneFarFieldTlas(slot);
        b.bindSceneFarFieldRtInstances(slot + 1);
        slot += 2;
      } else if (e.k === 'cloudShadow') {
        b.bindTextureView(slot++, frame.cloudShadow?.texture ?? frame.defaultWhiteTexture, {
          dimension: '2d',
        });
      } else {
        res.bindSceneTlas(b, slot);
        res.bindSceneRtInstances(b, slot + 1);
        res.bindSceneRtTriangles(b, slot + 2);
        slot += 3;
      }
    } else {
      res.bindTexture(b, slot++, e);
    }
  }
  return b.finish();
}

interface CompPassSpec {
  readonly tag: string;
  readonly shader: ShaderProgramId | (() => ShaderProgramId);
  readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
  readonly texR?: readonly (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[];
  readonly texW?: readonly (KernelGraphTextureHandle | KernelGraphTextureViewHandle)[];
  readonly bufR?: readonly KernelGraphBufferHandle[];
  readonly bufW?: readonly KernelGraphBufferHandle[];
  readonly beforeBind?: (frame: KernelStandardPipelineFrame, res: PassResources) => void;
  readonly bind: () => readonly SlotEntry[];
  readonly groups?: (frame: KernelStandardPipelineFrame) => readonly [number, number] | undefined;
  readonly indirect?: () => BufferId | 0;
  readonly indirectOffset?: number;
}

function addCompPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
  specs: readonly CompPassSpec[],
): Result<void, KernelError> {
  for (const s of specs) {
    let bg: BindingSetId | 0 = 0;
    const r = builder.addComputePass(`${ctx.name}.${s.tag}`, {
      ...(s.when ? { when: s.when } : {}),
      ...(s.texR ? { textureReads: s.texR } : {}),
      ...(s.texW ? { textureWrites: s.texW } : {}),
      ...(s.bufR ? { bufferReads: s.bufR } : {}),
      ...(s.bufW ? { bufferWrites: s.bufW } : {}),
      prepare(frame, res) {
        s.beforeBind?.(frame, res);
        bg = bindSeq(frame, res, ctx.getUbo(), s.bind(), ctx.bindLightMods);
      },
      encode(pass, frame) {
        if (bg === 0) return;
        const sh = typeof s.shader === 'function' ? s.shader() : s.shader;
        if (s.indirect) {
          const id = s.indirect();
          if (id !== 0) pass.dispatchIndirect(sh, bg, id, s.indirectOffset ?? 0);
          return;
        }
        const g = s.groups?.(frame);
        if (g !== undefined) pass.dispatch(sh, bg, 0, 0, g[0], g[1], 1);
      },
    });
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function fullGroups(frame: KernelStandardPipelineFrame): readonly [number, number] {
  const { rw, rh } = resolveRenderDims(frame);
  return [Math.ceil(rw / 8), Math.ceil(rh / 8)];
}

function halfGroups(frame: KernelStandardPipelineFrame): readonly [number, number] {
  const { rw, rh } = resolveRenderDims(frame);
  return [Math.ceil(((rw + 1) >>> 1) / 8), Math.ceil(((rh + 1) >>> 1) / 8)];
}

function addHzbAndShortAoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
  onPrepareUniforms: (frame: KernelStandardPipelineFrame, res: PassResources) => void,
): Result<void, KernelError> {
  const { h, shaders, scratch } = ctx;
  const hzbMips = [0, 1, 2, 3, 4, 5].map((m) =>
    builder.view(h.hzb, { baseMipLevel: m, mipLevelCount: 1 }),
  );
  const hzbBaseMips = hzbMips.slice(0, 4);
  const hzbMip3 = hzbMips[3] as KernelGraphTextureViewHandle;
  const hzbMip4 = hzbMips[4] as KernelGraphTextureViewHandle;
  const hzbMip5 = hzbMips[5] as KernelGraphTextureViewHandle;
  const dg = h.deferredGbuf;
  const gbufAux = h.gbufShadingAux;
  const deferredUnpackPasses: readonly CompPassSpec[] =
    dg !== undefined && gbufAux !== undefined
      ? [
          {
            tag: 'deferred-gbuf-unpack',
            shader: shaders.deferredGbufUnpack,
            when: (f) => ctx.isViewActive(f),
            texR: [h.depthView, dg.normalPacked, dg.specular, dg.albedo, dg.context ?? h.dummyU32],
            texW: [h.gbufNormal, h.gbufDiffuse, h.gbufMetalRough, gbufAux],
            bind: () => [
              h.depthView,
              dg.normalPacked,
              dg.specular,
              dg.albedo,
              dg.context ?? h.dummyU32,
              h.gbufNormal,
              h.gbufDiffuse,
              h.gbufMetalRough,
              gbufAux,
            ],
            groups: fullGroups,
          },
        ]
      : [];
  const pBase = addCompPasses(builder, ctx, [
    {
      tag: 'hzb',
      shader: shaders.hzb,
      when: (f) => ctx.isViewActive(f),
      texR: [h.depthView],
      texW: hzbBaseMips,
      bufW: [h.spBufs.spCtrl],
      beforeBind: onPrepareUniforms,
      bind: () => [
        h.depthView,
        ...hzbBaseMips,
        bf((scratch.bufs.spCtrl || ctx.dummyReflBuf) as BufferId),
      ],
      groups: () => [Math.ceil(scratch.hzbW / 8), Math.ceil(scratch.hzbH / 8)],
    },
  ]);
  if (!pBase.ok) return pBase;

  let hzbUpperBg: BindingSetId | 0 = 0;
  const pUpper = builder.addComputePass(`${ctx.name}.hzb-upper`, {
    when: (f) => ctx.isViewActive(f),
    textureReads: [hzbMip3],
    textureWrites: [hzbMip4, hzbMip5],
    prepare(_frame, res) {
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 7, hzbMip3);
      res.bindTexture(b, 8, hzbMip4);
      res.bindTexture(b, 9, hzbMip5);
      hzbUpperBg = b.finish();
    },
    encode(pass) {
      if (hzbUpperBg === 0) return;
      const m4W = Math.max(1, scratch.hzbW >>> 4);
      const m4H = Math.max(1, scratch.hzbH >>> 4);
      pass.dispatch(shaders.hzbUpper, hzbUpperBg, 0, 0, Math.ceil(m4W / 4), Math.ceil(m4H / 4), 1);
    },
  });
  if (!pUpper.ok) return pUpper;

  const isHwrtShortAoEnabled = (_f: KernelStandardPipelineFrame): boolean =>
    ctx.state.shortRangeAoHardwareRayTracing;
  const pSsAo = addCompPasses(builder, ctx, [
    ...deferredUnpackPasses,
    {
      tag: 'short-ao',
      shader: shaders.shortAo,
      when: (f) => shouldRunScreenSpaceShortRangeAo(ctx.isViewActive, isHwrtShortAoEnabled, f),
      texR: [h.depthView, h.hzb, h.gbufNormal],
      texW: [h.shortAoRaw],
      bind: () => [h.depthView, h.hzb, h.gbufNormal, h.shortAoRaw],
      groups: (frame) =>
        ctx.state.shortRangeAoDownsampleFactor === 1 ? fullGroups(frame) : halfGroups(frame),
    },
  ]);
  if (!pSsAo.ok) return pSsAo;
  return addDynamicGiShortRangeAoHwrtPass(builder, {
    name: ctx.name,
    shader: shaders.shortAoHwrt,
    isViewActive: ctx.isViewActive,
    isHwrtShortAoEnabled,
    getDownsampleFactor: () => ctx.state.shortRangeAoDownsampleFactor,
    getUbo: ctx.getUbo,
    handles: {
      depthView: h.depthView,
      gbufNormal: h.gbufNormal,
      shortAoRaw: h.shortAoRaw,
    },
  });
}

function makeCustomHitPassCtx(
  ctx: PassCtx,
  prefix: string,
  consumer: 'refl' | 'sp' | 'rc',
  when: (frame: KernelStandardPipelineFrame) => boolean,
  target: {
    readonly tex?: KernelGraphTextureHandle | undefined;
    readonly buf?: KernelGraphBufferHandle | undefined;
    readonly bufferId?: (() => BufferId) | undefined;
  },
): CustomHitPassContext {
  return {
    prefix,
    consumer,
    when,
    getShaders: ctx.getCustomHitShaders,
    bufs: ctx.customHitBufs,
    graphBufs: ctx.h.customHit,
    getUbo: ctx.getUbo,
    getWlg: ctx.getWlgBufferId,
    rcBufs: {
      ubo: () => ctx.getActiveRc().buffers.ubo,
      indir: () => getSparseRcCurrIndirId(ctx.getActiveRc()),
      meta: () => ctx.getActiveRc().buffers.meta,
    },
    rcTex: {
      finalIrr: ctx.h.rc.finalIrr,
      occ: ctx.h.rc.occ,
    },
    linearSampler: ctx.shaders.linearSampler,
    repeatSampler: ctx.shaders.repeatSampler,
    lightFunctionAtlas: ctx.lightFunctionAtlas,
    cloudShadowMap: ctx.cloudShadowMap,
    bindLightMods: ctx.bindLightMods,
    targetTex: target.tex,
    targetBuf: target.buf,
    targetBufferId: target.bufferId,
  };
}

//Uniform + Adaptive Screen Probe Placement runs
// BEFORE Radiance Cache marking so placed probe buffers (spProbeHdr0/Hdr1/Ctrl) are ready for RC.
function addScreenProbePlacementPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
): Result<void, KernelError> {
  const { h, shaders, scratch, state } = ctx;
  const sb = h.spBufs;
  const sp = (k: SpBufferKey) => bf((scratch.bufs[k] || ctx.dummyReflBuf) as BufferId);
  const isSp = (f?: KernelStandardPipelineFrame) => ctx.isSpActive(f);
  const adaptGroups = (): readonly [number, number] | undefined => {
    if (!isSp()) return undefined;
    const perWgX = state.spNumAdaptiveProbes <= 4 ? 4 : 2;
    const perWgY = state.spNumAdaptiveProbes >= 16 ? 2 : 4;
    return [Math.ceil(state.probeGridW / perWgX), Math.ceil(state.probeGridH / perWgY)];
  };
  const pPlace = addCompPasses(builder, ctx, [
    {
      tag: 'sp-place',
      shader: shaders.spPlace,
      when: isSp,
      texR: [h.depthView, h.gbufNormal, h.hist.giGeom.read, h.sceneVelocity],
      texW: [h.hist.spHdr0.write],
      bufW: [sb.spProbeHdr0, sb.spProbeHdr1, sb.spProbeSpeed, sb.spAdaptiveHeader],
      bind: () => [
        h.depthView,
        h.gbufNormal,
        h.hist.giGeom.read,
        h.sceneVelocity,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spProbeSpeed'),
        sp('spAdaptiveHeader'),
        h.hist.spHdr0.write,
      ],
      groups: () =>
        isSp() ? [Math.ceil(state.probeGridW / 8), Math.ceil(state.probeGridH / 8)] : undefined,
    },
  ]);
  if (!pPlace.ok) return pPlace;

  let markBg: BindingSetId | 0 = 0;
  const pMark = builder.addComputePass(`${ctx.name}.sp-adaptive-mark`, {
    when: isSp,
    textureReads: [h.depthView, h.gbufNormal],
    bufferReads: [sb.spProbeHdr0, sb.spProbeHdr1],
    bufferWrites: [sb.spAdaptiveMark],
    prepare(_frame, res) {
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, h.depthView);
      res.bindTexture(b, 2, h.gbufNormal);
      b.bindBuffer(3, (scratch.bufs.spProbeHdr0 || ctx.dummyReflBuf) as BufferId, 0);
      b.bindBuffer(4, (scratch.bufs.spProbeHdr1 || ctx.dummyReflBuf) as BufferId, 0);
      b.bindBuffer(12, (scratch.bufs.spAdaptiveMark || ctx.dummyReflBuf) as BufferId, 0);
      markBg = b.finish();
    },
    encode(pass) {
      if (markBg === 0) return;
      const g = adaptGroups();
      if (g !== undefined) pass.dispatch(shaders.spAdaptiveMark, markBg, 0, 0, g[0], g[1], 1);
    },
  });
  if (!pMark.ok) return pMark;

  return addCompPasses(builder, ctx, [
    {
      tag: 'sp-adaptive-spawn',
      shader: shaders.spAdaptiveSpawn,
      when: isSp,
      texR: [h.depthView, h.gbufNormal, h.hist.giGeom.read, h.sceneVelocity],
      bufR: [sb.spAdaptiveMark],
      bufW: [
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        sb.spProbeSpeed,
        sb.spCtrl,
        sb.spAdaptiveHeader,
        sb.spAdaptiveIndices,
        sb.spAdaptiveTile,
      ],
      bind: () => [
        h.depthView,
        h.gbufNormal,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spProbeSpeed'),
        sp('spCtrl'),
        sp('spAdaptiveHeader'),
        sp('spAdaptiveIndices'),
        sp('spAdaptiveTile'),
        h.hist.giGeom.read,
        h.sceneVelocity,
        sp('spAdaptiveMark'),
      ],
      groups: adaptGroups,
    },
    {
      tag: 'sp-setup-probe-indirect',
      shader: shaders.spSetupProbeIndirect,
      when: isSp,
      bufR: [sb.spCtrl],
      bufW: [sb.spIndirectArgs],
      bind: () => [sp('spCtrl'), sp('spIndirectArgs')],
      groups: () => [1, 1],
    },
  ]);
}

function addScreenProbeTracePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
): Result<void, KernelError> {
  const { h, shaders, getActiveRc, scratch, state, atmoIblCube } = ctx;
  const sb = h.spBufs;
  const skyRead = atmoIblCube !== undefined ? [atmoIblCube] : [];
  const sp = (k: SpBufferKey) => bf((scratch.bufs[k] || ctx.dummyReflBuf) as BufferId);
  const isSp = (f?: KernelStandardPipelineFrame) => ctx.isSpActive(f);
  const spIndirect = (): BufferId | 0 => (isSp() ? (scratch.bufs.spIndirectArgs as BufferId) : 0);
  const pPre = addCompPasses(builder, ctx, [
    {
      tag: 'sp-gather',
      shader: () =>
        state.spTracingOctahedronResolution === 16 ? shaders.spGather16 : shaders.spGather,
      when: isSp,
      texR: [
        h.depthView,
        h.hzb,
        h.gbufNormal,
        h.hist.prevSceneColor.read,
        h.hist.giGeom.read,
        h.sceneVelocity,
        h.hist.spOctHist.read,
        h.hist.spHdr0.read,
        h.rc.finalRad,
        h.rc.occ,
      ],
      bufR: [
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        sb.spProbeSpeed,
        sb.spAdaptiveTile,
        sb.spIndirectArgs,
        h.rc.ubo,
        h.rc.indirCurr,
        h.rc.meta,
      ],
      bufW: [sb.spCtrl, sb.spRayMeta, sb.spTraceRad, sb.spHwrtRays],
      bind: () => [
        h.depthView,
        h.hzb,
        h.gbufNormal,
        h.hist.prevSceneColor.read,
        h.hist.giGeom.read,
        h.sceneVelocity,
        h.hist.spOctHist.read,
        h.hist.spHdr0.read,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spProbeSpeed'),
        sp('spAdaptiveTile'),
        sp('spCtrl'),
        sp('spRayMeta'),
        sp('spTraceRad'),
        sp('spHwrtRays'),
        bf(getActiveRc().buffers.ubo),
        bf(getSparseRcCurrIndirId(getActiveRc())),
        bf(getActiveRc().buffers.meta),
        h.rc.finalRad,
        h.rc.occ,
        sm(shaders.linearSampler),
      ],
      indirect: spIndirect,
      indirectOffset: SP_INDIRECT_OFFSET_GROUP_PER_PROBE,
    },
    {
      tag: 'sp-setup-indirect',
      shader: shaders.spSetupIndirect,
      when: isSp,
      bufW: [sb.spCtrl, sb.spIndirectArgs],
      bind: () => [sp('spCtrl'), sp('spIndirectArgs')],
      groups: () => [1, 1],
    },
  ]);
  if (!pPre.ok) return pPre;

  const spCustomCtx = makeCustomHitPassCtx(
    ctx,
    `${ctx.name}.sp`,
    'sp',
    (f) => isSp(f) && state.lightingMode === 'hit-lighting' && hasCustomHitEvalMaterials(f),
    {
      buf: sb.spTraceRad,
      bufferId: () => (scratch.bufs.spTraceRad || ctx.dummyReflBuf) as BufferId,
    },
  );
  const pSpClear = addCustomHitClearPass(builder, spCustomCtx);
  if (!pSpClear.ok) return pSpClear;

  const pTrace = addCompPasses(builder, ctx, [
    {
      tag: 'sp-trace-hwrt',
      shader: shaders.spTraceHwrt,
      when: isSp,
      texR: [
        h.rc.finalIrr,
        h.rc.finalRad,
        h.rc.occ,
        ...skyRead,
        ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
        ...(ctx.cloudShadowMap !== undefined ? [ctx.cloudShadowMap] : []),
      ],
      bufR: [
        sb.spHwrtRays,
        sb.spIndirectArgs,
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        h.rc.ubo,
        h.rc.indirCurr,
        h.rc.meta,
        h.scDirect.updateCtx,
        h.wlgBuf,
      ],
      bufW: [sb.spTraceRad, h.customHit.ctrl, h.customHit.hits],
      bind: () => [
        RT,
        sp('spHwrtRays'),
        sp('spIndirectArgs'),
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        sp('spTraceRad'),
        bf(getActiveRc().buffers.ubo),
        bf(getSparseRcCurrIndirId(getActiveRc())),
        bf(getActiveRc().buffers.meta),
        h.rc.finalIrr,
        h.rc.finalRad,
        h.rc.occ,
        sm(shaders.linearSampler),
        RT_TEX,
        RT_LIGHTS,
        SKY_ENV,
        SC_FINAL,
        sm(shaders.repeatSampler),
        bf(ctx.getWlgBufferId()),
        RT_FAR_FIELD,
        bf(
          (state.lightingMode === 'hit-lighting' && ctx.customHitBufs.ctrl
            ? ctx.customHitBufs.ctrl
            : ctx.customHitBufs.dummyCtrl) as BufferId,
        ),
        bf(
          (state.lightingMode === 'hit-lighting' && ctx.customHitBufs.hits
            ? ctx.customHitBufs.hits
            : ctx.customHitBufs.dummyHits) as BufferId,
        ),
        RT_LIGHT_MODS,
        SC_INDIRECT,
        CLOUD_SHADOW,
      ],
      indirect: spIndirect,
      indirectOffset: SP_INDIRECT_OFFSET_HWRT_RAYS,
    },
  ]);
  if (!pTrace.ok) return pTrace;

  const pSpResolve = addCustomHitResolvePasses(builder, spCustomCtx);
  if (!pSpResolve.ok) return pSpResolve;

  return addCompPasses(builder, ctx, [
    {
      tag: 'sp-composite',
      shader: shaders.spComposite,
      when: isSp,
      bufR: [sb.spTraceRad, sb.spRayMeta, sb.spCtrl, sb.spAdaptiveTile, sb.spIndirectArgs],
      bufW: [sb.spProbeHdr1],
      texW: [h.spOct, h.spHitDist],
      bind: () => [
        sp('spTraceRad'),
        sp('spRayMeta'),
        sp('spCtrl'),
        sp('spProbeHdr1'),
        h.spOct,
        sp('spAdaptiveTile'),
        h.spHitDist,
      ],
      indirect: spIndirect,
      indirectOffset: SP_INDIRECT_OFFSET_GROUP_PER_PROBE,
    },
  ]);
}

function addScreenProbeFilterAndIntegratePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
): Result<void, KernelError> {
  const { h, shaders, getActiveRc, scratch } = ctx;
  const sb = h.spBufs;
  const sp = (k: SpBufferKey) => bf((scratch.bufs[k] || ctx.dummyReflBuf) as BufferId);
  const isSp = (f?: KernelStandardPipelineFrame) => ctx.isSpActive(f);
  const spIndirect = (): BufferId | 0 => (isSp() ? (scratch.bufs.spIndirectArgs as BufferId) : 0);
  const mipViews = [0, 1, 2].map((m) =>
    builder.view(h.spOctMip, { baseMipLevel: m, mipLevelCount: 1 }),
  );
  const spRad = h.hist.spOctHist.write;
  const filtSpecs: CompPassSpec[] = (
    [
      [h.spOct, h.spOctFilt],
      [h.spOctFilt, h.spOct],
      [h.spOct, h.hist.spOctHist.write],
    ] as const
  ).map(([inp, out], i) => ({
    tag: `sp-filter-oct${i}`,
    shader: shaders.spFilterOct,
    when: isSp,
    texR: [inp, h.spHitDist],
    bufR: [
      sb.spProbeHdr0,
      sb.spProbeHdr1,
      sb.spAdaptiveTile,
      sb.spCtrl,
      sb.spAdaptiveHeader,
      sb.spAdaptiveIndices,
      sb.spIndirectArgs,
    ],
    texW: [out],
    bind: () => [
      inp,
      sp('spProbeHdr0'),
      sp('spProbeHdr1'),
      sp('spAdaptiveTile'),
      sp('spCtrl'),
      out,
      sp('spAdaptiveHeader'),
      sp('spAdaptiveIndices'),
      h.spHitDist,
    ],
    indirect: spIndirect,
    indirectOffset: SP_INDIRECT_OFFSET_FILTER_OCT,
  }));
  return addCompPasses(builder, ctx, [
    ...filtSpecs,
    {
      tag: 'sp-project',
      shader: shaders.spProject,
      when: isSp,
      texR: [spRad],
      bufR: [sb.spProbeHdr1, sb.spCtrl, sb.spIndirectArgs],
      texW: [h.spIrr],
      bind: () => [spRad, sp('spProbeHdr1'), sp('spCtrl'), h.spIrr],
      indirect: spIndirect,
      indirectOffset: SP_INDIRECT_OFFSET_GROUP_PER_PROBE,
    },
    {
      tag: 'sp-oct-mip',
      shader: shaders.spOctMip,
      when: isSp,
      texR: [spRad],
      bufR: [sb.spProbeHdr1, sb.spCtrl, sb.spIndirectArgs],
      texW: mipViews,
      bind: () => [spRad, sp('spProbeHdr1'), sp('spCtrl'), ...mipViews],
      indirect: spIndirect,
      indirectOffset: SP_INDIRECT_OFFSET_GROUP_PER_PROBE,
    },
    {
      tag: 'gi-resolve',
      shader: shaders.giResolve,
      when: (f) => ctx.isViewActive(f),
      texR: [
        h.depthView,
        h.gbufNormal,
        h.spIrr,
        h.rc.finalIrr,
        h.rc.finalRad,
        h.rc.occ,
        h.hist.gi.read,
        h.hist.giGeom.read,
        h.shortAoRaw,
        h.sceneVelocity,
        h.gbufMetalRough,
        h.spOctMip,
        h.hist.roughSpec.read,
        h.hist.shortAo.read,
        h.hist.backfaceGi.read,
      ],
      bufR: [
        sb.spProbeHdr0,
        sb.spProbeHdr1,
        sb.spAdaptiveHeader,
        sb.spAdaptiveIndices,
        sb.spAdaptiveTile,
        h.rc.ubo,
        h.rc.indirCurr,
        h.rc.meta,
      ],
      texW: [
        h.hist.gi.write,
        h.hist.giGeom.write,
        h.hist.roughSpec.write,
        h.hist.shortAo.write,
        h.hist.backfaceGi.write,
      ],
      bind: () => [
        h.depthView,
        h.gbufNormal,
        h.spIrr,
        sp('spProbeHdr0'),
        sp('spProbeHdr1'),
        h.rc.finalIrr,
        h.hist.gi.read,
        h.hist.gi.write,
        h.hist.giGeom.read,
        h.hist.giGeom.write,
        h.shortAoRaw,
        h.sceneVelocity,
        h.gbufMetalRough,
        h.spOctMip,
        sm(shaders.linearSampler),
        h.hist.roughSpec.read,
        h.hist.roughSpec.write,
        bf(getActiveRc().buffers.ubo),
        bf(getSparseRcCurrIndirId(getActiveRc())),
        bf(getActiveRc().buffers.meta),
        h.rc.occ,
        sp('spAdaptiveHeader'),
        sp('spAdaptiveIndices'),
        sp('spAdaptiveTile'),
        h.rc.finalRad,
        h.hist.shortAo.read,
        h.hist.shortAo.write,
        h.hist.backfaceGi.read,
        h.hist.backfaceGi.write,
      ],
      groups: (frame) => {
        const { rw, rh } = resolveRenderDims(frame);
        return [Math.ceil(rw / 8), Math.ceil(rh / 8)];
      },
    },
  ]);
}

function addReflAndCompositePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: PassCtx,
  onFrameComplete: (frame: KernelStandardPipelineFrame) => void,
  ensureCompositeUbo: (frame: KernelStandardPipelineFrame, res: PassResources) => void,
): Result<void, KernelError> {
  const { name, h, shaders, getActiveRc, scratch, state, atmoIblCube, getUbo } = ctx;
  const sb = h.spBufs;
  const isRefl = (f?: KernelStandardPipelineFrame) => ctx.isReflActive(f);
  const shadingAuxHandle = h.gbufShadingAux ?? h.dummyReflRead;

  const reflCustomCtx = makeCustomHitPassCtx(
    ctx,
    `${name}.refl`,
    'refl',
    (f) => isRefl(f) && state.lightingMode !== 'surface-cache' && hasCustomHitEvalMaterials(f),
    { tex: h.reflRaw },
  );

  const reflRes = addDynamicGiTiledReflectionPasses(builder, {
    name,
    isReflActive: isRefl,
    isFarFieldEnabled: () => state.farFieldEnabled,
    getDownsampleFactor: () => state.reflectionsDownsampleFactor,
    isCustomHitActive: (f) =>
      state.lightingMode !== 'surface-cache' && hasCustomHitEvalMaterials(f),
    getRenderDims: resolveRenderDims,
    getUbo,
    tileShaders: ctx.reflTileShaders,
    reflTraceHwrtShader: shaders.reflTraceHwrt,
    linearSampler: shaders.linearSampler,
    repeatSampler: shaders.repeatSampler,
    tileBufs: ctx.reflTileBufs,
    tileGraphBufs: h.reflTiles,
    handles: {
      depthView: h.depthView,
      hzb: h.hzb,
      gbufNormal: h.gbufNormal,
      gbufMetalRough: h.gbufMetalRough,
      gbufDiffuse: h.gbufDiffuse,
      shadingAux: shadingAuxHandle,
      srcColor: h.srcColor,
      prevSceneColor: h.hist.prevSceneColor.read,
      giRead: h.hist.gi.read,
      giGeomRead: h.hist.giGeom.read,
      sceneVelocity: h.sceneVelocity,
      dummyReflRead: h.dummyReflRead,
      rcFinalIrr: h.rc.finalIrr,
      rcFinalRad: h.rc.finalRad,
      rcOcc: h.rc.occ,
      reflRaw: h.reflRaw,
      reflRay: h.reflRay,
      reflResolved: h.reflResolved,
      reflHistRead: h.hist.refl.read,
      reflHistWrite: h.hist.refl.write,
      reflMetaRead: h.hist.reflMeta.read,
      reflMetaWrite: h.hist.reflMeta.write,
      reflFilt: h.reflFilt,
      rcUbo: h.rc.ubo,
      rcIndir: h.rc.indirCurr,
      rcMeta: h.rc.meta,
      scUpdateCtx: h.scDirect.updateCtx,
      wlgBuf: h.wlgBuf,
      reflCtrl: sb.reflCtrl,
      reflHwrtRays: sb.reflHwrtRays,
      reflIndirectArgs: sb.reflIndirectArgs,
      customHit: h.customHit,
      atmoIblCube,
      lightFunctionAtlas: ctx.lightFunctionAtlas,
      cloudShadowMap: ctx.cloudShadowMap,
    },
    getBuffers: () => {
      const activeRc = getActiveRc();
      return {
        rcUbo: activeRc.buffers.ubo,
        rcIndir: getSparseRcCurrIndirId(activeRc),
        rcMeta: activeRc.buffers.meta,
        wlg: ctx.getWlgBufferId(),
        reflCtrl: (scratch.bufs.reflCtrl || ctx.dummyReflBuf) as BufferId,
        reflHwrtRays: (scratch.bufs.reflHwrtRays || ctx.dummyReflBuf) as BufferId,
        reflIndirectArgs: (scratch.bufs.reflIndirectArgs || ctx.dummyReflBuf) as BufferId,
        customHitBufs: ctx.customHitBufs,
      };
    },
    customHitCtx: reflCustomCtx,
    pbrHit: {
      isHitLightingActive: () => state.lightingMode !== 'surface-cache',
      shaders: ctx.reflPbrHitShaders,
      bufs: ctx.reflPbrHitBufs,
      graphBufs: h.reflPbrHit,
    },
    bindLightMods: ctx.bindLightMods,
  });
  if (!reflRes.ok) return reflRes;

  const rTv = addTranslucencyVolumeGraphPasses(builder, ctx.tvPassCtx);
  if (!rTv.ok) return rTv;

  let compBg: BindingSetId | 0 = 0;
  const compInputs = [
    h.srcColor,
    h.depthView,
    h.gbufNormal,
    h.gbufDiffuse,
    h.gbufMetalRough,
    h.hist.gi.write,
    h.reflFilt,
    h.hist.roughSpec.write,
    shadingAuxHandle,
    h.hist.shortAo.write,
    h.hist.backfaceGi.write,
  ] as const;
  const compInputsNoRefl = [
    h.srcColor,
    h.depthView,
    h.gbufNormal,
    h.gbufDiffuse,
    h.gbufMetalRough,
    h.hist.gi.write,
    h.dummyReflRead,
    h.hist.roughSpec.write,
    shadingAuxHandle,
    h.hist.shortAo.write,
    h.hist.backfaceGi.write,
  ] as const;
  const sssDiffuseTarget = h.deferredGbuf?.subsurfaceDiffuse;
  return builder.addRasterPass(`${name}.composite`, {
    reads: [...compInputs, h.dummyReflRead],
    colorAttachments:
      sssDiffuseTarget !== undefined
        ? [
            { target: h.outColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
            { target: sssDiffuseTarget, loadOp: 'load', storeOp: 'store' },
          ]
        : [{ target: h.outColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] }],
    prepare(frame, res) {
      ensureCompositeUbo(frame, res as unknown as PassResources);
      compBg = bindSeq(frame, res, getUbo(), isRefl(frame) ? compInputs : compInputsNoRefl);
      onFrameComplete(frame);
    },
    encode(pass) {
      if (compBg !== 0) {
        pass.drawFullscreen(
          sssDiffuseTarget !== undefined ? shaders.compositeSss : shaders.composite,
          compBg,
        );
      }
    },
  });
}

function createInitialGatherScalabilityConfig(options: DynamicGiKernelFeatureOptions) {
  return {
    reflectionsDownsampleFactor: options.reflectionsDownsampleFactor ?? 1,
    spDownsampleFactor: options.spDownsampleFactor ?? 16,
    spTracingOctahedronResolution: options.spTracingOctahedronResolution ?? 8,
    spNumAdaptiveProbes: options.spNumAdaptiveProbes ?? 8,
    rcProbeResolution: options.rcProbeResolution ?? 16,
    directLightingUpdateFactor: options.directLightingUpdateFactor ?? 32,
    radiosityProbeSpacing: options.radiosityProbeSpacing ?? 4,
    radiosityHemisphereProbeResolution: options.radiosityHemisphereProbeResolution ?? 4,
    shortRangeAoDownsampleFactor: options.shortRangeAoDownsampleFactor ?? 2,
    shortRangeAoSliceCount: options.shortRangeAoSliceCount ?? 2,
    shortRangeAoBentNormal: options.shortRangeAoBentNormal ?? true,
    shortRangeAoHardwareRayTracing:
      options.shortRangeAoHardwareRayTracing ?? DYNAMIC_GI_SHORT_RANGE_AO_HWRT_DEFAULT_ENABLED,
  } as const;
}

function createInitialSurfaceScalabilityConfig(options: DynamicGiKernelFeatureOptions) {
  return {
    cardTexelDensityScale: options.cardTexelDensityScale ?? 100.0,
    cardMinResolution: options.cardMinResolution ?? 4,
    cardMaxResolution: options.cardMaxResolution ?? 512,
    cardClipSphereRadius: options.cardClipSphereRadius ?? 0.0,
    // quality tier table:436 [GlobalIlluminationQuality@2] High (60 FPS default):
    // config parameter = 64 (Epic @3 uses 32 via options.tvGridPixelSize).
    tvGridPixelSize: options.tvGridPixelSize ?? 64,
    tvSpatialFilter: options.tvSpatialFilter ?? true,
    tvTraceFromVolume: options.tvTraceFromVolume ?? true,
    tvRcGridRes: options.tvRcGridRes ?? 24,
    tvRcProbeResolution: options.tvRcProbeResolution ?? 8,
    tvRcTraceBudget: options.tvRcTraceBudget ?? 100,
    tvTracingOctRes: options.tvTracingOctRes ?? 3,
    reflMaxRoughnessForFoliage: options.reflMaxRoughnessForFoliage ?? 0.4,
    // quality tier table:569,581,593: config parameter = 0 at @2/@3, 1 at @Cine.
    reflFrontLayerEnable: options.reflFrontLayerEnable ?? false,
    tlasBuildMode: options.tlasBuildMode ?? 'fast-trace',
    skeletalMeshCards: options.skeletalMeshCards ?? true,
  } as const;
}

function createInitialSurfaceCacheConfig(options: DynamicGiKernelFeatureOptions) {
  return {
    lightingMode: options.lightingMode ?? 'surface-cache',
    surfaceCacheAtlasSize: options.surfaceCacheAtlasSize ?? 4096,
    surfaceCacheMaxCapturesPerFrame: options.surfaceCacheMaxCapturesPerFrame ?? 300,
    surfaceCacheMaxLightsPerTile: options.surfaceCacheMaxLightsPerTile ?? 8,
    radiosityEnabled: options.radiosityEnabled ?? true,
    radiosityUpdateFactor: options.radiosityUpdateFactor ?? 64,
    rcTraceBudget: options.rcTraceBudget ?? 150,
    secondaryReflectionsAllowed: options.secondaryReflectionsAllowed ?? true,
    frontLayerReflectionsAllowed: options.frontLayerReflectionsAllowed ?? true,
    rtSkinningEnabled: options.rtSkinningEnabled ?? true,
    maxDynamicBlasUpdatesPerFrame: options.maxDynamicBlasUpdatesPerFrame ?? 0,
    ...createInitialGatherScalabilityConfig(options),
    ...createInitialSurfaceScalabilityConfig(options),
  } as const;
}

const DYNAMIC_GI_RT_CULL_F32 = new Float32Array(1);
const DYNAMIC_GI_RT_CULL_U32 = new Uint32Array(DYNAMIC_GI_RT_CULL_F32.buffer);
const DYNAMIC_GI_DEFAULT_CULL_ANGLE_RAD = Math.PI / 180;

function dynamicGiF32Bits(v: number): number {
  DYNAMIC_GI_RT_CULL_F32[0] = v;
  return DYNAMIC_GI_RT_CULL_U32[0] ?? 0;
}

function appendDynamicGiRtCullTags(
  target: { readonly queue: number; readonly shaderId: ShaderProgramId }[],
  state: DynamicGiMutableState,
  extraCameraOrigins: readonly (readonly [number, number, number])[],
): void {
  const modeAndFlags =
    (3 |
      (1 << 2) |
      (1 << 3) |
      (state.rtSkinningEnabled ? 1 << 4 : 0) |
      (state.tlasBuildMode === 'fast-trace' ? 1 << 5 : 0) |
      (!state.skeletalMeshCards ? 1 << 6 : 0) |
      ((Math.max(0, Math.min(0x00ff_ffff, Math.floor(state.maxDynamicBlasUpdatesPerFrame))) &
        0x00ff_ffff) <<
        8)) >>>
    0;
  const minMaxResPacked =
    ((state.cardMinResolution & 0xffff) | ((state.cardMaxResolution & 0xffff) << 16)) >>> 0;
  target.push(
    {
      queue: 0xc000_0001,
      shaderId: dynamicGiF32Bits(Math.max(1.0, state.nearFieldSceneRadius)) as ShaderProgramId,
    },
    {
      queue: 0xc000_0002,
      shaderId: dynamicGiF32Bits(DYNAMIC_GI_DEFAULT_CULL_ANGLE_RAD) as ShaderProgramId,
    },
    {
      queue: 0xc000_0003,
      shaderId: dynamicGiF32Bits(Math.max(1.0, state.farFieldMaxTraceDistance)) as ShaderProgramId,
    },
    { queue: 0xc000_0004, shaderId: modeAndFlags as ShaderProgramId },
    {
      queue: 0xc000_0008,
      shaderId: dynamicGiF32Bits(Math.max(1.0, state.cardTexelDensityScale)) as ShaderProgramId,
    },
    { queue: 0xc000_0009, shaderId: minMaxResPacked as ShaderProgramId },
    {
      queue: 0xc000_000a,
      shaderId: dynamicGiF32Bits(Math.max(0.0, state.cardClipSphereRadius)) as ShaderProgramId,
    },
  );
  const extraCount = Math.min(3, extraCameraOrigins.length);
  for (let i = 0; i < extraCount; i++) {
    const cam = extraCameraOrigins[i];
    if (cam === undefined) continue;
    const base = 0xc000_0010 + i * 3;
    target.push(
      { queue: base, shaderId: dynamicGiF32Bits(cam[0]) as ShaderProgramId },
      { queue: base + 1, shaderId: dynamicGiF32Bits(cam[1]) as ShaderProgramId },
      { queue: base + 2, shaderId: dynamicGiF32Bits(cam[2]) as ShaderProgramId },
    );
  }
}

function createInitialFarFieldConfig(options: DynamicGiKernelFeatureOptions) {
  return {
    farFieldEnabled: options.farFieldEnabled ?? false,
    farFieldOcclusionOnly: options.farFieldOcclusionOnly ?? false,
    farFieldMaxTraceDistance: options.farFieldMaxTraceDistance ?? 10_000.0,
    farFieldBias: options.farFieldBias ?? 5.0,
    farFieldDitherScale: options.farFieldDitherScale ?? 2.0,
    nearFieldSceneRadius: options.nearFieldSceneRadius ?? 300.0,
  } as const;
}

function createInitialDynamicGiState(
  options: DynamicGiKernelFeatureOptions,
): DynamicGiMutableState {
  const initMode: DynamicGiMode =
    options.mode ?? (options.giEnabled === false ? 'off' : 'screen-probe');
  return {
    mode: initMode,
    ...createInitialSurfaceCacheConfig(options),
    giEnabled: initMode !== 'off',
    reflectionsEnabled: options.reflectionsEnabled ?? true,
    giIntensity: options.giIntensity ?? 1.0,
    reflectionsIntensity: options.reflectionsIntensity ?? 1.0,
    raysPerProbe: options.raysPerProbe ?? 2,
    maxDistance: options.maxDistance ?? DYNAMIC_GI_DEFAULT_MAX_DISTANCE,
    maxReflectionRoughness: options.maxReflectionRoughness ?? 0.4,
    maxReflectionBounces: Math.min(64, Math.max(1, Math.round(options.maxReflectionBounces ?? 2))),
    cachedLightingPreExposureEv: options.cachedLightingPreExposureEv,
    lastRangeWarning: undefined,
    temporalAlpha: options.temporalAlpha ?? 0.1,
    bounceFill: options.bounceFill ?? 0.35,
    aoRadius: options.aoRadius ?? 0.65,
    aoIntensity: options.aoIntensity ?? 0.75,
    skyColor: options.skyColor,
    skyIntensity: options.skyIntensity,
    ...createInitialFarFieldConfig(options),
    cachedPreExposure: 1.0,
    cachedPreExposureInitialized: false,
    frameIndex: 0,
    scFrameIndex: 0,
    historyValid: false,
    reflHistoryValid: false,
    probeGridW: 1,
    probeGridH: 1,
    probeAtlasH: 2,
    maxAdaptiveProbes: 1,
    maxSpHwrtRays: 128,
  };
}

export function createDynamicGiKernelFeature(
  assets: KernelAssetApi,
  options: DynamicGiKernelFeatureOptions,
): Result<DynamicGiKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'dynamic-gi';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-opaque';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const historyPool = options.historyPool;

  const shadersRes = registerDynamicGiShaders(assets, name, hdrFormat);
  if (!shadersRes.ok) return shadersRes;
  const shaders = shadersRes.value;

  const dummiesRes = createDynamicGiDummyResources(assets, name);
  if (!dummiesRes.ok) {
    destroyDynamicGiShaders(assets, shaders);
    return dummiesRes;
  }
  const {
    dummyVelocityTex,
    dummyReflReadTex,
    dummyReflWriteTex,
    dummyR8Tex,
    dummyReflBuf,
    dummyLightModArrayTex,
    dummyLightModBuf,
    destroy: destroyDummies,
  } = dummiesRes.value;
  const bindLightMods: PassCtx['bindLightMods'] = (frame, b, startSlot) => {
    const lf = frame.sceneLightFunctionAtlas;
    const mods = frame.sceneLightModifiers;
    b.bindTexture(startSlot, lf?.atlas ?? frame.defaultWhiteTexture);
    b.bindBuffer(startSlot + 1, lf?.info ?? dummyLightModBuf, 0);
    b.bindTextureView(startSlot + 2, mods?.ies ?? dummyLightModArrayTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
    });
    b.bindTextureView(startSlot + 3, mods?.cookie ?? dummyLightModArrayTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
    });
    b.bindBuffer(startSlot + 4, mods?.info ?? dummyLightModBuf, 0);
    b.bindSampler(startSlot + 5, mods?.sampler ?? shaders.linearSampler);
  };
  const state = createInitialDynamicGiState(options);
  const opaqueRcNumMipmaps = (): SparseRcFinalRadMipCount =>
    state.mode === 'irradiance-field' ? 3 : 1;
  const rcRes = createSparseRcResources(assets, name, options.rcMaxProbes, state.rcTraceBudget, {
    probeResolution: state.rcProbeResolution,
    numMipmaps: opaqueRcNumMipmaps(),
    sharedDummyMipTex: dummyReflWriteTex,
  });
  if (!rcRes.ok) {
    destroyDummies();
    destroyDynamicGiShaders(assets, shaders);
    return rcRes;
  }
  const rc = rcRes.value;
  // quality tier table:390,438,486,535: ShareRadianceCacheWithOpaque = 0 on High/Epic/Cine
  // (dedicated lightweight 24^3 / 8x8 TV RC); share opaque RC with ClipmapBias = 3 on Low (@1).
  const tvRes = createTranslucencyVolumeResources(assets, name, {
    gridPixelSize: state.tvGridPixelSize,
    spatialFilter: state.tvSpatialFilter,
    traceFromVolume: state.tvTraceFromVolume,
    tracingOctRes: state.tvTracingOctRes,
    tvRcGridRes: state.tvRcGridRes,
    tvRcProbeResolution: state.tvRcProbeResolution,
    tvRcTraceBudget: state.tvRcTraceBudget,
    shareRadianceCacheWithOpaque: false,
    sharedRcShaders: rc.shaders,
  });
  if (!tvRes.ok) {
    destroySparseRcResources(assets, rc);
    destroyDummies();
    destroyDynamicGiShaders(assets, shaders);
    return tvRes;
  }
  const tv = tvRes.value;
  const scDirectRes = createScDirectResources(
    assets,
    name,
    state.surfaceCacheAtlasSize,
    state.surfaceCacheMaxLightsPerTile,
    {
      directUpdateFactor: state.directLightingUpdateFactor,
      radiosityUpdateFactor: state.radiosityUpdateFactor,
    },
  );
  if (!scDirectRes.ok) {
    destroySparseRcResources(assets, rc);
    destroyTranslucencyVolumeResources(assets, historyPool, name, tv);
    destroyDummies();
    destroyDynamicGiShaders(assets, shaders);
    return scDirectRes;
  }
  const scDirect = scDirectRes.value;
  const ensureScAtlas = () =>
    ensureScDirectBuffers(
      assets,
      name,
      scDirect,
      state.surfaceCacheAtlasSize,
      state.surfaceCacheMaxLightsPerTile,
      {
        directUpdateFactor: state.directLightingUpdateFactor,
        radiosityUpdateFactor: state.radiosityUpdateFactor,
      },
    );
  const customHitBufsRes = createCustomHitBuffers(assets, name);
  if (!customHitBufsRes.ok) {
    destroyScDirectResources(assets, scDirect);
    destroySparseRcResources(assets, rc);
    destroyTranslucencyVolumeResources(assets, historyPool, name, tv);
    destroyDummies();
    destroyDynamicGiShaders(assets, shaders);
    return customHitBufsRes;
  }
  const customHitBufs = customHitBufsRes.value;
  const reflTileShadersRes = registerDynamicGiReflTileShaders(assets, name);
  if (!reflTileShadersRes.ok) {
    destroyCustomHitBuffers(assets, customHitBufs);
    destroyScDirectResources(assets, scDirect);
    destroySparseRcResources(assets, rc);
    destroyTranslucencyVolumeResources(assets, historyPool, name, tv);
    destroyDummies();
    destroyDynamicGiShaders(assets, shaders);
    return reflTileShadersRes;
  }
  const reflTileShaders = reflTileShadersRes.value;
  const reflTileBufs = createDynamicGiReflTileBuffers();
  const reflPbrHitShadersRes = registerDynamicGiReflPbrHitShaders(assets, name);
  if (!reflPbrHitShadersRes.ok) {
    destroyDynamicGiReflTileShaders(assets, reflTileShaders);
    destroyCustomHitBuffers(assets, customHitBufs);
    destroyScDirectResources(assets, scDirect);
    destroySparseRcResources(assets, rc);
    destroyTranslucencyVolumeResources(assets, historyPool, name, tv);
    destroyDummies();
    destroyDynamicGiShaders(assets, shaders);
    return reflPbrHitShadersRes;
  }
  const reflPbrHitShaders = reflPbrHitShadersRes.value;
  const reflPbrHitBufs = createDynamicGiReflPbrHitBuffers();
  let customHitShaders: DynamicGiCustomHitShaders | undefined;
  const secondaryPrepassShaders = new Map<string, ShaderProgramId>();
  const secondaryHistoryKeys = new Set<string>();
  let clearReflCtrlShader: ShaderProgramId | 0 = 0;
  let secondaryReflTraceShader: ShaderProgramId | 0 = 0;
  let translucencyRcReflShader: ShaderProgramId | 0 = 0;
  let translucencyRcMarkShader: ShaderProgramId | 0 = 0;
  const getClearReflCtrlShader = (): ShaderProgramId | 0 => {
    if (clearReflCtrlShader !== 0) return clearReflCtrlShader;
    const reg = assets.registerShaderProgram({
      code: WGSL_DYNAMIC_GI_CLEAR_REFL_CTRL,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.clear-refl-ctrl`,
    });
    if (!reg.ok) return 0;
    clearReflCtrlShader = reg.value;
    return clearReflCtrlShader;
  };
  const getSecondaryReflTraceShader = (): ShaderProgramId | 0 => {
    if (secondaryReflTraceShader !== 0) return secondaryReflTraceShader;
    const reg = assets.registerShaderProgram({
      code: WGSL_DYNAMIC_GI_REFL_TRACE_V2,
      computeEntryPoint: 'cs_main_secondary',
      layoutFamilyId: 0,
      label: `${name}.secondary-refl-trace`,
    });
    if (!reg.ok) return 0;
    secondaryReflTraceShader = reg.value;
    return secondaryReflTraceShader;
  };
  const getTranslucencyRcReflShader = (): ShaderProgramId | 0 => {
    if (translucencyRcReflShader !== 0) return translucencyRcReflShader;
    const reg = assets.registerShaderProgram({
      code: WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.translucency-rc-refl`,
    });
    if (!reg.ok) return 0;
    translucencyRcReflShader = reg.value;
    return translucencyRcReflShader;
  };
  const getTranslucencyRcMarkShader = (): ShaderProgramId | 0 => {
    if (translucencyRcMarkShader !== 0) return translucencyRcMarkShader;
    const reg = assets.registerShaderProgram({
      code: WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC,
      computeEntryPoint: 'cs_mark_clipmap_frustum',
      layoutFamilyId: 0,
      label: `${name}.translucency-rc-mark`,
    });
    if (!reg.ok) return 0;
    translucencyRcMarkShader = reg.value;
    return translucencyRcMarkShader;
  };
  const getWaterGbufferUnpackShader = (isCompact: boolean): ShaderProgramId | 0 => {
    const key = `water-gbuf:${isCompact ? 'compact' : 'full'}`;
    const existing = secondaryPrepassShaders.get(key);
    if (existing !== undefined) return existing;
    const reg = assets.registerShaderProgram({
      code: WGSL_DYNAMIC_GI_UNPACK_WATER_GBUFFER,
      computeEntryPoint: isCompact ? 'cs_unpack_compact' : 'cs_unpack_full',
      layoutFamilyId: 0,
      label: `${name}.${key}`,
    });
    if (!reg.ok) return 0;
    secondaryPrepassShaders.set(key, reg.value);
    return reg.value;
  };
  const getSecondaryPrepassShader = (
    kind: 'slw' | 'front-layer',
    depthFormat: GPUTextureFormat,
    skinned = false,
  ): ShaderProgramId | 0 => {
    const key = `${kind}:${depthFormat}:${skinned ? 'sk' : 'rg'}`;
    const existing = secondaryPrepassShaders.get(key);
    if (existing !== undefined) return existing;
    const isFrontLayer = kind === 'front-layer';
    const reg = assets.registerShaderProgram({
      code: isFrontLayer
        ? skinned
          ? WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS_SKINNED
          : WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS
        : WGSL_DYNAMIC_GI_FRONT_LAYER_PREPASS,
      vertexEntryPoint: isFrontLayer ? 'vs_main' : 'vs_slw',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: isFrontLayer ? LAYOUT_FAMILY_SCENE_4BGL : LAYOUT_FAMILY_DEPTH_POSITION_ONLY,
      vertexBufferLayouts:
        isFrontLayer && skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorTargets: [
        { format: 'rgba16float', blendMode: 'none' },
        { format: 'r32float', blendMode: 'none' },
      ],
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: true,
        depthCompare: 'greater-equal',
      },
      cullMode: 'none',
      label: `${name}.${kind}.prepass${skinned ? '.skinned' : ''}`,
    });
    if (!reg.ok) return 0;
    secondaryPrepassShaders.set(key, reg.value);
    return reg.value;
  };
  const ensureCustomHitResources = (frame: KernelStandardPipelineFrame, maxHits: number): void => {
    const mats = frame.customHitEvalMaterials;
    if (
      state.mode === 'off' ||
      state.lightingMode === 'surface-cache' ||
      mats === undefined ||
      !hasCustomHitEvalMaterials(frame)
    ) {
      return;
    }
    if (customHitShaders === undefined) {
      const shRes = registerCustomHitShaders(assets, name);
      if (shRes.ok) customHitShaders = shRes.value;
    }
    if (customHitShaders !== undefined) {
      ensureCustomHitBuffers(assets, customHitBufs, mats, maxHits);
    }
  };
  let wlgBuf: BufferId | 0 = 0;
  const isHitLightingActive = (): boolean =>
    state.mode !== 'off' && state.lightingMode !== 'surface-cache';
  const getWlgBufferId = (): BufferId => (wlgBuf !== 0 ? wlgBuf : dummyReflBuf);
  const ensureWlgBuffer = (): void => {
    if (isHitLightingActive()) {
      if (wlgBuf === 0) {
        const r = assets.createBuffer({
          size: WLG_BUFFER_BYTES,
          usage: STORAGE_BUF_USAGE,
          label: `${name}.world-light-grid`,
        });
        if (r.ok) wlgBuf = r.value;
      }
    } else if (wlgBuf !== 0) {
      pendingReclaim = true;
    }
  };
  const translucencyVolMeta = {
    giIntensity: options.giIntensity ?? 1.0,
    gi0Handle: undefined as KernelGraphTextureHandle | undefined,
    gi1Handle: undefined as KernelGraphTextureHandle | undefined,
    hasVolumetricFogConsumer: undefined as (() => boolean) | undefined,
    zScale: () => getActiveTv().zScale,
  };

  const slots = Object.fromEntries(
    HISTORY_NAMES.map(([k]) => [k, undefined]),
  ) as DynamicGiHistorySlots;
  const scratch: ProbeScratchAtlas = createEmptyProbeScratchAtlas();
  let prevSceneColorProvider = options.prevSceneColorProvider;

  const viewRegistry = new DynamicGiViewStateRegistry();
  const lightingTracker: DynamicGiGlobalLightingTracker = viewRegistry.sceneLightingTracker;
  // Hold primary `rc` and `tv` unowned until the first real non-capture view acquires them so
  // single-camera ECS apps (`viewHistoryKey = 'camera:<id>'`) adopt the primary caches directly
  // instead of permanently orphaning `'default'` and leaking a second RC+TV pair.
  const fallbackView = createDynamicGiViewState(DEFAULT_DYNAMIC_GI_VIEW_KEY, lightingTracker, 0);
  fallbackView.rcState = rc;
  fallbackView.tvState = tv;
  let primaryCacheOwnerKey: string | undefined;
  let activeView: DynamicGiViewState = fallbackView;
  let viewFrameTick = 0;
  let pendingReclaim = false;
  let rcAtlasRequested = false;
  let lastPreparedFrame: KernelStandardPipelineFrame | undefined;
  let uboPreparedFrame: KernelStandardPipelineFrame | undefined;
  const getActiveRc = (): SparseRcResources => activeView.rcState ?? rc;
  const getActiveTv = (): TranslucencyVolumeResources => activeView.tvState ?? tv;
  const viewHistoryPrefix = (viewKey: string): string =>
    viewKey === DEFAULT_DYNAMIC_GI_VIEW_KEY ? name : `${name}.view.${viewKey}`;
  const isViewActive = (frame?: KernelStandardPipelineFrame): boolean =>
    state.mode !== 'off' && !shouldSkipDynamicGiForView(frame);
  const isReflActive = (frame?: KernelStandardPipelineFrame): boolean =>
    isViewActive(frame) && state.reflectionsEnabled;
  const isSpActive = (frame?: KernelStandardPipelineFrame): boolean =>
    state.mode === 'screen-probe' && !shouldSkipDynamicGiForView(frame);
  // ShouldRenderDynamicGiTranslucencyVolume: zero Translucency Volume passes, 3D VRAM, or
  // RC probe marking overhead when neither translucency, SLW water, nor Volumetric Fog is active.
  const shouldRunTranslucency = (frame: KernelStandardPipelineFrame): boolean =>
    isViewActive(frame) &&
    (frame.hasTransparent === true ||
      hasPassShaderDescriptor(
        frame.waterSlwDynamicGiPrepassShaderKey,
        frame.waterSlwDynamicGiPrepassShaderId,
      ) ||
      frame.waterUnderwater === true ||
      (frame.volumetricFogMaxDist ?? 0) > 0 ||
      translucencyVolMeta.hasVolumetricFogConsumer?.() === true);
  const invalidateViewHistory = (view: DynamicGiViewState): void => {
    const prefix = viewHistoryPrefix(view.viewKey);
    for (const [, tag] of HISTORY_NAMES) {
      historyPool.invalidate(dynamicGiViewHistoryKey(name, view.viewKey, tag));
    }
    invalidateTranslucencyVolumeHistory(historyPool, name, view.tvState ?? tv, prefix);
    const secPrefix = `${prefix}.`;
    for (const key of secondaryHistoryKeys) {
      if (key.startsWith(secPrefix) || view.viewKey === DEFAULT_DYNAMIC_GI_VIEW_KEY) {
        historyPool.invalidate(key);
      }
    }
  };
  const cleanupSecondaryView = (view: DynamicGiViewState): void => {
    const prefix = viewHistoryPrefix(view.viewKey);
    for (const [, tag] of HISTORY_NAMES) {
      historyPool.release(dynamicGiViewHistoryKey(name, view.viewKey, tag));
    }
    if (view.viewKey === primaryCacheOwnerKey) {
      // Hand primary RC/TV ownership cleanly back to the pool so the next view adopts them
      // with fresh history instead of leaking or destroying the primary handles prematurely.
      primaryCacheOwnerKey = undefined;
      resetSparseRcState(rc.state);
      tv.historyValid = false;
      if (tv.dedicatedRc !== undefined) {
        resetSparseRcState(tv.dedicatedRc.state);
      }
      historyPool.release(`${prefix}.tv-hist0`);
      historyPool.release(`${prefix}.tv-hist1`);
      view.rcState = undefined;
      view.tvState = undefined;
      if (activeView === view) activeView = fallbackView;
      return;
    }
    if (view.rcState !== undefined && view.rcState !== rc) {
      destroySparseRcResources(assets, view.rcState);
      view.rcState = undefined;
    }
    if (view.tvState !== undefined && view.tvState !== tv) {
      destroyTranslucencyVolumeResources(assets, historyPool, name, view.tvState, prefix);
      view.tvState = undefined;
    }
    if (activeView === view) activeView = fallbackView;
  };
  const invalidateReflectionHistory = (): void => {
    state.reflHistoryValid = false;
    for (const viewKey of viewRegistry.activeViewKeys()) {
      const v = viewRegistry.get(viewKey);
      if (v !== undefined) v.reflHistoryValid = false;
      for (const [, tag] of REFL_HISTORY_NAMES) {
        historyPool.invalidate(dynamicGiViewHistoryKey(name, viewKey, tag));
      }
    }
    for (const key of secondaryHistoryKeys) historyPool.invalidate(key);
  };
  const invalidateGatherHistory = (): void => {
    state.frameIndex = 0;
    state.historyValid = false;
    state.reflHistoryValid = false;
    for (const viewKey of viewRegistry.activeViewKeys()) {
      const v = viewRegistry.get(viewKey);
      if (v !== undefined) {
        v.hasPrevVp = false;
        v.frameIndex = 0;
        v.historyValid = false;
        v.reflHistoryValid = false;
        invalidateTranslucencyVolumeHistory(
          historyPool,
          name,
          v.tvState ?? tv,
          viewHistoryPrefix(viewKey),
        );
      }
      for (const [, tag] of HISTORY_NAMES) {
        historyPool.invalidate(dynamicGiViewHistoryKey(name, viewKey, tag));
      }
    }
    for (const key of secondaryHistoryKeys) historyPool.invalidate(key);
  };
  const releaseHistoryGroup = (group: readonly (readonly [HistoryKey, string])[]): void => {
    for (const [k, tag] of group) {
      slots[k] = undefined;
      for (const viewKey of viewRegistry.activeViewKeys()) {
        historyPool.release(dynamicGiViewHistoryKey(name, viewKey, tag));
      }
    }
  };
  const reclaimInactiveResources = (): void => {
    if (!isSpActive()) {
      destroyScreenProbeScratch(assets, scratch);
      releaseHistoryGroup(SP_HISTORY_NAMES);
    }
    if (!isReflActive()) {
      destroyReflectionScratch(assets, scratch);
      destroyDynamicGiReflTileBuffers(assets, reflTileBufs);
      destroyDynamicGiReflPbrHitBuffers(assets, reflPbrHitBufs);
      releaseHistoryGroup(REFL_HISTORY_NAMES);
      for (const key of secondaryHistoryKeys) historyPool.release(key);
      secondaryHistoryKeys.clear();
      state.reflHistoryValid = false;
    }
    if (!isHitLightingActive()) {
      destroyDynamicGiReflPbrHitBuffers(assets, reflPbrHitBufs);
    }
    if (!isHitLightingActive() && wlgBuf !== 0) {
      assets.destroyBuffer(wlgBuf as BufferId);
      wlgBuf = 0;
    }
  };
  const acquireHistoryGroup = (
    viewKey: string,
    group: readonly (readonly [HistoryKey, string])[],
    dims: Record<HistoryKey, readonly [number, number]>,
    initialValid: boolean,
  ): boolean => {
    let valid = initialValid;
    for (const [k, tag] of group) {
      const [width, height] = dims[k];
      const r = historyPool.acquire(dynamicGiViewHistoryKey(name, viewKey, tag), {
        width,
        height,
        format: k === 'prevSceneColor' ? hdrFormat : 'rgba16float',
        usage: STORAGE_TEX_USAGE,
      });
      slots[k] = r.ok ? r.value : undefined;
      if (slots[k]?.historyValid !== true) valid = false;
    }
    return valid;
  };
  const ensureViewCaches = (view: DynamicGiViewState): void => {
    if (
      view.rcState === undefined &&
      view.tvState === undefined &&
      primaryCacheOwnerKey === undefined
    ) {
      primaryCacheOwnerKey = view.viewKey;
      view.rcState = rc;
      view.tvState = tv;
    }
    if (view.rcState === undefined) {
      const secRc = createSparseRcResources(
        assets,
        `${name}.view.${view.viewKey}`,
        options.rcMaxProbes,
        state.rcTraceBudget,
        {
          sharedShaders: rc.shaders,
          sharedDummyMipTex: dummyReflWriteTex,
          probeResolution: state.rcProbeResolution,
          numMipmaps: opaqueRcNumMipmaps(),
        },
      );
      view.rcState = secRc.ok ? secRc.value : rc;
    }
    if (view.tvState === undefined) {
      const secTv = createTranslucencyVolumeResources(assets, `${name}.view.${view.viewKey}`, {
        gridPixelSize: state.tvGridPixelSize,
        spatialFilter: state.tvSpatialFilter,
        traceFromVolume: state.tvTraceFromVolume,
        tracingOctRes: state.tvTracingOctRes,
        tvRcGridRes: state.tvRcGridRes,
        tvRcProbeResolution: state.tvRcProbeResolution,
        tvRcTraceBudget: state.tvRcTraceBudget,
        sharedShaders: tv.shaders,
        shareRadianceCacheWithOpaque: false,
        sharedRcShaders: rc.shaders,
      });
      view.tvState = secTv.ok ? secTv.value : tv;
    }
    if (rcAtlasRequested) {
      view.tvState.rcAtlasRequested = true;
    }
  };
  const uboF32 = new Float32Array(DYNAMIC_GI_UNIFORM_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const matScratch = [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    new Float32Array(16),
  ] as const;

  function ensureReflectionFrameResources(
    viewKey: string,
    view: DynamicGiViewState,
    rw: number,
    rh: number,
    maxReflRays: number,
    reflActive: boolean,
    dims: Record<HistoryKey, readonly [number, number]>,
    giValid: boolean,
  ): void {
    if (reflActive) {
      ensureReflectionScratch(assets, name, scratch, rw, rh, state.reflectionsDownsampleFactor);
      ensureDynamicGiReflTileBuffers(assets, name, reflTileBufs, rw, rh);
      if (state.lightingMode !== 'surface-cache') {
        ensureDynamicGiReflPbrHitBuffers(assets, name, reflPbrHitBufs, maxReflRays);
      } else if (reflPbrHitBufs.queue !== 0) {
        pendingReclaim = true;
      }
      const reflValid = acquireHistoryGroup(viewKey, REFL_HISTORY_NAMES, dims, giValid);
      view.reflHistoryValid = reflValid;
      state.reflHistoryValid = reflValid;
      return;
    }
    for (const [k] of REFL_HISTORY_NAMES) slots[k] = undefined;
    view.reflHistoryValid = false;
    state.reflHistoryValid = false;
    if (
      scratch.bufs.reflHwrtRays !== 0 ||
      reflTileBufs.activeTiles !== 0 ||
      historyPool.peek(dynamicGiViewHistoryKey(name, viewKey, 'refl-history')) !== undefined
    ) {
      pendingReclaim = true;
    }
  }

  function ensureFrameResources(frame: KernelStandardPipelineFrame): void {
    if (frame === lastPreparedFrame || shouldSkipDynamicGiForView(frame)) return;
    lastPreparedFrame = frame;
    const viewKey = resolveDynamicGiViewKey(frame);
    const view = viewRegistry.acquire(viewKey, viewFrameTick);
    activeView = view;
    ensureViewCaches(view);
    if (checkDynamicGiViewTemporalContinuity(view, frame) !== undefined) {
      invalidateViewHistory(view);
    }
    const viewRc = getActiveRc();
    const viewTv = getActiveTv();
    ensureSparseRcProbeResolution(
      assets,
      name,
      viewRc,
      state.rcProbeResolution,
      opaqueRcNumMipmaps(),
    );
    ensureSparseRcFarFieldBuffer(assets, name, viewRc, state.farFieldEnabled);
    beginSparseRcFrame(viewRc.state);
    const { rw, rh } = resolveRenderDims(frame);
    const hw = Math.max(1, (rw + 1) >>> 1);
    const hh = Math.max(1, (rh + 1) >>> 1);
    const hzbW = Math.max(32, hw);
    const hzbH = Math.max(32, hh);
    const aoW = state.shortRangeAoDownsampleFactor === 1 ? rw : hw;
    const aoH = state.shortRangeAoDownsampleFactor === 1 ? rh : hh;
    const spDs = state.spDownsampleFactor;
    const octRes = state.spTracingOctahedronResolution;
    const irrFormat: 0 | 1 = spDs <= 16 ? 0 : 1;
    const gridW = Math.max(1, Math.ceil(rw / spDs));
    const gridH = Math.max(1, Math.ceil(rh / spDs));
    const spActive = isSpActive(frame);
    const reflActive = isReflActive(frame);

    ensureHzbScratch(assets, name, scratch, hzbW, hzbH);
    ensureShortAoScratch(assets, name, scratch, aoW, aoH);
    ensureWlgBuffer();
    ensureTranslucencyVolumeResources(
      assets,
      historyPool,
      name,
      viewTv,
      rw,
      rh,
      shouldRunTranslucency(frame),
      view.hasPrevVp && view.frameIndex >= 1,
      {
        gridPixelSize: state.tvGridPixelSize,
        spatialFilter: state.tvSpatialFilter,
        traceFromVolume: state.tvTraceFromVolume,
        tracingOctRes: state.tvTracingOctRes,
        shareRadianceCacheWithOpaque: state.mode === 'irradiance-field',
        tvRcGridRes: state.tvRcGridRes,
        tvRcProbeResolution: state.tvRcProbeResolution,
        tvRcTraceBudget: state.tvRcTraceBudget,
        historyKeyPrefix: viewHistoryPrefix(viewKey),
      },
    );
    if (viewTv.dedicatedRc !== undefined) {
      beginSparseRcFrame(viewTv.dedicatedRc.state);
    }
    const { maxReflRays } = computeReflTraceExtent(rw, rh, state.reflectionsDownsampleFactor);
    ensureCustomHitResources(frame, Math.max(maxReflRays, gridW * gridH * 96));
    state.probeGridW = gridW;
    state.probeGridH = gridH;
    if (spActive) {
      ensureScreenProbeScratch(assets, name, scratch, gridW, gridH, octRes, irrFormat);
      state.probeAtlasH = scratch.atlasH;
      state.maxAdaptiveProbes = scratch.maxAdaptive;
      state.maxSpHwrtRays = scratch.maxHwrtRays;
    } else {
      state.probeAtlasH = gridH;
      state.maxAdaptiveProbes = 0;
      state.maxSpHwrtRays = reflActive ? maxReflRays : 0;
      if (scratch.spOct !== 0 || historyPool.peek(`${name}.sp-oct-hist`) !== undefined) {
        pendingReclaim = true;
      }
    }

    const dims: Record<HistoryKey, readonly [number, number]> = {
      gi: [rw, rh],
      giGeom: [rw, rh],
      backfaceGi: [rw, rh],
      roughSpec: [rw, rh],
      refl: [rw, rh],
      reflMeta: [rw, rh],
      prevSceneColor: [rw, rh],
      spOctHist: [gridW * octRes, Math.max(1, scratch.atlasH) * octRes],
      spHdr0: [gridW, gridH],
      shortAo: [rw, rh],
    };
    let giValid = acquireHistoryGroup(
      viewKey,
      BASE_GI_HISTORY_NAMES,
      dims,
      view.hasPrevVp && view.frameIndex >= 3,
    );
    const taaPrevTex = prevSceneColorProvider?.(frame);
    if (taaPrevTex !== undefined && slots.prevSceneColor !== undefined) {
      slots.prevSceneColor = { ...slots.prevSceneColor, read: taaPrevTex };
    }
    if (spActive) {
      giValid = acquireHistoryGroup(viewKey, SP_HISTORY_NAMES, dims, giValid);
    } else {
      for (const [k] of SP_HISTORY_NAMES) slots[k] = undefined;
    }
    view.historyValid = giValid;
    state.historyValid = giValid;
    state.frameIndex = view.frameIndex;

    ensureReflectionFrameResources(viewKey, view, rw, rh, maxReflRays, reflActive, dims, giValid);
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.projected-decals', 'kernel.capsule-shadow', 'kernel.pcss-contact'],
    before: [
      'kernel.subsurface-scatter',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    install(builder, targets) {
      const handlesRes = importDynamicGiHandles(
        builder,
        targets,
        name,
        hdrFormat,
        ensureFrameResources,
        slots,
        scratch,
        rc,
        getActiveRc,
        scDirect,
        ensureScAtlas,
        dummyVelocityTex,
        dummyReflReadTex,
        dummyReflWriteTex,
        dummyR8Tex,
        dummyReflBuf,
        tv,
        getActiveTv,
        getWlgBufferId,
        customHitBufs,
        reflTileBufs,
        reflPbrHitBufs,
      );
      if (!handlesRes.ok) return handlesRes;
      const h = handlesRes.value;
      if (h === undefined) return ok(undefined);
      translucencyVolMeta.gi0Handle = h.tv.gi0;
      translucencyVolMeta.gi1Handle = h.tv.gi1;
      // Publish a per-graph meta view so switching between cached render graphs (e.g. viewport
      // output topology buckets 'lit' / 'overview' / 'lighting-only') never overwrites another
      // graph's 3D texture handles with stale handle indices from a different graph.
      const graphTranslucencyVolMeta = {
        get giIntensity() {
          return translucencyVolMeta.giIntensity;
        },
        gi0Handle: h.tv.gi0,
        gi1Handle: h.tv.gi1,
        get hasVolumetricFogConsumer() {
          return translucencyVolMeta.hasVolumetricFogConsumer;
        },
        set hasVolumetricFogConsumer(fn: (() => boolean) | undefined) {
          translucencyVolMeta.hasVolumetricFogConsumer = fn;
        },
        zScale: translucencyVolMeta.zScale,
      };

      const atmoIblCube = targets.extras?.['atmo-ibl-cube'];
      const lightFunctionAtlas = targets.extras?.['light-function-atlas'];
      let cloudShadowMap: KernelGraphTextureHandle | undefined =
        targets.extras?.['kernel.cloud.shadow-map'] ??
        targets.extras?.['kernel.atmosphere-sky.cloud-shadow'];
      if (cloudShadowMap === undefined) {
        const csImp = builder.importTexture(
          `${name}.cloud-shadow-map`,
          { format: 'rgba16float' },
          (frame) => frame.cloudShadow?.texture ?? frame.defaultWhiteTexture,
        );
        if (!csImp.ok) return csImp;
        cloudShadowMap = csImp.value;
      }
      let uboOffset = 0;
      let uboLength = 0;
      const getDynamicGiUbo = () => ({ offset: uboOffset, length: uboLength });
      const tvPassCtx: TranslucencyVolumePassContext = {
        name,
        tv,
        getActiveTv,
        h: h.tv,
        rc,
        getActiveRc,
        rcHandles: h.rc,
        dedicatedRc: tv.dedicatedRc,
        getActiveDedicatedRc: () => getActiveTv().dedicatedRc,
        dedicatedRcHandles: h.tvDedicatedRc,
        isSharingOpaqueRc: () => state.mode === 'irradiance-field',
        gbufNormal: h.gbufNormal,
        getCustomHitBufs: () => ({
          ctrl: customHitBufs.dummyCtrl as BufferId,
          hits: customHitBufs.dummyHits as BufferId,
        }),
        depthView: h.depthView,
        hzb: h.hzb,
        linearSampler: shaders.linearSampler,
        repeatSampler: shaders.repeatSampler,
        atmoIblCube,
        lightFunctionAtlas,
        cloudShadowMap,
        scDoneDep: h.scDirect.updateCtx,
        wlgDep: h.wlgBuf,
        getWlgBufferId,
        bindLightMods,
        getDynamicGiUbo,
        isActive: shouldRunTranslucency,
        isSpatialFilterEnabled: () => state.tvSpatialFilter,
        isTraceFromVolumeEnabled: () => state.tvTraceFromVolume,
      };
      const ctx: PassCtx = {
        name,
        h,
        shaders,
        reflTileShaders,
        reflTileBufs,
        reflPbrHitShaders,
        reflPbrHitBufs,
        getActiveRc,
        scratch,
        state,
        dummyReflBuf,
        tvPassCtx,
        getWlgBufferId,
        customHitBufs,
        getCustomHitShaders: () => customHitShaders,
        atmoIblCube,
        lightFunctionAtlas,
        cloudShadowMap,
        bindLightMods,
        isViewActive,
        isSpActive,
        isReflActive,
        shouldRunTranslucency,
        getUbo: getDynamicGiUbo,
      };

      if (builder.addSurfaceCachePreparePass !== undefined) {
        const pSc = builder.addSurfaceCachePreparePass(`${name}.surface-cache-prepare`, {
          when: (frame) => isViewActive(frame) && shaders.cardCapture !== 0,
          getParams: (frame) => {
            const viewKey = resolveDynamicGiViewKey(frame);
            const view = viewRegistry.acquire(viewKey, viewFrameTick);
            const baseQueues = frame.customCardCaptureQueues;
            const customMats = frame.customHitEvalMaterials;
            const mergedQueues: { readonly queue: number; readonly shaderId: ShaderProgramId }[] =
              [];
            if (baseQueues !== undefined) {
              for (let i = 0; i < baseQueues.length; i++) {
                const entry = baseQueues[i];
                if (entry === undefined) continue;
                const resolved = resolveShaderForPass(frame, {
                  shaderKey: entry.shaderKey,
                  shaderId: entry.shaderId,
                });
                if (resolved.shaderId !== undefined) {
                  mergedQueues.push({ queue: entry.queue, shaderId: resolved.shaderId });
                }
              }
            }
            if (customMats !== undefined && customMats.length > 0) {
              for (let i = 0; i < customMats.length; i++) {
                const entry = customMats[i];
                if (entry === undefined) continue;
                const wpoResolved = resolveShaderForPass(frame, {
                  needed: hasPassShaderDescriptor(
                    entry.wpoDeformShaderKey,
                    entry.wpoDeformShaderId,
                  ),
                  shaderKey: entry.wpoDeformShaderKey,
                  shaderId: entry.wpoDeformShaderId,
                });
                if (wpoResolved.shaderId !== undefined) {
                  mergedQueues.push({
                    queue: (0x80000000 | (entry.materialId & 0x7fffffff)) >>> 0,
                    shaderId: wpoResolved.shaderId,
                  });
                }
              }
            }
            const cachedPreExposure = updateCachedPreExposure(
              view,
              state,
              frame.preExposure,
              state.cachedLightingPreExposureEv,
            );
            const extraCams = viewRegistry.collectExtraCameraOrigins(viewKey);
            appendDynamicGiRtCullTags(mergedQueues, state, extraCams);
            return {
              atlasSize: state.surfaceCacheAtlasSize,
              defaultCardShaderId: shaders.cardCapture,
              cameraPos: frame.camera.position,
              cachedPreExposure,
              maxCapturesPerFrame: state.surfaceCacheMaxCapturesPerFrame,
              customQueues: mergedQueues,
            };
          },
        });
        if (!pSc.ok) return pSc;
      }

      const p1 = addHzbAndShortAoPasses(builder, ctx, (frame, res) => {
        ensureFrameResources(frame);
        const view = activeView;
        const viewRc = getActiveRc();
        const viewTv = getActiveTv();
        if (isReflActive(frame) && scratch.bufs.reflCtrl !== 0) {
          assets.writeBuffer(scratch.bufs.reflCtrl as BufferId, 0, ZERO_U32_4);
        }
        translucencyVolMeta.giIntensity = isViewActive(frame) ? state.giIntensity : 0;
        const tvSharesOpaque = state.mode === 'irradiance-field';
        packAndUploadTranslucencyVolumeUniforms(
          assets,
          viewTv,
          frame,
          view.prevUnjitteredVp,
          view.frameIndex,
          shouldRunTranslucency(frame),
          tvSharesOpaque,
          {
            maxDistance: state.maxDistance,
            tracingOctRes: state.tvTracingOctRes,
            traceFromVolume: state.tvTraceFromVolume,
          },
        );
        const lightingSnap = lightingTracker.prepareFrame(
          frame,
          state.skyColor,
          state.skyIntensity,
          state.scFrameIndex,
          viewRc.state.rcFrameNumber,
        );
        packDynamicGiUniforms(
          frame,
          state,
          view,
          matScratch,
          lightingSnap,
          h.deferredGbuf?.layout,
          uboF32,
        );
        const localJumpActive =
          lightingSnap.localRadSweepScFrame >= lightingSnap.localChangeScFrame &&
          lightingSnap.localRadSweepScFrame > 0;
        packAndUploadSparseRcUniforms(
          assets,
          viewRc,
          frame.camera.position,
          isViewActive(frame),
          lightingSnap.rcLightingEpoch,
          lightingSnap.localChangeRcFrame,
          lightingSnap.localDirtySphere,
          localJumpActive,
          view.cachedPreExposure,
          { traceBudget: state.rcTraceBudget, farFieldEnabled: state.farFieldEnabled },
        );
        packAndUploadTranslucencyVolumeRcUniforms(
          assets,
          viewTv,
          frame.camera.position,
          shouldRunTranslucency(frame),
          lightingSnap.rcLightingEpoch,
          lightingSnap.localChangeRcFrame,
          lightingSnap.localDirtySphere,
          localJumpActive,
          view.cachedPreExposure,
        );
        const slice = res.writeUniform(uboBytes);
        uboOffset = slice.offset;
        uboLength = slice.length;
        uboPreparedFrame = frame;
      });
      if (!p1.ok) return p1;

      const pPlace = addScreenProbePlacementPasses(builder, ctx);
      if (!pPlace.ok) return pPlace;

      const pScDir = addScDirectLightingGraphPasses(builder, {
        name,
        sc: scDirect,
        h: h.scDirect,
        linearSampler: shaders.linearSampler,
        repeatSampler: shaders.repeatSampler,
        atmoIblCube,
        lightFunctionAtlas,
        cloudShadowMap,
        bindLightMods,
        getDynamicGiUbo: ctx.getUbo,
        isActive: (f) => isViewActive(f) && shaders.cardCapture !== 0,
        isRadiosityActive: (f) =>
          isViewActive(f) && shaders.cardCapture !== 0 && state.radiosityEnabled,
        getFrameIndex: () => state.scFrameIndex,
        getSolarTransmittance: () => lightingTracker.getLastSnapshot().solar.transmittance,
        getSunLightIndex: () => lightingTracker.getLastSnapshot().solar.sunLightIndex,
        getGlobalLightingEpoch: () => lightingTracker.getLastSnapshot().globalLightingEpoch,
        getLocalChangeScFrame: () => lightingTracker.getLastSnapshot().localChangeScFrame,
        getLocalRadSweepScFrame: () => lightingTracker.getLastSnapshot().localRadSweepScFrame,
        getLocalDirtySphere: () => lightingTracker.getLastSnapshot().localDirtySphere,
        getCachedPreExposure: () => activeView.cachedPreExposure,
        getDirectUpdateFactor: () => state.directLightingUpdateFactor,
        getRadiosityUpdateFactor: () => state.radiosityUpdateFactor,
        getRadiosityConfig: () => ({
          probeSpacing: state.radiosityProbeSpacing,
          hemisphereProbeResolution: state.radiosityHemisphereProbeResolution,
        }),
        getExtraViewFrustums: (frame) =>
          viewRegistry.collectExtraViewFrustums(resolveDynamicGiViewKey(frame)),
        getFarFieldParams: () => [
          state.farFieldEnabled ? 1.0 : 0.0,
          Math.max(state.maxDistance, state.farFieldMaxTraceDistance),
          Math.max(0.0, state.farFieldBias),
          Math.max(32.0, state.maxDistance),
        ],
        ensureAtlas: ensureScAtlas,
      });
      if (!pScDir.ok) return pScDir;

      // WorldLightGrid two-pass GPU injection (8 clipmaps x 16^3 cells, 4x4x4 workgroups).
      // Only runs when Hit Lighting is active; zero GPU/memory cost in surface-cache mode.
      let wlgBg: BindingSetId | 0 = 0;
      const pWlg = builder.addComputePass(`${name}.world-light-grid-inject`, {
        when: (frame) => isViewActive(frame) && state.lightingMode !== 'surface-cache',
        bufferWrites: [h.wlgBuf],
        prepare(_frame, res) {
          const u = ctx.getUbo();
          const bg = res.beginBindingSet();
          bg.bindUniformSlice(0, u.offset, u.length);
          res.bindSceneLights(bg, 1);
          bg.bindBuffer(2, getWlgBufferId(), 0);
          wlgBg = bg.finish();
        },
        encode(pass) {
          if (wlgBg !== 0 && wlgBuf !== 0) {
            pass.dispatch(shaders.wlgInject, wlgBg, 0, 0, 4, 4, 32);
          }
        },
      });
      if (!pWlg.ok) return pWlg;

      const rcCustomCtx = makeCustomHitPassCtx(
        ctx,
        `${name}.rc`,
        'rc',
        (f) =>
          isViewActive(f) && state.lightingMode === 'hit-lighting' && hasCustomHitEvalMaterials(f),
        { tex: h.rc.rawRad },
      );
      const pRc = addSparseRcGraphPasses(builder, {
        name,
        rc,
        getActiveRc,
        h: h.rc,
        depthView: h.depthView,
        gbufNormal: h.gbufNormal,
        linearSampler: shaders.linearSampler,
        repeatSampler: shaders.repeatSampler,
        atmoIblCube,
        lightFunctionAtlas,
        cloudShadowMap,
        bindLightMods,
        scDoneDep: h.scDirect.updateCtx,
        wlgDep: h.wlgBuf,
        getWlgBufferId,
        getDynamicGiUbo: ctx.getUbo,
        getProbeGrid: () => ({
          w: state.probeGridW,
          h: state.probeGridH,
          atlasH: state.probeAtlasH,
        }),
        screenProbeHandles: {
          hdr0: h.spBufs.spProbeHdr0,
          hdr1: h.spBufs.spProbeHdr1,
          ctrl: h.spBufs.spCtrl,
        },
        getScreenProbeBuffers: () => ({
          hdr0: (scratch.bufs.spProbeHdr0 || dummyReflBuf) as BufferId,
          hdr1: (scratch.bufs.spProbeHdr1 || dummyReflBuf) as BufferId,
          ctrl: (scratch.bufs.spCtrl || dummyReflBuf) as BufferId,
        }),
        probeIndirectArgs: {
          buf: h.spBufs.spIndirectArgs,
          getId: () => (isSpActive() ? (scratch.bufs.spIndirectArgs as BufferId) : 0),
          byteOffset: SP_INDIRECT_OFFSET_PROBE_1D,
        },
        isFarFieldEnabled: () => state.farFieldEnabled,
        isActive: (f) => isViewActive(f),
        markTranslucencyPass: (b, indirCurr) => {
          const tvMark = addTranslucencyVolumeMarkRcPass(b, tvPassCtx, indirCurr);
          if (!tvMark.ok) return tvMark;
          return addDynamicGiTranslucencyRcMarkPass(b, {
            name,
            isActive: (f) => shouldRunTranslucency(f) && f.hasTransparent === true,
            getUbo: ctx.getUbo,
            getMarkShader: getTranslucencyRcMarkShader,
            handles: {
              hzb: h.hzb,
              rcUbo: h.rc.ubo,
              rcIndirCurr: indirCurr,
            },
            getBuffers: () => {
              const activeRc = getActiveRc();
              return {
                rcUbo: activeRc.buffers.ubo,
                rcIndirCurr: getSparseRcCurrIndirId(activeRc),
              };
            },
          });
        },
        getCustomHitBufs: () => ({
          ctrl: (state.lightingMode === 'hit-lighting' && customHitBufs.ctrl
            ? customHitBufs.ctrl
            : customHitBufs.dummyCtrl) as BufferId,
          hits: (state.lightingMode === 'hit-lighting' && customHitBufs.hits
            ? customHitBufs.hits
            : customHitBufs.dummyHits) as BufferId,
        }),
        customHit: rcCustomCtx,
      });
      if (!pRc.ok) return pRc;

      const pTr = addScreenProbeTracePasses(builder, ctx);
      if (!pTr.ok) return pTr;

      const pInt = addScreenProbeFilterAndIntegratePasses(builder, ctx);
      if (!pInt.ok) return pInt;

      const pEnd = addReflAndCompositePasses(
        builder,
        ctx,
        (frame) => {
          if (shouldSkipDynamicGiForView(frame)) return;
          const view = activeView;
          view.pendingPrevVp.set(frame.camera.unjitteredViewProj ?? frame.camera.viewProj);
          view.pendingPrevCamPos[0] = frame.camera.position[0];
          view.pendingPrevCamPos[1] = frame.camera.position[1];
          view.pendingPrevCamPos[2] = frame.camera.position[2];
          view.pendingRcFinish = state.mode !== 'off';
          view.hasPendingFrame = true;
        },
        (frame, res) => {
          if (uboPreparedFrame === frame) return;
          packDynamicGiUniforms(
            frame,
            state,
            activeView,
            matScratch,
            lightingTracker.getLastSnapshot(),
            h.deferredGbuf?.layout,
            uboF32,
          );
          const slice = res.writeUniform(uboBytes);
          uboOffset = slice.offset;
          uboLength = slice.length;
          uboPreparedFrame = frame;
        },
      );
      if (!pEnd.ok) return pEnd;

      const pFb = addScFeedbackCompactionPasses(builder, {
        name,
        sc: scDirect,
        h: h.scDirect,
        reflRawDep: h.reflRaw,
        isActive: (f) => isReflActive(f) && shaders.cardCapture !== 0,
      });
      if (!pFb.ok) return pFb;

      targets.setExtra?.('dynamicGiDirectScene', h.srcColor);
      targets.setExtra?.('dynamicGiHzb', h.hist.shortAo.write);
      targets.setExtra?.('dynamicGiHzbRaw', h.hzb);
      targets.setExtra?.('dynamicGiTranslucencyGi', h.tv.atlas2d);
      targets.setExtraMeta?.('dynamicGiTranslucencyVolumeMeta', graphTranslucencyVolMeta);
      targets.setExtraMeta?.('dynamicGiSurfaceCacheEnabled', true);
      targets.setExtraMeta?.('dynamicGiReflectionsActive', () => isReflActive());
      targets.setExtraMeta?.('dynamicGiMaxReflectionRoughness', () => state.maxReflectionRoughness);
      targets.setExtraMeta?.('dynamicGiSpDownsampleFactor', () => state.spDownsampleFactor);
      const installTranslucencyRcRefl: DynamicGiTranslucencyRcReflInstaller = (b) => {
        rcAtlasRequested = true;
        tv.rcAtlasRequested = true;
        for (const viewKey of viewRegistry.activeViewKeys()) {
          const vTv = viewRegistry.get(viewKey)?.tvState;
          if (vTv !== undefined) vTv.rcAtlasRequested = true;
        }
        return addDynamicGiTranslucencyRcReflPass(b, {
          name,
          isActive: shouldRunTranslucency,
          getUbo: ctx.getUbo,
          getShader: getTranslucencyRcReflShader,
          linearSampler: shaders.linearSampler,
          getRcAtlasTexture: (f) => {
            if (!rcAtlasRequested) {
              rcAtlasRequested = true;
              lastPreparedFrame = undefined;
            }
            tv.rcAtlasRequested = true;
            ensureFrameResources(f);
            const activeTv = getActiveTv();
            if (!activeTv.rcAtlasRequested) {
              activeTv.rcAtlasRequested = true;
              lastPreparedFrame = undefined;
              ensureFrameResources(f);
            }
            return (activeTv.rcAtlas2d !== 0 ? activeTv.rcAtlas2d : activeTv.dummy2d) as TextureId;
          },
          getRcAtlasExtent: () => {
            const activeTv = getActiveTv();
            return [activeTv.rcAtlasW, activeTv.rcAtlasH];
          },
          handles: {
            translucencyGi: h.tv.atlas2d,
            rcFinalRad: h.rc.finalRad,
            rcOcc: h.rc.occ,
            rcUbo: h.rc.ubo,
            rcIndir: h.rc.indirCurr,
            rcMeta: h.rc.meta,
          },
          getBuffers: () => {
            const activeRc = getActiveRc();
            return {
              rcUbo: activeRc.buffers.ubo,
              rcIndir: getSparseRcCurrIndirId(activeRc),
              rcMeta: activeRc.buffers.meta,
            };
          },
        });
      };
      targets.setExtraMeta?.('dynamicGiTranslucencyRcReflInstaller', installTranslucencyRcRefl);
      const secSizeDescs = resolveDynamicGiSizeDescs(targets);
      const isSecondaryReflActive = (
        kind: 'slw' | 'front-layer',
        f?: KernelStandardPipelineFrame,
      ) =>
        isReflActive(f) &&
        state.secondaryReflectionsAllowed &&
        (kind !== 'front-layer' ||
          (state.frontLayerReflectionsAllowed &&
            state.reflFrontLayerEnable &&
            (f === undefined || shouldRenderStandardTransparentPass(f))));
      const installSecondaryRefl: DynamicGiSecondaryReflInstaller = (
        b,
        kind,
        mainDepth,
        queueRange,
        renderScale,
        waterGbuffer,
      ) =>
        addDynamicGiSecondaryReflPasses(
          b,
          {
            name,
            assets,
            isReflActive: (f) => isSecondaryReflActive(kind, f),
            isFarFieldEnabled: () => state.farFieldEnabled,
            fullSizeDesc: secSizeDescs.fullSizeDesc,
            halfSizeDesc: secSizeDescs.halfSizeDesc,
            getUbo: ctx.getUbo,
            getUboBytes: () => uboBytes,
            getDownsampleFactor: () => state.reflectionsDownsampleFactor,
            getRenderDims: resolveRenderDims,
            tiles: {
              shaders: reflTileShaders,
              bufs: reflTileBufs,
              graphBufs: h.reflTiles,
            },
            pbrHit: {
              isHitLightingActive: () => state.lightingMode !== 'surface-cache',
              shaders: reflPbrHitShaders,
              bufs: reflPbrHitBufs,
              graphBufs: h.reflPbrHit,
            },
            getHalfGroups: halfGroups,
            getFullGroups: (frame) => {
              const { rw, rh } = resolveRenderDims(frame);
              return [Math.ceil(rw / 8), Math.ceil(rh / 8)];
            },
            shaders: {
              reflTrace: shaders.reflTrace,
              reflTraceSecondary: getSecondaryReflTraceShader() as ShaderProgramId,
              spSetupIndirect: shaders.spSetupIndirect,
              reflTraceHwrt: shaders.reflTraceHwrt,
              reflResolve: shaders.reflResolve,
              reflDenoise: shaders.reflDenoise,
              reflSpatial: shaders.reflSpatial,
              clearReflCtrl: getClearReflCtrlShader() as ShaderProgramId,
              linearSampler: shaders.linearSampler,
              repeatSampler: shaders.repeatSampler,
            },
            handles: {
              hzb: h.hzb,
              srcColor: h.srcColor,
              prevSceneColor: h.hist.prevSceneColor.read,
              gbufDiffuse: h.gbufDiffuse,
              giRead: h.hist.gi.read,
              giGeomRead: h.hist.giGeom.read,
              sceneVelocity: h.sceneVelocity,
              dummyReflRead: h.dummyReflRead,
              opaqueGbufNormal: h.gbufNormal,
              opaqueDepthView: h.depthView,
              rcFinalIrr: h.rc.finalIrr,
              rcFinalRad: h.rc.finalRad,
              rcOcc: h.rc.occ,
              rcUbo: h.rc.ubo,
              rcIndir: h.rc.indirCurr,
              rcMeta: h.rc.meta,
              scUpdateCtx: h.scDirect.updateCtx,
              wlgBuf: h.wlgBuf,
              reflCtrl: h.spBufs.reflCtrl,
              reflHwrtRays: h.spBufs.reflHwrtRays,
              reflIndirectArgs: h.spBufs.reflIndirectArgs,
              atmoIblCube,
              lightFunctionAtlas,
              cloudShadowMap,
            },
            acquireHistory: (key, frame) => {
              if (!isSecondaryReflActive(kind, frame)) return undefined;
              const { rw, rh } = resolveRenderDims(frame);
              const scopedKey = dynamicGiViewHistoryKey(name, activeView.viewKey, key);
              secondaryHistoryKeys.add(scopedKey);
              const r = historyPool.acquire(scopedKey, {
                width: rw,
                height: rh,
                format: 'rgba16float',
                usage: STORAGE_TEX_USAGE,
              });
              return r.ok ? r.value : undefined;
            },
            getDummyReflTextures: () => ({
              read: dummyReflReadTex,
              write: dummyReflWriteTex,
            }),
            getBuffers: () => {
              const activeRc = getActiveRc();
              return {
                rcUbo: activeRc.buffers.ubo,
                rcIndir: getSparseRcCurrIndirId(activeRc),
                rcMeta: activeRc.buffers.meta,
                wlg: getWlgBufferId(),
                reflCtrl: (scratch.bufs.reflCtrl || dummyReflBuf) as BufferId,
                reflHwrtRays: (scratch.bufs.reflHwrtRays || dummyReflBuf) as BufferId,
                reflIndirectArgs: (scratch.bufs.reflIndirectArgs || dummyReflBuf) as BufferId,
                dummyCustomCtrl: customHitBufs.dummyCtrl as BufferId,
                dummyCustomHits: customHitBufs.dummyHits as BufferId,
              };
            },
            customHit: {
              isEnabled: () => state.lightingMode !== 'surface-cache',
              getShaders: () => customHitShaders,
              bufs: customHitBufs,
              graphBufs: h.customHit,
            },
            bindLightMods,
            getPrepassShader: getSecondaryPrepassShader,
            getWaterGbufferUnpackShader,
          },
          kind,
          mainDepth,
          queueRange,
          renderScale,
          waterGbuffer,
        );
      targets.setExtraMeta?.('dynamicGiSecondaryReflInstaller', installSecondaryRefl);
      targets.setExtra?.('dynamicGiGiHistory', h.hist.gi.write);
      targets.setExtra?.('dynamicGiBackfaceGi', h.hist.backfaceGi.write);
      targets.setExtra?.('dynamicGiGiGeom', h.hist.giGeom.write);
      targets.setExtra?.('dynamicGiReflHistory', h.reflFilt);
      targets.setExtra?.('dynamicGiRoughSpec', h.hist.roughSpec.write);
      targets.setExtra?.('dynamicGiSpOct', h.hist.spOctHist.write);
      targets.setExtra?.('dynamicGiRcSh', h.rc.finalIrr);
      targets.setExtra?.('dynamicGiRcOct', h.rc.finalRad);
      targets.setExtra?.('dynamicGiRcOcc', h.rc.occ);
      targets.setExtraBuffer?.('dynamicGiRcParams', h.rc.ubo, () => getActiveRc().buffers.ubo);
      targets.setExtraBuffer?.('dynamicGiRcIndir', h.rc.indirCurr, () =>
        getSparseRcCurrIndirId(getActiveRc()),
      );
      targets.setExtraBuffer?.('dynamicGiRcMeta', h.rc.meta, () => getActiveRc().buffers.meta);
      targets.setCurrentColor?.(h.outColor);
      return ok(undefined);
    },
    onFrameSubmitted(): void {
      lastPreparedFrame = undefined;
      uboPreparedFrame = undefined;
      if (!commitDynamicGiViewStateSubmitted(activeView)) return;
      viewFrameTick += 1;
      state.frameIndex = activeView.frameIndex;
      state.scFrameIndex += 1;
      lightingTracker.commitSubmitted();
      viewRegistry.evictUnused(viewFrameTick, 8, cleanupSecondaryView);
      if (pendingReclaim) {
        reclaimInactiveResources();
        pendingReclaim = false;
      }
    },
    onFrameDiscarded(): void {
      lastPreparedFrame = undefined;
      uboPreparedFrame = undefined;
      discardDynamicGiViewStatePrepared(activeView);
      lightingTracker.discardPrepared();
    },
    getOpaqueIndirectOwnership(): { readonly diffuse: boolean; readonly specular: boolean } {
      //when DynamicGi GI is active, DynamicGi owns opaque
      // indirect lighting and BasePass/Deferred never leaks unoccluded outdoor SkyLight specular
      // into shadowed interiors even when dedicated DynamicGi Reflections are disabled.
      const active = state.giEnabled && state.mode !== 'off';
      return { diffuse: active, specular: active };
    },
  };

  const resetDynamicGiHistory = (): void => {
    lastPreparedFrame = undefined;
    uboPreparedFrame = undefined;
    state.frameIndex = 0;
    state.historyValid = false;
    state.reflHistoryValid = false;
    viewRegistry.resetAll((view) => {
      const prefix = viewHistoryPrefix(view.viewKey);
      for (const [, tag] of HISTORY_NAMES) {
        historyPool.invalidate(dynamicGiViewHistoryKey(name, view.viewKey, tag));
      }
      invalidateTranslucencyVolumeHistory(historyPool, name, view.tvState ?? tv, prefix);
    });
    for (const key of secondaryHistoryKeys) historyPool.invalidate(key);
  };

  return ok({
    feature,
    setParams(params: DynamicGiRuntimeParams): void {
      lastPreparedFrame = undefined;
      uboPreparedFrame = undefined;
      const prevMode = state.mode;
      const prevRefl = state.reflectionsEnabled;
      const prevLighting = state.lightingMode;
      const prevReflDs = state.reflectionsDownsampleFactor;
      const prevSpDs = state.spDownsampleFactor;
      const prevSpOct = state.spTracingOctahedronResolution;
      const prevAoDs = state.shortRangeAoDownsampleFactor;
      const prevRcBudget = state.rcTraceBudget;
      applyDynamicGiRuntimeParams(state, params);
      if (state.rcTraceBudget !== prevRcBudget) {
        setSparseRcTraceBudget(rc, state.rcTraceBudget);
        for (const viewKey of viewRegistry.activeViewKeys()) {
          const vRc = viewRegistry.get(viewKey)?.rcState;
          if (vRc !== undefined && vRc !== rc) {
            setSparseRcTraceBudget(vRc, state.rcTraceBudget);
          }
        }
      }
      const modeChanged = state.mode !== prevMode;
      const gatherLayoutChanged =
        state.spDownsampleFactor !== prevSpDs ||
        state.spTracingOctahedronResolution !== prevSpOct ||
        state.shortRangeAoDownsampleFactor !== prevAoDs;
      if (modeChanged && (prevMode === 'off' || state.mode === 'off')) {
        resetDynamicGiHistory();
      } else if (modeChanged || gatherLayoutChanged) {
        invalidateGatherHistory();
      } else if (
        state.reflectionsEnabled !== prevRefl ||
        state.reflectionsDownsampleFactor !== prevReflDs
      ) {
        invalidateReflectionHistory();
      }
      if (
        modeChanged ||
        state.reflectionsEnabled !== prevRefl ||
        state.lightingMode !== prevLighting
      ) {
        pendingReclaim = true;
      }
    },
    getParams() {
      return {
        giEnabled: state.giEnabled,
        mode: state.mode,
        lightingMode: state.lightingMode,
        surfaceCacheAtlasSize: state.surfaceCacheAtlasSize,
        surfaceCacheMaxCapturesPerFrame: state.surfaceCacheMaxCapturesPerFrame,
        surfaceCacheMaxLightsPerTile: state.surfaceCacheMaxLightsPerTile,
        radiosityEnabled: state.radiosityEnabled,
        radiosityUpdateFactor: state.radiosityUpdateFactor,
        reflectionsEnabled: state.reflectionsEnabled,
        secondaryReflectionsAllowed: state.secondaryReflectionsAllowed,
        frontLayerReflectionsAllowed: state.frontLayerReflectionsAllowed,
        reflectionsDownsampleFactor: state.reflectionsDownsampleFactor,
        spDownsampleFactor: state.spDownsampleFactor,
        spTracingOctahedronResolution: state.spTracingOctahedronResolution,
        spNumAdaptiveProbes: state.spNumAdaptiveProbes,
        rcProbeResolution: state.rcProbeResolution,
        cardTexelDensityScale: state.cardTexelDensityScale,
        cardMinResolution: state.cardMinResolution,
        cardMaxResolution: state.cardMaxResolution,
        cardClipSphereRadius: state.cardClipSphereRadius,
        directLightingUpdateFactor: state.directLightingUpdateFactor,
        radiosityProbeSpacing: state.radiosityProbeSpacing,
        radiosityHemisphereProbeResolution: state.radiosityHemisphereProbeResolution,
        shortRangeAoDownsampleFactor: state.shortRangeAoDownsampleFactor,
        shortRangeAoSliceCount: state.shortRangeAoSliceCount,
        shortRangeAoBentNormal: state.shortRangeAoBentNormal,
        shortRangeAoHardwareRayTracing: state.shortRangeAoHardwareRayTracing,
        tvGridPixelSize: state.tvGridPixelSize,
        tvSpatialFilter: state.tvSpatialFilter,
        tvTraceFromVolume: state.tvTraceFromVolume,
        tvRcGridRes: state.tvRcGridRes,
        tvRcProbeResolution: state.tvRcProbeResolution,
        tvRcTraceBudget: state.tvRcTraceBudget,
        tvTracingOctRes: state.tvTracingOctRes,
        reflMaxRoughnessForFoliage: state.reflMaxRoughnessForFoliage,
        reflFrontLayerEnable: state.reflFrontLayerEnable,
        tlasBuildMode: state.tlasBuildMode,
        skeletalMeshCards: state.skeletalMeshCards,
        rtSkinningEnabled: state.rtSkinningEnabled,
        maxDynamicBlasUpdatesPerFrame: state.maxDynamicBlasUpdatesPerFrame,
        giIntensity: state.giIntensity,
        reflectionsIntensity: state.reflectionsIntensity,
        raysPerProbe: state.raysPerProbe as 1 | 2 | 3 | 4,
        maxDistance: state.maxDistance,
        maxReflectionRoughness: state.maxReflectionRoughness,
        maxReflectionBounces: state.maxReflectionBounces,
        cachedLightingPreExposureEv: state.cachedLightingPreExposureEv,
        temporalAlpha: state.temporalAlpha,
        bounceFill: state.bounceFill,
        aoRadius: state.aoRadius,
        aoIntensity: state.aoIntensity,
        skyColor: state.skyColor,
        skyIntensity: state.skyIntensity,
        rcTraceBudget: state.rcTraceBudget,
        farFieldEnabled: state.farFieldEnabled,
        farFieldOcclusionOnly: state.farFieldOcclusionOnly,
        farFieldMaxTraceDistance: state.farFieldMaxTraceDistance,
        farFieldBias: state.farFieldBias,
        farFieldDitherScale: state.farFieldDitherScale,
        nearFieldSceneRadius: state.nearFieldSceneRadius,
      };
    },
    getRtCullParams(): DynamicGiRtCullSnapshot {
      return {
        maxDistance: Math.max(1.0, state.nearFieldSceneRadius),
        farFieldMaxDistance: Math.max(1.0, state.farFieldMaxTraceDistance),
        rtSkinningEnabled: state.rtSkinningEnabled,
        maxDynamicBlasUpdatesPerFrame: state.maxDynamicBlasUpdatesPerFrame,
        tlasBuildMode: state.tlasBuildMode,
        skeletalMeshCards: state.skeletalMeshCards,
        cardTexelDensityScale: state.cardTexelDensityScale,
        cardMinResolution: state.cardMinResolution,
        cardMaxResolution: state.cardMaxResolution,
        cardClipSphereRadius: state.cardClipSphereRadius,
      };
    },
    setPrevSceneColorProvider(
      provider: ((frame: KernelStandardPipelineFrame) => TextureId | undefined) | undefined,
    ): void {
      prevSceneColorProvider = provider;
    },
    resetHistory: resetDynamicGiHistory,
    getRcStatsBufferId(): BufferId {
      return getActiveRc().buffers.stats;
    },
    getCachedPreExposureRangeWarning() {
      return state.lastRangeWarning;
    },
    dispose(): void {
      if (wlgBuf !== 0) {
        assets.destroyBuffer(wlgBuf as BufferId);
        wlgBuf = 0;
      }
      destroyCustomHitBuffers(assets, customHitBufs);
      if (customHitShaders !== undefined) {
        destroyCustomHitShaders(assets, customHitShaders);
        customHitShaders = undefined;
      }
      destroyDynamicGiReflTileBuffers(assets, reflTileBufs);
      destroyDynamicGiReflTileShaders(assets, reflTileShaders);
      destroyDynamicGiReflPbrHitBuffers(assets, reflPbrHitBufs);
      destroyDynamicGiReflPbrHitShaders(assets, reflPbrHitShaders);
      if (clearReflCtrlShader !== 0) {
        assets.destroyShaderProgram(clearReflCtrlShader);
        clearReflCtrlShader = 0;
      }
      if (secondaryReflTraceShader !== 0) {
        assets.destroyShaderProgram(secondaryReflTraceShader);
        secondaryReflTraceShader = 0;
      }
      if (translucencyRcReflShader !== 0) {
        assets.destroyShaderProgram(translucencyRcReflShader);
        translucencyRcReflShader = 0;
      }
      if (translucencyRcMarkShader !== 0) {
        assets.destroyShaderProgram(translucencyRcMarkShader);
        translucencyRcMarkShader = 0;
      }
      for (const sid of secondaryPrepassShaders.values()) {
        assets.destroyShaderProgram(sid);
      }
      secondaryPrepassShaders.clear();
      viewRegistry.disposeAll(cleanupSecondaryView);
      destroyDynamicGiShaders(assets, shaders);
      destroySparseRcResources(assets, rc);
      destroyScDirectResources(assets, scDirect);
      destroyTranslucencyVolumeResources(assets, historyPool, name, tv);
      destroyDummies();
      destroyProbeScratch(assets, scratch);
      for (const [, tag] of HISTORY_NAMES) historyPool.release(`${name}.${tag}`);
      for (const key of secondaryHistoryKeys) historyPool.release(key);
      secondaryHistoryKeys.clear();
    },
  });
}
