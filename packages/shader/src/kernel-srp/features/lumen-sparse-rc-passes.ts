// UE 5.9.0 Sparse Indirection 4-Clipmap Radiance Cache GPU resource & RenderGraph pass module.

import {
  computeSnappedRcOrigin,
  RC_CLIPMAP_RES,
  RC_CLIPMAP_SPACINGS,
  RC_DEFAULT_DOWNSAMPLE_DISTANCE_M,
  RC_DEFAULT_MAX_PROBES,
  RC_DEFAULT_TRACE_BUDGET,
  RC_FINAL_IRR_RES,
  RC_FRAMES_TO_KEEP,
  RC_IRR_INT_RES,
  RC_MAX_TRACE_PER_FRAME,
  RC_NUM_CLIPMAPS,
  RC_OCT_RES,
  RC_TEMP_POOL_SHIFT,
  RC_TEMP_POOL_W,
  WGSL_LUMEN_RC_ALLOC_HIST,
  WGSL_LUMEN_RC_CLEAR,
  WGSL_LUMEN_RC_COMPACT_FAR_FIELD,
  WGSL_LUMEN_RC_ENQUEUE_TRACES,
  WGSL_LUMEN_RC_FILTER,
  WGSL_LUMEN_RC_FINALIZE,
  WGSL_LUMEN_RC_GENERATE_TRACE_TILES,
  WGSL_LUMEN_RC_MARK_USED,
  WGSL_LUMEN_RC_PROBE_OFFSET,
  WGSL_LUMEN_RC_SELECT_BUCKET,
  WGSL_LUMEN_RC_SETUP_INDIRECT,
  WGSL_LUMEN_RC_TRACE,
  WGSL_LUMEN_RC_TRACE_FAR_FIELD,
  WGSL_LUMEN_RC_UPDATE_USED,
} from '../../kernel/features-wgsl/lumen-hwrt.js';
import type {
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
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  addCustomHitClearPass,
  addCustomHitResolvePasses,
  type CustomHitPassContext,
} from './lumen-custom-hit.js';

const STORAGE_BUF = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_STORAGE_BUF = 0x100 | STORAGE_BUF;
const UNIFORM_BUF = 0x40 | 0x08; // UNIFORM | COPY_DST
const PERSISTENT_ATLAS = 0x04 | 0x08 | 0x02 | 0x01; // TEXTURE | STORAGE | COPY_DST | COPY_SRC
const DUMMY_STORAGE_TEX = 0x04 | 0x08; // TEXTURE | STORAGE

/**
 * UE 5.9.0 `FinalRadianceAtlas` 3-mip pyramid (`LumenRadianceCache.cpp:1661-1677`,
 * `LumenRadianceCache.usf:1467-1590`): mip 0..2 with octahedral border width `1 << maxMip = 4`
 * so mip 0/1/2 tile strides (`octRes + 8`, `(octRes + 8) / 2`, `(octRes + 8) / 4`) align to exact
 * integer texels across all probe resolutions (`8 | 16 | 32`) with >= 2x2 inner tiles at mip 2.
 * Opaque ScreenProbe RC only samples mip 0 (`numMipmaps = 1`, `border = 1`, `finalOctRes = octRes + 2`),
 * saving ~59-120 MiB/view, while Dedicated TV RC & Irradiance-Field RC use the 3-mip pyramid (`numMipmaps = 3`).
 */
export const RC_FINAL_RAD_MIP_COUNT = 3;
export const RC_FINAL_RAD_MAX_MIP = RC_FINAL_RAD_MIP_COUNT - 1;
export const RC_FINAL_RAD_BORDER = 1 << RC_FINAL_RAD_MAX_MIP;
/** Maximum physical probe pool capacity supported (BUG-10: allows explicit requests up to 16384). */
export const RC_MAX_PROBES_CAP = 16384;
/** Compacted 8x8 trace tile queue capacity (1024 traced probes x max 16 tiles/probe @ 32x32 = 16384 tiles = 128 KiB). */
export const RC_TRACE_TILES_CAPACITY = RC_MAX_TRACE_PER_FRAME * 16;
/** Compacted Far-Field miss queue capacity (262144 x 4 B = 1.00 MiB, lazily allocated for opaque RC only). */
export const RC_FF_COMPACT_CAPACITY = 262144;
/** Expanded 256-byte indirect dispatch argument buffer (offsets 0, 16, 32, 48, 64, 80). */
export const RC_INDIRECT_ARGS_BYTES = 256;

export type SparseRcFinalRadMipCount = 1 | 3;

export function normalizeRcNumMipmaps(
  numMipmaps: number | undefined,
  isTvRc = false,
): SparseRcFinalRadMipCount {
  if (numMipmaps === 1) return 1;
  if (numMipmaps === 3) return 3;
  return isTvRc ? 3 : 1;
}

export function rcFinalRadBorderForMipCount(numMipmaps: SparseRcFinalRadMipCount): 1 | 4 {
  return numMipmaps === 3 ? 4 : 1;
}

type RcShaderKey =
  | 'clear'
  | 'clearValid'
  | 'markUsed'
  | 'markUsedSpIndirect'
  | 'updateUsed'
  | 'allocHist'
  | 'selectBucket'
  | 'enqueueTraces'
  | 'setupIndirect'
  | 'generateTraceTiles'
  | 'probeOffset'
  | 'trace'
  | 'compactFarField'
  | 'setupFfIndirect'
  | 'traceFarField'
  | 'filter'
  | 'finalize';
type RcBufferKey =
  | 'ubo'
  | 'indir'
  | 'freeList'
  | 'ctrl'
  | 'meta'
  | 'traceList'
  | 'traceTiles'
  | 'indirectArgs'
  | 'stats';
type RcTextureKey = 'rawRad' | 'tempRad' | 'finalRad' | 'finalIrr' | 'occ';

export type SparseRcProbeResolution = 8 | 16 | 32;
export type SparseRcShaders = Readonly<Record<RcShaderKey, ShaderProgramId>>;
export type SparseRcBuffers = Readonly<Record<RcBufferKey, BufferId>>;
export type SparseRcTextures = Readonly<Record<RcTextureKey, TextureId>>;

export interface SparseRcAtlasDimensions {
  readonly rawRadW: number;
  readonly rawRadH: number;
  readonly tempRadW: number;
  readonly tempRadH: number;
  readonly finalRadW: number;
  readonly finalRadH: number;
  readonly finalIrrW: number;
  readonly finalIrrH: number;
  readonly occW: number;
  readonly occH: number;
}

export interface SparseRcCreateOptions {
  readonly probeResolution?: SparseRcProbeResolution | undefined;
  /**
   * Number of mip levels allocated for `FinalRadianceAtlas`:
   * - `1`: mip 0 only, `border = 1`, `finalOctRes = octRes + 2` (default for Opaque ScreenProbe RC)
   * - `3`: 3-mip cone-filtered pyramid, `border = 4`, `finalOctRes = octRes + 8` (default for TV RC & Irradiance-Field RC)
   */
  readonly numMipmaps?: SparseRcFinalRadMipCount | undefined;
  readonly sharedShaders?: SparseRcShaders | undefined;
  /** Optional shared 1x1 rgba16float storage dummy texture bound to `rc-finalize` mip 1/2 slots when `numMipmaps === 1`. */
  readonly sharedDummyMipTex?: TextureId | undefined;
  /** Per-clipmap cubic probe grid resolution (`48` opaque RC, `24` dedicated TV RC). */
  readonly clipmapRes?: number | undefined;
  /** Number of clipmap cascades (`1..4`, default `4`). */
  readonly numClipmaps?: number | undefined;
  /** World cell spacings in meters for clipmaps 0..3. */
  readonly clipmapSpacings?: readonly [number, number, number, number] | undefined;
  /** UE `r.Lumen.RadianceCache.MaxFramesAccumulated` (`4` opaque RC, `1` dedicated TV RC). */
  readonly maxFramesAccumulated?: number | undefined;
  /** UE `r.Lumen.RadianceCache.DownsampleDistanceFromCamera` in meters (default `40.0`). */
  readonly downsampleDistanceM?: number | undefined;
  /** Enable SkyVisibility storage in `occ.w` (`true` opaque RC, `false` TV RC by default). */
  readonly enableSkyVisibility?: boolean | undefined;
  /** True when this RC instance is the dedicated Translucency Volume Radiance Cache. */
  readonly isTvRc?: boolean | undefined;
  /** Lazily allocate the 1 MiB Far-Field miss compaction buffer (`false` for TV RC per BUG-05). */
  readonly farFieldEnabled?: boolean | undefined;
}

export interface SparseRcState {
  readonly maxProbes: number;
  traceBudget: number;
  readonly framesToKeep: number;
  readonly clipmapRes: number;
  readonly numClipmaps: number;
  readonly indirCells: number;
  readonly indirBytes: number;
  readonly clipmapSpacings: readonly [number, number, number, number];
  readonly poolW: number;
  readonly poolH: number;
  readonly poolShift: number;
  readonly tempPoolW: number;
  readonly tempPoolH: number;
  readonly tempPoolShift: number;
  readonly maxFramesAccumulated: number;
  readonly isTvRc: boolean;
  readonly enableSkyVisibility: boolean;
  farFieldEnabled: boolean;
  downsampleDistanceM: number;
  cachedLightingPreExposure: number;
  hasCachedLightingPreExposure: boolean;
  /**
   * Requested UE 5.9.0 `r.Lumen.ScreenProbeGather.RadianceCache.ProbeResolution`
   * (`32` Epic/Cine, `16` High, `8` Dedicated TV RC).
   */
  requestedProbeResolution: SparseRcProbeResolution;
  /** Active octahedral probe resolution bound to GPU atlases & `u_rc.params0.w` (`8 | 16 | 32`). */
  effectiveProbeResolution: SparseRcProbeResolution;
  /** Active `FinalRadianceAtlas` mip count (`1` for Opaque ScreenProbe RC, `3` for TV / Irradiance-Field RC). */
  finalRadNumMipmaps: SparseRcFinalRadMipCount;
  /** Active max mip index packed into `u_rc.params4.w` bits `16..19` (`0` or `2`). */
  finalRadMaxMip: 0 | 2;
  /** Active octahedral wrap border width in texels (`1` for 1-mip, `4` for 3-mip). */
  finalRadBorder: 1 | 4;
  atlasDims: SparseRcAtlasDimensions;
  rcFrameNumber: number;
  needsClear: boolean;
  indirFlip: 0 | 1;
  hasPrevOrigins: boolean;
  frameCompleted: boolean;
  readonly origins: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
  readonly prevOrigins: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
  readonly uboF32: Float32Array;
  readonly uboU32: Uint32Array;
  readonly uboBytes: Uint8Array;
}

export interface SparseRcResources {
  readonly shaders: SparseRcShaders;
  readonly buffers: SparseRcBuffers;
  /** Lazily allocated 1 MiB Far-Field miss compaction buffer (`0` when disabled or TV RC). */
  ffCompact: BufferId | 0;
  textures: SparseRcTextures;
  readonly dummyFinalRadMip: TextureId;
  readonly state: SparseRcState;
  /** False when this view's RC instance borrows compiled shaders from a shared registry/primary view. */
  readonly ownsShaders?: boolean | undefined;
  /** False when `dummyFinalRadMip` is borrowed from a shared dummy storage texture. */
  readonly ownsDummyFinalRadMip?: boolean | undefined;
}

export interface SparseRcGraphHandles {
  readonly ubo: KernelGraphBufferHandle;
  readonly indirCurr: KernelGraphBufferHandle;
  readonly freeList: KernelGraphBufferHandle;
  readonly ctrl: KernelGraphBufferHandle;
  readonly meta: KernelGraphBufferHandle;
  readonly traceList: KernelGraphBufferHandle;
  readonly traceTiles: KernelGraphBufferHandle;
  readonly ffCompact: KernelGraphBufferHandle;
  readonly indirectArgs: KernelGraphBufferHandle;
  readonly stats: KernelGraphBufferHandle;
  readonly rawRad: KernelGraphTextureHandle;
  readonly tempRad: KernelGraphTextureHandle;
  readonly finalRad: KernelGraphTextureHandle;
  readonly finalIrr: KernelGraphTextureHandle;
  readonly occ: KernelGraphTextureHandle;
  readonly dummyFinalRadMip: KernelGraphTextureHandle;
}

const SHADER_SPECS: readonly (readonly [RcShaderKey, string, string, string])[] = [
  ['clear', WGSL_LUMEN_RC_CLEAR, 'rc-clear', 'cs_main'],
  ['clearValid', WGSL_LUMEN_RC_CLEAR, 'rc-clear-valid', 'cs_clear_valid'],
  ['markUsed', WGSL_LUMEN_RC_MARK_USED, 'rc-mark-used', 'cs_main'],
  ['markUsedSpIndirect', WGSL_LUMEN_RC_MARK_USED, 'rc-mark-used-sp', 'cs_main_sp_indirect'],
  ['updateUsed', WGSL_LUMEN_RC_UPDATE_USED, 'rc-update-used', 'cs_main'],
  ['allocHist', WGSL_LUMEN_RC_ALLOC_HIST, 'rc-alloc-hist', 'cs_main'],
  ['selectBucket', WGSL_LUMEN_RC_SELECT_BUCKET, 'rc-select-bucket', 'cs_main'],
  ['enqueueTraces', WGSL_LUMEN_RC_ENQUEUE_TRACES, 'rc-enqueue-traces', 'cs_main'],
  ['setupIndirect', WGSL_LUMEN_RC_SETUP_INDIRECT, 'rc-setup-indirect', 'cs_main'],
  ['generateTraceTiles', WGSL_LUMEN_RC_GENERATE_TRACE_TILES, 'rc-generate-trace-tiles', 'cs_main'],
  ['probeOffset', WGSL_LUMEN_RC_PROBE_OFFSET, 'rc-probe-offset', 'cs_main'],
  ['trace', WGSL_LUMEN_RC_TRACE, 'rc-trace', 'cs_main'],
  ['compactFarField', WGSL_LUMEN_RC_COMPACT_FAR_FIELD, 'rc-compact-far-field', 'cs_main'],
  [
    'setupFfIndirect',
    WGSL_LUMEN_RC_COMPACT_FAR_FIELD,
    'rc-setup-ff-indirect',
    'cs_setup_ff_indirect',
  ],
  ['traceFarField', WGSL_LUMEN_RC_TRACE_FAR_FIELD, 'rc-trace-far-field', 'cs_main'],
  ['filter', WGSL_LUMEN_RC_FILTER, 'rc-filter', 'cs_main'],
  ['finalize', WGSL_LUMEN_RC_FINALIZE, 'rc-finalize', 'cs_main'],
];

function normalizeProbeResolution(res: number | undefined): SparseRcProbeResolution {
  if (res === 32) return 32;
  if (res === 8) return 8;
  return 16;
}

function derivePoolLayout(maxProbes: number): {
  readonly poolW: number;
  readonly poolH: number;
  readonly poolShift: number;
} {
  const clamped = Math.max(16, Math.min(RC_MAX_PROBES_CAP, Math.floor(maxProbes)));
  // Cap poolShift at 7 (poolW <= 128) so 16384 probes pack as 128x128 and every atlas stays <= 5120 px (< 8192 limit).
  const poolShift = Math.max(4, Math.min(7, Math.ceil(Math.log2(Math.sqrt(clamped * 2)))));
  const poolW = 1 << poolShift;
  const poolH = Math.max(1, Math.ceil(clamped / poolW));
  return { poolW, poolH, poolShift };
}

export function computeSparseRcAtlasDimensions(
  poolW: number,
  poolH: number,
  tempPoolW: number,
  tempPoolH: number,
  octRes: SparseRcProbeResolution,
  numMipmaps: SparseRcFinalRadMipCount = 1,
  isTvRc = false,
): SparseRcAtlasDimensions {
  const finalBorder = rcFinalRadBorderForMipCount(numMipmaps);
  const finalOctRes = octRes + 2 * finalBorder;
  const occBorderRes = octRes + 2;
  return {
    rawRadW: poolW * octRes,
    rawRadH: poolH * octRes,
    tempRadW: tempPoolW * octRes,
    tempRadH: tempPoolH * octRes,
    finalRadW: poolW * finalOctRes,
    finalRadH: poolH * finalOctRes,
    // Dedicated TV RC never samples finalIrr: allocate a 1x1 dummy (saves 1.00 MiB/view).
    finalIrrW: isTvRc ? 1 : poolW * RC_FINAL_IRR_RES,
    finalIrrH: isTvRc ? 1 : poolH * RC_FINAL_IRR_RES,
    occW: poolW * occBorderRes,
    occH: poolH * occBorderRes,
  };
}

function buildRcBufferSpecs(
  state: SparseRcState,
): readonly (readonly [RcBufferKey, number, number, string])[] {
  return [
    ['ubo', 256, UNIFORM_BUF | STORAGE_BUF, 'rc-ubo'],
    ['indir', state.indirBytes, STORAGE_BUF, 'rc-indir'],
    ['freeList', state.maxProbes * 4, STORAGE_BUF, 'rc-free-list'],
    ['ctrl', 256, STORAGE_BUF, 'rc-ctrl'],
    ['meta', state.maxProbes * 64, STORAGE_BUF, 'rc-meta'],
    ['traceList', RC_MAX_TRACE_PER_FRAME * 32, STORAGE_BUF, 'rc-trace-list'],
    ['traceTiles', RC_TRACE_TILES_CAPACITY * 8, STORAGE_BUF, 'rc-trace-tiles'],
    ['indirectArgs', RC_INDIRECT_ARGS_BYTES, INDIRECT_STORAGE_BUF, 'rc-indirect-args'],
    ['stats', 64, STORAGE_BUF, 'rc-stats'],
  ];
}

function buildRcTextureSpecs(
  dims: SparseRcAtlasDimensions,
): readonly (readonly [RcTextureKey, number, number, string])[] {
  return [
    ['rawRad', dims.rawRadW, dims.rawRadH, 'rc-raw-rad'],
    ['tempRad', dims.tempRadW, dims.tempRadH, 'rc-temp-rad'],
    ['finalRad', dims.finalRadW, dims.finalRadH, 'rc-final-rad'],
    ['finalIrr', dims.finalIrrW, dims.finalIrrH, 'rc-final-irr'],
    ['occ', dims.occW, dims.occH, 'rc-occ'],
  ];
}

const RC_TEXTURE_TAGS: readonly (readonly [RcTextureKey, string])[] = [
  ['rawRad', 'rc-raw-rad'],
  ['tempRad', 'rc-temp-rad'],
  ['finalRad', 'rc-final-rad'],
  ['finalIrr', 'rc-final-irr'],
  ['occ', 'rc-occ'],
];

function createRecord<K extends string, V>(
  keys: readonly K[],
  create: (index: number) => Result<V, KernelError>,
  destroy: (v: V) => void,
): Result<Readonly<Record<K, V>>, KernelError> {
  const created: V[] = [];
  const out = {} as Record<K, V>;
  for (let i = 0; i < keys.length; i++) {
    const r = create(i);
    if (!r.ok) {
      for (const v of created) destroy(v);
      return r;
    }
    created.push(r.value);
    out[keys[i] as K] = r.value;
  }
  return ok(out);
}

export function createSparseRcState(
  maxProbes = RC_DEFAULT_MAX_PROBES,
  traceBudget = RC_DEFAULT_TRACE_BUDGET,
  probeResolution: SparseRcProbeResolution = RC_OCT_RES as 16,
  options?: Omit<SparseRcCreateOptions, 'probeResolution' | 'sharedShaders'>,
): SparseRcState {
  const clampedMaxProbes = Math.max(16, Math.min(RC_MAX_PROBES_CAP, Math.floor(maxProbes)));
  const resolvedOctRes = normalizeProbeResolution(probeResolution);
  const clipmapRes = Math.max(8, Math.min(64, Math.floor(options?.clipmapRes ?? RC_CLIPMAP_RES)));
  const numClipmaps = Math.max(1, Math.min(4, Math.floor(options?.numClipmaps ?? RC_NUM_CLIPMAPS)));
  const indirCells = numClipmaps * clipmapRes * clipmapRes * clipmapRes;
  const indirBytes = indirCells * 4;
  const { poolW, poolH, poolShift } = derivePoolLayout(clampedMaxProbes);
  const tempPoolW = RC_TEMP_POOL_W;
  const tempPoolH = Math.max(1, Math.ceil(RC_MAX_TRACE_PER_FRAME / tempPoolW));
  const tempPoolShift = RC_TEMP_POOL_SHIFT;
  const isTvRc = options?.isTvRc ?? false;
  const farFieldEnabled = !isTvRc && options?.farFieldEnabled === true;
  const finalRadNumMipmaps = normalizeRcNumMipmaps(options?.numMipmaps, isTvRc);
  const finalRadMaxMip: 0 | 2 = finalRadNumMipmaps === 3 ? 2 : 0;
  const finalRadBorder = rcFinalRadBorderForMipCount(finalRadNumMipmaps);
  const maxFramesAccumulated = Math.max(
    1,
    Math.min(16, Math.floor(options?.maxFramesAccumulated ?? (isTvRc ? 1 : 4))),
  );
  const downsampleDistanceM =
    options?.downsampleDistanceM !== undefined && Number.isFinite(options.downsampleDistanceM)
      ? Math.max(0, options.downsampleDistanceM)
      : RC_DEFAULT_DOWNSAMPLE_DISTANCE_M;
  const enableSkyVisibility = options?.enableSkyVisibility ?? !isTvRc;
  const clipmapSpacings: readonly [number, number, number, number] = options?.clipmapSpacings ?? [
    RC_CLIPMAP_SPACINGS[0],
    RC_CLIPMAP_SPACINGS[1],
    RC_CLIPMAP_SPACINGS[2],
    RC_CLIPMAP_SPACINGS[3],
  ];
  const uboBuf = new ArrayBuffer(256);
  return {
    maxProbes: clampedMaxProbes,
    traceBudget: Math.max(8, Math.min(RC_MAX_TRACE_PER_FRAME, Math.floor(traceBudget))),
    framesToKeep: RC_FRAMES_TO_KEEP,
    clipmapRes,
    numClipmaps,
    indirCells,
    indirBytes,
    clipmapSpacings,
    poolW,
    poolH,
    poolShift,
    tempPoolW,
    tempPoolH,
    tempPoolShift,
    maxFramesAccumulated,
    isTvRc,
    enableSkyVisibility,
    farFieldEnabled,
    downsampleDistanceM,
    cachedLightingPreExposure: 1.0,
    hasCachedLightingPreExposure: false,
    requestedProbeResolution: resolvedOctRes,
    effectiveProbeResolution: resolvedOctRes,
    finalRadNumMipmaps,
    finalRadMaxMip,
    finalRadBorder,
    atlasDims: computeSparseRcAtlasDimensions(
      poolW,
      poolH,
      tempPoolW,
      tempPoolH,
      resolvedOctRes,
      finalRadNumMipmaps,
      isTvRc,
    ),
    rcFrameNumber: 1,
    needsClear: true,
    indirFlip: 0,
    hasPrevOrigins: false,
    frameCompleted: false,
    origins: [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
    prevOrigins: [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
    uboF32: new Float32Array(uboBuf),
    uboU32: new Uint32Array(uboBuf),
    uboBytes: new Uint8Array(uboBuf),
  };
}

function resolveSparseRcShaders(
  assets: KernelAssetApi,
  name: string,
  sharedShaders?: SparseRcShaders,
): Result<SparseRcShaders, KernelError> {
  if (sharedShaders !== undefined) return ok(sharedShaders);
  return createRecord(
    SHADER_SPECS.map((s) => s[0]),
    (i) => {
      const [, code, tag, computeEntryPoint] = SHADER_SPECS[i] as (typeof SHADER_SPECS)[number];
      return assets.registerShaderProgram({
        code,
        computeEntryPoint,
        layoutFamilyId: 0,
        label: `${name}.${tag}`,
      });
    },
    (id) => assets.destroyShaderProgram(id),
  );
}

function resolveSparseRcDummyMip(
  assets: KernelAssetApi,
  name: string,
  sharedDummyMipTex?: TextureId,
): Result<TextureId, KernelError> {
  if (sharedDummyMipTex !== undefined) return ok(sharedDummyMipTex);
  return assets.createTexture({
    width: 1,
    height: 1,
    format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
    usage: DUMMY_STORAGE_TEX,
    label: `${name}.rc-dummy-final-rad-mip`,
  });
}

function destroySparseRcPartial(
  assets: KernelAssetApi,
  ownsShaders: boolean,
  shaders: SparseRcShaders,
  buffers?: SparseRcBuffers,
  textures?: SparseRcTextures,
  ownsDummyMip = false,
  dummyMip?: TextureId,
): void {
  if (ownsDummyMip && dummyMip !== undefined) assets.destroyTexture(dummyMip);
  if (textures !== undefined) {
    for (const id of Object.values(textures)) assets.destroyTexture(id);
  }
  if (buffers !== undefined) {
    for (const id of Object.values(buffers)) assets.destroyBuffer(id);
  }
  if (ownsShaders) {
    for (const id of Object.values(shaders)) assets.destroyShaderProgram(id);
  }
}

export function createSparseRcResources(
  assets: KernelAssetApi,
  name: string,
  maxProbes?: number,
  traceBudget?: number,
  options?: SparseRcCreateOptions,
): Result<SparseRcResources, KernelError> {
  const ownsShaders = options?.sharedShaders === undefined;
  const shadersRes = resolveSparseRcShaders(assets, name, options?.sharedShaders);
  if (!shadersRes.ok) return shadersRes;
  const resolvedShaders = shadersRes.value;

  const state = createSparseRcState(maxProbes, traceBudget, options?.probeResolution, options);
  const bufferSpecs = buildRcBufferSpecs(state);
  const buffers = createRecord(
    bufferSpecs.map((b) => b[0]),
    (i) => {
      const [, size, usage, tag] = bufferSpecs[i] as (typeof bufferSpecs)[number];
      return assets.createBuffer({ size, usage, label: `${name}.${tag}` });
    },
    (id) => assets.destroyBuffer(id),
  );
  if (!buffers.ok) {
    destroySparseRcPartial(assets, ownsShaders, resolvedShaders);
    return buffers;
  }

  const textureSpecs = buildRcTextureSpecs(state.atlasDims);
  const textures = createRecord(
    textureSpecs.map((t) => t[0]),
    (i) => {
      const [key, width, height, tag] = textureSpecs[i] as (typeof textureSpecs)[number];
      return assets.createTexture({
        width,
        height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
        usage: PERSISTENT_ATLAS,
        ...(key === 'finalRad' ? { mipLevelCount: state.finalRadNumMipmaps } : {}),
        label: `${name}.${tag}`,
      });
    },
    (id) => assets.destroyTexture(id),
  );
  if (!textures.ok) {
    destroySparseRcPartial(assets, ownsShaders, resolvedShaders, buffers.value);
    return textures;
  }

  const ownsDummyFinalRadMip = options?.sharedDummyMipTex === undefined;
  const dummyRes = resolveSparseRcDummyMip(assets, name, options?.sharedDummyMipTex);
  if (!dummyRes.ok) {
    destroySparseRcPartial(assets, ownsShaders, resolvedShaders, buffers.value, textures.value);
    return dummyRes;
  }
  const dummyFinalRadMip = dummyRes.value;

  let ffCompact: BufferId | 0 = 0;
  if (state.farFieldEnabled && !state.isTvRc) {
    const ffRes = assets.createBuffer({
      size: RC_FF_COMPACT_CAPACITY * 4,
      usage: STORAGE_BUF,
      label: `${name}.rc-ff-compact`,
    });
    if (!ffRes.ok) {
      destroySparseRcPartial(
        assets,
        ownsShaders,
        resolvedShaders,
        buffers.value,
        textures.value,
        ownsDummyFinalRadMip,
        dummyFinalRadMip,
      );
      return ffRes;
    }
    ffCompact = ffRes.value;
  }

  return ok({
    shaders: resolvedShaders,
    buffers: buffers.value,
    ffCompact,
    textures: textures.value,
    dummyFinalRadMip,
    state,
    ownsShaders,
    ownsDummyFinalRadMip,
  });
}

/**
 * Lazily allocates the 1 MiB Far-Field miss compaction buffer (`RC_FF_COMPACT_CAPACITY x 4 B`)
 * when Far-Field is enabled on an opaque Radiance Cache (never allocated for TV RC per BUG-05).
 */
export function ensureSparseRcFarFieldBuffer(
  assets: KernelAssetApi,
  name: string,
  rc: SparseRcResources,
  farFieldEnabled: boolean,
): Result<boolean, KernelError> {
  const active = !rc.state.isTvRc && farFieldEnabled;
  rc.state.farFieldEnabled = active;
  if (!active || rc.ffCompact !== 0) {
    return ok(false);
  }
  const ffRes = assets.createBuffer({
    size: RC_FF_COMPACT_CAPACITY * 4,
    usage: STORAGE_BUF,
    label: `${name}.rc-ff-compact`,
  });
  if (!ffRes.ok) return ffRes;
  rc.ffCompact = ffRes.value;
  return ok(true);
}

/**
 * Dynamically reallocate resolution- or mip-count-dependent Radiance Cache atlases
 * (`rawRad`, `tempRad`, `finalRad`, `occ`, or `finalRad` alone when switching `numMipmaps`
 * between `1` [Opaque ScreenProbe RC] and `3` [Irradiance-Field / TV RC]) while keeping
 * `finalIrr` (`6x6+2`), buffers, and compiled shaders intact. Resets RC state cleanly on change.
 */
export function ensureSparseRcProbeResolution(
  assets: KernelAssetApi,
  name: string,
  rc: SparseRcResources,
  probeResolution: SparseRcProbeResolution,
  numMipmaps?: SparseRcFinalRadMipCount | undefined,
): Result<boolean, KernelError> {
  const target = normalizeProbeResolution(probeResolution);
  const s = rc.state;
  const targetMips = numMipmaps ?? s.finalRadNumMipmaps;
  s.requestedProbeResolution = target;
  const resChanged = s.effectiveProbeResolution !== target;
  const mipsChanged = s.finalRadNumMipmaps !== targetMips;
  if (!resChanged && !mipsChanged) {
    return ok(false);
  }
  const nextDims = computeSparseRcAtlasDimensions(
    s.poolW,
    s.poolH,
    s.tempPoolW,
    s.tempPoolH,
    target,
    targetMips,
    s.isTvRc,
  );
  if (!resChanged && mipsChanged) {
    const nextFinalRad = assets.createTexture({
      width: nextDims.finalRadW,
      height: nextDims.finalRadH,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: PERSISTENT_ATLAS,
      mipLevelCount: targetMips,
      label: `${name}.rc-final-rad`,
    });
    if (!nextFinalRad.ok) return nextFinalRad;
    assets.destroyTexture(rc.textures.finalRad);
    rc.textures = {
      ...rc.textures,
      finalRad: nextFinalRad.value,
    };
    s.finalRadNumMipmaps = targetMips;
    s.finalRadMaxMip = targetMips === 3 ? 2 : 0;
    s.finalRadBorder = rcFinalRadBorderForMipCount(targetMips);
    s.atlasDims = nextDims;
    resetSparseRcState(s);
    return ok(true);
  }

  const resizedSpecs: readonly (readonly [
    'rawRad' | 'tempRad' | 'finalRad' | 'occ',
    number,
    number,
    string,
  ])[] = [
    ['rawRad', nextDims.rawRadW, nextDims.rawRadH, 'rc-raw-rad'],
    ['tempRad', nextDims.tempRadW, nextDims.tempRadH, 'rc-temp-rad'],
    ['finalRad', nextDims.finalRadW, nextDims.finalRadH, 'rc-final-rad'],
    ['occ', nextDims.occW, nextDims.occH, 'rc-occ'],
  ];
  const created = createRecord(
    resizedSpecs.map((t) => t[0]),
    (i) => {
      const [key, width, height, tag] = resizedSpecs[i] as (typeof resizedSpecs)[number];
      return assets.createTexture({
        width,
        height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
        usage: PERSISTENT_ATLAS,
        ...(key === 'finalRad' ? { mipLevelCount: targetMips } : {}),
        label: `${name}.${tag}`,
      });
    },
    (id) => assets.destroyTexture(id),
  );
  if (!created.ok) return created;

  const old = rc.textures;
  assets.destroyTexture(old.rawRad);
  assets.destroyTexture(old.tempRad);
  assets.destroyTexture(old.finalRad);
  assets.destroyTexture(old.occ);

  rc.textures = {
    rawRad: created.value.rawRad,
    tempRad: created.value.tempRad,
    finalRad: created.value.finalRad,
    finalIrr: old.finalIrr,
    occ: created.value.occ,
  };
  s.effectiveProbeResolution = target;
  s.finalRadNumMipmaps = targetMips;
  s.finalRadMaxMip = targetMips === 3 ? 2 : 0;
  s.finalRadBorder = rcFinalRadBorderForMipCount(targetMips);
  s.atlasDims = nextDims;
  resetSparseRcState(s);
  return ok(true);
}

export function destroySparseRcResources(assets: KernelAssetApi, rc: SparseRcResources): void {
  if (rc.ownsShaders !== false) {
    for (const id of Object.values(rc.shaders)) assets.destroyShaderProgram(id);
  }
  for (const id of Object.values(rc.buffers)) assets.destroyBuffer(id);
  if (rc.ffCompact !== 0) {
    assets.destroyBuffer(rc.ffCompact);
    rc.ffCompact = 0;
  }
  for (const id of Object.values(rc.textures)) assets.destroyTexture(id);
  if (rc.ownsDummyFinalRadMip !== false) {
    assets.destroyTexture(rc.dummyFinalRadMip);
  }
}

export function resetSparseRcState(state: SparseRcState): void {
  state.rcFrameNumber = 1;
  state.needsClear = true;
  state.indirFlip = 0;
  state.hasPrevOrigins = false;
  state.frameCompleted = false;
}

/**
 * Updates the active per-frame Radiance Cache probe trace budget live (e.g. scalability hot-switch)
 * so the next `packAndUploadSparseRcUniforms` uploads the updated budget to `u_rc.params1.y`.
 */
export function setSparseRcTraceBudget(rc: SparseRcResources, traceBudget: number): number {
  const clamped = Math.max(8, Math.min(RC_MAX_TRACE_PER_FRAME, Math.floor(traceBudget)));
  rc.state.traceBudget = clamped;
  return clamped;
}

export function beginSparseRcFrame(state: SparseRcState): void {
  if (!state.frameCompleted) return;
  state.frameCompleted = false;
  state.hasPrevOrigins = true;
  state.needsClear = false;
  state.rcFrameNumber += 1;
}

export function finishSparseRcFrame(state: SparseRcState): void {
  for (let c = 0; c < state.numClipmaps; c++) {
    const src = state.origins[c] as [number, number, number];
    const dst = state.prevOrigins[c] as [number, number, number];
    dst[0] = src[0];
    dst[1] = src[1];
    dst[2] = src[2];
  }
  state.frameCompleted = true;
}

export function getSparseRcCurrIndirId(rc: SparseRcResources): BufferId {
  return rc.buffers.indir;
}

export function getSparseRcPrevIndirId(rc: SparseRcResources): BufferId {
  return rc.buffers.indir;
}

function syncRcPreExposureAndDownsample(
  s: SparseRcState,
  cachedLightingPreExposure: number | undefined,
  downsampleDistanceM: number | undefined,
): number {
  const safeCachedPreExp =
    cachedLightingPreExposure !== undefined &&
    Number.isFinite(cachedLightingPreExposure) &&
    cachedLightingPreExposure > 0
      ? cachedLightingPreExposure
      : s.cachedLightingPreExposure;
  // UE 5.9.0 LumenRadianceCache.cpp:1336: reset RC state when CachedLightingPreExposure changes.
  if (
    s.hasCachedLightingPreExposure &&
    Math.abs(safeCachedPreExp - s.cachedLightingPreExposure) >
      1e-6 * Math.max(1.0, Math.abs(s.cachedLightingPreExposure))
  ) {
    resetSparseRcState(s);
  }
  s.cachedLightingPreExposure = safeCachedPreExp;
  s.hasCachedLightingPreExposure = true;
  if (downsampleDistanceM !== undefined && Number.isFinite(downsampleDistanceM)) {
    s.downsampleDistanceM = Math.max(0, downsampleDistanceM);
  }
  return safeCachedPreExp;
}

function writeSparseRcClipmapOrigins(
  s: SparseRcState,
  camPos: readonly [number, number, number],
): void {
  const f = s.uboF32;
  const prevValid = s.hasPrevOrigins && !s.needsClear ? 1 : 0;
  for (let c = 0; c < 4; c++) {
    const spacing = s.clipmapSpacings[c] ?? RC_CLIPMAP_SPACINGS[c] ?? 1.04;
    const orig = s.origins[c] as [number, number, number];
    computeSnappedRcOrigin(camPos, spacing, orig, s.clipmapRes);
    f[c * 4 + 0] = orig[0];
    f[c * 4 + 1] = orig[1];
    f[c * 4 + 2] = orig[2];
    f[c * 4 + 3] = spacing;
    const prev = s.hasPrevOrigins ? (s.prevOrigins[c] as [number, number, number]) : orig;
    f[16 + c * 4 + 0] = prev[0];
    f[16 + c * 4 + 1] = prev[1];
    f[16 + c * 4 + 2] = prev[2];
    f[16 + c * 4 + 3] = prevValid;
  }
}

export function packAndUploadSparseRcUniforms(
  assets: KernelAssetApi,
  rc: SparseRcResources,
  camPos: readonly [number, number, number],
  active: boolean,
  globalLightingEpoch = 0,
  localChangeRcFrame = 0,
  localDirtySphere: readonly [number, number, number, number] = [0, 0, 0, 0],
  localJumpActive = false,
  cachedLightingPreExposure?: number,
  options?: {
    readonly downsampleDistanceM?: number | undefined;
    readonly enableSkyVisibility?: boolean | undefined;
    readonly maxFramesAccumulated?: number | undefined;
    readonly traceBudget?: number | undefined;
    readonly farFieldEnabled?: boolean | undefined;
  },
): void {
  const { state: s } = rc;
  const safeCachedPreExp = syncRcPreExposureAndDownsample(
    s,
    cachedLightingPreExposure,
    options?.downsampleDistanceM,
  );
  if (options?.traceBudget !== undefined && Number.isFinite(options.traceBudget)) {
    setSparseRcTraceBudget(rc, options.traceBudget);
  }
  if (options?.farFieldEnabled !== undefined) {
    s.farFieldEnabled = !s.isTvRc && options.farFieldEnabled;
  }

  writeSparseRcClipmapOrigins(s, camPos);
  const { uboF32: f, uboU32: u } = s;
  const finalOctRes = s.effectiveProbeResolution + 2 * s.finalRadBorder;
  const occBorderRes = s.effectiveProbeResolution + 2;
  const enableSkyVis = options?.enableSkyVisibility ?? s.enableSkyVisibility;
  const maxFramesAccum = Math.max(
    1,
    Math.min(16, Math.floor(options?.maxFramesAccumulated ?? s.maxFramesAccumulated)),
  );
  const farFieldCompactActive = !s.isTvRc && s.farFieldEnabled && rc.ffCompact !== 0;
  const flags =
    (safeCachedPreExp > 0 ? 1 : 0) |
    (enableSkyVis ? 2 : 0) |
    (s.isTvRc ? 4 : 0) |
    (localJumpActive ? 8 : 0) |
    (farFieldCompactActive ? 16 : 0) |
    ((maxFramesAccum & 0xff) << 8) |
    ((s.finalRadMaxMip & 0xf) << 16);

  u[32] = s.clipmapRes;
  u[33] = s.numClipmaps;
  u[34] = s.maxProbes;
  u[35] = s.effectiveProbeResolution;
  u[36] = s.rcFrameNumber;
  u[37] = s.traceBudget;
  u[38] = RC_MAX_TRACE_PER_FRAME;
  u[39] = s.framesToKeep;
  u[40] = s.needsClear ? 1 : 0;
  u[41] = active ? 1 : 0;
  u[42] = s.poolW;
  u[43] = s.poolShift;
  f[44] = RC_FINAL_IRR_RES;
  f[45] = finalOctRes;
  f[46] = occBorderRes;
  f[47] = RC_IRR_INT_RES;
  u[48] = s.poolH;
  u[49] = s.tempPoolW;
  u[50] = s.tempPoolShift;
  u[51] = flags >>> 0;
  u[52] = globalLightingEpoch >>> 0;
  u[53] = localChangeRcFrame >>> 0;
  f[54] = s.downsampleDistanceM;
  f[55] = safeCachedPreExp;
  f[56] = localDirtySphere[0];
  f[57] = localDirtySphere[1];
  f[58] = localDirtySphere[2];
  f[59] = localDirtySphere[3];
  assets.writeBuffer(rc.buffers.ubo, 0, s.uboBytes);
}

export function importSparseRcHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  rc: SparseRcResources,
  getActiveRc?: () => SparseRcResources,
  ensureFrameResources?: (frame: KernelStandardPipelineFrame) => void,
): Result<SparseRcGraphHandles, KernelError> {
  const resolveRc = (frame: KernelStandardPipelineFrame): SparseRcResources => {
    ensureFrameResources?.(frame);
    return getActiveRc !== undefined ? getActiveRc() : rc;
  };
  const bufSpecs: readonly (readonly [string, (frame: KernelStandardPipelineFrame) => BufferId])[] =
    [
      ['rc-ubo', (f) => resolveRc(f).buffers.ubo],
      [
        'rc-indir',
        (f) => {
          const active = resolveRc(f);
          beginSparseRcFrame(active.state);
          return getSparseRcCurrIndirId(active);
        },
      ],
      ['rc-free-list', (f) => resolveRc(f).buffers.freeList],
      ['rc-ctrl', (f) => resolveRc(f).buffers.ctrl],
      ['rc-meta', (f) => resolveRc(f).buffers.meta],
      ['rc-trace-list', (f) => resolveRc(f).buffers.traceList],
      ['rc-trace-tiles', (f) => resolveRc(f).buffers.traceTiles],
      [
        'rc-ff-compact',
        (f) => {
          const active = resolveRc(f);
          return active.ffCompact !== 0 ? active.ffCompact : active.buffers.traceTiles;
        },
      ],
      ['rc-indirect-args', (f) => resolveRc(f).buffers.indirectArgs],
      ['rc-stats', (f) => resolveRc(f).buffers.stats],
    ];
  const bufs: KernelGraphBufferHandle[] = [];
  for (const [tag, fn] of bufSpecs) {
    const r = builder.importBuffer(`${name}.${tag}`, fn);
    if (!r.ok) return r;
    bufs.push(r.value);
  }
  const texs: KernelGraphTextureHandle[] = [];
  for (const [key, tag] of RC_TEXTURE_TAGS) {
    const r = builder.importTexture(
      `${name}.${tag}`,
      key === 'finalRad'
        ? { format: 'rgba16float', mipLevelCount: rc.state.finalRadNumMipmaps }
        : { format: 'rgba16float' },
      (f) => resolveRc(f).textures[key] as never,
    );
    if (!r.ok) return r;
    texs.push(r.value);
  }
  const dummyMipRes = builder.importTexture(
    `${name}.rc-dummy-final-rad-mip`,
    { format: 'rgba16float', width: 1, height: 1 },
    (f) => resolveRc(f).dummyFinalRadMip as never,
  );
  if (!dummyMipRes.ok) return dummyMipRes;
  return ok({
    ubo: bufs[0] as KernelGraphBufferHandle,
    indirCurr: bufs[1] as KernelGraphBufferHandle,
    freeList: bufs[2] as KernelGraphBufferHandle,
    ctrl: bufs[3] as KernelGraphBufferHandle,
    meta: bufs[4] as KernelGraphBufferHandle,
    traceList: bufs[5] as KernelGraphBufferHandle,
    traceTiles: bufs[6] as KernelGraphBufferHandle,
    ffCompact: bufs[7] as KernelGraphBufferHandle,
    indirectArgs: bufs[8] as KernelGraphBufferHandle,
    stats: bufs[9] as KernelGraphBufferHandle,
    rawRad: texs[0] as KernelGraphTextureHandle,
    tempRad: texs[1] as KernelGraphTextureHandle,
    finalRad: texs[2] as KernelGraphTextureHandle,
    finalIrr: texs[3] as KernelGraphTextureHandle,
    occ: texs[4] as KernelGraphTextureHandle,
    dummyFinalRadMip: dummyMipRes.value,
  });
}

export interface SparseRcPassContext {
  readonly name: string;
  readonly rc: SparseRcResources;
  /** Optional per-frame resolver returning the active view's `SparseRcResources` (multi-view P0-9). */
  readonly getActiveRc?: (() => SparseRcResources) | undefined;
  readonly h: SparseRcGraphHandles;
  readonly depthView: KernelGraphTextureViewHandle;
  readonly gbufNormal: KernelGraphTextureHandle;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: import('../kernel-interfaces.js').BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly scDoneDep?: KernelGraphBufferHandle | undefined;
  readonly wlgDep?: KernelGraphBufferHandle | undefined;
  readonly getWlgBufferId: () => BufferId;
  readonly getLumenUbo: () => { readonly offset: number; readonly length: number };
  readonly getProbeGrid: () => { readonly w: number; readonly h: number; readonly atlasH?: number };
  /** Optional placed Screen Probe buffers (UE 5.9.0 post-placement MarkRadianceProbesUsedByScreenProbesCS). */
  readonly screenProbeHandles?:
    | {
        readonly hdr0: KernelGraphBufferHandle;
        readonly hdr1: KernelGraphBufferHandle;
        readonly ctrl: KernelGraphBufferHandle;
      }
    | undefined;
  readonly getScreenProbeBuffers?:
    | (() => {
        readonly hdr0: BufferId;
        readonly hdr1: BufferId;
        readonly ctrl: BufferId;
      })
    | undefined;
  /** Optional tight indirect dispatch args for SP mode (`rc-mark-used`, `ceil(totalProbes/64)` WGs). */
  readonly probeIndirectArgs?:
    | {
        readonly buf: KernelGraphBufferHandle;
        readonly getId: () => BufferId | 0;
        readonly byteOffset: number;
      }
    | undefined;
  /** Optional Far-Field runtime gate for opaque RC (TV RC never runs Far-Field per BUG-05). */
  readonly isFarFieldEnabled?: (() => boolean) | undefined;
  readonly isActive?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  /** Skip opaque GBuffer `rc-mark-used` pass (defaults to `rc.state.isTvRc` for dedicated TV RC). */
  readonly skipOpaqueSurfaceMark?: boolean | undefined;
  readonly markTranslucencyPass?:
    | ((
        builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
        indirCurr: KernelGraphBufferHandle,
      ) => Result<void, KernelError>)
    | undefined;
  readonly getCustomHitBufs?: () => { readonly ctrl: BufferId; readonly hits: BufferId };
  readonly customHit?: CustomHitPassContext | undefined;
}

function addBufferOnlyComputePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  shader: ShaderProgramId,
  bufferReads: readonly KernelGraphBufferHandle[],
  bufferWrites: readonly KernelGraphBufferHandle[],
  getBuffers: () => readonly BufferId[],
  getDispatchX: () => number,
  when?: (frame: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  let bgId: BindingSetId | 0 = 0;
  let dispatchX = 0;
  return builder.addComputePass(passName, {
    ...(when !== undefined ? { when } : {}),
    bufferReads,
    bufferWrites,
    prepare(_frame, res) {
      dispatchX = getDispatchX();
      const bg = res.beginBindingSet();
      const ids = getBuffers();
      for (let i = 0; i < ids.length; i++) bg.bindBuffer(i, ids[i] as BufferId, 0);
      bgId = bg.finish();
    },
    encode(pass) {
      if (bgId !== 0 && dispatchX > 0) pass.dispatch(shader, bgId, 0, 0, dispatchX, 1, 1);
    },
  });
}

function addSparseRcClearPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, isActive } = ctx;
  const { shaders: s } = rc;
  let clearBg: BindingSetId | 0 = 0;
  let clearIndirectBuf: BufferId = rc.buffers.indirectArgs;
  let needsClearNow = true;
  let fullClearWgs = 0;
  return builder.addComputePass(`${name}.rc-clear`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    bufferReads: [h.ubo, h.indirectArgs],
    bufferWrites: [h.indirCurr, h.meta, h.ctrl],
    prepare(_frame, res) {
      const a = resolveRc();
      clearIndirectBuf = a.buffers.indirectArgs;
      needsClearNow = a.state.needsClear;
      fullClearWgs = Math.ceil(Math.max(a.state.indirCells, a.state.maxProbes) / 256);
      const bg = res.beginBindingSet();
      bg.bindBuffer(0, a.buffers.ubo, 0);
      bg.bindBuffer(1, getSparseRcCurrIndirId(a), 0);
      bg.bindBuffer(2, a.buffers.meta, 0);
      bg.bindBuffer(3, a.buffers.ctrl, 0);
      clearBg = bg.finish();
    },
    encode(pass) {
      if (clearBg === 0) return;
      if (needsClearNow) {
        if (fullClearWgs > 0) pass.dispatch(s.clear, clearBg, 0, 0, fullClearWgs, 1, 1);
      } else {
        pass.dispatchIndirect(s.clearValid, clearBg, clearIndirectBuf, 32);
      }
    },
  });
}

function addSparseRcMarkUsedPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, depthView, gbufNormal, getLumenUbo, getProbeGrid, isActive } = ctx;
  const { shaders: s } = rc;
  let markBg: BindingSetId | 0 = 0;
  let markIndirectBuf: BufferId | 0 = 0;
  const spDeps =
    ctx.screenProbeHandles !== undefined
      ? [ctx.screenProbeHandles.hdr0, ctx.screenProbeHandles.hdr1, ctx.screenProbeHandles.ctrl]
      : [];
  const indirectDeps = ctx.probeIndirectArgs !== undefined ? [ctx.probeIndirectArgs.buf] : [];
  return builder.addComputePass(`${name}.rc-mark-used`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: [depthView, gbufNormal],
    bufferReads: [h.ubo, ...spDeps, ...indirectDeps],
    bufferWrites: [h.indirCurr],
    prepare(_frame, res) {
      const a = resolveRc();
      const u = getLumenUbo();
      markIndirectBuf = ctx.probeIndirectArgs?.getId() ?? 0;
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, a.buffers.ubo, 0);
      if (markIndirectBuf === 0) {
        res.bindTexture(bg, 2, depthView);
        res.bindTexture(bg, 3, gbufNormal);
      }
      bg.bindBuffer(4, getSparseRcCurrIndirId(a), 0);
      const spb = ctx.getScreenProbeBuffers?.();
      bg.bindBuffer(5, spb?.hdr0 ?? a.buffers.meta, 0);
      bg.bindBuffer(6, spb?.hdr1 ?? a.buffers.meta, 0);
      bg.bindBuffer(7, spb?.ctrl ?? a.buffers.ctrl, 0);
      markBg = bg.finish();
    },
    encode(pass) {
      if (markBg === 0) return;
      if (markIndirectBuf !== 0 && ctx.probeIndirectArgs !== undefined) {
        pass.dispatchIndirect(
          s.markUsedSpIndirect,
          markBg,
          markIndirectBuf,
          ctx.probeIndirectArgs.byteOffset,
        );
        return;
      }
      const g = getProbeGrid();
      const rows = Math.max(g.h, g.atlasH ?? g.h);
      pass.dispatch(s.markUsed, markBg, 0, 0, Math.ceil(g.w / 8), Math.ceil(rows / 8), 1);
    },
  });
}

function addSparseRcUpdateUsedPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, isActive } = ctx;
  const { shaders: s } = rc;
  let updBg: BindingSetId | 0 = 0;
  let updIndirectBuf: BufferId = rc.buffers.indirectArgs;
  let skipUpdate = false;
  return builder.addComputePass(`${name}.rc-update-used`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    bufferReads: [h.ubo, h.indirectArgs],
    bufferWrites: [h.indirCurr, h.meta, h.freeList, h.ctrl],
    prepare(_frame, res) {
      const a = resolveRc();
      updIndirectBuf = a.buffers.indirectArgs;
      skipUpdate = a.state.needsClear;
      const bg = res.beginBindingSet();
      bg.bindBuffer(0, a.buffers.ubo, 0);
      bg.bindBuffer(1, getSparseRcCurrIndirId(a), 0);
      bg.bindBuffer(2, a.buffers.meta, 0);
      bg.bindBuffer(3, a.buffers.freeList, 0);
      bg.bindBuffer(4, a.buffers.ctrl, 0);
      updBg = bg.finish();
    },
    encode(pass) {
      if (updBg !== 0 && !skipUpdate) {
        pass.dispatchIndirect(s.updateUsed, updBg, updIndirectBuf, 32);
      }
    },
  });
}

function addSparseRcSchedulingPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
): Result<void, KernelError> {
  const { name, rc, h, isActive } = ctx;
  const resolveRc = ctx.getActiveRc ?? (() => rc);
  const { shaders: s } = rc;
  const getIndirWgs = () => Math.ceil(resolveRc().state.indirCells / 256);
  const skipOpaqueMark = ctx.skipOpaqueSurfaceMark ?? rc.state.isTvRc;

  const p0 = addSparseRcClearPass(builder, ctx, resolveRc);
  if (!p0.ok) return p0;

  if (!skipOpaqueMark) {
    const pMark = addSparseRcMarkUsedPass(builder, ctx, resolveRc);
    if (!pMark.ok) return pMark;
  }

  if (ctx.markTranslucencyPass !== undefined) {
    const pMarkTv = ctx.markTranslucencyPass(builder, h.indirCurr);
    if (!pMarkTv.ok) return pMarkTv;
  }

  const pUpd = addSparseRcUpdateUsedPass(builder, ctx, resolveRc);
  if (!pUpd.ok) return pUpd;

  const schedSteps: readonly (readonly [
    string,
    ShaderProgramId,
    readonly KernelGraphBufferHandle[],
    readonly KernelGraphBufferHandle[],
    () => readonly BufferId[],
    () => number,
  ])[] = [
    [
      'rc-alloc-hist',
      s.allocHist,
      [h.ubo, h.freeList],
      [h.indirCurr, h.meta, h.ctrl],
      () => {
        const a = resolveRc();
        return [
          a.buffers.ubo,
          getSparseRcCurrIndirId(a),
          a.buffers.meta,
          a.buffers.freeList,
          a.buffers.ctrl,
        ];
      },
      getIndirWgs,
    ],
    [
      'rc-select-bucket',
      s.selectBucket,
      [h.ubo],
      [h.ctrl],
      () => {
        const a = resolveRc();
        return [a.buffers.ubo, a.buffers.ctrl];
      },
      () => 1,
    ],
    [
      'rc-enqueue-traces',
      s.enqueueTraces,
      [h.ubo],
      [h.meta, h.ctrl, h.traceList],
      () => {
        const a = resolveRc();
        return [a.buffers.ubo, a.buffers.meta, a.buffers.ctrl, a.buffers.traceList];
      },
      () => Math.ceil(resolveRc().state.maxProbes / 64),
    ],
    [
      'rc-setup-indirect',
      s.setupIndirect,
      [h.ubo],
      [h.ctrl, h.indirectArgs, h.stats],
      () => {
        const a = resolveRc();
        return [a.buffers.ubo, a.buffers.ctrl, a.buffers.indirectArgs, a.buffers.stats];
      },
      () => 1,
    ],
    [
      'rc-generate-trace-tiles',
      s.generateTraceTiles,
      [h.ubo, h.traceList],
      [h.ctrl, h.traceTiles, h.indirectArgs],
      () => {
        const a = resolveRc();
        return [
          a.buffers.ubo,
          a.buffers.traceList,
          a.buffers.ctrl,
          a.buffers.traceTiles,
          a.buffers.indirectArgs,
        ];
      },
      () => Math.ceil(RC_MAX_TRACE_PER_FRAME / 64),
    ],
  ];
  for (const [tag, sh, reads, writes, getBufs, getWgs] of schedSteps) {
    const r = addBufferOnlyComputePass(
      builder,
      `${name}.${tag}`,
      sh,
      reads,
      writes,
      getBufs,
      getWgs,
      isActive,
    );
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function addSparseRcProbeOffsetPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, depthView, gbufNormal, getLumenUbo, isActive } = ctx;
  const { shaders: s } = rc;
  let offBg: BindingSetId | 0 = 0;
  let offIndirectBuf: BufferId = rc.buffers.indirectArgs;
  return builder.addComputePass(`${name}.rc-probe-offset`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: [depthView, gbufNormal],
    bufferReads: [h.ubo, h.traceList, h.indirectArgs],
    bufferWrites: [h.meta],
    prepare(_frame, res) {
      const a = resolveRc();
      offIndirectBuf = a.buffers.indirectArgs;
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, a.buffers.ubo, 0);
      res.bindTexture(bg, 2, depthView);
      res.bindTexture(bg, 3, gbufNormal);
      bg.bindBuffer(4, a.buffers.traceList, 0);
      bg.bindBuffer(5, a.buffers.meta, 0);
      offBg = bg.finish();
    },
    encode(pass) {
      if (offBg !== 0) pass.dispatchIndirect(s.probeOffset, offBg, offIndirectBuf, 0);
    },
  });
}

function addSparseRcTracePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, linearSampler, repeatSampler, getLumenUbo, isActive } = ctx;
  const { shaders: s } = rc;
  let trBg: BindingSetId | 0 = 0;
  let trIndirectBuf: BufferId = rc.buffers.indirectArgs;
  const rcTraceReads: readonly KernelGraphTextureHandle[] = [
    h.finalIrr,
    h.occ,
    ...(ctx.atmoIblCube !== undefined ? [ctx.atmoIblCube] : []),
    ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
    ...(ctx.cloudShadowMap !== undefined ? [ctx.cloudShadowMap] : []),
  ];
  const rcTraceBufReads: readonly KernelGraphBufferHandle[] = [
    h.ubo,
    h.indirCurr,
    h.meta,
    h.traceList,
    h.traceTiles,
    h.indirectArgs,
    ...(ctx.scDoneDep !== undefined ? [ctx.scDoneDep] : []),
    ...(ctx.wlgDep !== undefined ? [ctx.wlgDep] : []),
  ];
  const rcTraceBufWrites: readonly KernelGraphBufferHandle[] =
    ctx.customHit !== undefined ? [ctx.customHit.graphBufs.ctrl, ctx.customHit.graphBufs.hits] : [];
  return builder.addComputePass(`${name}.rc-trace`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: rcTraceReads,
    textureWrites: [h.rawRad],
    bufferReads: rcTraceBufReads,
    ...(rcTraceBufWrites.length > 0 ? { bufferWrites: rcTraceBufWrites } : {}),
    prepare(frame, res) {
      const a = resolveRc();
      trIndirectBuf = a.buffers.indirectArgs;
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, a.buffers.ubo, 0);
      res.bindSceneTlas(bg, 2);
      res.bindSceneRtInstances(bg, 3);
      res.bindSceneRtTriangles(bg, 4);
      bg.bindBuffer(5, getSparseRcCurrIndirId(a), 0);
      bg.bindBuffer(6, a.buffers.meta, 0);
      bg.bindBuffer(7, a.buffers.traceList, 0);
      res.bindTexture(bg, 8, h.finalIrr);
      res.bindTexture(bg, 10, h.occ);
      bg.bindSampler(11, linearSampler);
      res.bindTexture(bg, 12, h.rawRad);
      res.bindSceneRtTexTable(bg, 13);
      res.bindSceneLights(bg, 14);
      res.bindSceneLightTree(bg, 15);
      bg.bindTextureView(16, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      bg.bindSceneScMeshCards(17);
      bg.bindSceneScCards(18);
      bg.bindSceneScPageTable(19);
      bg.bindSceneScDepthAtlas(20);
      bg.bindSceneScFinalAtlas(21);
      bg.bindSampler(22, repeatSampler);
      bg.bindBuffer(23, ctx.getWlgBufferId(), 0);
      bg.bindSceneFarFieldTlas(24);
      if (ctx.getCustomHitBufs !== undefined) {
        const cb = ctx.getCustomHitBufs();
        bg.bindBuffer(26, cb.ctrl, 0);
        bg.bindBuffer(27, cb.hits, 0);
      } else {
        // Fallback dummy storage bindings (unused by TV RC since `(u_rc.params4.w & 4u) != 0u`).
        bg.bindBuffer(26, a.buffers.ctrl, 0);
        bg.bindBuffer(27, a.buffers.freeList, 0);
      }
      ctx.bindLightMods(frame, bg, 28);
      bg.bindSceneScIndirectAtlas(34);
      bg.bindTextureView(35, frame.cloudShadow?.texture ?? frame.defaultWhiteTexture, {
        dimension: '2d',
      });
      bg.bindBuffer(36, a.buffers.traceTiles, 0);
      trBg = bg.finish();
    },
    encode(pass) {
      if (trBg !== 0) pass.dispatchIndirect(s.trace, trBg, trIndirectBuf, 16);
    },
  });
}

function addSparseRcFarFieldPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, linearSampler, repeatSampler, getLumenUbo, isActive } = ctx;
  const { shaders: s } = rc;
  const isFfActive = (frame: KernelStandardPipelineFrame): boolean => {
    if (isActive !== undefined && !isActive(frame)) return false;
    const a = resolveRc();
    if (a.state.isTvRc || a.ffCompact === 0) return false;
    return ctx.isFarFieldEnabled !== undefined ? ctx.isFarFieldEnabled() : a.state.farFieldEnabled;
  };

  let cmpBg: BindingSetId | 0 = 0;
  let cmpIndirectBuf: BufferId = rc.buffers.indirectArgs;
  const pCmp = builder.addComputePass(`${name}.rc-compact-far-field`, {
    when: isFfActive,
    textureReads: [h.rawRad],
    bufferReads: [h.ubo, h.traceList, h.traceTiles, h.indirectArgs],
    bufferWrites: [h.ctrl, h.ffCompact],
    prepare(_frame, res) {
      const a = resolveRc();
      cmpIndirectBuf = a.buffers.indirectArgs;
      const bg = res.beginBindingSet();
      bg.bindBuffer(0, a.buffers.ubo, 0);
      bg.bindBuffer(1, a.buffers.traceList, 0);
      bg.bindBuffer(2, a.buffers.traceTiles, 0);
      res.bindTexture(bg, 3, h.rawRad);
      bg.bindBuffer(4, a.buffers.ctrl, 0);
      bg.bindBuffer(5, a.ffCompact !== 0 ? a.ffCompact : a.buffers.traceTiles, 0);
      cmpBg = bg.finish();
    },
    encode(pass) {
      if (cmpBg !== 0) pass.dispatchIndirect(s.compactFarField, cmpBg, cmpIndirectBuf, 16);
    },
  });
  if (!pCmp.ok) return pCmp;

  let setupBg: BindingSetId | 0 = 0;
  const pSetup = builder.addComputePass(`${name}.rc-setup-ff-indirect`, {
    when: isFfActive,
    bufferReads: [h.ctrl, h.ffCompact],
    bufferWrites: [h.indirectArgs],
    prepare(_frame, res) {
      const a = resolveRc();
      const bg = res.beginBindingSet();
      bg.bindBuffer(4, a.buffers.ctrl, 0);
      bg.bindBuffer(5, a.ffCompact !== 0 ? a.ffCompact : a.buffers.traceTiles, 0);
      bg.bindBuffer(6, a.buffers.indirectArgs, 0);
      setupBg = bg.finish();
    },
    encode(pass) {
      if (setupBg !== 0) pass.dispatch(s.setupFfIndirect, setupBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pSetup.ok) return pSetup;

  let ffBg: BindingSetId | 0 = 0;
  let ffIndirectBuf: BufferId = rc.buffers.indirectArgs;
  const ffTexReads: readonly KernelGraphTextureHandle[] = [
    h.finalIrr,
    h.occ,
    ...(ctx.atmoIblCube !== undefined ? [ctx.atmoIblCube] : []),
    ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
    ...(ctx.cloudShadowMap !== undefined ? [ctx.cloudShadowMap] : []),
  ];
  const ffBufReads: readonly KernelGraphBufferHandle[] = [
    h.ubo,
    h.indirCurr,
    h.meta,
    h.traceList,
    h.ffCompact,
    h.ctrl,
    h.indirectArgs,
    ...(ctx.scDoneDep !== undefined ? [ctx.scDoneDep] : []),
    ...(ctx.wlgDep !== undefined ? [ctx.wlgDep] : []),
  ];
  return builder.addComputePass(`${name}.rc-trace-far-field`, {
    when: isFfActive,
    textureReads: ffTexReads,
    textureWrites: [h.rawRad],
    bufferReads: ffBufReads,
    prepare(frame, res) {
      const a = resolveRc();
      ffIndirectBuf = a.buffers.indirectArgs;
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, a.buffers.ubo, 0);
      res.bindSceneTlas(bg, 2);
      res.bindSceneRtInstances(bg, 3);
      res.bindSceneRtTriangles(bg, 4);
      bg.bindBuffer(5, getSparseRcCurrIndirId(a), 0);
      bg.bindBuffer(6, a.buffers.meta, 0);
      bg.bindBuffer(7, a.buffers.traceList, 0);
      res.bindTexture(bg, 8, h.finalIrr);
      res.bindTexture(bg, 10, h.occ);
      bg.bindSampler(11, linearSampler);
      res.bindTexture(bg, 12, h.rawRad);
      res.bindSceneRtTexTable(bg, 13);
      res.bindSceneLights(bg, 14);
      res.bindSceneLightTree(bg, 15);
      bg.bindTextureView(16, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      bg.bindSceneScMeshCards(17);
      bg.bindSceneScCards(18);
      bg.bindSceneScPageTable(19);
      bg.bindSceneScDepthAtlas(20);
      bg.bindSceneScFinalAtlas(21);
      bg.bindSampler(22, repeatSampler);
      bg.bindBuffer(23, ctx.getWlgBufferId(), 0);
      bg.bindSceneFarFieldTlas(24);
      bg.bindSceneFarFieldRtInstances(25);
      bg.bindBuffer(26, a.ffCompact !== 0 ? a.ffCompact : a.buffers.traceTiles, 0);
      bg.bindBuffer(27, a.buffers.ctrl, 0);
      ctx.bindLightMods(frame, bg, 28);
      bg.bindSceneScIndirectAtlas(34);
      bg.bindTextureView(35, frame.cloudShadow?.texture ?? frame.defaultWhiteTexture, {
        dimension: '2d',
      });
      ffBg = bg.finish();
    },
    encode(pass) {
      if (ffBg !== 0) pass.dispatchIndirect(s.traceFarField, ffBg, ffIndirectBuf, 48);
    },
  });
}

function addSparseRcFilterAndFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
  resolveRc: () => SparseRcResources,
): Result<void, KernelError> {
  const { name, rc, h, getLumenUbo, isActive } = ctx;
  const { shaders: s } = rc;
  let filtBg: BindingSetId | 0 = 0;
  let filtIndirectBuf: BufferId = rc.buffers.indirectArgs;
  const pFilt = builder.addComputePass(`${name}.rc-filter`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: [h.rawRad, h.finalRad],
    textureWrites: [h.tempRad],
    bufferReads: [h.ubo, h.indirCurr, h.meta, h.traceList, h.indirectArgs],
    prepare(_frame, res) {
      const a = resolveRc();
      filtIndirectBuf = a.buffers.indirectArgs;
      const u = getLumenUbo();
      const bg = res.beginBindingSet();
      bg.bindUniformSlice(0, u.offset, u.length);
      bg.bindBuffer(1, a.buffers.ubo, 0);
      bg.bindBuffer(2, getSparseRcCurrIndirId(a), 0);
      bg.bindBuffer(3, a.buffers.meta, 0);
      bg.bindBuffer(4, a.buffers.traceList, 0);
      res.bindTexture(bg, 5, h.rawRad);
      res.bindTexture(bg, 6, h.tempRad);
      res.bindTexture(bg, 7, h.finalRad);
      filtBg = bg.finish();
    },
    encode(pass) {
      if (filtBg !== 0) pass.dispatchIndirect(s.filter, filtBg, filtIndirectBuf, 80);
    },
  });
  if (!pFilt.ok) return pFilt;

  const finalRadMip0 = builder.view(h.finalRad, { baseMipLevel: 0, mipLevelCount: 1 });
  const finalRadMip1 = builder.view(h.finalRad, { baseMipLevel: 1, mipLevelCount: 1 });
  const finalRadMip2 = builder.view(h.finalRad, { baseMipLevel: 2, mipLevelCount: 1 });
  let finBg: BindingSetId | 0 = 0;
  let finIndirectBuf: BufferId = rc.buffers.indirectArgs;
  return builder.addComputePass(`${name}.rc-finalize`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: [h.tempRad],
    textureWrites: [
      finalRadMip0,
      finalRadMip1,
      finalRadMip2,
      h.occ,
      h.finalIrr,
      h.dummyFinalRadMip,
    ],
    bufferReads: [h.ubo, h.traceList, h.indirectArgs],
    bufferWrites: [h.meta],
    prepare(_frame, res) {
      const a = resolveRc();
      finIndirectBuf = a.buffers.indirectArgs;
      const bg = res.beginBindingSet();
      bg.bindBuffer(0, a.buffers.ubo, 0);
      bg.bindBuffer(1, a.buffers.traceList, 0);
      bg.bindBuffer(2, a.buffers.meta, 0);
      res.bindTexture(bg, 3, h.tempRad);
      res.bindTexture(bg, 4, finalRadMip0);
      res.bindTexture(bg, 5, h.occ);
      res.bindTexture(bg, 6, h.finalIrr);
      if (a.state.finalRadNumMipmaps === 3) {
        res.bindTexture(bg, 7, finalRadMip1);
        res.bindTexture(bg, 8, finalRadMip2);
      } else {
        res.bindTexture(bg, 7, h.dummyFinalRadMip);
        res.bindTexture(bg, 8, h.dummyFinalRadMip);
      }
      finBg = bg.finish();
    },
    encode(pass) {
      if (finBg !== 0) pass.dispatchIndirect(s.finalize, finBg, finIndirectBuf, 0);
    },
  });
}

function addSparseRcTraceAndFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
): Result<void, KernelError> {
  const resolveRc = ctx.getActiveRc ?? (() => ctx.rc);

  if (!ctx.rc.state.isTvRc) {
    const pOff = addSparseRcProbeOffsetPass(builder, ctx, resolveRc);
    if (!pOff.ok) return pOff;
  }

  if (ctx.customHit !== undefined) {
    const pClear = addCustomHitClearPass(builder, ctx.customHit);
    if (!pClear.ok) return pClear;
  }

  const pTrace = addSparseRcTracePass(builder, ctx, resolveRc);
  if (!pTrace.ok) return pTrace;

  if (!ctx.rc.state.isTvRc) {
    const pFf = addSparseRcFarFieldPasses(builder, ctx, resolveRc);
    if (!pFf.ok) return pFf;
  }

  if (ctx.customHit !== undefined) {
    const pRes = addCustomHitResolvePasses(builder, ctx.customHit);
    if (!pRes.ok) return pRes;
  }

  return addSparseRcFilterAndFinalizePasses(builder, ctx, resolveRc);
}

export function addSparseRcGraphPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
): Result<void, KernelError> {
  const sched = addSparseRcSchedulingPasses(builder, ctx);
  if (!sched.ok) return sched;
  return addSparseRcTraceAndFinalizePasses(builder, ctx);
}
