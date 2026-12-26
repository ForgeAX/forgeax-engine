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
  WGSL_LUMEN_RC_ENQUEUE_TRACES,
  WGSL_LUMEN_RC_FILTER,
  WGSL_LUMEN_RC_FINALIZE,
  WGSL_LUMEN_RC_MARK_USED,
  WGSL_LUMEN_RC_PROBE_OFFSET,
  WGSL_LUMEN_RC_SELECT_BUCKET,
  WGSL_LUMEN_RC_SETUP_INDIRECT,
  WGSL_LUMEN_RC_TRACE,
  WGSL_LUMEN_RC_UPDATE_USED,
} from '../../kernel/index.js';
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

type RcShaderKey =
  | 'clear'
  | 'markUsed'
  | 'updateUsed'
  | 'allocHist'
  | 'selectBucket'
  | 'enqueueTraces'
  | 'setupIndirect'
  | 'probeOffset'
  | 'trace'
  | 'filter'
  | 'finalize';
type RcBufferKey =
  | 'ubo'
  | 'indirA'
  | 'indirB'
  | 'freeList'
  | 'ctrl'
  | 'meta'
  | 'traceList'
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
  readonly sharedShaders?: SparseRcShaders | undefined;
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
}

export interface SparseRcState {
  readonly maxProbes: number;
  readonly traceBudget: number;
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
  textures: SparseRcTextures;
  readonly state: SparseRcState;
  /** False when this view's RC instance borrows compiled shaders from a shared registry/primary view. */
  readonly ownsShaders?: boolean | undefined;
}

export interface SparseRcGraphHandles {
  readonly ubo: KernelGraphBufferHandle;
  readonly indirCurr: KernelGraphBufferHandle;
  readonly indirPrev: KernelGraphBufferHandle;
  readonly freeList: KernelGraphBufferHandle;
  readonly ctrl: KernelGraphBufferHandle;
  readonly meta: KernelGraphBufferHandle;
  readonly traceList: KernelGraphBufferHandle;
  readonly indirectArgs: KernelGraphBufferHandle;
  readonly stats: KernelGraphBufferHandle;
  readonly rawRad: KernelGraphTextureHandle;
  readonly tempRad: KernelGraphTextureHandle;
  readonly finalRad: KernelGraphTextureHandle;
  readonly finalIrr: KernelGraphTextureHandle;
  readonly occ: KernelGraphTextureHandle;
}

const SHADER_SPECS: readonly (readonly [RcShaderKey, string, string])[] = [
  ['clear', WGSL_LUMEN_RC_CLEAR, 'rc-clear'],
  ['markUsed', WGSL_LUMEN_RC_MARK_USED, 'rc-mark-used'],
  ['updateUsed', WGSL_LUMEN_RC_UPDATE_USED, 'rc-update-used'],
  ['allocHist', WGSL_LUMEN_RC_ALLOC_HIST, 'rc-alloc-hist'],
  ['selectBucket', WGSL_LUMEN_RC_SELECT_BUCKET, 'rc-select-bucket'],
  ['enqueueTraces', WGSL_LUMEN_RC_ENQUEUE_TRACES, 'rc-enqueue-traces'],
  ['setupIndirect', WGSL_LUMEN_RC_SETUP_INDIRECT, 'rc-setup-indirect'],
  ['probeOffset', WGSL_LUMEN_RC_PROBE_OFFSET, 'rc-probe-offset'],
  ['trace', WGSL_LUMEN_RC_TRACE, 'rc-trace'],
  ['filter', WGSL_LUMEN_RC_FILTER, 'rc-filter'],
  ['finalize', WGSL_LUMEN_RC_FINALIZE, 'rc-finalize'],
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
  const clamped = Math.max(16, Math.min(RC_DEFAULT_MAX_PROBES, Math.floor(maxProbes)));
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
): SparseRcAtlasDimensions {
  const finalOctRes = octRes + 2;
  return {
    rawRadW: poolW * octRes,
    rawRadH: poolH * octRes,
    tempRadW: tempPoolW * octRes,
    tempRadH: tempPoolH * octRes,
    finalRadW: poolW * finalOctRes,
    finalRadH: poolH * finalOctRes,
    finalIrrW: poolW * RC_FINAL_IRR_RES,
    finalIrrH: poolH * RC_FINAL_IRR_RES,
    occW: poolW * finalOctRes,
    occH: poolH * finalOctRes,
  };
}

function buildRcBufferSpecs(
  state: SparseRcState,
): readonly (readonly [RcBufferKey, number, number, string])[] {
  return [
    ['ubo', 256, UNIFORM_BUF | STORAGE_BUF, 'rc-ubo'],
    ['indirA', state.indirBytes, STORAGE_BUF, 'rc-indir-a'],
    ['indirB', state.indirBytes, STORAGE_BUF, 'rc-indir-b'],
    ['freeList', state.maxProbes * 4, STORAGE_BUF, 'rc-free-list'],
    ['ctrl', 256, STORAGE_BUF, 'rc-ctrl'],
    ['meta', state.maxProbes * 64, STORAGE_BUF, 'rc-meta'],
    ['traceList', RC_MAX_TRACE_PER_FRAME * 32, STORAGE_BUF, 'rc-trace-list'],
    ['indirectArgs', 128, INDIRECT_STORAGE_BUF, 'rc-indirect-args'],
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
  const clampedMaxProbes = Math.max(16, Math.min(RC_DEFAULT_MAX_PROBES, Math.floor(maxProbes)));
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
    downsampleDistanceM,
    cachedLightingPreExposure: 1.0,
    hasCachedLightingPreExposure: false,
    requestedProbeResolution: resolvedOctRes,
    effectiveProbeResolution: resolvedOctRes,
    atlasDims: computeSparseRcAtlasDimensions(poolW, poolH, tempPoolW, tempPoolH, resolvedOctRes),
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

export function createSparseRcResources(
  assets: KernelAssetApi,
  name: string,
  maxProbes?: number,
  traceBudget?: number,
  options?: SparseRcCreateOptions,
): Result<SparseRcResources, KernelError> {
  const ownsShaders = options?.sharedShaders === undefined;
  let resolvedShaders: SparseRcShaders;
  if (options?.sharedShaders !== undefined) {
    resolvedShaders = options.sharedShaders;
  } else {
    const shaders = createRecord(
      SHADER_SPECS.map((s) => s[0]),
      (i) => {
        const [, code, tag] = SHADER_SPECS[i] as (typeof SHADER_SPECS)[number];
        return assets.registerShaderProgram({
          code,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: `${name}.${tag}`,
        });
      },
      (id) => assets.destroyShaderProgram(id),
    );
    if (!shaders.ok) return shaders;
    resolvedShaders = shaders.value;
  }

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
    if (ownsShaders) {
      for (const id of Object.values(resolvedShaders)) assets.destroyShaderProgram(id);
    }
    return buffers;
  }

  const textureSpecs = buildRcTextureSpecs(state.atlasDims);
  const textures = createRecord(
    textureSpecs.map((t) => t[0]),
    (i) => {
      const [, width, height, tag] = textureSpecs[i] as (typeof textureSpecs)[number];
      return assets.createTexture({
        width,
        height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
        usage: PERSISTENT_ATLAS,
        label: `${name}.${tag}`,
      });
    },
    (id) => assets.destroyTexture(id),
  );
  if (!textures.ok) {
    for (const id of Object.values(buffers.value)) assets.destroyBuffer(id);
    if (ownsShaders) {
      for (const id of Object.values(resolvedShaders)) assets.destroyShaderProgram(id);
    }
    return textures;
  }

  return ok({
    shaders: resolvedShaders,
    buffers: buffers.value,
    textures: textures.value,
    state,
    ownsShaders,
  });
}

/**
 * Dynamically reallocate resolution-dependent Radiance Cache atlases (`rawRad`, `tempRad`,
 * `finalRad`, `occ`) when `probeResolution` (`8 | 16 | 32`) changes at runtime while keeping
 * `finalIrr` (`6x6+2`), buffers, and compiled shaders intact. Resets RC state cleanly on change.
 */
export function ensureSparseRcProbeResolution(
  assets: KernelAssetApi,
  name: string,
  rc: SparseRcResources,
  probeResolution: SparseRcProbeResolution,
): Result<boolean, KernelError> {
  const target = normalizeProbeResolution(probeResolution);
  const s = rc.state;
  s.requestedProbeResolution = target;
  if (s.effectiveProbeResolution === target) {
    return ok(false);
  }
  const nextDims = computeSparseRcAtlasDimensions(
    s.poolW,
    s.poolH,
    s.tempPoolW,
    s.tempPoolH,
    target,
  );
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
      const [, width, height, tag] = resizedSpecs[i] as (typeof resizedSpecs)[number];
      return assets.createTexture({
        width,
        height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
        usage: PERSISTENT_ATLAS,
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
  s.atlasDims = nextDims;
  resetSparseRcState(s);
  return ok(true);
}

export function destroySparseRcResources(assets: KernelAssetApi, rc: SparseRcResources): void {
  if (rc.ownsShaders !== false) {
    for (const id of Object.values(rc.shaders)) assets.destroyShaderProgram(id);
  }
  for (const id of Object.values(rc.buffers)) assets.destroyBuffer(id);
  for (const id of Object.values(rc.textures)) assets.destroyTexture(id);
}

export function resetSparseRcState(state: SparseRcState): void {
  state.rcFrameNumber = 1;
  state.needsClear = true;
  state.indirFlip = 0;
  state.hasPrevOrigins = false;
  state.frameCompleted = false;
}

export function beginSparseRcFrame(state: SparseRcState): void {
  if (!state.frameCompleted) return;
  state.frameCompleted = false;
  state.hasPrevOrigins = true;
  state.needsClear = false;
  state.indirFlip = state.indirFlip === 0 ? 1 : 0;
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
  return rc.state.indirFlip === 0 ? rc.buffers.indirA : rc.buffers.indirB;
}

export function getSparseRcPrevIndirId(rc: SparseRcResources): BufferId {
  return rc.state.indirFlip === 0 ? rc.buffers.indirB : rc.buffers.indirA;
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
  },
): void {
  const { state: s } = rc;
  const safeCachedPreExp = syncRcPreExposureAndDownsample(
    s,
    cachedLightingPreExposure,
    options?.downsampleDistanceM,
  );

  const { uboF32: f, uboU32: u } = s;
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
    f[16 + c * 4 + 3] = s.hasPrevOrigins && !s.needsClear ? 1 : 0;
  }
  const finalOctRes = s.effectiveProbeResolution + 2;
  const enableSkyVis = options?.enableSkyVisibility ?? s.enableSkyVisibility;
  const maxFramesAccum = Math.max(
    1,
    Math.min(16, Math.floor(options?.maxFramesAccumulated ?? s.maxFramesAccumulated)),
  );
  const flags =
    (safeCachedPreExp > 0 ? 1 : 0) |
    (enableSkyVis ? 2 : 0) |
    (s.isTvRc ? 4 : 0) |
    (localJumpActive ? 8 : 0) |
    ((maxFramesAccum & 0xff) << 8);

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
  f[46] = finalOctRes;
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
        'rc-indir-curr',
        (f) => {
          const active = resolveRc(f);
          beginSparseRcFrame(active.state);
          return getSparseRcCurrIndirId(active);
        },
      ],
      [
        'rc-indir-prev',
        (f) => {
          const active = resolveRc(f);
          beginSparseRcFrame(active.state);
          return getSparseRcPrevIndirId(active);
        },
      ],
      ['rc-free-list', (f) => resolveRc(f).buffers.freeList],
      ['rc-ctrl', (f) => resolveRc(f).buffers.ctrl],
      ['rc-meta', (f) => resolveRc(f).buffers.meta],
      ['rc-trace-list', (f) => resolveRc(f).buffers.traceList],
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
      { format: 'rgba16float' },
      (f) => resolveRc(f).textures[key] as never,
    );
    if (!r.ok) return r;
    texs.push(r.value);
  }
  return ok({
    ubo: bufs[0] as KernelGraphBufferHandle,
    indirCurr: bufs[1] as KernelGraphBufferHandle,
    indirPrev: bufs[2] as KernelGraphBufferHandle,
    freeList: bufs[3] as KernelGraphBufferHandle,
    ctrl: bufs[4] as KernelGraphBufferHandle,
    meta: bufs[5] as KernelGraphBufferHandle,
    traceList: bufs[6] as KernelGraphBufferHandle,
    indirectArgs: bufs[7] as KernelGraphBufferHandle,
    stats: bufs[8] as KernelGraphBufferHandle,
    rawRad: texs[0] as KernelGraphTextureHandle,
    tempRad: texs[1] as KernelGraphTextureHandle,
    finalRad: texs[2] as KernelGraphTextureHandle,
    finalIrr: texs[3] as KernelGraphTextureHandle,
    occ: texs[4] as KernelGraphTextureHandle,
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

function addSparseRcSchedulingPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
): Result<void, KernelError> {
  const { name, rc, h, depthView, gbufNormal, getLumenUbo, getProbeGrid, isActive } = ctx;
  const resolveRc = ctx.getActiveRc ?? (() => rc);
  const { shaders: s } = rc;
  const getIndirWgs = () => Math.ceil(resolveRc().state.indirCells / 256);
  const skipOpaqueMark = ctx.skipOpaqueSurfaceMark ?? rc.state.isTvRc;

  const p0 = addBufferOnlyComputePass(
    builder,
    `${name}.rc-clear`,
    s.clear,
    [h.ubo],
    [h.indirCurr, h.indirPrev, h.meta, h.ctrl],
    () => {
      const a = resolveRc();
      return [
        a.buffers.ubo,
        getSparseRcCurrIndirId(a),
        getSparseRcPrevIndirId(a),
        a.buffers.meta,
        a.buffers.ctrl,
      ];
    },
    getIndirWgs,
    isActive,
  );
  if (!p0.ok) return p0;

  if (!skipOpaqueMark) {
    let markBg: BindingSetId | 0 = 0;
    const spDeps =
      ctx.screenProbeHandles !== undefined
        ? [ctx.screenProbeHandles.hdr0, ctx.screenProbeHandles.hdr1, ctx.screenProbeHandles.ctrl]
        : [];
    const pMark = builder.addComputePass(`${name}.rc-mark-used`, {
      ...(isActive !== undefined ? { when: isActive } : {}),
      textureReads: [depthView, gbufNormal],
      bufferReads: [h.ubo, ...spDeps],
      bufferWrites: [h.indirCurr],
      prepare(_frame, res) {
        const a = resolveRc();
        const u = getLumenUbo();
        const bg = res.beginBindingSet();
        bg.bindUniformSlice(0, u.offset, u.length);
        bg.bindBuffer(1, a.buffers.ubo, 0);
        res.bindTexture(bg, 2, depthView);
        res.bindTexture(bg, 3, gbufNormal);
        bg.bindBuffer(4, getSparseRcCurrIndirId(a), 0);
        const spb = ctx.getScreenProbeBuffers?.();
        bg.bindBuffer(5, spb?.hdr0 ?? a.buffers.meta, 0);
        bg.bindBuffer(6, spb?.hdr1 ?? a.buffers.meta, 0);
        bg.bindBuffer(7, spb?.ctrl ?? a.buffers.ctrl, 0);
        markBg = bg.finish();
      },
      encode(pass) {
        if (markBg === 0) return;
        const g = getProbeGrid();
        const rows = Math.max(g.h, g.atlasH ?? g.h);
        pass.dispatch(s.markUsed, markBg, 0, 0, Math.ceil(g.w / 8), Math.ceil(rows / 8), 1);
      },
    });
    if (!pMark.ok) return pMark;
  }

  if (ctx.markTranslucencyPass !== undefined) {
    const pMarkTv = ctx.markTranslucencyPass(builder, h.indirCurr);
    if (!pMarkTv.ok) return pMarkTv;
  }

  const schedSteps: readonly (readonly [
    string,
    ShaderProgramId,
    readonly KernelGraphBufferHandle[],
    readonly KernelGraphBufferHandle[],
    () => readonly BufferId[],
    () => number,
  ])[] = [
    [
      'rc-update-used',
      s.updateUsed,
      [h.ubo, h.indirPrev],
      [h.indirCurr, h.meta, h.freeList, h.ctrl],
      () => {
        const a = resolveRc();
        return [
          a.buffers.ubo,
          getSparseRcPrevIndirId(a),
          getSparseRcCurrIndirId(a),
          a.buffers.meta,
          a.buffers.freeList,
          a.buffers.ctrl,
        ];
      },
      getIndirWgs,
    ],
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

function addSparseRcTraceAndFinalizePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
): Result<void, KernelError> {
  const {
    name,
    rc,
    h,
    depthView,
    gbufNormal,
    linearSampler,
    repeatSampler,
    getLumenUbo,
    isActive,
  } = ctx;
  const resolveRc = ctx.getActiveRc ?? (() => rc);
  const { shaders: s } = rc;

  if (!rc.state.isTvRc) {
    let offBg: BindingSetId | 0 = 0;
    let offIndirectBuf: BufferId = rc.buffers.indirectArgs;
    const pOff = builder.addComputePass(`${name}.rc-probe-offset`, {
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
    if (!pOff.ok) return pOff;
  }

  if (ctx.customHit !== undefined) {
    const pClear = addCustomHitClearPass(builder, ctx.customHit);
    if (!pClear.ok) return pClear;
  }

  let trBg: BindingSetId | 0 = 0;
  let trIndirectBuf: BufferId = rc.buffers.indirectArgs;
  const rcTraceReads: readonly KernelGraphTextureHandle[] = [
    h.finalIrr,
    h.occ,
    ...(ctx.atmoIblCube !== undefined ? [ctx.atmoIblCube] : []),
    ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
  ];
  const rcTraceBufReads: readonly KernelGraphBufferHandle[] = [
    h.ubo,
    h.indirCurr,
    h.meta,
    h.traceList,
    h.indirectArgs,
    ...(ctx.scDoneDep !== undefined ? [ctx.scDoneDep] : []),
    ...(ctx.wlgDep !== undefined ? [ctx.wlgDep] : []),
  ];
  const rcTraceBufWrites: readonly KernelGraphBufferHandle[] =
    ctx.customHit !== undefined ? [ctx.customHit.graphBufs.ctrl, ctx.customHit.graphBufs.hits] : [];
  const pTrace = builder.addComputePass(`${name}.rc-trace`, {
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
      bg.bindSceneFarFieldRtInstances(25);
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
      trBg = bg.finish();
    },
    encode(pass) {
      if (trBg !== 0) pass.dispatchIndirect(s.trace, trBg, trIndirectBuf, 16);
    },
  });
  if (!pTrace.ok) return pTrace;

  if (ctx.customHit !== undefined) {
    const pRes = addCustomHitResolvePasses(builder, ctx.customHit);
    if (!pRes.ok) return pRes;
  }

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
      if (filtBg !== 0) pass.dispatchIndirect(s.filter, filtBg, filtIndirectBuf, 16);
    },
  });
  if (!pFilt.ok) return pFilt;

  let finBg: BindingSetId | 0 = 0;
  let finIndirectBuf: BufferId = rc.buffers.indirectArgs;
  return builder.addComputePass(`${name}.rc-finalize`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: [h.tempRad],
    textureWrites: [h.finalRad, h.occ, h.finalIrr],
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
      res.bindTexture(bg, 4, h.finalRad);
      res.bindTexture(bg, 5, h.occ);
      res.bindTexture(bg, 6, h.finalIrr);
      finBg = bg.finish();
    },
    encode(pass) {
      if (finBg !== 0) pass.dispatchIndirect(s.finalize, finBg, finIndirectBuf, 0);
    },
  });
}

export function addSparseRcGraphPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: SparseRcPassContext,
): Result<void, KernelError> {
  const sched = addSparseRcSchedulingPasses(builder, ctx);
  if (!sched.ok) return sched;
  return addSparseRcTraceAndFinalizePasses(builder, ctx);
}
