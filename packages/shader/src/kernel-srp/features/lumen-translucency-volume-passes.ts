// UE 5.9.0 Frustum-Aligned HWRT Translucency Volume GI (2-Band RGB SH + Spatial & Temporal Filter)
// and Multi-Producer Radiance Cache Marking (MarkRadianceProbesUsedByTranslucencyVolumeCS).

import {
  WGSL_LUMEN_TV_INTEGRATE,
  WGSL_LUMEN_TV_INTERPOLATE_RC,
  WGSL_LUMEN_TV_MARK_RC,
  WGSL_LUMEN_TV_SPATIAL_FILTER,
  WGSL_LUMEN_TV_TRACE_HWRT,
} from '../../kernel/features-wgsl/lumen-hwrt.js';
import { extractProjectionNearFar } from '../depth-pyramid.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '../kernel-primitives.js';
import { kernelMat4Invert } from '../math.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  addSparseRcGraphPasses,
  createSparseRcResources,
  destroySparseRcResources,
  ensureSparseRcProbeResolution,
  finishSparseRcFrame,
  getSparseRcCurrIndirId,
  importSparseRcHandles,
  packAndUploadSparseRcUniforms,
  resetSparseRcState,
  type SparseRcGraphHandles,
  type SparseRcResources,
  type SparseRcShaders,
  setSparseRcTraceBudget,
} from './lumen-sparse-rc-passes.js';

export const LUMEN_TV_GRID_PIXEL_SIZE = 64;
export const LUMEN_TV_GRID_Z = 32;
export const LUMEN_TV_OCT_RES = 3;
export const LUMEN_TV_END_DISTANCE = 80.0;
export const LUMEN_TV_LOG_Z_SCALE = 1.0;
export const LUMEN_TV_LOG_Z_OFFSET = 1.0;
export const LUMEN_TV_Z_SCALE =
  LUMEN_TV_GRID_Z / Math.log2(LUMEN_TV_END_DISTANCE * LUMEN_TV_LOG_Z_SCALE + LUMEN_TV_LOG_Z_OFFSET);
export const LUMEN_TV_SPATIAL_SAMPLE_COUNT = 3;
export const LUMEN_TV_SPATIAL_STD_DEV = 5.0;
export const LUMEN_TV_HISTORY_WEIGHT = 0.9;
/** UE 5.9.0 `r.Lumen.TranslucencyVolume.ShareRadianceCacheWithOpaque.ClipmapBias = 3` (Low tier). */
export const LUMEN_TV_RC_CLIPMAP_BIAS = 3;
export const LUMEN_TV_DEPTH_OFFSET = 0.5;
export const LUMEN_TV_DEPTH_OFFSET_THRESHOLD = 1.0;
export const LUMEN_TV_MAX_RAY_DIRECTIONS = 8;

// UE 5.9.0 Dedicated Translucency Volume Radiance Cache defaults
// (`LumenTranslucencyVolumeLighting.cpp:157-260`, `BaseScalability.ini:390,438,486,535`).
export const LUMEN_TV_DEDICATED_RC_CLIPMAP_RES = 24;
export const LUMEN_TV_DEDICATED_RC_NUM_CLIPMAPS = 4;
export const LUMEN_TV_DEDICATED_RC_PROBE_RESOLUTION = 8 as const;
export const LUMEN_TV_DEDICATED_RC_MAX_PROBES = 2048; // 64x32 pool
export const LUMEN_TV_DEDICATED_RC_TRACE_BUDGET = 100;
export const LUMEN_TV_DEDICATED_RC_MAX_FRAMES_ACCUMULATED = 1; // zero double temporal lag
export const LUMEN_TV_DEDICATED_RC_CLIPMAP_WORLD_EXTENT = 25.0; // UE 2500 cm = 25 m
export function computeTvRcClipmapSpacings(
  clipmapRes: number = LUMEN_TV_DEDICATED_RC_CLIPMAP_RES,
): readonly [number, number, number, number] {
  const safeRes = Math.max(8, Math.min(64, Math.floor(clipmapRes)));
  return [
    (LUMEN_TV_DEDICATED_RC_CLIPMAP_WORLD_EXTENT * 2) / safeRes,
    (LUMEN_TV_DEDICATED_RC_CLIPMAP_WORLD_EXTENT * 4) / safeRes,
    (LUMEN_TV_DEDICATED_RC_CLIPMAP_WORLD_EXTENT * 8) / safeRes,
    (LUMEN_TV_DEDICATED_RC_CLIPMAP_WORLD_EXTENT * 16) / safeRes,
  ];
}
export const LUMEN_TV_DEDICATED_RC_SPACINGS: readonly [number, number, number, number] =
  computeTvRcClipmapSpacings(LUMEN_TV_DEDICATED_RC_CLIPMAP_RES);

/**
 * Computes UE 5.9.0 `GetTranslucencyGridZParams` dynamically from `maxDistance`:
 * `endDist = clamp(80 * clamp(maxDistance / 200, 0.1, 100), 1, 1000)`,
 * `zScale = gridZ / log2(endDist + 1)`.
 */
export function computeTranslucencyGridZParams(
  maxDistance = 200.0,
  gridZ = LUMEN_TV_GRID_Z,
): { readonly endDist: number; readonly zScale: number } {
  const safeMaxDist = Number.isFinite(maxDistance) && maxDistance > 0 ? maxDistance : 200.0;
  const distScale = Math.max(0.1, Math.min(100.0, safeMaxDist / 200.0));
  const endDist = Math.max(1.0, Math.min(1000.0, LUMEN_TV_END_DISTANCE * distScale));
  const zScale = gridZ / Math.log2(endDist * LUMEN_TV_LOG_Z_SCALE + LUMEN_TV_LOG_Z_OFFSET);
  return { endDist, zScale };
}

const UNIFORM_STORAGE_BUF = 0x40 | 0x80 | 0x08; // UNIFORM | STORAGE | COPY_DST
const TEX_3D_USAGE = 0x04 | 0x08 | 0x01 | 0x02; // TEXTURE | STORAGE | COPY_SRC | COPY_DST
const TEX_2D_ATLAS_USAGE = 0x04 | 0x08 | 0x01; // TEXTURE | STORAGE | COPY_SRC

type TvShaderKey = 'markRc' | 'traceHwrt' | 'interpolateRc' | 'spatialFilter' | 'integrate';

export type TranslucencyVolumeShaders = Readonly<Record<TvShaderKey, ShaderProgramId>>;

export interface TranslucencyVolumeExtent {
  readonly gridW: number;
  readonly gridH: number;
  readonly gridZ: number;
}

export interface TranslucencyVolumeResources {
  readonly shaders: TranslucencyVolumeShaders;
  readonly ubo: BufferId;
  readonly dummy3d: TextureId;
  readonly dummy2d: TextureId;
  /** False when this view's TV instance borrows compiled shaders from a shared registry/primary view. */
  readonly ownsShaders?: boolean | undefined;
  /**
   * UE 5.9.0 `r.Lumen.TranslucencyVolume.ShareRadianceCacheWithOpaque`:
   * `false` on High/Epic/Cine when a dedicated TV Radiance Cache is used;
   * `true` on Low/Medium (or fallback when no dedicated TV RC is available, using `ClipmapBias = 3`).
   */
  shareRadianceCacheWithOpaque: boolean;
  /** Lazily allocated dedicated TV Radiance Cache (`undefined` on opaque-only scenes & Medium, saving ~9.9 MiB/view). */
  dedicatedRc: SparseRcResources | undefined;
  /** True when `tv` owns `dedicatedRc` disposal. */
  ownsDedicatedRc: boolean;
  /** Shared compiled RC shaders borrowed when lazily creating `dedicatedRc`. */
  readonly sharedRcShaders?: SparseRcShaders | undefined;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.GridPixelSize` (`32` epic/cine, `64` high, `128` med). */
  gridPixelSize: number;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.SpatialFilter` (`false` med, `true` high/epic/cine). */
  spatialFilterEnabled: boolean;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.TraceFromVolume` (`false` med/high -> pure RC interpolation, `true` epic/cine -> HWRT). */
  traceFromVolume: boolean;
  /** UE 5.9.0 `r.Lumen.TranslucencyVolume.TracingOctahedronResolution` (`3` med/high/epic, `4` cine). */
  tracingOctRes: 3 | 4;
  /** Per-tier dedicated TV RC clipmap grid resolution (`12` med, `24` high/epic/cine). */
  tvRcGridRes: 12 | 24;
  /** Per-tier dedicated TV RC probe octahedral resolution (`8` med/high/epic, `16` cine). */
  tvRcProbeResolution: 8 | 16;
  /** Per-tier dedicated TV RC trace budget (`30` med, `70` high, `100` epic, `350` cine). */
  tvRcTraceBudget: number;
  readonly tvRcMaxProbes: number;
  readonly tvRcMaxFramesAccumulated: number;
  /** Dynamic `GridZParams` (`zScale`, `endDist`) computed from `maxDistance` each frame. */
  zScale: number;
  endDist: number;
  gridW: number;
  gridH: number;
  allocatedOctRes: number;
  traceA: TextureId | 0;
  traceB: TextureId | 0;
  gi0: TextureId | 0;
  gi1: TextureId | 0;
  atlas2d: TextureId | 0;
  rcAtlasRequested: boolean;
  rcAtlas2d: TextureId | 0;
  rcAtlasW: number;
  rcAtlasH: number;
  hist0Slot: TemporalHistorySlot | undefined;
  hist1Slot: TemporalHistorySlot | undefined;
  historyValid: boolean;
  readonly uboF32: Float32Array;
  readonly uboU32: Uint32Array;
  readonly uboBytes: Uint8Array;
  readonly invVpScratch: Float32Array;
  readonly filtParamsI32: Int32Array;
  readonly filtParamsF32: Float32Array;
  readonly filtParamsBytes: Uint8Array;
}

export interface TranslucencyVolumeGraphHandles {
  readonly ubo: KernelGraphBufferHandle;
  readonly traceA: KernelGraphTextureHandle;
  readonly traceB: KernelGraphTextureHandle;
  readonly gi0: KernelGraphTextureHandle;
  readonly gi1: KernelGraphTextureHandle;
  readonly hist0Read: KernelGraphTextureHandle;
  readonly hist0Write: KernelGraphTextureHandle;
  readonly hist1Read: KernelGraphTextureHandle;
  readonly hist1Write: KernelGraphTextureHandle;
  readonly atlas2d: KernelGraphTextureHandle;
}

const TV_SHADER_SPECS: readonly (readonly [TvShaderKey, string, string])[] = [
  ['markRc', WGSL_LUMEN_TV_MARK_RC, 'tv-mark-rc'],
  ['traceHwrt', WGSL_LUMEN_TV_TRACE_HWRT, 'tv-trace-hwrt'],
  ['interpolateRc', WGSL_LUMEN_TV_INTERPOLATE_RC, 'tv-interpolate-rc'],
  ['spatialFilter', WGSL_LUMEN_TV_SPATIAL_FILTER, 'tv-spatial-filter'],
  ['integrate', WGSL_LUMEN_TV_INTEGRATE, 'tv-integrate'],
];

/** UE 5.9.0 Halton low-discrepancy sequence used by `TranslucencyVolumeTemporalRandom`. */
export function haltonRadicalInverse(index: number, base: number): number {
  let result = 0;
  let invBase = 1 / base;
  let i = index >>> 0;
  while (i > 0) {
    result += (i % base) * invBase;
    i = Math.floor(i / base);
    invBase /= base;
  }
  return result;
}

export function deriveTranslucencyVolumeExtent(
  renderWidth: number,
  renderHeight: number,
  gridPixelSize = LUMEN_TV_GRID_PIXEL_SIZE,
): TranslucencyVolumeExtent {
  const safePixelSize =
    Number.isFinite(gridPixelSize) && gridPixelSize > 0
      ? Math.max(16, Math.min(256, Math.floor(gridPixelSize)))
      : LUMEN_TV_GRID_PIXEL_SIZE;
  return {
    gridW: Math.min(128, Math.max(1, Math.ceil(Math.max(1, renderWidth) / safePixelSize))),
    gridH: Math.min(128, Math.max(1, Math.ceil(Math.max(1, renderHeight) / safePixelSize))),
    gridZ: LUMEN_TV_GRID_Z,
  };
}

export function computeTranslucencyDepthFromZSlice(
  zSlice: number,
  zScale = LUMEN_TV_Z_SCALE,
): number {
  const safeScale = Number.isFinite(zScale) && zScale > 0 ? zScale : LUMEN_TV_Z_SCALE;
  return Math.max(
    (2 ** (Math.max(zSlice, 0) / safeScale) - LUMEN_TV_LOG_Z_OFFSET) / LUMEN_TV_LOG_Z_SCALE,
    0,
  );
}

export function computeTranslucencyZSliceFromDepth(
  depthMeters: number,
  zScale = LUMEN_TV_Z_SCALE,
): number {
  const safeScale = Number.isFinite(zScale) && zScale > 0 ? zScale : LUMEN_TV_Z_SCALE;
  return (
    Math.log2(Math.max(depthMeters * LUMEN_TV_LOG_Z_SCALE + LUMEN_TV_LOG_Z_OFFSET, 1e-5)) *
    safeScale
  );
}

function registerTvShaders(
  assets: KernelAssetApi,
  name: string,
): Result<TranslucencyVolumeShaders, KernelError> {
  const created: ShaderProgramId[] = [];
  const out = {} as Record<TvShaderKey, ShaderProgramId>;
  for (const [key, code, tag] of TV_SHADER_SPECS) {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.${tag}`,
    });
    if (!r.ok) {
      for (const id of created) assets.destroyShaderProgram(id);
      return r;
    }
    created.push(r.value);
    out[key] = r.value;
  }
  return ok(out);
}

/**
 * Create a dedicated lightweight UE 5.9.0 Translucency Volume Radiance Cache
 * (`24^3 x 4` clipmaps, `8x8` probe oct, `2048` probes [64x32 pool], `traceBudget = 100`,
 * `maxFramesAccumulated = 1` to eliminate double temporal lag with TV temporal reprojection).
 */
export function createTranslucencyVolumeRadianceCacheResources(
  assets: KernelAssetApi,
  name: string,
  options?: {
    readonly sharedShaders?: SparseRcShaders | undefined;
    readonly clipmapRes?: 12 | 24 | undefined;
    readonly probeResolution?: 8 | 16 | undefined;
    readonly maxProbes?: number | undefined;
    readonly traceBudget?: number | undefined;
    readonly maxFramesAccumulated?: number | undefined;
  },
): Result<SparseRcResources, KernelError> {
  const clipmapRes = options?.clipmapRes === 12 ? 12 : LUMEN_TV_DEDICATED_RC_CLIPMAP_RES;
  const probeResolution =
    options?.probeResolution === 16 ? 16 : LUMEN_TV_DEDICATED_RC_PROBE_RESOLUTION;
  return createSparseRcResources(
    assets,
    `${name}.tv-rc`,
    options?.maxProbes ?? LUMEN_TV_DEDICATED_RC_MAX_PROBES,
    options?.traceBudget ?? LUMEN_TV_DEDICATED_RC_TRACE_BUDGET,
    {
      clipmapRes,
      numClipmaps: LUMEN_TV_DEDICATED_RC_NUM_CLIPMAPS,
      clipmapSpacings: computeTvRcClipmapSpacings(clipmapRes),
      probeResolution,
      numMipmaps: 3,
      maxFramesAccumulated:
        options?.maxFramesAccumulated ?? LUMEN_TV_DEDICATED_RC_MAX_FRAMES_ACCUMULATED,
      enableSkyVisibility: false,
      isTvRc: true,
      farFieldEnabled: false,
      sharedShaders: options?.sharedShaders,
    },
  );
}

export function createTranslucencyVolumeResources(
  assets: KernelAssetApi,
  name: string,
  options?: {
    readonly gridPixelSize?: 32 | 64 | 128 | undefined;
    readonly spatialFilter?: boolean | undefined;
    readonly traceFromVolume?: boolean | undefined;
    readonly tracingOctRes?: 3 | 4 | undefined;
    readonly sharedShaders?: TranslucencyVolumeShaders | undefined;
    /**
     * UE 5.9.0 `r.Lumen.TranslucencyVolume.ShareRadianceCacheWithOpaque`:
     * - `false`: lazily allocates a dedicated TV RC on the first active translucent/fog frame
     *   (saving ~9.9 MiB/view on opaque-only scenes; pass `eagerDedicatedRc: true` to allocate upfront).
     * - `true`: shares opaque RC with `LUMEN_TV_RC_CLIPMAP_BIAS = 3`.
     * - `undefined`: defaults to `false` if `dedicatedRc` is provided, else safe fallback `true`.
     */
    readonly shareRadianceCacheWithOpaque?: boolean | undefined;
    readonly eagerDedicatedRc?: boolean | undefined;
    readonly dedicatedRc?: SparseRcResources | undefined;
    readonly sharedRcShaders?: SparseRcShaders | undefined;
    readonly tvRcGridRes?: 12 | 24 | undefined;
    readonly tvRcProbeResolution?: 8 | 16 | undefined;
    readonly tvRcMaxProbes?: number | undefined;
    readonly tvRcTraceBudget?: number | undefined;
    readonly tvRcMaxFramesAccumulated?: number | undefined;
  },
): Result<TranslucencyVolumeResources, KernelError> {
  const ownsShaders = options?.sharedShaders === undefined;
  let shaders: TranslucencyVolumeShaders;
  if (options?.sharedShaders !== undefined) {
    shaders = options.sharedShaders;
  } else {
    const shadersRes = registerTvShaders(assets, name);
    if (!shadersRes.ok) return shadersRes;
    shaders = shadersRes.value;
  }
  const destroyShaders = () => {
    if (!ownsShaders) return;
    for (const id of Object.values(shaders)) assets.destroyShaderProgram(id);
  };

  let dedicatedRc: SparseRcResources | undefined = options?.dedicatedRc;
  let ownsDedicatedRc = false;
  const shareRadianceCacheWithOpaque =
    options?.shareRadianceCacheWithOpaque ?? dedicatedRc === undefined;
  const tvRcGridRes: 12 | 24 = options?.tvRcGridRes === 12 ? 12 : 24;
  const tvRcProbeResolution: 8 | 16 = options?.tvRcProbeResolution === 16 ? 16 : 8;
  const tvRcMaxProbes = options?.tvRcMaxProbes ?? LUMEN_TV_DEDICATED_RC_MAX_PROBES;
  const tvRcTraceBudget = options?.tvRcTraceBudget ?? LUMEN_TV_DEDICATED_RC_TRACE_BUDGET;
  const tvRcMaxFramesAccumulated =
    options?.tvRcMaxFramesAccumulated ?? LUMEN_TV_DEDICATED_RC_MAX_FRAMES_ACCUMULATED;
  if (
    !shareRadianceCacheWithOpaque &&
    dedicatedRc === undefined &&
    options?.eagerDedicatedRc === true
  ) {
    const tvRcRes = createTranslucencyVolumeRadianceCacheResources(assets, name, {
      sharedShaders: options?.sharedRcShaders,
      clipmapRes: tvRcGridRes,
      probeResolution: tvRcProbeResolution,
      maxProbes: tvRcMaxProbes,
      traceBudget: tvRcTraceBudget,
      maxFramesAccumulated: tvRcMaxFramesAccumulated,
    });
    if (!tvRcRes.ok) {
      destroyShaders();
      return tvRcRes;
    }
    dedicatedRc = tvRcRes.value;
    ownsDedicatedRc = true;
  }
  const destroyDedicatedRc = () => {
    if (ownsDedicatedRc && dedicatedRc !== undefined) {
      destroySparseRcResources(assets, dedicatedRc);
    }
  };

  const uboRes = assets.createBuffer({
    size: 256,
    usage: UNIFORM_STORAGE_BUF,
    label: `${name}.tv-ubo`,
  });
  if (!uboRes.ok) {
    destroyDedicatedRc();
    destroyShaders();
    return uboRes;
  }

  const dummy3dRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      arrayLayerCount: 1,
      dimension: '3d',
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: TEX_3D_USAGE,
      label: `${name}.tv-dummy-3d`,
    },
    new Uint8Array(8),
  );
  if (!dummy3dRes.ok) {
    assets.destroyBuffer(uboRes.value);
    destroyDedicatedRc();
    destroyShaders();
    return dummy3dRes;
  }

  const dummy2dRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: TEX_2D_ATLAS_USAGE | 0x02,
      label: `${name}.tv-dummy-2d`,
    },
    new Uint8Array(8),
  );
  if (!dummy2dRes.ok) {
    assets.destroyTexture(dummy3dRes.value);
    assets.destroyBuffer(uboRes.value);
    destroyDedicatedRc();
    destroyShaders();
    return dummy2dRes;
  }

  const uboBuf = new ArrayBuffer(256);
  const filtBuf = new ArrayBuffer(32);
  const tracingOctRes: 3 | 4 = options?.tracingOctRes === 4 ? 4 : 3;
  return ok({
    shaders,
    ubo: uboRes.value,
    dummy3d: dummy3dRes.value,
    dummy2d: dummy2dRes.value,
    ownsShaders,
    shareRadianceCacheWithOpaque,
    dedicatedRc,
    ownsDedicatedRc,
    sharedRcShaders: options?.sharedRcShaders,
    gridPixelSize: options?.gridPixelSize ?? LUMEN_TV_GRID_PIXEL_SIZE,
    spatialFilterEnabled: options?.spatialFilter ?? true,
    traceFromVolume: options?.traceFromVolume ?? true,
    tracingOctRes,
    tvRcGridRes,
    tvRcProbeResolution,
    tvRcTraceBudget,
    tvRcMaxProbes,
    tvRcMaxFramesAccumulated,
    zScale: LUMEN_TV_Z_SCALE,
    endDist: LUMEN_TV_END_DISTANCE,
    gridW: 0,
    gridH: 0,
    allocatedOctRes: 0,
    traceA: 0,
    traceB: 0,
    gi0: 0,
    gi1: 0,
    atlas2d: 0,
    rcAtlasRequested: false,
    rcAtlas2d: 0,
    rcAtlasW: 0,
    rcAtlasH: 0,
    hist0Slot: undefined,
    hist1Slot: undefined,
    historyValid: false,
    uboF32: new Float32Array(uboBuf),
    uboU32: new Uint32Array(uboBuf),
    uboBytes: new Uint8Array(uboBuf),
    invVpScratch: new Float32Array(16),
    filtParamsI32: new Int32Array(filtBuf),
    filtParamsF32: new Float32Array(filtBuf),
    filtParamsBytes: new Uint8Array(filtBuf),
  });
}

function destroySizedTvTextures(assets: KernelAssetApi, tv: TranslucencyVolumeResources): void {
  for (const id of [tv.traceA, tv.traceB, tv.gi0, tv.gi1, tv.atlas2d, tv.rcAtlas2d]) {
    if (id !== 0) assets.destroyTexture(id);
  }
  tv.traceA = 0;
  tv.traceB = 0;
  tv.gi0 = 0;
  tv.gi1 = 0;
  tv.atlas2d = 0;
  tv.rcAtlas2d = 0;
  tv.rcAtlasW = 0;
  tv.rcAtlasH = 0;
  tv.gridW = 0;
  tv.gridH = 0;
  tv.allocatedOctRes = 0;
}

/**
 * Lazily allocates or updates `tv.dedicatedRc` on the first active translucent/fog frame when
 * `!tv.shareRadianceCacheWithOpaque` (saving ~9.9 MiB/view on opaque-only scenes & Medium).
 */
export function ensureTranslucencyVolumeDedicatedRc(
  assets: KernelAssetApi,
  name: string,
  tv: TranslucencyVolumeResources,
  active: boolean,
  options?: {
    readonly shareRadianceCacheWithOpaque?: boolean | undefined;
    readonly tvRcGridRes?: 12 | 24 | undefined;
    readonly tvRcProbeResolution?: 8 | 16 | undefined;
    readonly tvRcTraceBudget?: number | undefined;
  },
): SparseRcResources | undefined {
  if (options?.shareRadianceCacheWithOpaque !== undefined) {
    tv.shareRadianceCacheWithOpaque = options.shareRadianceCacheWithOpaque;
  }
  if (options?.tvRcGridRes !== undefined) {
    tv.tvRcGridRes = options.tvRcGridRes === 12 ? 12 : 24;
  }
  if (options?.tvRcProbeResolution !== undefined) {
    tv.tvRcProbeResolution = options.tvRcProbeResolution === 16 ? 16 : 8;
  }
  if (options?.tvRcTraceBudget !== undefined && Number.isFinite(options.tvRcTraceBudget)) {
    tv.tvRcTraceBudget = Math.max(8, Math.floor(options.tvRcTraceBudget));
  }
  if (!active || tv.shareRadianceCacheWithOpaque) {
    return tv.dedicatedRc;
  }
  if (
    tv.dedicatedRc !== undefined &&
    tv.ownsDedicatedRc &&
    tv.dedicatedRc.state.clipmapRes !== tv.tvRcGridRes
  ) {
    destroySparseRcResources(assets, tv.dedicatedRc);
    tv.dedicatedRc = undefined;
    tv.ownsDedicatedRc = false;
  }
  if (tv.dedicatedRc === undefined) {
    const res = createTranslucencyVolumeRadianceCacheResources(assets, name, {
      sharedShaders: tv.sharedRcShaders,
      clipmapRes: tv.tvRcGridRes,
      probeResolution: tv.tvRcProbeResolution,
      maxProbes: tv.tvRcMaxProbes,
      traceBudget: tv.tvRcTraceBudget,
      maxFramesAccumulated: tv.tvRcMaxFramesAccumulated,
    });
    if (res.ok) {
      tv.dedicatedRc = res.value;
      tv.ownsDedicatedRc = true;
    }
    return tv.dedicatedRc;
  }
  ensureSparseRcProbeResolution(assets, `${name}.tv-rc`, tv.dedicatedRc, tv.tvRcProbeResolution, 3);
  setSparseRcTraceBudget(tv.dedicatedRc, tv.tvRcTraceBudget);
  return tv.dedicatedRc;
}

export function invalidateTranslucencyVolumeHistory(
  historyPool: TemporalHistoryPool,
  name: string,
  tv: TranslucencyVolumeResources,
  historyKeyPrefix?: string,
): void {
  const prefix = historyKeyPrefix ?? name;
  tv.historyValid = false;
  historyPool.invalidate(`${prefix}.tv-hist0`);
  historyPool.invalidate(`${prefix}.tv-hist1`);
  if (tv.dedicatedRc !== undefined) {
    resetSparseRcState(tv.dedicatedRc.state);
  }
}

/** Advance dedicated TV Radiance Cache ping-pong/origin history at frame end. */
export function finishTranslucencyVolumeRcFrame(tv: TranslucencyVolumeResources): void {
  if (tv.dedicatedRc !== undefined) {
    finishSparseRcFrame(tv.dedicatedRc.state);
  }
}

export function destroyTranslucencyVolumeResources(
  assets: KernelAssetApi,
  historyPool: TemporalHistoryPool,
  name: string,
  tv: TranslucencyVolumeResources,
  historyKeyPrefix?: string,
): void {
  const prefix = historyKeyPrefix ?? name;
  destroySizedTvTextures(assets, tv);
  tv.hist0Slot = undefined;
  tv.hist1Slot = undefined;
  historyPool.release(`${prefix}.tv-hist0`);
  historyPool.release(`${prefix}.tv-hist1`);
  assets.destroyTexture(tv.dummy2d);
  assets.destroyTexture(tv.dummy3d);
  assets.destroyBuffer(tv.ubo);
  if (tv.ownsDedicatedRc && tv.dedicatedRc !== undefined) {
    destroySparseRcResources(assets, tv.dedicatedRc);
  }
  if (tv.ownsShaders !== false) {
    for (const id of Object.values(tv.shaders)) assets.destroyShaderProgram(id);
  }
}

function createRgba16Tex3d(
  assets: KernelAssetApi,
  label: string,
  width: number,
  height: number,
  depth: number,
): TextureId | 0 {
  const r = assets.createTexture({
    width: Math.max(1, width),
    height: Math.max(1, height),
    arrayLayerCount: Math.max(1, depth),
    dimension: '3d',
    format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
    usage: TEX_3D_USAGE,
    label,
  });
  return r.ok ? r.value : 0;
}

function applyTranslucencyVolumeOptions(
  tv: TranslucencyVolumeResources,
  options?: {
    readonly gridPixelSize?: number | undefined;
    readonly spatialFilter?: boolean | undefined;
    readonly traceFromVolume?: boolean | undefined;
    readonly tracingOctRes?: 3 | 4 | undefined;
  },
): void {
  if (options?.gridPixelSize !== undefined) tv.gridPixelSize = options.gridPixelSize;
  if (options?.spatialFilter !== undefined) tv.spatialFilterEnabled = options.spatialFilter;
  if (options?.traceFromVolume !== undefined) tv.traceFromVolume = options.traceFromVolume;
  if (options?.tracingOctRes !== undefined) {
    tv.tracingOctRes = options.tracingOctRes === 4 ? 4 : 3;
  }
}

function ensureSizedTvTextures(
  assets: KernelAssetApi,
  histPrefix: string,
  tv: TranslucencyVolumeResources,
  gridW: number,
  gridH: number,
  gridZ: number,
): void {
  const octRes = tv.tracingOctRes;
  if (tv.gridW !== gridW || tv.gridH !== gridH || tv.allocatedOctRes !== octRes || tv.gi0 === 0) {
    destroySizedTvTextures(assets, tv);
    tv.gridW = gridW;
    tv.gridH = gridH;
    tv.allocatedOctRes = octRes;
    const octW = gridW * octRes;
    const octH = gridH * octRes;
    tv.traceA = createRgba16Tex3d(assets, `${histPrefix}.tv-trace-a`, octW, octH, gridZ);
    tv.traceB = createRgba16Tex3d(assets, `${histPrefix}.tv-trace-b`, octW, octH, gridZ);
    tv.gi0 = createRgba16Tex3d(assets, `${histPrefix}.tv-gi0`, gridW, gridH, gridZ);
    tv.gi1 = createRgba16Tex3d(assets, `${histPrefix}.tv-gi1`, gridW, gridH, gridZ);
    const atlasRes = assets.createTexture({
      width: gridW * 16,
      height: gridH * 4,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: TEX_2D_ATLAS_USAGE,
      label: `${histPrefix}.translucency-gi`,
    });
    tv.atlas2d = atlasRes.ok ? atlasRes.value : 0;
  }
  if (tv.rcAtlasRequested && tv.rcAtlas2d === 0 && tv.gridW > 0 && tv.gridH > 0) {
    const rcW = Math.max(tv.gridW * 16, 256);
    const rcH = tv.gridH * 4 + 260;
    const rcRes = assets.createTexture({
      width: rcW,
      height: rcH,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: TEX_2D_ATLAS_USAGE,
      label: `${histPrefix}.translucency-rc-atlas`,
    });
    tv.rcAtlas2d = rcRes.ok ? rcRes.value : 0;
    tv.rcAtlasW = rcRes.ok ? rcW : 0;
    tv.rcAtlasH = rcRes.ok ? rcH : 0;
  }
}

export function ensureTranslucencyVolumeResources(
  assets: KernelAssetApi,
  historyPool: TemporalHistoryPool,
  name: string,
  tv: TranslucencyVolumeResources,
  renderWidth: number,
  renderHeight: number,
  active: boolean,
  canUseHistory: boolean,
  options?: {
    readonly gridPixelSize?: number | undefined;
    readonly spatialFilter?: boolean | undefined;
    readonly traceFromVolume?: boolean | undefined;
    readonly tracingOctRes?: 3 | 4 | undefined;
    readonly shareRadianceCacheWithOpaque?: boolean | undefined;
    readonly tvRcGridRes?: 12 | 24 | undefined;
    readonly tvRcProbeResolution?: 8 | 16 | undefined;
    readonly tvRcTraceBudget?: number | undefined;
    readonly historyKeyPrefix?: string | undefined;
  },
): void {
  applyTranslucencyVolumeOptions(tv, options);
  const histPrefix = options?.historyKeyPrefix ?? name;
  ensureTranslucencyVolumeDedicatedRc(assets, histPrefix, tv, active, options);
  if (!active) {
    tv.historyValid = false;
    return;
  }
  const { gridW, gridH, gridZ } = deriveTranslucencyVolumeExtent(
    renderWidth,
    renderHeight,
    tv.gridPixelSize,
  );
  ensureSizedTvTextures(assets, histPrefix, tv, gridW, gridH, gridZ);

  const h0 = historyPool.acquire(`${histPrefix}.tv-hist0`, {
    width: gridW,
    height: gridH,
    depth: gridZ,
    dimension: '3d',
    format: TEXTURE_FORMAT_RGBA16_FLOAT,
    usage: TEX_3D_USAGE,
  });
  const h1 = historyPool.acquire(`${histPrefix}.tv-hist1`, {
    width: gridW,
    height: gridH,
    depth: gridZ,
    dimension: '3d',
    format: TEXTURE_FORMAT_RGBA16_FLOAT,
    usage: TEX_3D_USAGE,
  });
  tv.hist0Slot = h0.ok ? h0.value : undefined;
  tv.hist1Slot = h1.ok ? h1.value : undefined;
  tv.historyValid =
    canUseHistory && tv.hist0Slot?.historyValid === true && tv.hist1Slot?.historyValid === true;
}

function resolveTvProjParams(
  frame: KernelStandardPipelineFrame,
): readonly [number, number, number, number] {
  const proj = frame.camera.proj;
  const isOrtho =
    frame.camera.projection === 'orthographic' ||
    (proj !== undefined &&
      proj.length >= 16 &&
      Math.abs((proj[15] ?? 0) - 1) < 1e-4 &&
      Math.abs(proj[11] ?? 0) < 1e-4);
  const { near, far } = extractProjectionNearFar(frame.camera);
  const safeNear = Math.max(near, 1e-3);
  const safeFar = Math.max(far, safeNear + 1.0);
  const nearOverFar = !isOrtho && safeFar < 1e20 ? safeNear / safeFar : 0.0;
  return [safeNear, safeFar, isOrtho ? 1.0 : 0.0, nearOverFar];
}

export function packAndUploadTranslucencyVolumeUniforms(
  assets: KernelAssetApi,
  tv: TranslucencyVolumeResources,
  frame: KernelStandardPipelineFrame,
  prevUnjitteredVp: Float32Array,
  frameIndex: number,
  active: boolean,
  shareRadianceCacheWithOpaque?: boolean,
  options?: {
    readonly maxDistance?: number | undefined;
    readonly tracingOctRes?: 3 | 4 | undefined;
    readonly traceFromVolume?: boolean | undefined;
  },
): void {
  if (shareRadianceCacheWithOpaque !== undefined) {
    tv.shareRadianceCacheWithOpaque = shareRadianceCacheWithOpaque;
  }
  if (options?.tracingOctRes !== undefined) {
    tv.tracingOctRes = options.tracingOctRes === 4 ? 4 : 3;
  }
  if (options?.traceFromVolume !== undefined) {
    tv.traceFromVolume = options.traceFromVolume;
  }
  const { endDist, zScale } = computeTranslucencyGridZParams(options?.maxDistance);
  tv.endDist = endDist;
  tv.zScale = zScale;
  const useDedicatedRc = !tv.shareRadianceCacheWithOpaque && tv.dedicatedRc !== undefined;
  const unjitVp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
  kernelMat4Invert(unjitVp, tv.invVpScratch);
  const f = tv.uboF32;
  const u = tv.uboU32;
  f.set(tv.invVpScratch, 0);
  f.set(tv.historyValid ? prevUnjitteredVp : unjitVp, 16);
  u[32] = Math.max(1, tv.gridW);
  u[33] = Math.max(1, tv.gridH);
  u[34] = LUMEN_TV_GRID_Z;
  u[35] = tv.tracingOctRes;
  f[36] = LUMEN_TV_LOG_Z_SCALE;
  f[37] = LUMEN_TV_LOG_Z_OFFSET;
  f[38] = zScale;
  f[39] = endDist;
  const hIdx = frameIndex & 1023;
  f[40] = haltonRadicalInverse(hIdx, 2);
  f[41] = haltonRadicalInverse(hIdx, 3);
  f[42] = haltonRadicalInverse(hIdx, 5);
  f[43] = frameIndex % LUMEN_TV_MAX_RAY_DIRECTIONS;
  const [nearM, farM, isOrtho, nearOverFar] = resolveTvProjParams(frame);
  f[44] = nearM;
  f[45] = farM;
  f[46] = isOrtho;
  f[47] = nearOverFar;
  f[48] = LUMEN_TV_DEPTH_OFFSET;
  f[49] = LUMEN_TV_DEPTH_OFFSET_THRESHOLD;
  f[50] = LUMEN_TV_HISTORY_WEIGHT;
  f[51] = tv.historyValid ? 1.0 : 0.0;
  // UE 5.9.0 LumenTranslucencyVolumeLighting.cpp:344: ClipmapBias = 0 for dedicated TV RC, 3 when sharing opaque RC.
  u[52] = useDedicatedRc ? 0 : LUMEN_TV_RC_CLIPMAP_BIAS;
  u[53] = frameIndex >>> 0;
  u[54] = active ? 1 : 0;
  u[55] = useDedicatedRc ? 1 : 0;
  assets.writeBuffer(tv.ubo, 0, tv.uboBytes);
}

/** Upload uniforms for `tv.dedicatedRc` when dedicated Translucency Volume RC is active. */
export function packAndUploadTranslucencyVolumeRcUniforms(
  assets: KernelAssetApi,
  tv: TranslucencyVolumeResources,
  camPos: readonly [number, number, number],
  active: boolean,
  globalLightingEpoch = 0,
  localChangeRcFrame = 0,
  localDirtySphere: readonly [number, number, number, number] = [0, 0, 0, 0],
  localJumpActive = false,
  cachedLightingPreExposure?: number,
): void {
  if (tv.dedicatedRc === undefined) return;
  packAndUploadSparseRcUniforms(
    assets,
    tv.dedicatedRc,
    camPos,
    active && !tv.shareRadianceCacheWithOpaque,
    globalLightingEpoch,
    localChangeRcFrame,
    localDirtySphere,
    localJumpActive,
    cachedLightingPreExposure,
  );
}

export function importTranslucencyVolumeHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  tv: TranslucencyVolumeResources,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  getActiveTv?: () => TranslucencyVolumeResources,
): Result<TranslucencyVolumeGraphHandles, KernelError> {
  const resolveTv = getActiveTv ?? (() => tv);
  const uboRes = builder.importBuffer(`${name}.tv-ubo`, (f) => {
    ensureFrameResources(f);
    return resolveTv().ubo;
  });
  if (!uboRes.ok) return uboRes;

  const imp3d = (tag: string, pick: (active: TranslucencyVolumeResources) => TextureId | 0) =>
    builder.importTexture(
      `${name}.${tag}`,
      { format: 'rgba16float', dimension: '3d', arrayLayerCount: LUMEN_TV_GRID_Z },
      (f) => {
        ensureFrameResources(f);
        const active = resolveTv();
        return (pick(active) || active.dummy3d) as never;
      },
    );

  const traceA = imp3d('tv-trace-a', (a) => a.traceA);
  if (!traceA.ok) return traceA;
  const traceB = imp3d('tv-trace-b', (a) => a.traceB);
  if (!traceB.ok) return traceB;
  const gi0 = imp3d('tv-gi0', (a) => a.gi0);
  if (!gi0.ok) return gi0;
  const gi1 = imp3d('tv-gi1', (a) => a.gi1);
  if (!gi1.ok) return gi1;
  const hist0Read = imp3d('tv-hist0-read', (a) => a.hist0Slot?.read ?? 0);
  if (!hist0Read.ok) return hist0Read;
  const hist0Write = imp3d('tv-hist0-write', (a) => a.hist0Slot?.write ?? 0);
  if (!hist0Write.ok) return hist0Write;
  const hist1Read = imp3d('tv-hist1-read', (a) => a.hist1Slot?.read ?? 0);
  if (!hist1Read.ok) return hist1Read;
  const hist1Write = imp3d('tv-hist1-write', (a) => a.hist1Slot?.write ?? 0);
  if (!hist1Write.ok) return hist1Write;

  const atlas2d = builder.importTexture(
    `${name}.translucency-gi`,
    { format: 'rgba16float' },
    (f) => {
      ensureFrameResources(f);
      const active = resolveTv();
      return (active.atlas2d || active.dummy2d) as never;
    },
  );
  if (!atlas2d.ok) return atlas2d;

  return ok({
    ubo: uboRes.value,
    traceA: traceA.value,
    traceB: traceB.value,
    gi0: gi0.value,
    gi1: gi1.value,
    hist0Read: hist0Read.value,
    hist0Write: hist0Write.value,
    hist1Read: hist1Read.value,
    hist1Write: hist1Write.value,
    atlas2d: atlas2d.value,
  });
}

/**
 * Import graph handles for a lazily allocated dedicated TV Radiance Cache.
 * Resolves to `fallbackRc` on frames before `tv.dedicatedRc` is lazily created so graph
 * installation succeeds with 0 VRAM spent on opaque-only scenes.
 */
export function importTranslucencyVolumeDedicatedRcHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  tv: TranslucencyVolumeResources,
  fallbackRc: SparseRcResources,
  ensureFrameResources: (frame: KernelStandardPipelineFrame) => void,
  getActiveTv?: () => TranslucencyVolumeResources,
): Result<SparseRcGraphHandles, KernelError> {
  const resolveTv = getActiveTv ?? (() => tv);
  return importSparseRcHandles(
    builder,
    `${name}.tv-rc`,
    tv.dedicatedRc ?? fallbackRc,
    () => resolveTv().dedicatedRc ?? tv.dedicatedRc ?? fallbackRc,
    ensureFrameResources,
  );
}

export interface TranslucencyVolumePassContext {
  readonly name: string;
  readonly tv: TranslucencyVolumeResources;
  /** Optional per-frame resolver returning the active view's `TranslucencyVolumeResources` (P0-9). */
  readonly getActiveTv?: (() => TranslucencyVolumeResources) | undefined;
  readonly h: TranslucencyVolumeGraphHandles;
  readonly rc: SparseRcResources;
  /** Optional per-frame resolver returning the active view's `SparseRcResources` (P0-9). */
  readonly getActiveRc?: (() => SparseRcResources) | undefined;
  readonly rcHandles: SparseRcGraphHandles;
  /** Optional dedicated Translucency Volume RC resources (`ShareRadianceCacheWithOpaque = 0`). */
  readonly dedicatedRc?: SparseRcResources | undefined;
  readonly getActiveDedicatedRc?: (() => SparseRcResources | undefined) | undefined;
  readonly dedicatedRcHandles?: SparseRcGraphHandles | undefined;
  /** Optional dynamic override for sharing opaque RC (defaults to `tv.shareRadianceCacheWithOpaque`). */
  readonly isSharingOpaqueRc?: (() => boolean) | undefined;
  /** Optional GBuffer normal handle (only needed when scheduling dedicated TV RC passes). */
  readonly gbufNormal?: KernelGraphTextureHandle | undefined;
  /** Optional custom-hit dummy/active buffers for dedicated TV RC `rc-trace` bindings 26-27. */
  readonly getCustomHitBufs?:
    | (() => { readonly ctrl: BufferId; readonly hits: BufferId })
    | undefined;
  /** Optional scalability gate for UE `r.Lumen.TranslucencyVolume.SpatialFilter` (defaults to `tv.spatialFilterEnabled`). */
  readonly isSpatialFilterEnabled?: (() => boolean) | undefined;
  /** Optional scalability gate for UE `r.Lumen.TranslucencyVolume.TraceFromVolume` (defaults to `tv.traceFromVolume`). */
  readonly isTraceFromVolumeEnabled?: (() => boolean) | undefined;
  readonly depthView: KernelGraphTextureViewHandle;
  readonly hzb: KernelGraphTextureHandle;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  readonly scDoneDep?: KernelGraphBufferHandle | undefined;
  readonly wlgDep?: KernelGraphBufferHandle | undefined;
  readonly getWlgBufferId: () => BufferId;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly getLumenUbo: () => { readonly offset: number; readonly length: number };
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
}

function resolveTvSharingOpaqueRc(ctx: TranslucencyVolumePassContext): boolean {
  const activeTv = ctx.getActiveTv !== undefined ? ctx.getActiveTv() : ctx.tv;
  const activeDedicated =
    ctx.getActiveDedicatedRc !== undefined
      ? ctx.getActiveDedicatedRc()
      : (ctx.dedicatedRc ?? activeTv.dedicatedRc);
  if (activeDedicated === undefined || ctx.dedicatedRcHandles === undefined) {
    return true;
  }
  if (ctx.isSharingOpaqueRc !== undefined) {
    return ctx.isSharingOpaqueRc();
  }
  return activeTv.shareRadianceCacheWithOpaque;
}

export function addTranslucencyVolumeMarkRcPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
  indirCurr: KernelGraphBufferHandle,
  options?: { readonly targetDedicatedRc?: boolean | undefined },
): Result<void, KernelError> {
  const { name, tv, h, rc, rcHandles, hzb, getLumenUbo, isActive } = ctx;
  const targetDedicated = options?.targetDedicatedRc === true;
  const resolveTv = ctx.getActiveTv ?? (() => tv);
  const resolveTargetRc = targetDedicated
    ? () => {
        const aTv = resolveTv();
        return (
          (ctx.getActiveDedicatedRc !== undefined ? ctx.getActiveDedicatedRc() : undefined) ??
          ctx.dedicatedRc ??
          aTv.dedicatedRc ??
          rc
        );
      }
    : (ctx.getActiveRc ?? (() => rc));
  const targetRcHandles =
    targetDedicated && ctx.dedicatedRcHandles !== undefined ? ctx.dedicatedRcHandles : rcHandles;
  const passName = targetDedicated
    ? `${name}.tv-rc-mark-used-translucency`
    : `${name}.rc-mark-used-translucency`;
  let bgId: BindingSetId | 0 = 0;
  return builder.addComputePass(passName, {
    when: (frame) => {
      if (!isActive(frame)) return false;
      const sharing = resolveTvSharingOpaqueRc(ctx);
      return targetDedicated ? !sharing : sharing;
    },
    textureReads: [hzb],
    bufferReads: [targetRcHandles.ubo, h.ubo],
    bufferWrites: [indirCurr],
    prepare(_frame, res) {
      const aTv = resolveTv();
      const aRc = resolveTargetRc();
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, aRc.buffers.ubo, 0);
      bg.bindBuffer(2, aTv.ubo, 0);
      res.bindTexture(bg, 3, hzb);
      bg.bindBuffer(4, getSparseRcCurrIndirId(aRc), 0);
      bgId = bg.finish();
    },
    encode(pass) {
      const aTv = resolveTv();
      if (bgId === 0 || aTv.gridW <= 0 || aTv.gridH <= 0) return;
      pass.dispatch(
        tv.shaders.markRc,
        bgId,
        0,
        0,
        Math.ceil(aTv.gridW / 4),
        Math.ceil(aTv.gridH / 4),
        Math.ceil(LUMEN_TV_GRID_Z / 4),
      );
    },
  });
}

/**
 * Schedule the dedicated lightweight Translucency Volume Radiance Cache passes
 * (`24^3 x 4`, `8x8` probe oct, `2048` probes, `maxFramesAccumulated = 1`) before `tv-trace-hwrt`.
 * No-ops safely if `ctx.dedicatedRc` / `ctx.dedicatedRcHandles` are not provided.
 */
export function addTranslucencyVolumeDedicatedRcGraphPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
): Result<void, KernelError> {
  if (ctx.dedicatedRcHandles === undefined) {
    return ok(undefined);
  }
  const baseRc = ctx.dedicatedRc ?? ctx.tv.dedicatedRc ?? ctx.rc;
  const resolveDedicatedRc = (): SparseRcResources =>
    (ctx.getActiveDedicatedRc !== undefined ? ctx.getActiveDedicatedRc() : undefined) ??
    (ctx.getActiveTv !== undefined ? ctx.getActiveTv().dedicatedRc : undefined) ??
    baseRc;
  const hasLiveDedicatedRc = (): boolean => {
    const aTv = ctx.getActiveTv !== undefined ? ctx.getActiveTv() : ctx.tv;
    return (
      ((ctx.getActiveDedicatedRc !== undefined ? ctx.getActiveDedicatedRc() : undefined) ??
        ctx.dedicatedRc ??
        aTv.dedicatedRc) !== undefined
    );
  };
  return addSparseRcGraphPasses(builder, {
    name: `${ctx.name}.tv-rc`,
    rc: baseRc,
    getActiveRc: resolveDedicatedRc,
    h: ctx.dedicatedRcHandles,
    depthView: ctx.depthView,
    gbufNormal: ctx.gbufNormal ?? ctx.hzb,
    linearSampler: ctx.linearSampler,
    repeatSampler: ctx.repeatSampler,
    atmoIblCube: ctx.atmoIblCube,
    lightFunctionAtlas: ctx.lightFunctionAtlas,
    cloudShadowMap: ctx.cloudShadowMap,
    bindLightMods: ctx.bindLightMods,
    scDoneDep: ctx.scDoneDep,
    wlgDep: ctx.wlgDep,
    getWlgBufferId: ctx.getWlgBufferId,
    getLumenUbo: ctx.getLumenUbo,
    getProbeGrid: () => ({ w: 1, h: 1 }),
    isActive: (frame) =>
      ctx.isActive(frame) && hasLiveDedicatedRc() && !resolveTvSharingOpaqueRc(ctx),
    skipOpaqueSurfaceMark: true,
    markTranslucencyPass: (b, indirCurr) =>
      addTranslucencyVolumeMarkRcPass(b, ctx, indirCurr, { targetDedicatedRc: true }),
    ...(ctx.getCustomHitBufs !== undefined ? { getCustomHitBufs: ctx.getCustomHitBufs } : {}),
  });
}

function addTvTraceHwrtPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
): Result<void, KernelError> {
  const {
    name,
    tv,
    h,
    rc,
    rcHandles,
    depthView,
    hzb,
    linearSampler,
    repeatSampler,
    getLumenUbo,
    isActive,
  } = ctx;
  const resolveTv = ctx.getActiveTv ?? (() => tv);
  const resolveRc = ctx.getActiveRc ?? (() => rc);
  const isTraceFromVol = ctx.isTraceFromVolumeEnabled ?? (() => resolveTv().traceFromVolume);
  const dedH = ctx.dedicatedRcHandles;
  const texReads: readonly KernelGraphTextureHandle[] = [
    rcHandles.finalIrr,
    rcHandles.finalRad,
    rcHandles.occ,
    ...(dedH !== undefined ? [dedH.finalIrr, dedH.finalRad, dedH.occ] : []),
    hzb,
    ...(ctx.atmoIblCube !== undefined ? [ctx.atmoIblCube] : []),
    ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
    ...(ctx.cloudShadowMap !== undefined ? [ctx.cloudShadowMap] : []),
  ];
  const bufReads: readonly KernelGraphBufferHandle[] = [
    rcHandles.ubo,
    rcHandles.indirCurr,
    rcHandles.meta,
    ...(dedH !== undefined ? [dedH.ubo, dedH.indirCurr, dedH.meta] : []),
    h.ubo,
    ...(ctx.scDoneDep !== undefined ? [ctx.scDoneDep] : []),
    ...(ctx.wlgDep !== undefined ? [ctx.wlgDep] : []),
  ];
  let bgId: BindingSetId | 0 = 0;
  return builder.addComputePass(`${name}.tv-trace-hwrt`, {
    when: (frame) => isActive(frame) && isTraceFromVol(),
    textureReads: [depthView, ...texReads],
    textureWrites: [h.traceA],
    bufferReads: bufReads,
    prepare(frame, res) {
      const aTv = resolveTv();
      const useDedicated = !resolveTvSharingOpaqueRc(ctx) && dedH !== undefined;
      const aRc = useDedicated
        ? ((ctx.getActiveDedicatedRc !== undefined ? ctx.getActiveDedicatedRc() : undefined) ??
          ctx.dedicatedRc ??
          aTv.dedicatedRc ??
          resolveRc())
        : resolveRc();
      const activeRcH = useDedicated && dedH !== undefined ? dedH : rcHandles;
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, aRc.buffers.ubo, 0);
      bg.bindBuffer(2, aTv.ubo, 0);
      res.bindSceneTlas(bg, 3);
      res.bindSceneRtInstances(bg, 4);
      res.bindSceneRtTriangles(bg, 5);
      bg.bindBuffer(6, getSparseRcCurrIndirId(aRc), 0);
      bg.bindBuffer(7, aRc.buffers.meta, 0);
      res.bindTexture(bg, 8, activeRcH.finalIrr);
      res.bindTexture(bg, 9, activeRcH.finalRad);
      res.bindTexture(bg, 10, activeRcH.occ);
      bg.bindSampler(11, linearSampler);
      res.bindTexture(bg, 12, depthView);
      res.bindTexture(bg, 13, hzb);
      res.bindTexture(bg, 14, h.traceA);
      res.bindSceneRtTexTable(bg, 15);
      res.bindSceneLights(bg, 16);
      res.bindSceneLightTree(bg, 17);
      bg.bindTextureView(18, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      bg.bindSceneScMeshCards(19);
      bg.bindSceneScCards(20);
      bg.bindSceneScPageTable(21);
      bg.bindSceneScDepthAtlas(22);
      bg.bindSceneScFinalAtlas(23);
      bg.bindSampler(24, repeatSampler);
      bg.bindBuffer(25, ctx.getWlgBufferId(), 0);
      bg.bindSceneFarFieldTlas(26);
      ctx.bindLightMods(frame, bg, 28);
      bg.bindSceneScIndirectAtlas(34);
      bg.bindTextureView(35, frame.cloudShadow?.texture ?? frame.defaultWhiteTexture, {
        dimension: '2d',
      });
      bgId = bg.finish();
    },
    encode(pass) {
      const aTv = resolveTv();
      if (bgId === 0 || aTv.gridW <= 0 || aTv.gridH <= 0) return;
      const octW = aTv.gridW * aTv.tracingOctRes;
      const octH = aTv.gridH * aTv.tracingOctRes;
      pass.dispatch(
        tv.shaders.traceHwrt,
        bgId,
        0,
        0,
        Math.ceil(octW / 8),
        Math.ceil(octH / 8),
        LUMEN_TV_GRID_Z,
      );
    },
  });
}

function addTvInterpolateRcPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
): Result<void, KernelError> {
  const { name, tv, h, rc, rcHandles, depthView, hzb, linearSampler, getLumenUbo, isActive } = ctx;
  const resolveTv = ctx.getActiveTv ?? (() => tv);
  const resolveRc = ctx.getActiveRc ?? (() => rc);
  const isTraceFromVol = ctx.isTraceFromVolumeEnabled ?? (() => resolveTv().traceFromVolume);
  const dedH = ctx.dedicatedRcHandles;
  const texReads: readonly KernelGraphTextureHandle[] = [
    rcHandles.finalRad,
    rcHandles.occ,
    ...(dedH !== undefined ? [dedH.finalRad, dedH.occ] : []),
    hzb,
    ...(ctx.atmoIblCube !== undefined ? [ctx.atmoIblCube] : []),
  ];
  const bufReads: readonly KernelGraphBufferHandle[] = [
    rcHandles.ubo,
    rcHandles.indirCurr,
    rcHandles.meta,
    ...(dedH !== undefined ? [dedH.ubo, dedH.indirCurr, dedH.meta] : []),
    h.ubo,
  ];
  let bgId: BindingSetId | 0 = 0;
  return builder.addComputePass(`${name}.tv-interpolate-rc`, {
    when: (frame) => isActive(frame) && !isTraceFromVol(),
    textureReads: [depthView, ...texReads],
    textureWrites: [h.traceA],
    bufferReads: bufReads,
    prepare(frame, res) {
      const aTv = resolveTv();
      const useDedicated = !resolveTvSharingOpaqueRc(ctx) && dedH !== undefined;
      const aRc = useDedicated
        ? ((ctx.getActiveDedicatedRc !== undefined ? ctx.getActiveDedicatedRc() : undefined) ??
          ctx.dedicatedRc ??
          aTv.dedicatedRc ??
          resolveRc())
        : resolveRc();
      const activeRcH = useDedicated && dedH !== undefined ? dedH : rcHandles;
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, aRc.buffers.ubo, 0);
      bg.bindBuffer(2, aTv.ubo, 0);
      bg.bindBuffer(3, getSparseRcCurrIndirId(aRc), 0);
      bg.bindBuffer(4, aRc.buffers.meta, 0);
      res.bindTexture(bg, 6, activeRcH.finalRad);
      res.bindTexture(bg, 7, activeRcH.occ);
      bg.bindSampler(8, linearSampler);
      res.bindTexture(bg, 9, depthView);
      res.bindTexture(bg, 10, hzb);
      bg.bindTextureView(11, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      res.bindTexture(bg, 12, h.traceA);
      bgId = bg.finish();
    },
    encode(pass) {
      const aTv = resolveTv();
      if (bgId === 0 || aTv.gridW <= 0 || aTv.gridH <= 0) return;
      const octW = aTv.gridW * aTv.tracingOctRes;
      const octH = aTv.gridH * aTv.tracingOctRes;
      pass.dispatch(
        tv.shaders.interpolateRc,
        bgId,
        0,
        0,
        Math.ceil(octW / 8),
        Math.ceil(octH / 8),
        LUMEN_TV_GRID_Z,
      );
    },
  });
}

function addTvSpatialFilterPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
): Result<void, KernelError> {
  const { name, tv, h, isActive } = ctx;
  const resolveTv = ctx.getActiveTv ?? (() => tv);
  const isSpatialOn = ctx.isSpatialFilterEnabled ?? (() => resolveTv().spatialFilterEnabled);
  const stdDev = LUMEN_TV_SPATIAL_STD_DEV;
  const inv2Sigma2 = 1.0 / (2.0 * stdDev * stdDev);
  const invSqrt2PiSigma = 1.0 / (stdDev * Math.sqrt(2.0 * Math.PI));
  const axes: readonly (readonly [
    string,
    number,
    number,
    number,
    KernelGraphTextureHandle,
    KernelGraphTextureHandle,
    number,
  ])[] = [
    ['tv-spatial-x', 1, 0, 0, h.traceA, h.traceB, 0],
    ['tv-spatial-y', 0, 1, 0, h.traceB, h.traceA, 1],
    ['tv-spatial-z', 0, 0, 1, h.traceA, h.traceB, 2],
  ];

  for (const [tag, dx, dy, dz, srcTex, dstTex, passIdx] of axes) {
    let bgId: BindingSetId | 0 = 0;
    const r = builder.addComputePass(`${name}.${tag}`, {
      when: (frame) => isActive(frame) && isSpatialOn(),
      textureReads: [srcTex],
      textureWrites: [dstTex],
      bufferReads: [h.ubo],
      prepare(_frame, res) {
        const aTv = resolveTv();
        aTv.filtParamsI32[0] = dx;
        aTv.filtParamsI32[1] = dy;
        aTv.filtParamsI32[2] = dz;
        aTv.filtParamsI32[3] = LUMEN_TV_SPATIAL_SAMPLE_COUNT;
        aTv.filtParamsF32[4] = stdDev;
        aTv.filtParamsF32[5] = inv2Sigma2;
        aTv.filtParamsF32[6] = invSqrt2PiSigma;
        aTv.filtParamsF32[7] = passIdx;
        const filtSlice = res.writeUniform(aTv.filtParamsBytes);
        const bg = res.beginBindingSet();
        bg.bindBuffer(0, aTv.ubo, 0);
        bg.bindUniformSlice(1, filtSlice.offset, filtSlice.length);
        res.bindTexture(bg, 2, srcTex);
        res.bindTexture(bg, 3, dstTex);
        bgId = bg.finish();
      },
      encode(pass) {
        const aTv = resolveTv();
        if (bgId === 0 || aTv.gridW <= 0 || aTv.gridH <= 0) return;
        const octW = aTv.gridW * aTv.tracingOctRes;
        const octH = aTv.gridH * aTv.tracingOctRes;
        pass.dispatch(
          tv.shaders.spatialFilter,
          bgId,
          0,
          0,
          Math.ceil(octW / 8),
          Math.ceil(octH / 8),
          LUMEN_TV_GRID_Z,
        );
      },
    });
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function addTvIntegratePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
): Result<void, KernelError> {
  const { name, tv, h, hzb, linearSampler, getLumenUbo, isActive } = ctx;
  const resolveTv = ctx.getActiveTv ?? (() => tv);
  const isSpatialOn = ctx.isSpatialFilterEnabled ?? (() => resolveTv().spatialFilterEnabled);
  let bgId: BindingSetId | 0 = 0;
  return builder.addComputePass(`${name}.tv-integrate`, {
    when: isActive,
    textureReads: [h.traceA, h.traceB, hzb, h.hist0Read, h.hist1Read],
    textureWrites: [h.gi0, h.gi1, h.hist0Write, h.hist1Write, h.atlas2d],
    bufferReads: [h.ubo],
    prepare(_frame, res) {
      const aTv = resolveTv();
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, aTv.ubo, 0);
      res.bindTexture(bg, 2, isSpatialOn() ? h.traceB : h.traceA);
      res.bindTexture(bg, 3, hzb);
      res.bindTexture(bg, 4, h.hist0Read);
      res.bindTexture(bg, 5, h.hist1Read);
      bg.bindSampler(6, linearSampler);
      res.bindTexture(bg, 7, h.gi0);
      res.bindTexture(bg, 8, h.gi1);
      res.bindTexture(bg, 9, h.hist0Write);
      res.bindTexture(bg, 10, h.hist1Write);
      res.bindTexture(bg, 11, h.atlas2d);
      bgId = bg.finish();
    },
    encode(pass) {
      const aTv = resolveTv();
      if (bgId === 0 || aTv.gridW <= 0 || aTv.gridH <= 0) return;
      pass.dispatch(
        tv.shaders.integrate,
        bgId,
        0,
        0,
        Math.ceil(aTv.gridW / 4),
        Math.ceil(aTv.gridH / 4),
        Math.ceil(LUMEN_TV_GRID_Z / 4),
      );
    },
  });
}

export function addTranslucencyVolumeGraphPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: TranslucencyVolumePassContext,
): Result<void, KernelError> {
  const rDedRc = addTranslucencyVolumeDedicatedRcGraphPasses(builder, ctx);
  if (!rDedRc.ok) return rDedRc;
  const rTrace = addTvTraceHwrtPass(builder, ctx);
  if (!rTrace.ok) return rTrace;
  const rInterp = addTvInterpolateRcPass(builder, ctx);
  if (!rInterp.ok) return rInterp;
  const rFilt = addTvSpatialFilterPasses(builder, ctx);
  if (!rFilt.ok) return rFilt;
  return addTvIntegratePass(builder, ctx);
}
