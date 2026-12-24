// UE 5.8.1 Sparse Indirection 4-Clipmap Radiance Cache GPU resource & RenderGraph pass module.

import {
  computeSnappedRcOrigin,
  RC_CLIPMAP_RES,
  RC_CLIPMAP_SPACINGS,
  RC_DEFAULT_MAX_PROBES,
  RC_DEFAULT_TRACE_BUDGET,
  RC_FINAL_IRR_HEIGHT,
  RC_FINAL_IRR_RES,
  RC_FINAL_IRR_WIDTH,
  RC_FINAL_OCC_HEIGHT,
  RC_FINAL_OCC_RES,
  RC_FINAL_OCC_WIDTH,
  RC_FINAL_OCT_RES,
  RC_FINAL_RAD_HEIGHT,
  RC_FINAL_RAD_WIDTH,
  RC_FRAMES_TO_KEEP,
  RC_INDIR_BYTES,
  RC_INDIR_CELLS,
  RC_IRR_INT_RES,
  RC_MAX_TRACE_PER_FRAME,
  RC_NUM_CLIPMAPS,
  RC_OCT_RES,
  RC_POOL_H,
  RC_POOL_SHIFT,
  RC_POOL_W,
  RC_RAW_RAD_HEIGHT,
  RC_RAW_RAD_WIDTH,
  RC_TEMP_POOL_SHIFT,
  RC_TEMP_POOL_W,
  RC_TEMP_RAD_HEIGHT,
  RC_TEMP_RAD_WIDTH,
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

export type SparseRcShaders = Readonly<Record<RcShaderKey, ShaderProgramId>>;
export type SparseRcBuffers = Readonly<Record<RcBufferKey, BufferId>>;
export type SparseRcTextures = Readonly<Record<RcTextureKey, TextureId>>;

export interface SparseRcState {
  readonly maxProbes: number;
  readonly traceBudget: number;
  readonly framesToKeep: number;
  /**
   * Requested UE 5.9.0 `r.Lumen.ScreenProbeGather.RadianceCache.ProbeResolution` (`16` or `32`).
   * Note: current `radiance-cache/setup-indirect.wgsl` (fixed `4u` workgroups = 16x16) and
   * `finalize.wgsl` (fixed 2x2 downsample -> 8x8 shared irradiance & `num_back < 26u`) require
   * `effectiveProbeResolution === 16` until WGSL dispatch/downsample loops are parameterized.
   */
  readonly requestedProbeResolution: 16 | 32;
  /** Runtime-safe active octahedral resolution bound to GPU atlases & `u_rc.params0.w` (`16`). */
  readonly effectiveProbeResolution: 16;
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
  readonly textures: SparseRcTextures;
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

const BUFFER_SPECS: readonly (readonly [RcBufferKey, number, number, string])[] = [
  ['ubo', 256, UNIFORM_BUF | STORAGE_BUF, 'rc-ubo'],
  ['indirA', RC_INDIR_BYTES, STORAGE_BUF, 'rc-indir-a'],
  ['indirB', RC_INDIR_BYTES, STORAGE_BUF, 'rc-indir-b'],
  ['freeList', RC_DEFAULT_MAX_PROBES * 4, STORAGE_BUF, 'rc-free-list'],
  ['ctrl', 256, STORAGE_BUF, 'rc-ctrl'],
  ['meta', RC_DEFAULT_MAX_PROBES * 64, STORAGE_BUF, 'rc-meta'],
  ['traceList', RC_MAX_TRACE_PER_FRAME * 32, STORAGE_BUF, 'rc-trace-list'],
  ['indirectArgs', 128, INDIRECT_STORAGE_BUF, 'rc-indirect-args'],
  ['stats', 64, STORAGE_BUF, 'rc-stats'],
];

const TEXTURE_SPECS: readonly (readonly [RcTextureKey, number, number, string])[] = [
  ['rawRad', RC_RAW_RAD_WIDTH, RC_RAW_RAD_HEIGHT, 'rc-raw-rad'],
  ['tempRad', RC_TEMP_RAD_WIDTH, RC_TEMP_RAD_HEIGHT, 'rc-temp-rad'],
  ['finalRad', RC_FINAL_RAD_WIDTH, RC_FINAL_RAD_HEIGHT, 'rc-final-rad'],
  ['finalIrr', RC_FINAL_IRR_WIDTH, RC_FINAL_IRR_HEIGHT, 'rc-final-irr'],
  ['occ', RC_FINAL_OCC_WIDTH, RC_FINAL_OCC_HEIGHT, 'rc-occ'],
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
  probeResolution: 16 | 32 = RC_OCT_RES as 16,
): SparseRcState {
  const uboBuf = new ArrayBuffer(256);
  return {
    maxProbes: Math.max(16, Math.min(RC_DEFAULT_MAX_PROBES, Math.floor(maxProbes))),
    traceBudget: Math.max(8, Math.min(RC_MAX_TRACE_PER_FRAME, Math.floor(traceBudget))),
    framesToKeep: RC_FRAMES_TO_KEEP,
    requestedProbeResolution: probeResolution === 32 ? 32 : 16,
    effectiveProbeResolution: RC_OCT_RES as 16,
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
  options?: {
    readonly probeResolution?: 16 | 32 | undefined;
    readonly sharedShaders?: SparseRcShaders | undefined;
  },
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

  const buffers = createRecord(
    BUFFER_SPECS.map((b) => b[0]),
    (i) => {
      const [, size, usage, tag] = BUFFER_SPECS[i] as (typeof BUFFER_SPECS)[number];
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

  const textures = createRecord(
    TEXTURE_SPECS.map((t) => t[0]),
    (i) => {
      const [, width, height, tag] = TEXTURE_SPECS[i] as (typeof TEXTURE_SPECS)[number];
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
    state: createSparseRcState(maxProbes, traceBudget, options?.probeResolution),
    ownsShaders,
  });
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
  for (let c = 0; c < RC_NUM_CLIPMAPS; c++) {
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

export function packAndUploadSparseRcUniforms(
  assets: KernelAssetApi,
  rc: SparseRcResources,
  camPos: readonly [number, number, number],
  active: boolean,
  globalLightingEpoch = 0,
  localChangeRcFrame = 0,
  localDirtySphere: readonly [number, number, number, number] = [0, 0, 0, 0],
  localJumpActive = false,
): void {
  const { state: s } = rc;
  const { uboF32: f, uboU32: u } = s;
  for (let c = 0; c < RC_NUM_CLIPMAPS; c++) {
    const spacing = RC_CLIPMAP_SPACINGS[c] ?? 1.04;
    const orig = s.origins[c] as [number, number, number];
    computeSnappedRcOrigin(camPos, spacing, orig);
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
  u[32] = RC_CLIPMAP_RES;
  u[33] = RC_NUM_CLIPMAPS;
  u[34] = s.maxProbes;
  u[35] = s.effectiveProbeResolution;
  u[36] = s.rcFrameNumber;
  u[37] = s.traceBudget;
  u[38] = RC_MAX_TRACE_PER_FRAME;
  u[39] = s.framesToKeep;
  u[40] = s.needsClear ? 1 : 0;
  u[41] = active ? 1 : 0;
  u[42] = RC_POOL_W;
  u[43] = RC_POOL_SHIFT;
  f[44] = RC_FINAL_IRR_RES;
  f[45] = RC_FINAL_OCT_RES;
  f[46] = RC_FINAL_OCC_RES;
  f[47] = RC_IRR_INT_RES;
  u[48] = RC_POOL_H;
  u[49] = RC_TEMP_POOL_W;
  u[50] = RC_TEMP_POOL_SHIFT;
  u[51] = 0;
  u[52] = globalLightingEpoch >>> 0;
  u[53] = localChangeRcFrame >>> 0;
  u[54] = localJumpActive ? 1 : 0;
  u[55] = 0;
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
): Result<SparseRcGraphHandles, KernelError> {
  const resolveRc = getActiveRc ?? (() => rc);
  const bufSpecs: readonly (readonly [string, () => BufferId])[] = [
    ['rc-ubo', () => resolveRc().buffers.ubo],
    [
      'rc-indir-curr',
      () => {
        const active = resolveRc();
        beginSparseRcFrame(active.state);
        return getSparseRcCurrIndirId(active);
      },
    ],
    [
      'rc-indir-prev',
      () => {
        const active = resolveRc();
        beginSparseRcFrame(active.state);
        return getSparseRcPrevIndirId(active);
      },
    ],
    ['rc-free-list', () => resolveRc().buffers.freeList],
    ['rc-ctrl', () => resolveRc().buffers.ctrl],
    ['rc-meta', () => resolveRc().buffers.meta],
    ['rc-trace-list', () => resolveRc().buffers.traceList],
    ['rc-indirect-args', () => resolveRc().buffers.indirectArgs],
    ['rc-stats', () => resolveRc().buffers.stats],
  ];
  const bufs: KernelGraphBufferHandle[] = [];
  for (const [tag, fn] of bufSpecs) {
    const r = builder.importBuffer(`${name}.${tag}`, fn);
    if (!r.ok) return r;
    bufs.push(r.value);
  }
  const texs: KernelGraphTextureHandle[] = [];
  for (const [key, width, height, tag] of TEXTURE_SPECS) {
    const r = builder.importTexture(
      `${name}.${tag}`,
      { format: 'rgba16float', width, height },
      () => resolveRc().textures[key] as never,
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
  readonly getProbeGrid: () => { readonly w: number; readonly h: number };
  readonly isActive?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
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
  dispatchX: number,
  when?: (frame: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  let bgId: BindingSetId | 0 = 0;
  return builder.addComputePass(passName, {
    ...(when !== undefined ? { when } : {}),
    bufferReads,
    bufferWrites,
    prepare(_frame, res) {
      const bg = res.beginBindingSet();
      const ids = getBuffers();
      for (let i = 0; i < ids.length; i++) bg.bindBuffer(i, ids[i] as BufferId, 0);
      bgId = bg.finish();
    },
    encode(pass) {
      if (bgId !== 0) pass.dispatch(shader, bgId, 0, 0, dispatchX, 1, 1);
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
  const indirWgs = Math.ceil(RC_INDIR_CELLS / 256);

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
    indirWgs,
    isActive,
  );
  if (!p0.ok) return p0;

  let markBg: BindingSetId | 0 = 0;
  const pMark = builder.addComputePass(`${name}.rc-mark-used`, {
    ...(isActive !== undefined ? { when: isActive } : {}),
    textureReads: [depthView, gbufNormal],
    bufferReads: [h.ubo],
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
      markBg = bg.finish();
    },
    encode(pass) {
      if (markBg === 0) return;
      const g = getProbeGrid();
      pass.dispatch(s.markUsed, markBg, 0, 0, Math.ceil(g.w / 8), Math.ceil(g.h / 8), 1);
    },
  });
  if (!pMark.ok) return pMark;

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
    number,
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
      indirWgs,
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
      indirWgs,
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
      1,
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
      Math.ceil(rc.state.maxProbes / 64),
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
      1,
    ],
  ];
  for (const [tag, sh, reads, writes, getBufs, wgs] of schedSteps) {
    const r = addBufferOnlyComputePass(
      builder,
      `${name}.${tag}`,
      sh,
      reads,
      writes,
      getBufs,
      wgs,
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
